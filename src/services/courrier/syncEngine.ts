import type { Table } from 'dexie';
import { db, type SyncQueueItem, type ParcelRecord } from './db';
import { APP_TRACKING_URL, formatReference, peekPostParcelCode, stationAgencyCode, usedPostParcelCode } from './parcelCodeGenerator';
import { supabase } from '@/services/supabase';
import { db as posDb } from '@/services/pos/db';
import { useAuthStore } from '@/store/authStore';
import { MIN_ABANDON_REASON, NOT_SENT_STATUSES, RefusedByServer, byQueueOrder, isPermanentError, isWaitingToSend, nextRetryAt } from '@/services/offline/queueRules';
import { sendCourierCreatedSms, sendCourierArrivedSms } from '@/services/emisSms.service';
import { trustedNow, trustedNowIso } from '@/services/offline/deviceClock';
import { storedPhoneOrEmpty } from '@/utils/phoneCI';
import { uploadQueuedPhoto, photoPath } from './photos';
import { uuidV4 } from '@/utils/uuid';

// ── Online/offline state (single source of truth) ──

let _online = true;
const listeners = new Set<(online: boolean) => void>();

export function isOnline(): boolean {
  return _online;
}

export function setOnline(online: boolean): void {
  if (_online === online) return;
  _online = online;
  for (const fn of listeners) fn(online);
}

export function onOnlineChange(fn: (online: boolean) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// ── Sync queue helpers ──

type StoreName = 'parcels' | 'tracking_events';

const TABLE_MAP: Record<StoreName, string> = {
  parcels: 'parcels',
  tracking_events: 'parcel_tracking_events',
};

// SMS to the recipient for an action done without network: kept in the same queue, so that it
// leaves after the parcel it is about has reached the server.
const SMS_ENTITY = 'sms';

export type QueuedSms =
  | { kind: 'created'; parcel_id: string; parcel_code: string; recipient_name: string; recipient_phone: string; recipient_city: string; tracking_url?: string }
  | { kind: 'arrived'; parcel_id: string; recipient_phone: string };

export async function enqueueSms(sms: QueuedSms): Promise<void> {
  if (!sms.recipient_phone) return;
  const userId = await currentAuthorId();
  await db.sync_queue.add({
    entity: SMS_ENTITY,
    op: 'insert',
    payload: { id: `${sms.kind}:${sms.parcel_id}`, ...sms },
    created_at: nowIso(),
    tries: 0,
    status: 'pending',
    ...(userId ? { user_id: userId } : {}),
  });
}

// Withdrawal at the arrival station of a parcel not yet on the server (11/12/2026): the server
// keeps it and marks the parcel « Retiré » as soon as it arrives (record_early_withdrawal).
const EARLY_WITHDRAWAL_ENTITY = 'early_withdrawal';

export interface EarlyWithdrawal {
  parcel_code: string;
  station_id: string;
  recipient_name: string | null;
  recipient_phone: string | null;
  id_type: 'cni' | 'phone' | 'name' | null;
  id_number: string | null;
  withdrawn_at: string;
}

/** Server's answer: retire (parcel already there), en_attente (kept), deja_retire, autre_gare. */
export type EarlyWithdrawalResult = 'retire' | 'en_attente' | 'deja_retire' | 'autre_gare' | 'en_file';

async function sendEarlyWithdrawal(w: EarlyWithdrawal): Promise<EarlyWithdrawalResult> {
  const { data, error } = await supabase.rpc('record_early_withdrawal', {
    p_parcel_code: w.parcel_code,
    p_station_id: w.station_id,
    p_recipient_name: w.recipient_name,
    p_recipient_phone: w.recipient_phone,
    p_id_type: w.id_type,
    p_id_number: w.id_number,
    p_withdrawn_at: w.withdrawn_at,
  });
  if (error) throw error;
  return data as EarlyWithdrawalResult;
}

/** Records the withdrawal now, or keeps it in the queue (sent when the network is back). */
export async function recordEarlyWithdrawal(w: EarlyWithdrawal): Promise<EarlyWithdrawalResult> {
  if (isOnline()) {
    try {
      return await sendEarlyWithdrawal(w);
    } catch (err) {
      const e = err as { name?: string; message?: string; status?: number };
      const network = e?.name === 'AuthRetryableFetchError' || err instanceof TypeError
        || /failed to fetch|network|timeout|fetch/i.test(String(e?.message ?? ''));
      if (!network) throw err;
    }
  }
  const userId = await currentAuthorId();
  await db.sync_queue.add({
    entity: EARLY_WITHDRAWAL_ENTITY,
    op: 'insert',
    payload: { id: `retrait:${w.parcel_code}`, ...w },
    created_at: nowIso(),
    tries: 0,
    status: 'pending',
    ...(userId ? { user_id: userId } : {}),
  });
  return 'en_file';
}

// Photos of a parcel (audit m3): kept on the device and sent after the parcel, like its SMS
const PHOTO_ENTITY = 'photos';

/**
 * Keeps the photos of a new parcel on the device and queues their sending. Returns their storage
 * paths, to be saved in the parcel (parcel_photos). Called after the parcel itself was saved, so
 * that the queue sends the parcel first.
 */
export async function keepAndQueuePhotos(parcelId: string, photos: { id: string; blob: Blob }[]): Promise<void> {
  if (photos.length === 0) return;
  const authorId = (await currentAuthorId()) ?? 'unknown';
  const now = nowIso();
  for (const photo of photos) {
    await db.transaction('rw', [db.photos, db.sync_queue], async () => {
      await db.photos.put({
        id: photo.id, parcel_id: parcelId, path: photoPath(authorId, parcelId, photo.id),
        blob: photo.blob, size: photo.blob.size, uploaded: false, created_at: now,
      });
      await db.sync_queue.add({
        entity: PHOTO_ENTITY, op: 'insert', payload: { id: photo.id, parcel_id: parcelId },
        created_at: now, tries: 0, status: 'pending',
        ...(authorId !== 'unknown' ? { user_id: authorId } : {}),
      });
    });
  }
}

/** Storage paths the photos of a parcel will have (same author as keepAndQueuePhotos). */
export async function plannedPhotoPaths(parcelId: string, photoIds: string[]): Promise<string[]> {
  const authorId = (await currentAuthorId()) ?? 'unknown';
  return photoIds.map(id => photoPath(authorId, parcelId, id));
}

// ── Who sends what ──
// Like the guichet's queue: each operation keeps the account logged in on the device when it was
// made, and is sent only with that account's server session. On a shared device the server
// session may still be the previous user's: sending with it recorded the parcel under the wrong
// name. Such an operation waits until its author logs in online on the device.

/** Account logged in on the device: the counter's session at the guichet, else the app's user. */
async function currentAuthorId(): Promise<string | undefined> {
  try {
    const posSession = (await posDb.session.toArray())[0];
    if (posSession?.user_id) return posSession.user_id;
  } catch { /* no guichet session on this device */ }
  return useAuthStore.getState().user?.id || undefined;
}

/** Account of the server session the requests are sent with (read on the device, no request). */
async function serverSessionUserId(): Promise<string | undefined> {
  try {
    return (await supabase.auth.getSession()).data.session?.user.id;
  } catch {
    return undefined;
  }
}

/** Operations recorded before this version have no author: they are sent as before. */
function sentBy(item: Pick<SyncQueueItem, 'user_id'>, serverUserId: string | undefined): boolean {
  return !item.user_id || item.user_id === serverUserId;
}

/** State after a failed send: refused by the server (no automatic resend) or passing failure. */
function failureState(err: unknown): Pick<SyncQueueItem, 'status' | 'last_error'> {
  return {
    status: isPermanentError(err) ? 'failed' : 'error',
    last_error: (err as { message?: string } | null)?.message ?? 'Unknown error',
  };
}

// A SMS the SMS service refuses is tried again this many times before it is shown as refused
const SMS_MAX_TRIES = 5;
// Gap between two queued SMS: sent all at once on reconnection, they could be refused by the provider
const SMS_GAP_MS = 1_200;

async function executeSms(payload: Record<string, unknown>, tries = 1): Promise<void> {
  const sms = payload as unknown as QueuedSms;
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error('SMS en attente d\'une session en ligne');

  // The parcel must be on the server first. Waiting for every queued insert of the parcel held
  // the SMS back behind a later re-save (ticket printed offline) — for good if that one kept
  // failing: the server is asked whether the parcel is there.
  const { data: onServer, error: parcelError } = await supabase
    .from('parcels').select('id').eq('id', sms.parcel_id).maybeSingle();
  if (parcelError) throw parcelError;
  if (!onServer) {
    const parcelWaiting = await db.sync_queue
      .where('entity').equals('parcels')
      .filter(i => i.op === 'insert' && i.status !== 'done' && i.status !== 'abandoned' && String(i.payload?.id ?? '') === sms.parcel_id)
      .count();
    throw new Error(parcelWaiting > 0
      ? 'SMS en attente de l\'envoi du courrier'
      : 'SMS en attente : le courrier n\'est pas encore sur le serveur');
  }

  // A network failure throws (kept for later). A SMS not sent used to be removed from the queue
  // as if it had left: the recipient of a parcel registered offline got nothing, and nobody knew.
  // It now stays in the queue: tried again when the session or the server refused it, shown as
  // refused after several refusals by the SMS service (recorded in the parcel's SMS history, and
  // can be sent again from the parcel's page or the queue list).
  const result = sms.kind === 'created'
    ? await sendCourierCreatedSms({
      id: sms.parcel_id,
      parcel_code: sms.parcel_code,
      recipient_name: sms.recipient_name,
      recipient_phone: sms.recipient_phone,
      recipient_city: sms.recipient_city,
      tracking_url: sms.tracking_url,
    })
    : await sendCourierArrivedSms({ id: sms.parcel_id, recipient_phone: sms.recipient_phone });
  if (result.success || result.duplicate) return;

  const status = result.http_status;
  if (status === 400) {
    throw new RefusedByServer('SMS refusé : informations du destinataire incomplètes');
  }
  if (status !== undefined) {
    // Session not yet renewed after the reconnection (401), server busy or failing (5xx)
    throw new Error(`SMS non envoyé (erreur ${status}) : nouvel essai automatique`);
  }
  // Answered, but the SMS service did not send it (credit, provider refusal…)
  if (tries >= SMS_MAX_TRIES) {
    throw new RefusedByServer('SMS refusé par le service d\'envoi après plusieurs essais : renvoyez-le depuis la fiche du courrier');
  }
  throw new Error('SMS refusé par le service d\'envoi : nouvel essai automatique');
}

function nowIso(): string {
  return new Date().toISOString();
}

function uuid(): string {
  return uuidV4();
}

async function getCurrentUserId(): Promise<string | null> {
  try {
    const { data } = await supabase.auth.getUser();
    return data?.user?.id ?? null;
  } catch {
    return null;
  }
}

// ── Field mapping (local → remote) ──

function mapParcelInsert(payload: Record<string, unknown>): Record<string, unknown> {
  const p = payload;
  return {
    id: p.id,
    parcel_code: p.parcel_code ?? null,
    reference: p.reference ?? null,
    daily_sequence: p.daily_sequence ?? null,
    tracking_url: p.tracking_url ?? null,
    sender_name: p.sender_name ?? '',
    // Côte d'Ivoire rule (audit M10): 225 + 10 digits, or empty for a number saved by an earlier
    // version that is not valid (the database would refuse the parcel)
    sender_phone: storedPhoneOrEmpty(p.sender_phone),
    sender_address: p.sender_address ?? null,
    recipient_name: p.recipient_name ?? '',
    recipient_phone: storedPhoneOrEmpty(p.recipient_phone),
    recipient_city: p.recipient_city ?? '',
    recipient_address: p.recipient_address ?? null,
    origin_station_id: p.origin_station_id ?? null,
    destination_station_id: p.destination_station_id ?? null,
    schedule_id: p.schedule_id ?? null,
    driver_id: p.driver_id ?? null,
    bus_id: p.bus_id ?? null,
    declared_value: p.declared_value ?? 0,
    delivery_fee: p.delivery_fee ?? 0,
    sms_tracking_fee: p.sms_tracking_fee ?? 0,
    priority: p.priority ?? 'standard',
    planned_date: p.planned_date ?? null,
    nature: p.nature ?? 'autre',
    content_description: p.content_description ?? '',
    notes: p.notes ?? null,
    status: p.status ?? 'enregistre',
    registered_at: p.registered_at ?? trustedNowIso(),
    registered_by: p.registered_by ?? null,
    company_id: p.company_id ?? null,
    ticket_printed: p.ticket_printed ?? false,
    // Storage paths of the photos (sent by the queue as well, audit m3)
    parcel_photos: Array.isArray(p.parcel_photos) ? p.parcel_photos : [],
    created_at: p.created_at ?? trustedNowIso(),
    updated_at: p.updated_at ?? trustedNowIso(),
  };
}

function mapParcelUpdate(payload: Record<string, unknown>): Record<string, unknown> | null {
  const p = payload;
  const result: Record<string, unknown> = {};

  const fieldMap: Record<string, string> = {
    sender_name: 'sender_name',
    sender_phone: 'sender_phone',
    recipient_name: 'recipient_name',
    recipient_phone: 'recipient_phone',
    recipient_city: 'recipient_city',
    origin_station_id: 'origin_station_id',
    destination_station_id: 'destination_station_id',
    schedule_id: 'schedule_id',
    driver_id: 'driver_id',
    bus_id: 'bus_id',
    declared_value: 'declared_value',
    delivery_fee: 'delivery_fee',
    sms_tracking_fee: 'sms_tracking_fee',
    priority: 'priority',
    planned_date: 'planned_date',
    nature: 'nature',
    content_description: 'content_description',
    notes: 'notes',
    status: 'status',
    company_id: 'company_id',
    ticket_printed: 'ticket_printed',
    packaged_at: 'packaged_at',
    packaged_by: 'packaged_by',
    shipped_at: 'shipped_at',
    shipped_by: 'shipped_by',
    arrived_at: 'arrived_at',
    arrived_by: 'arrived_by',
    delivered_at: 'delivered_at',
    delivered_by: 'delivered_by',
    delivery_recipient_name: 'delivery_recipient_name',
    delivery_recipient_phone: 'delivery_recipient_phone',
    delivery_id_number: 'delivery_id_number',
    delivery_id_type: 'delivery_id_type',
  };

  for (const [localKey, remoteKey] of Object.entries(fieldMap)) {
    if (p[localKey] !== undefined) result[remoteKey] = p[localKey];
  }
  // Côte d'Ivoire rule for the phones (audit M10), as for a new parcel
  for (const key of ['sender_phone', 'recipient_phone', 'delivery_recipient_phone']) {
    if (result[key] !== undefined && result[key] !== null) result[key] = storedPhoneOrEmpty(result[key]);
  }

  result.updated_at = trustedNowIso();
  if (Object.keys(result).length <= 1) return null;
  return result;
}

// ── Queue operations ──

/** Change of the device's copy, saved in the same transaction as the operation that sends it. */
export interface LocalWrite {
  tables: Table<any, any>[];
  write: () => Promise<unknown>;
}

// Like the guichet: an operation sent at once was queued only after a failed send, so a parcel
// whose send was cut (page closed) stayed on the device and never reached the server. It is now
// in the queue before it is sent, marked 'syncing', and saved together with the device's copy.
async function sendOrQueue(
  store: StoreName,
  op: SyncQueueItem['op'],
  payload: Record<string, unknown>,
  send: () => Promise<void>,
  local?: LocalWrite,
): Promise<{ queued: boolean; error?: string }> {
  const userId = await currentAuthorId();
  const sendNow = isOnline() && sentBy({ user_id: userId }, await serverSessionUserId());
  const item: SyncQueueItem = {
    entity: store,
    op,
    payload,
    created_at: nowIso(),
    tries: sendNow ? 1 : 0,
    status: sendNow ? 'syncing' : 'pending',
    ...(sendNow ? { sending_since: nowIso() } : {}),
    ...(userId ? { user_id: userId } : {}),
  };
  const queueId = local
    ? await db.transaction('rw', [...local.tables, db.sync_queue], async () => {
      await local.write();
      return db.sync_queue.add(item);
    })
    : await db.sync_queue.add(item);
  if (!sendNow) return { queued: true };

  try {
    await send();
  } catch (err: any) {
    // Network failed mid-operation — sent again by the queue; refused by the server — kept, to deal with
    await db.sync_queue.update(queueId, isPermanentError(err)
      ? { ...failureState(err), sending_since: undefined }
      : { status: 'pending', tries: 0, sending_since: undefined, last_error: err?.message })
      .catch(() => { /* stays 'syncing': sent again once the send is considered interrupted */ });
    return { queued: true, error: err?.message };
  }
  await db.sync_queue.delete(queueId).catch(() => { /* sent once more later, without effect */ });
  return { queued: false };
}

export async function enqueueInsert(
  store: StoreName,
  record: Record<string, unknown>,
  local?: LocalWrite,
): Promise<{ queued: boolean; error?: string }> {
  return sendOrQueue(store, 'insert', record, () => executeInsert(store, record), local);
}

export async function enqueueUpdate(
  store: StoreName,
  id: string,
  patch: Record<string, unknown>,
  local?: LocalWrite,
): Promise<{ queued: boolean; error?: string }> {
  return sendOrQueue(store, 'update', { id, ...patch }, () => executeUpdate(store, id, patch), local);
}

export async function enqueueDelete(
  store: StoreName,
  id: string,
  local?: LocalWrite,
): Promise<{ queued: boolean; error?: string }> {
  return sendOrQueue(store, 'delete', { id }, () => executeDelete(store, id), local);
}

// ── Parcel kept on the device before it is sent (23/12/2026), as the guichet's sales ──
// Online, a new parcel was sent first and kept on the device only when the sending failed: with
// the page closed meanwhile (tab closed, power cut), nothing of it was left on the device. It is
// now saved with its queued operations marked 'syncing' before the sending: the form removes them
// once the server has the parcel; left by a closed page, the queue sends them after STALE_SENDING_MS.

function namesParcel(item: SyncQueueItem, parcelId: string): boolean {
  return String((item.entity === 'parcels' ? item.payload?.id : item.payload?.parcel_id) ?? '') === parcelId;
}

/** Removes the operations of a parcel held by holdParcelForSending. */
export async function dropHeldOperations(parcelId: string): Promise<void> {
  await db.sync_queue.filter(i => i.op === 'insert' && namesParcel(i, parcelId)).delete();
}

/** Saves a new parcel on the device, with its « registered » event and its SMS, before its sending. */
export async function holdParcelForSending(record: ParcelRecord, event: Record<string, unknown>, sms: QueuedSms): Promise<void> {
  const userId = await currentAuthorId();
  const now = nowIso();
  const held = (entity: string, payload: Record<string, unknown>): SyncQueueItem => ({
    entity, op: 'insert', payload, created_at: now, tries: 1, status: 'syncing', sending_since: now,
    ...(userId ? { user_id: userId } : {}),
  });
  const full: ParcelRecord = { ...record, created_at: record.created_at ?? now, updated_at: now, synced: false };
  await db.transaction('rw', [db.parcels, db.sync_queue], async () => {
    await dropHeldOperations(full.id);
    await db.parcels.put(full);
    await db.sync_queue.add(held('parcels', full as unknown as Record<string, unknown>));
    await db.sync_queue.add(held('tracking_events', { id: uuid(), created_at: now, ...event, parcel_id: full.id }));
    if (sms.recipient_phone) await db.sync_queue.add(held(SMS_ENTITY, { id: `${sms.kind}:${full.id}`, ...sms }));
  });
}

/** The server refused the parcel being registered (the form says why): nothing of it stays. */
export async function discardHeldParcel(parcelId: string): Promise<void> {
  await db.transaction('rw', [db.parcels, db.sync_queue], async () => {
    await dropHeldOperations(parcelId);
    await db.parcels.delete(parcelId);
  });
}

// Parcels and events whose send was cut before this version: « not synced », with no operation.
// Once per session, online: found on the server = marked synced; missing = queued again.
let recoveryDone = false;

/** Queues again the parcels and events not synced that have no operation. Returns how many. */
export async function recoverUnqueuedRecords(): Promise<number> {
  if (recoveryDone || !isOnline()) return 0;
  const stores: StoreName[] = ['parcels', 'tracking_events'];
  const orphans = await db.transaction('r', [db.parcels, db.tracking_events, db.sync_queue], async () => {
    const queued = new Set((await db.sync_queue.toArray()).map(i => `${i.entity}:${String(i.payload?.id ?? '')}`));
    return {
      parcels: await db.parcels.filter(r => r.synced === false && !queued.has(`parcels:${r.id}`)).toArray(),
      tracking_events: await db.tracking_events.filter(r => r.synced === false && !queued.has(`tracking_events:${r.id}`)).toArray(),
    };
  });

  let requeued = 0;
  for (const store of stores) {
    const records = orphans[store] as unknown as Array<Record<string, unknown>>;
    for (let i = 0; i < records.length; i += 100) {
      const chunk = records.slice(i, i + 100);
      const { data, error } = await supabase.from(TABLE_MAP[store]).select('id').in('id', chunk.map(r => String(r.id)));
      if (error) throw error; // tried again at the next sync
      const onServer = new Set((data ?? []).map((r: { id: string }) => r.id));
      for (const record of chunk) {
        const id = String(record.id);
        if (onServer.has(id)) {
          await (store === 'parcels' ? db.parcels : db.tracking_events).update(id, { synced: true });
        } else {
          await db.sync_queue.add({
            entity: store, op: 'insert', payload: record,
            created_at: String(record.created_at ?? nowIso()), tries: 0, status: 'pending',
          });
          requeued++;
        }
      }
    }
  }
  // Photos saved on the device whose sending was never queued (page closed in between)
  const unsentPhotos = await db.transaction('r', [db.photos, db.sync_queue], async () => {
    const queuedPhotos = new Set((await db.sync_queue.where('entity').equals(PHOTO_ENTITY).toArray()).map(i => String(i.payload?.id ?? '')));
    return db.photos.filter(p => !p.uploaded && !!p.blob && !queuedPhotos.has(p.id)).toArray();
  });
  for (const photo of unsentPhotos) {
    await db.sync_queue.add({
      entity: PHOTO_ENTITY, op: 'insert', payload: { id: photo.id, parcel_id: photo.parcel_id },
      created_at: photo.created_at, tries: 0, status: 'pending',
    });
    requeued++;
  }

  recoveryDone = true;
  return requeued;
}

// ── Parcel code already used on the server ──
// A code made offline (older forms: agency code + 4 random digits, or « H ») could already belong to another parcel
// on the server: the parcel was then refused at every try, forever, and never reached the server.
// It now gets a new code, free on the server; the code printed on the receipt is kept in its notes
// so that the parcel can still be found, and the queued SMS gives the recipient the new code.

function isCodeTaken(error: { code?: string; message?: string }): boolean {
  return error.code === '23505' && /parcel_code|reference/.test(error.message ?? '');
}

async function newCodeFor(record: Record<string, unknown>): Promise<Record<string, unknown>> {
  const printed = String(record.parcel_code ?? '');
  // The next code of this post, free on the server (11/12/2026: codes per post, no more « H »)
  const stationId = String(record.origin_station_id ?? '');
  const agency = stationId ? await stationAgencyCode(stationId) : '';
  // Code per destination (21/12/2026): agency code of the arrival station
  const destId = String(record.destination_station_id ?? '');
  const destCode = destId ? await stationAgencyCode(destId) : '';
  let code: string | null = null;
  for (let tries = 0; tries < 50; tries++) {
    const owner = (record.registered_by as string | null | undefined) ?? null;
    const next = agency ? await peekPostParcelCode(stationId, agency, owner, destCode) : null;
    if (!next) break;
    await usedPostParcelCode(stationId, next, owner);
    const { data, error } = await supabase.from('parcels').select('id').eq('parcel_code', next).maybeSingle();
    if (error) throw error;
    if (!data) { code = next; break; }
  }
  if (!code) throw new Error('Aucun code courrier libre pour ce poste');
  const registeredAt = new Date(String(record.registered_at ?? record.created_at ?? trustedNowIso()));
  return {
    parcel_code: code,
    reference: formatReference(Number.isNaN(registeredAt.getTime()) ? trustedNow() : registeredAt, code),
    tracking_url: `${APP_TRACKING_URL}/track/${code}`,
    notes: [record.notes, `Code imprimé sur le reçu : ${printed}`].filter(Boolean).join(' — '),
  };
}

/** The new code on the device's copy, in the parcel's other queued sends and in its queued SMS. */
async function applyNewCode(parcelId: string, changes: Record<string, unknown>): Promise<void> {
  await db.parcels.update(parcelId, changes as Partial<ParcelRecord>);
  await db.sync_queue
    .filter(i => (i.entity === 'parcels' && i.op === 'insert' && String(i.payload?.id ?? '') === parcelId)
      || (i.entity === SMS_ENTITY && String(i.payload?.parcel_id ?? '') === parcelId))
    .modify(i => {
      if (i.entity === SMS_ENTITY) {
        if ('parcel_code' in i.payload) i.payload = { ...i.payload, parcel_code: changes.parcel_code, tracking_url: changes.tracking_url };
      } else {
        i.payload = { ...i.payload, ...changes };
      }
    });
}

// ── Execute individual operations against Supabase ──

async function executeInsert(store: StoreName, record: Record<string, unknown>): Promise<void> {
  const table = TABLE_MAP[store];

  if (store === 'parcels') {
    const payload = mapParcelInsert(record);
    const userId = await getCurrentUserId();
    if (userId && !payload.registered_by) payload.registered_by = userId;
    // Sent again after a cut that came after the server saved it: the server's parcel is left as it
    // is. A plain upsert wrote it again as registered, undoing what was done since (shipped…).
    let { error } = await supabase.from(table).upsert(payload, { ignoreDuplicates: true });
    if (error && isCodeTaken(error)) {
      const changes = await newCodeFor(record);
      ({ error } = await supabase.from(table).upsert({ ...payload, ...changes }, { ignoreDuplicates: true }));
      if (!error) await applyNewCode(String(record.id), changes);
    }
    if (error) throw error;
  } else if (store === 'tracking_events') {
    // Tracking events are normally created by the DB trigger on parcel status change.
    // We only insert them directly for manual notes. The trigger handles status-change events.
    const { error } = await supabase.from(table).upsert(mapTrackingInsert(record));
    if (error) throw error;
  }
}

function mapTrackingInsert(p: Record<string, unknown>): Record<string, unknown> {
  return {
    id: p.id,
    parcel_id: p.parcel_id,
    event_type: p.event_type,
    description: p.description ?? null,
    location: p.location ?? null,
    station_id: p.station_id ?? null,
    performed_by: p.performed_by ?? null,
    performer_name: p.performer_name ?? null,
    event_at: p.event_at ?? trustedNowIso(),
    metadata: p.metadata ?? {},
  };
}

/**
 * An update or delete that changed no row returns no error: it used to leave the queue as if it
 * had been applied. Find out why before letting it go:
 * - the row is still waiting to be added (its insert failed or is queued): keep the change, it is
 *   sent again after the insert (the queue is sent in order);
 * - the row is on the server but the change was refused (access rules): keep it, as an error;
 * - the row is not on the server and nothing will add it: there is nothing left to change.
 */
async function checkNothingChanged(store: StoreName, table: string, id: string): Promise<void> {
  const insertWaiting = await db.sync_queue
    .where('entity').equals(store)
    .filter(i => i.op === 'insert' && i.status !== 'done' && i.status !== 'abandoned' && String(i.payload?.id ?? '') === id)
    .count();
  if (insertWaiting > 0) throw new Error('En attente de l\'envoi de l\'enregistrement concerné');

  const { data, error } = await supabase.from(table).select('id').eq('id', id).maybeSingle();
  if (error) throw error;
  if (data) throw new RefusedByServer('Modification refusée par le serveur (droits insuffisants)');
}

async function executeUpdate(store: StoreName, id: string, patch: Record<string, unknown>): Promise<void> {
  const table = TABLE_MAP[store];

  if (store === 'parcels') {
    const remotePayload = mapParcelUpdate({ id, ...patch });
    if (!remotePayload) return;
    const { data, error } = await supabase.from(table).update(remotePayload).eq('id', id).select('id');
    if (error && !error.message.includes('0 rows')) throw error;
    if (!error && (data ?? []).length === 0) await checkNothingChanged(store, table, id);
  }
}

async function executeDelete(store: StoreName, id: string): Promise<void> {
  const table = TABLE_MAP[store];
  if (store === 'parcels') {
    await supabase.from('parcel_tracking_events').delete().eq('parcel_id', id);
  }
  const { data, error } = await supabase.from(table).delete().eq('id', id).select('id');
  if (error && !error.message.includes('0 rows')) throw error;
  if (!error && (data ?? []).length === 0) await checkNothingChanged(store, table, id);
}

// ── Flush: process all pending queue items ──

export interface FlushResult {
  processed: number;
  succeeded: number;
  failed: number;
  conflicts: FlushConflict[];
}

export interface FlushConflict {
  entity: string;
  id: string;
  reason: string;
  created_at: string;
}

// A failed operation was sent again every 5 s, forever: it now follows the guichet's rules
// (queueRules): longer and longer waits, refusals by the server no longer sent by themselves.
export { nextRetryAt };

// ── Long queues (a whole day of parcels registered without network), as the guichet (11/12/2026) ──
// The queue was sent one operation at a time, in the order made: parcel 1, its tracking, its SMS
// (a gap of 1.2 s and the SMS service's answer), parcel 2… The parcels reached the server
// slowly, each one behind the SMS of the one before. Now:
// - the parcels first, then the other changes (tracking, statuses, withdrawals) in the order
//   made, then the photos, then the SMS: the parcels no longer wait for the SMS;
// - consecutive parcels (and consecutive tracking lines) go in batches, one request each; the size
//   adapts to the server (25 to start, doubled when quick, halved when slow); a batch refused as a
//   whole is sent again one by one, so that the others still go;
// - every operation of the device is sent, also those of an agent who worked before on it (each
//   keeps its author), when the account logged in on the server is of the device's station.
//   They used to wait for their author's next online login on this device.
const BATCH_MAX = 100;
const BATCH_MIN = 5;
const BATCH_QUICK_MS = 2_000;
const BATCH_SLOW_MS = 5_000;
let batchSize = 25;

function adaptBatchSize(size: number, ms: number): number {
  if (ms > BATCH_SLOW_MS) return Math.max(BATCH_MIN, Math.floor(size / 2));
  if (ms < BATCH_QUICK_MS) return Math.min(BATCH_MAX, size * 2);
  return size;
}

/** Order of sending: parcels, then other changes, then photos, then SMS (queue order within). */
function sendRank(item: SyncQueueItem): number {
  if (item.entity === 'parcels' && item.op === 'insert') return 0;
  if (item.entity === PHOTO_ENTITY) return 2;
  if (item.entity === SMS_ENTITY) return 3;
  return 1;
}

function isBatchable(item: SyncQueueItem | undefined): item is SyncQueueItem {
  return !!item?.id && item.op === 'insert' && (item.entity === 'parcels' || item.entity === 'tracking_events');
}

/** Rows of a batch already on the server (a batch not waited for may be saved): null when unknown. */
async function idsOnServer(table: string, ids: string[]): Promise<Set<string> | null> {
  try {
    const { data, error } = await supabase.from(table).select('id').in('id', ids);
    if (error) return null;
    return new Set((data ?? []).map((r: { id: string }) => r.id));
  } catch {
    return null;
  }
}

const accountStationCache = new Map<string, string | null>();

/** The account of the server session works at the device's station (users.station_id or its counter). */
async function serverAccountOfDeviceStation(serverUserId: string): Promise<boolean> {
  try {
    const deviceStation = (await db.session.toArray())[0]?.station_id
      || (await posDb.session.toArray().catch(() => []))[0]?.station_id;
    if (!deviceStation) return false;
    if (!accountStationCache.has(serverUserId)) {
      const { data, error } = await supabase.from('users').select('station_id').eq('id', serverUserId).maybeSingle();
      if (error) return false;
      let station = (data as { station_id?: string | null } | null)?.station_id ?? null;
      if (station !== deviceStation) {
        const { data: counters } = await supabase.from('counters').select('station_id').eq('assigned_user_id', serverUserId);
        if ((counters ?? []).some((c: { station_id?: string | null }) => c.station_id === deviceStation)) station = deviceStation;
      }
      accountStationCache.set(serverUserId, station);
    }
    return accountStationCache.get(serverUserId) === deviceStation;
  } catch {
    return false;
  }
}

let flushing = false;
let lastSmsAt = 0;

export async function flushSyncQueue(): Promise<FlushResult> {
  if (flushing) return { processed: 0, succeeded: 0, failed: 0, conflicts: [] };
  if (!isOnline()) return { processed: 0, succeeded: 0, failed: 0, conflicts: [] };

  flushing = true;
  let processed = 0;
  let succeeded = 0;
  let failed = 0;
  const conflicts: FlushConflict[] = [];

  try {
    const serverUserId = await serverSessionUserId();
    const waiting = (await db.sync_queue.where('status').anyOf(NOT_SENT_STATUSES).toArray())
      .filter(isWaitingToSend);
    // Every operation of the device when the server account is of the device's station (each keeps
    // its author); otherwise, as before, only those of the server account
    const deviceUserId = await currentAuthorId();
    const sameAccount = !serverUserId || !deviceUserId || deviceUserId === serverUserId
      || await serverAccountOfDeviceStation(serverUserId);
    const pending = sameAccount ? waiting : waiting.filter(item => sentBy(item, serverUserId));
    pending.sort(byQueueOrder);
    pending.sort((a, b) => sendRank(a) - sendRank(b));

    // After a batch refused as a whole, its operations go one by one up to this position
    let oneByOneUntil = 0;
    for (let index = 0; index < pending.length;) {
      const listed = pending[index];

      // Consecutive parcels (or tracking lines): one request for a batch (size adapted to the server)
      if (index >= oneByOneUntil && isBatchable(listed)) {
        const batch: SyncQueueItem[] = [listed];
        while (batch.length < batchSize) {
          const next = pending[index + batch.length];
          if (!isBatchable(next) || next.entity !== listed.entity) break;
          batch.push(next);
        }
        if (batch.length > 1) {
          const ids = batch.map(b => b.id!);
          // Read again: an earlier send of this run may have changed them (new parcel code)
          const fresh = (await db.sync_queue.bulkGet(ids)).filter((i): i is SyncQueueItem => !!i?.id && NOT_SENT_STATUSES.includes(i.status));
          if (fresh.length !== batch.length) { oneByOneUntil = index + batch.length; continue; }
          await db.sync_queue.where(':id').anyOf(ids).modify(i => {
            i.status = 'syncing';
            i.tries = (i.tries ?? 0) + 1;
            i.sending_since = nowIso();
          });
          const table = TABLE_MAP[listed.entity as StoreName];
          const rows = fresh.map(b => {
            if (b.entity !== 'parcels') return mapTrackingInsert(b.payload);
            const row = mapParcelInsert(b.payload);
            if (!row.registered_by && (b.user_id || serverUserId)) row.registered_by = b.user_id || serverUserId;
            return row;
          });
          const started = Date.now();
          let error: { code?: string; message?: string } | null = null;
          try {
            ({ error } = await supabase.from(table).upsert(rows, { ignoreDuplicates: true }));
          } catch (err) {
            error = (err as { message?: string }) ?? { message: 'Erreur réseau' };
          }
          if (!error) {
            batchSize = adaptBatchSize(batch.length, Date.now() - started);
            await db.sync_queue.bulkDelete(ids);
            processed += batch.length;
            succeeded += batch.length;
            index += batch.length;
            continue;
          }
          // Batch refused: the rows the server has anyway leave the queue, the others go one by one
          const onServer = await idsOnServer(table, fresh.map(b => String(b.payload.id ?? '')));
          if (onServer === null) {
            await db.sync_queue.where(':id').anyOf(ids).modify(i => {
              i.status = 'error';
              i.last_error = error?.message ?? 'Erreur réseau';
            });
            failed += batch.length;
            break;
          }
          const arrived = fresh.filter(b => onServer.has(String(b.payload.id ?? '')));
          if (arrived.length > 0) {
            await db.sync_queue.bulkDelete(arrived.map(b => b.id!));
            processed += arrived.length;
            succeeded += arrived.length;
          }
          const rest = fresh.filter(b => !onServer.has(String(b.payload.id ?? '')));
          if (rest.length > 0) {
            await db.sync_queue.where(':id').anyOf(rest.map(b => b.id!)).modify(i => { i.status = 'pending'; i.sending_since = undefined; });
          }
          pending.splice(index, batch.length, ...rest);
          if (!isPermanentError(error)) batchSize = Math.max(BATCH_MIN, Math.floor(batchSize / 2));
          oneByOneUntil = index + rest.length;
          continue;
        }
      }

      index++;
      if (!listed.id) continue;
      // Read again: an earlier send of this run may have changed it (new parcel code in its SMS)
      const item = await db.sync_queue.get(listed.id);
      if (!item?.id) continue;
      processed++;

      try {
        await db.sync_queue.update(item.id, { status: 'syncing', tries: (item.tries ?? 0) + 1, sending_since: nowIso() });

        if (item.entity === SMS_ENTITY) {
          const wait = lastSmsAt + SMS_GAP_MS - Date.now();
          if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
          lastSmsAt = Date.now();
          await executeSms(item.payload, (item.tries ?? 0) + 1);
        } else if (item.entity === PHOTO_ENTITY) {
          await uploadQueuedPhoto(String(item.payload.id ?? ''));
        } else if (item.entity === EARLY_WITHDRAWAL_ENTITY) {
          await sendEarlyWithdrawal(item.payload as unknown as EarlyWithdrawal);
        } else if (item.op === 'insert') {
          await executeInsert(item.entity as StoreName, item.payload);
        } else if (item.op === 'update') {
          const id = item.payload.id as string;
          const { id: _removed, ...patch } = item.payload;
          void _removed;
          await executeUpdate(item.entity as StoreName, id, patch);
        } else if (item.op === 'delete') {
          const id = item.payload.id as string;
          await executeDelete(item.entity as StoreName, id);
        }

        await db.sync_queue.delete(item.id);
        succeeded++;
      } catch (err: any) {
        // Refused by the server: kept, no longer sent by itself (it would be refused again)
        await db.sync_queue.update(item.id, failureState(err));
        failed++;
        if (!isOnline()) break;
      }
    }
  } finally {
    flushing = false;
  }

  return { processed, succeeded, failed, conflicts };
}

/**
 * Operations not yet on the server: waiting, being sent, failed or refused (abandoned ones are
 * not counted).
 */
export async function getPendingCount(): Promise<number> {
  return db.sync_queue.where('status').anyOf(NOT_SENT_STATUSES).count();
}

/** Message of the banner: refused operations to deal with first, else the latest failure. */
export async function getLastSyncError(): Promise<string | null> {
  const refused = await db.sync_queue.where('status').equals('failed').count();
  if (refused > 0) {
    return `${refused} opération${refused > 1 ? 's' : ''} courrier refusée${refused > 1 ? 's' : ''} par le serveur : à traiter dans la liste`;
  }
  const errors = await db.sync_queue.where('status').equals('error').toArray();
  errors.sort((a, b) => byQueueOrder(b, a));
  return errors[0]?.last_error ?? null;
}

/** Operations not yet on the server, then the abandoned ones (queue window). */
export async function getQueueItems(): Promise<SyncQueueItem[]> {
  // In the order the operations were recorded (queue number), like the guichet's list (audit m4)
  const items = await db.sync_queue.where('status').anyOf([...NOT_SENT_STATUSES, 'abandoned']).toArray();
  return items.sort(byQueueOrder);
}

/**
 * Gives up a failed or refused operation, with the reason written by the agent. It used to be
 * deleted from the list without a trace, whatever its state: it now stays on the device as a
 * trace (never sent, no longer counted), and only a failed operation can be given up.
 */
export async function abandonQueueItem(id: number, reason: string, by: string): Promise<void> {
  const text = reason.trim();
  if (text.length < MIN_ABANDON_REASON) throw new Error(`Justification trop courte (${MIN_ABANDON_REASON} caractères au moins)`);
  const item = await db.sync_queue.get(id);
  if (!item || (item.status !== 'error' && item.status !== 'failed')) throw new Error('Seule une opération en échec peut être abandonnée');
  await db.sync_queue.update(id, { status: 'abandoned', abandon_reason: text, abandoned_at: nowIso(), abandoned_by: by });
}

/** Sends a failed or refused operation again at the next sending, without waiting. */
export async function retryQueueItem(id: number): Promise<void> {
  await db.sync_queue.update(id, { status: 'pending', tries: 0, sending_since: undefined, last_error: undefined });
}

export async function generateId(): Promise<string> {
  return uuid();
}
