import { db, type ParcelRecord, type TrackingEventRecord } from './db';
import { supabase } from '@/services/supabase';
import { enqueueInsert, enqueueUpdate, enqueueDelete, enqueueSms, isOnline, getPendingCount, dropHeldOperations } from './syncEngine';
import type { Parcel } from '@/types/parcel.types';
import { trustedNow, trustedNowIso } from '@/services/offline/deviceClock';
import { uuidV4 } from '@/utils/uuid';
import { parcelCodeMatches } from '@/utils/parcelCodeDisplay';

function uuid(): string {
  return uuidV4();
}

function nowIso(): string {
  return trustedNowIso();
}

type StoreName = 'parcels' | 'tracking_events';

// Fields that are LOCAL ONLY — updates containing ONLY these should not be sent to remote
const LOCAL_ONLY_FIELDS = new Set([
  'synced', 'updated_at', 'id', 'created_at',
  'origin_station_name', 'destination_station_name',
  'registered_by_name', 'company_name', 'driver_name',
  'bus_registration', 'total_amount',
]);

function hasRemoteMappableFields(entity: StoreName, patch: Record<string, unknown>): boolean {
  const keys = Object.keys(patch).filter(k => !LOCAL_ONLY_FIELDS.has(k));
  return keys.length > 0;
}

// ── Public API: offline-first — always write locally, then sync/queue ──

export async function localInsertParcel(
  record: Omit<ParcelRecord, 'id' | 'created_at' | 'updated_at' | 'synced'> & Partial<ParcelRecord>,
): Promise<ParcelRecord> {
  const id = record.id ?? uuid();
  const ts = nowIso();
  // Not synced until the server has it: kept for later, the screens add it to the server's list
  const full: ParcelRecord = {
    ...record,
    id,
    created_at: record.created_at ?? ts,
    updated_at: ts,
    synced: false,
  } as ParcelRecord;

  // Saved on the device together with its queued operation, then sent at once when online
  const result = await enqueueInsert('parcels', full as unknown as Record<string, unknown>, {
    tables: [db.parcels],
    write: async () => {
      // Held for an online sending that failed: replaced by the operation queued here
      await dropHeldOperations(id);
      await db.parcels.put(full);
    },
  });
  if (!result.queued) await db.parcels.update(id, { synced: true });

  return { ...full, synced: !result.queued };
}

export async function localUpdateParcel(
  id: string,
  patch: Partial<ParcelRecord>,
): Promise<ParcelRecord | null> {
  const existing = await db.parcels.get(id);
  if (!existing) return null;

  const updated: ParcelRecord = {
    ...existing,
    ...patch,
    id,
    updated_at: nowIso(),
    synced: false,
  };

  const patchRecord = patch as unknown as Record<string, unknown>;
  if (hasRemoteMappableFields('parcels', patchRecord)) {
    // Saved on the device together with its queued operation (see localInsertParcel)
    const result = await enqueueUpdate('parcels', id, patchRecord, {
      tables: [db.parcels], write: () => db.parcels.put(updated),
    });
    if (!result.queued) await db.parcels.update(id, { synced: true });
  } else {
    await db.parcels.put({ ...updated, synced: true });
  }

  return updated;
}

// Date and author columns set by each status, as the server functions do (parcel.service)
const STATUS_STAMPS: Record<string, { at: string; by: string }> = {
  mis_en_paquet: { at: 'packaged_at', by: 'packaged_by' },
  expedie: { at: 'shipped_at', by: 'shipped_by' },
  arrive: { at: 'arrived_at', by: 'arrived_by' },
  livre: { at: 'delivered_at', by: 'delivered_by' },
};

/**
 * Status change made on the device: saved at once, sent now when the server answers, otherwise
 * kept in the queue and sent when the network is back. The recipient's "arrived" SMS goes with it.
 * A parcel not kept on this device is first read from the server (only possible online).
 */
export async function localAdvanceParcel(
  id: string,
  newStatus: string,
  userId: string | null,
  additionalData: Record<string, unknown> = {},
): Promise<ParcelRecord | null> {
  const now = nowIso();
  const patch: Record<string, unknown> = { status: newStatus, ...additionalData };
  const stamps = STATUS_STAMPS[newStatus];
  if (stamps) {
    patch[stamps.at] = now;
    if (userId) patch[stamps.by] = userId;
  }

  if (!(await db.parcels.get(id)) && isOnline()) await pullParcel(id);
  const updated = await localUpdateParcel(id, patch as Partial<ParcelRecord>);
  if (updated && newStatus === 'arrive' && updated.recipient_phone) {
    await enqueueSms({ kind: 'arrived', parcel_id: id, recipient_phone: updated.recipient_phone });
  }
  return updated;
}

export interface ReceptionResult {
  success: boolean;
  code: string;
  message: string;
  parcel_id: string | null;
}

/**
 * Reception by QR code without network: same checks as the server function receive_parcel_by_qr,
 * on the parcels kept on the device (those sent to this station are pulled while online).
 */
export async function receiveParcelLocally(
  parcelCode: string,
  stationId: string,
  userId: string | null,
): Promise<ReceptionResult> {
  const parcel = await db.parcels.where('parcel_code').equals(parcelCode).first()
    // Code typed as shown (7 digits, without the post digit: 21/12/2026): the one parcel of this station
    ?? await (async () => {
      const found = (await db.parcels.where('destination_station_id').equals(stationId).toArray())
        .filter(p => p.status !== 'livre' && parcelCodeMatches(p.parcel_code, parcelCode));
      return found.length === 1 ? found[0] : undefined;
    })();
  if (!parcel) {
    return {
      success: false,
      code: 'not_found',
      message: 'Colis introuvable sur ce poste (hors ligne). Réessayez une fois la connexion revenue.',
      parcel_id: null,
    };
  }
  if (parcel.status === 'arrive') {
    return { success: false, code: 'already_arrived', message: 'Ce colis a déjà été réceptionné.', parcel_id: parcel.id };
  }
  if (parcel.status === 'livre') {
    return { success: false, code: 'already_delivered', message: 'Ce colis a déjà été livré au client.', parcel_id: parcel.id };
  }
  if (!['expedie', 'mis_en_paquet', 'enregistre'].includes(parcel.status)) {
    return { success: false, code: 'invalid_status', message: 'Ce colis ne peut pas être réceptionné dans son état actuel.', parcel_id: parcel.id };
  }
  if (parcel.destination_station_id !== stationId) {
    return { success: false, code: 'wrong_station', message: 'Ce colis n\'est pas destiné à votre gare.', parcel_id: parcel.id };
  }
  await localAdvanceParcel(parcel.id, 'arrive', userId);
  return {
    success: true,
    code: 'ok',
    message: 'Colis réceptionné (hors ligne) — envoyé au serveur au retour de la connexion.',
    parcel_id: parcel.id,
  };
}

/** Copies one parcel from the server to the device. */
async function pullParcel(id: string): Promise<void> {
  try {
    const { data } = await supabase
      .from('parcels')
      .select(PARCEL_SELECT)
      .eq('id', id)
      .maybeSingle();
    if (data) await db.parcels.put(mapRemoteParcelToLocal(data as unknown as Record<string, unknown>));
  } catch { /* stays unknown on the device */ }
}

export async function localDeleteParcel(id: string): Promise<void> {
  // Deleted on the device together with the queueing of the deletion
  await enqueueDelete('parcels', id, {
    tables: [db.parcels, db.tracking_events],
    write: async () => {
      await db.tracking_events.where('parcel_id').equals(id).delete();
      await db.parcels.delete(id);
    },
  });
}

export async function localInsertTrackingEvent(
  record: Omit<TrackingEventRecord, 'id' | 'created_at' | 'synced'> & Partial<TrackingEventRecord>,
): Promise<TrackingEventRecord> {
  const id = record.id ?? uuid();
  const ts = nowIso();
  const full: TrackingEventRecord = {
    ...record,
    id,
    created_at: ts,
    synced: false,
  } as TrackingEventRecord;

  // Saved on the device together with its queued operation (see localInsertParcel)
  const result = await enqueueInsert('tracking_events', full as unknown as Record<string, unknown>, {
    tables: [db.tracking_events], write: () => db.tracking_events.put(full),
  });
  if (!result.queued) await db.tracking_events.update(id, { synced: true });
  full.synced = !result.queued;

  return full;
}

export async function getLocalParcel(id: string): Promise<ParcelRecord | undefined> {
  return db.parcels.get(id);
}

export async function getAllLocalParcels(): Promise<ParcelRecord[]> {
  return db.parcels.toArray();
}

export async function getLocalTrackingEvents(parcelId: string): Promise<TrackingEventRecord[]> {
  const events = await db.tracking_events.where('parcel_id').equals(parcelId).toArray();
  return events.sort((a, b) => (a.event_at ?? '').localeCompare(b.event_at ?? ''));
}

export async function pendingCount(): Promise<number> {
  return getPendingCount();
}

// ── Sync from server: pull parcel changes made externally ──

const PARCEL_SELECT = `
  *,
  origin_station:stations!origin_station_id(id, name),
  dest_station:stations!destination_station_id(id, name),
  companies(name)
`;

// Supabase's maximum number of rows per request
const PAGE_SIZE = 1000;
// A long list of ids in one `in` filter makes the request URL too long
const ID_CHUNK = 100;
// Parcels kept up to date on the device: all those still in progress, plus the recent ones
const RECENT_DAYS = 30;

// Everything read again every 30 s was the whole month of a station (1 200 parcels and their events
// at ADJAME-SAN PEDRO), whatever had changed (23/12/2026). As the guichet, only what changed since
// the last reading is now read; everything again at the start, at the reconnection, on « Tout
// synchroniser » and every 10 minutes.
const FULL_READ_EVERY_MS = 10 * 60_000;
// A change saved by the server slightly after a more recent one is read all the same
const CHANGES_OVERLAP_MS = 2 * 60_000;
/** Per station: date of the latest change read (server's clock), and when everything was read. */
const lastReads = new Map<string, { changedAt: number; fullAt: number }>();

/** Ids of the parcels named by an operation still in the queue: the device's copy is more recent. */
async function parcelIdsInQueue(): Promise<Set<string>> {
  const ids = new Set<string>();
  for (const i of await db.sync_queue.toArray()) {
    if (i.status === 'done' || i.status === 'abandoned') continue;
    ids.add(String((i.entity === 'parcels' ? i.payload?.id : i.payload?.parcel_id) ?? ''));
  }
  return ids;
}

/** Server's parcels saved on the device, except those with a change not sent yet. */
async function keepServerParcels(rows: Record<string, unknown>[]): Promise<void> {
  // Operations not yet sent: the device's copy is more recent than the server's
  const pendingIds = new Set(
    (await db.sync_queue.where('entity').equals('parcels').toArray())
      .filter(i => i.status !== 'done' && i.status !== 'abandoned')
      .map(i => String(i.payload?.id ?? '')),
  );
  for (const p of rows) {
    const id = p.id as string;
    if (pendingIds.has(id)) continue;
    const localRecord = mapRemoteParcelToLocal(p);
    const existing = await db.parcels.get(id);
    // Server wins on shared fields, preserve local-only fields
    await db.parcels.put(existing ? { ...existing, ...localRecord, synced: true } : { ...localRecord, synced: true });
  }
}

/** Parcel just registered online: out of the queue, the device keeps the server's copy. */
export async function parcelReachedServer(parcel: Parcel): Promise<void> {
  await db.transaction('rw', [db.parcels, db.sync_queue], async () => {
    await dropHeldOperations(parcel.id);
    await db.parcels.put(mapRemoteParcelToLocal(parcel as unknown as Record<string, unknown>));
  });
}

/**
 * Parcels of the station kept on the device that a full reading did not return: deleted on the
 * server (by the admin or the supervisor), or finished long ago. Each is looked for by its id: the
 * ones still there are updated, the others removed from the device, where they stayed for good.
 * Never one not sent yet, or named by a queued operation; nothing when the server does not answer.
 */
async function removeDeletedParcels(stationId: string, readIds: Set<string>): Promise<void> {
  const queued = await parcelIdsInQueue();
  const missing = (await db.parcels.toArray()).filter(p =>
    (p.origin_station_id === stationId || p.destination_station_id === stationId)
    && p.synced !== false && !readIds.has(p.id) && !queued.has(p.id));
  for (let i = 0; i < missing.length; i += ID_CHUNK) {
    const ids = missing.slice(i, i + ID_CHUNK).map(p => p.id);
    const { data, error } = await supabase.from('parcels').select(PARCEL_SELECT).in('id', ids);
    if (error || !data) return;
    const rows = data as unknown as Record<string, unknown>[];
    await keepServerParcels(rows);
    const still = new Set(rows.map(r => r.id as string));
    const gone = ids.filter(id => !still.has(id));
    if (gone.length === 0) continue;
    await db.transaction('rw', [db.parcels, db.tracking_events, db.photos, db.sync_queue], async () => {
      // Read again: an operation may have been recorded meanwhile
      const nowQueued = await parcelIdsInQueue();
      const toRemove = gone.filter(id => !nowQueued.has(id));
      await db.tracking_events.where('parcel_id').anyOf(toRemove).delete();
      await db.photos.where('parcel_id').anyOf(toRemove).delete();
      await db.parcels.bulkDelete(toRemove);
    });
  }
}

/**
 * Pulls this station's parcels (sent and received) so that the courrier screens work without
 * network: those still in progress whatever their age, and those registered in the last days.
 * options.full false: only those changed since the last reading, when there is one recent enough.
 * Read page by page: a busy station has more than 1 000 parcels.
 */
export async function syncParcelsFromServer(stationId?: string, options: { full?: boolean } = {}): Promise<void> {
  if (!isOnline()) return;
  try {
    const key = stationId ?? '';
    const last = lastReads.get(key);
    // Time since the page opened: does not depend on the device's clock
    const startedAt = performance.now();
    const full = options.full !== false || !last || startedAt - last.fullAt >= FULL_READ_EVERY_MS;

    // (recent OR in progress), or changed since the last reading; AND (sent OR received by the station)
    const since = new Date(Date.now() - RECENT_DAYS * 86_400_000).toISOString().slice(0, 10);
    const wanted = full
      ? [`registered_at.gte.${since}`, 'status.in.(enregistre,mis_en_paquet,expedie,arrive)']
      : [`updated_at.gte."${new Date(last!.changedAt - CHANGES_OVERLAP_MS).toISOString()}"`];
    const filter = stationId
      ? wanted.flatMap(c => [
          `and(${c},origin_station_id.eq.${stationId})`,
          `and(${c},destination_station_id.eq.${stationId})`,
        ]).join(',')
      : wanted.join(',');

    const remoteParcels: Record<string, unknown>[] = [];
    for (let from = 0; ; from += PAGE_SIZE) {
      const { data, error } = await supabase
        .from('parcels')
        .select(PARCEL_SELECT)
        .or(filter)
        .order('registered_at', { ascending: false })
        .order('id', { ascending: true })
        .range(from, from + PAGE_SIZE - 1);
      if (error) throw error;
      remoteParcels.push(...((data ?? []) as unknown as Record<string, unknown>[]));
      if (!data || data.length < PAGE_SIZE) break;
    }

    await keepServerParcels(remoteParcels);

    // Tracking events of the parcels just pulled, by groups of ids
    let eventsRead = true;
    const ids = remoteParcels.map(p => p.id as string);
    for (let i = 0; i < ids.length; i += ID_CHUNK) {
      const { data: remoteEvents, error: evtError } = await supabase
        .from('parcel_tracking_events')
        .select('*, stations(name)')
        .in('parcel_id', ids.slice(i, i + ID_CHUNK))
        .order('event_at', { ascending: true });
      if (evtError || !remoteEvents) { eventsRead = false; continue; }
      for (const evt of remoteEvents as unknown as Record<string, unknown>[]) {
        const evtRecord = mapRemoteEventToLocal(evt);
        const existing = await db.tracking_events.get(evt.id as string);
        await db.tracking_events.put(existing ? { ...existing, ...evtRecord, synced: true } : { ...evtRecord, synced: true });
      }
    }

    // An empty full reading proves nothing (session, access rights): nothing is removed after it
    if (full && stationId && remoteParcels.length > 0) await removeDeletedParcels(stationId, new Set(ids));

    // Noted only once everything was read: a reading cut in the middle is done again
    if (eventsRead) {
      const latest = remoteParcels.reduce((max, p) => Math.max(max, Date.parse(String(p.updated_at ?? '')) || 0), last?.changedAt ?? 0);
      if (latest > 0) lastReads.set(key, { changedAt: Math.min(latest, trustedNow().getTime()), fullAt: full ? startedAt : last!.fullAt });
    }
  } catch (err) {
    console.warn('[courrier-sync] Failed to sync from server:', err);
  }
}

function mapRemoteParcelToLocal(p: Record<string, unknown>): ParcelRecord {
  const originStation = p.origin_station as { id?: string; name?: string } | null;
  const destStation = p.dest_station as { id?: string; name?: string } | null;
  const company = p.companies as { name?: string } | null;
  return {
    id: p.id as string,
    parcel_code: (p.parcel_code as string) ?? '',
    reference: (p.reference as string) ?? '',
    daily_sequence: (p.daily_sequence as number) ?? 0,
    sender_name: (p.sender_name as string) ?? '',
    sender_phone: (p.sender_phone as string) ?? '',
    sender_address: (p.sender_address as string) ?? null,
    recipient_name: (p.recipient_name as string) ?? '',
    recipient_phone: (p.recipient_phone as string) ?? '',
    recipient_city: (p.recipient_city as string) ?? '',
    recipient_address: (p.recipient_address as string) ?? null,
    origin_station_id: (p.origin_station_id as string) ?? '',
    origin_station_name: originStation?.name ?? '',
    destination_station_id: (p.destination_station_id as string) ?? '',
    destination_station_name: destStation?.name ?? '',
    schedule_id: (p.schedule_id as string) ?? null,
    driver_id: (p.driver_id as string) ?? null,
    bus_id: (p.bus_id as string) ?? null,
    declared_value: (p.declared_value as number) ?? 0,
    delivery_fee: (p.delivery_fee as number) ?? 0,
    sms_tracking_fee: (p.sms_tracking_fee as number) ?? 0,
    total_amount: (p.total_amount as number) ?? 0,
    priority: (p.priority as string) ?? 'standard',
    planned_date: (p.planned_date as string) ?? null,
    nature: (p.nature as string) ?? 'autre',
    content_description: (p.content_description as string) ?? '',
    notes: (p.notes as string) ?? null,
    status: (p.status as string) ?? 'enregistre',
    registered_at: (p.registered_at as string) ?? nowIso(),
    registered_by: (p.registered_by as string) ?? null,
    packaged_at: (p.packaged_at as string) ?? null,
    shipped_at: (p.shipped_at as string) ?? null,
    arrived_at: (p.arrived_at as string) ?? null,
    delivered_at: (p.delivered_at as string) ?? null,
    tracking_url: (p.tracking_url as string) ?? '',
    sms_sent_at: (p.sms_sent_at as string) ?? null,
    company_id: (p.company_id as string) ?? null,
    ticket_printed: (p.ticket_printed as boolean) ?? false,
    parcel_photos: Array.isArray(p.parcel_photos) ? (p.parcel_photos as string[]) : [],
    delivery_recipient_name: (p.delivery_recipient_name as string) ?? null,
    delivery_recipient_phone: (p.delivery_recipient_phone as string) ?? null,
    delivery_id_number: (p.delivery_id_number as string) ?? null,
    delivery_id_type: (p.delivery_id_type as string) ?? null,
    created_at: (p.created_at as string) ?? nowIso(),
    updated_at: (p.updated_at as string) ?? nowIso(),
    synced: true,
  };
}

function mapRemoteEventToLocal(e: Record<string, unknown>): TrackingEventRecord {
  const station = e.stations as { name?: string } | null;
  return {
    id: e.id as string,
    parcel_id: e.parcel_id as string,
    event_type: (e.event_type as string) ?? '',
    description: (e.description as string) ?? null,
    location: station?.name ?? null,
    station_id: (e.station_id as string) ?? null,
    performed_by: (e.performed_by as string) ?? null,
    performer_name: (e.performer_name as string) ?? null,
    event_at: (e.event_at as string) ?? nowIso(),
    metadata: (e.metadata as Record<string, unknown>) ?? {},
    created_at: nowIso(),
    synced: true,
  };
}

// ── Convert ParcelRecord to Parcel type for UI consumption ──

export function parcelRecordToParcel(r: ParcelRecord): Parcel {
  return {
    id: r.id,
    parcel_code: r.parcel_code,
    reference: r.reference,
    daily_sequence: r.daily_sequence,
    sender_name: r.sender_name,
    sender_phone: r.sender_phone,
    sender_address: r.sender_address,
    recipient_name: r.recipient_name,
    recipient_phone: r.recipient_phone,
    recipient_city: r.recipient_city,
    recipient_address: r.recipient_address,
    origin_station_id: r.origin_station_id,
    origin_station_name: r.origin_station_name,
    destination_station_id: r.destination_station_id,
    destination_station_name: r.destination_station_name,
    schedule_id: r.schedule_id,
    driver_id: r.driver_id,
    driver_name: null,
    bus_id: r.bus_id,
    bus_registration: null,
    declared_value: r.declared_value,
    delivery_fee: r.delivery_fee,
    sms_tracking_fee: r.sms_tracking_fee,
    total_amount: r.total_amount,
    priority: r.priority as Parcel['priority'],
    planned_date: r.planned_date,
    nature: r.nature as Parcel['nature'],
    content_description: r.content_description,
    parcel_photos: r.parcel_photos ?? [],
    notes: r.notes,
    status: r.status as Parcel['status'],
    registered_at: r.registered_at,
    // Without it, a parcel registered offline was missing from its own agent's list (23/12/2026)
    registered_by: r.registered_by,
    registered_by_name: '',
    packaged_at: r.packaged_at,
    shipped_at: r.shipped_at,
    arrived_at: r.arrived_at,
    delivered_at: r.delivered_at,
    tracking_url: r.tracking_url,
    sms_sent_at: r.sms_sent_at,
    company_id: r.company_id,
    company_name: null,
    ticket_printed: r.ticket_printed,
  };
}
