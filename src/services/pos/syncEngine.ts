import type { Table } from 'dexie';
import { db, type SyncQueueItem } from './db';
import { MIN_ABANDON_REASON, NOT_SENT_STATUSES, RefusedByServer, byQueueOrder, isPermanentError, isWaitingToSend, nextRetryAt, retryDelayMs } from '@/services/offline/queueRules';
import { supabase } from '@/services/supabase';
import { clockOffsetMs, trustedNow, trustedNowIso } from '@/services/offline/deviceClock';
import { changesAssignment, judgeQueuedAssignment, onlyWhatChanged, withoutAssignment, type Assignment } from './departAssignment';
import { storedPhoneOrEmpty } from '@/utils/phoneCI';
import { uuidV4 } from '@/utils/uuid';
import { reseatOnServer, addReseatNotice, queuedLocalMoves } from './reseat';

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

// convoi_trajets / convois / ramassages / ramassage_collectes: the convoy and ramassage screens
// write their rows as they are (no local table). An insert carries { id, rows }: all the rows go
// in one request, all or nothing.
export type StoreName =
  | 'departs' | 'tickets' | 'bagages' | 'depenses'
  | 'convoi_trajets' | 'convois' | 'ramassages' | 'ramassage_collectes';

const TABLE_MAP: Record<StoreName, string> = {
  departs: 'schedules',
  tickets: 'reservations',
  bagages: 'baggage_tickets',
  depenses: 'counter_charges',
  convoi_trajets: 'schedules',
  convois: 'convoys',
  ramassages: 'ramassage_notifications',
  ramassage_collectes: 'ramassage_collections',
};

const RAW_ROW_STORES = new Set<StoreName>(['convoi_trajets', 'convois', 'ramassages', 'ramassage_collectes']);

/**
 * Rows the guichet may not read back once written: a ramassage ligne is announced to the
 * DESTINATION station, and only that station may read it (access rules). An upsert (insert or
 * update) needs to read the row: the server refused it (« row-level security policy »), so the
 * notification of a ramassage ligne never reached the destination station. These rows are
 * inserted, one by one; a row already received (resend after a cut) counts as sent.
 */
const INSERT_ONLY_STORES = new Set<StoreName>(['ramassages']);

function isAlreadyReceived(error: { code?: string; message?: string } | null): boolean {
  return !!error && error.code === '23505' && /_pkey/.test(error.message ?? '');
}

// Column naming the guichetier who made the row, filled with the account the row is sent with
const RAW_AUTHOR_COLUMN: Partial<Record<StoreName, string>> = {
  convois: 'created_by',
  ramassages: 'created_by',
  ramassage_collectes: 'collected_by',
};

function nowIso(): string {
  return new Date().toISOString();
}

function uuid(): string {
  return uuidV4();
}

// Account the operation is sent with, read from the session kept on the device. getUser() asked
// the server on every sale: one more round trip, during which the Supabase client holds its
// session lock and every other request of the guichet waits (beyond the response time limit).
async function getCurrentUserId(): Promise<string | null> {
  return (await serverSessionUserId()) ?? null;
}

// ── Field mapping (same logic as offlineStore, kept in sync) ──

function computeArrivalDatetime(departureIso: string): string {
  const dep = new Date(departureIso);
  if (isNaN(dep.getTime())) return new Date(Date.now() + 8 * 3600_000).toISOString();
  dep.setHours(dep.getHours() + 8);
  return dep.toISOString();
}

// Seat allocations of a bus shared with other stations (« Charger dans une autre gare »). They
// stayed on the device of the main station: the other station never saw the departure. Sent to
// the server (schedules.seat_allocations), where the other station's guichet reads them.
function serverSeatAllocations(value: unknown): Record<string, unknown>[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  return (value as Record<string, unknown>[])
    .filter(a => a && a.station_id)
    .map(a => ({
      station_id: a.station_id,
      station_name: a.station_name ?? '',
      seat_from: Number(a.seat_from),
      seat_to: Number(a.seat_to),
    }));
}

/** Departure columns a server may not have yet (migrations 20261111200000, 20261117150000 not
 *  run): the departure is then sent without them */
const OPTIONAL_DEPART_COLUMNS = ['seat_allocations', 'is_no_ac'];
function missingDepartColumn(error: { code?: string; message?: string } | null): string | undefined {
  if (!error) return undefined;
  const msg = String(error.message ?? '');
  if (!(error.code === 'PGRST204' || /column/i.test(msg))) return undefined;
  return OPTIONAL_DEPART_COLUMNS.find(c => new RegExp(`\\b${c}\\b`).test(msg));
}

function mapDepartInsert(payload: Record<string, unknown>): Record<string, unknown> {
  const p = payload;
  const status = p.cancelled ? 'annule' : p.cloture ? 'termine' : (p.status as string === 'confirmed' ? 'en_cours' : 'planifie');
  const depIso = p.departure_datetime as string;
  return {
    id: p.id,
    route_id: p.route_id || null,
    bus_id: p.bus_id ?? null,
    driver_id: p.driver_id ?? null,
    departure_station_id: p.station_id ?? null,
    arrival_station_id: p.arrival_station_id ?? null,
    departure_datetime: depIso,
    arrival_datetime: computeArrivalDatetime(depIso),
    status,
    // Number of seats: seats_capacity; a departure queued by an earlier version has only
    // seats_total, which then held the bus capacity
    seats_total: p.seats_capacity ?? p.seats_total ?? 0,
    // seats_reserved / seats_available: counted by the server from the reservations (see below)
    route_name: p.route_name ?? null,
    source: 'guichet',
    counter_id: p.counter_id ?? null,
    departure_number: p.departure_number ?? null,
    route_number: p.route_number ?? null,
    created_at: p.created_at ?? trustedNowIso(),
    updated_at: p.updated_at ?? trustedNowIso(),
    is_ramassage: p.is_ramassage ?? false,
    is_anticipated: false,
    // « Non climatisé » ticked by the guichetier (climatisé, tarif standard, by default)
    is_no_ac: p.is_no_ac === true,
    ...(serverSeatAllocations(p.seat_allocations) ? { seat_allocations: serverSeatAllocations(p.seat_allocations) } : {}),
  };
}

function mapDepartUpdate(payload: Record<string, unknown>): Record<string, unknown> | null {
  const p = payload;
  const result: Record<string, unknown> = {};
  // The seats sold and left are counted by the server from the reservations (and mobile
  // bookings) of the departure. The device sent its own count, which knows only its own sales:
  // a late or replayed send could put back an outdated number. It no longer sends them.
  // Number of seats (seats_total is the last seat number on the device); see mapDepartInsert
  if (p.seats_capacity !== undefined) result.seats_total = p.seats_capacity;
  else if (p.seats_total !== undefined) result.seats_total = p.seats_total;
  if (p.cancelled === true) result.status = 'annule';
  if (p.cloture === true) result.status = 'termine';
  if (p.confirmed === true) result.status = 'en_cours';
  if (p.status !== undefined && !result.status) result.status = p.status;
  if (p.route_id !== undefined) result.route_id = p.route_id;
  if (p.route_name !== undefined) result.route_name = p.route_name;
  if (p.route_number !== undefined) result.route_number = p.route_number;
  if (p.bus_id !== undefined) result.bus_id = p.bus_id;
  if (p.driver_id !== undefined) result.driver_id = p.driver_id;
  if (p.station_id !== undefined) result.departure_station_id = p.station_id;
  if (p.arrival_station_id !== undefined) result.arrival_station_id = p.arrival_station_id;
  if (p.is_ramassage !== undefined) result.is_ramassage = p.is_ramassage;
  if (p.is_no_ac !== undefined) result.is_no_ac = p.is_no_ac === true;
  if (p.seat_allocations !== undefined) result.seat_allocations = serverSeatAllocations(p.seat_allocations);
  if (p.departure_datetime !== undefined) {
    result.departure_datetime = p.departure_datetime;
    result.arrival_datetime = computeArrivalDatetime(p.departure_datetime as string);
  }
  result.updated_at = trustedNowIso();
  if (Object.keys(result).length <= 1) return null;
  return result;
}

function mapTicketInsert(payload: Record<string, unknown>): Record<string, unknown> {
  const p = payload;
  const seats = Array.isArray(p.seat_numbers) && (p.seat_numbers as unknown[]).length > 0
    ? p.seat_numbers
    : p.seat_number != null ? [String(p.seat_number)] : [];
  const result: Record<string, unknown> = {
    id: p.id,
    schedule_id: p.depart_id,
    passenger_name: (p.passenger_name as string) || 'Passager',
    passenger_phone: p.passenger_phone ?? null,
    seat_numbers: seats,
    total_seats: (seats as unknown[]).length || 1,
    total_price: p.price ?? 0,
    status: p.status === 'cancelled' ? 'annulee' : 'confirmee',
    payment_status: p.status === 'cancelled' ? 'remboursee' : 'payee',
    booking_reference: p.ticket_number ?? null,
    created_at: p.created_at ?? trustedNowIso(),
    updated_at: p.updated_at ?? trustedNowIso(),
  };
  if (p.destination) result.destination_city_name = p.destination;
  return result;
}

function mapTicketUpdate(payload: Record<string, unknown>): Record<string, unknown> | null {
  const p = payload;
  const result: Record<string, unknown> = {};
  if (p.status !== undefined) {
    result.status = p.status === 'cancelled' ? 'annulee' : 'confirmee';
    result.payment_status = p.status === 'cancelled' ? 'remboursee' : 'payee';
  }
  if (p.passenger_name !== undefined) result.passenger_name = p.passenger_name;
  if (p.passenger_phone !== undefined) result.passenger_phone = p.passenger_phone;
  if (p.price !== undefined) result.total_price = p.price;
  if (p.depart_id !== undefined) result.schedule_id = p.depart_id;
  if (p.destination !== undefined) result.destination_city_name = p.destination;
  if (p.seat_number !== undefined) {
    result.seat_numbers = [String(p.seat_number)];
    result.total_seats = 1;
  }
  result.updated_at = trustedNowIso();
  if (Object.keys(result).length <= 1) return null;
  return result;
}

function mapBagageInsert(payload: Record<string, unknown>): Record<string, unknown> {
  const p = payload;
  return {
    id: p.id,
    baggage_number: p.bagage_number ?? `BAG-${Date.now()}`,
    schedule_id: p.depart_id ?? null,
    reservation_id: p.ticket_id ?? null,
    destination: p.destination ?? '',
    price: p.price ?? 0,
    seat_number: p.with_ticket && p.linked_seat_number != null && String(p.linked_seat_number) !== '' ? String(p.linked_seat_number) : null,
    bus_registration: p.car_plate ?? null,
    description: p.description ?? null,
    owner_name: p.owner_name ?? '',
    // Côte d'Ivoire rule (audit M10): 225 + 10 digits, or empty for a number saved by an earlier
    // version that is not valid (the database would refuse it)
    owner_phone: storedPhoneOrEmpty(p.owner_phone),
    has_ticket: p.with_ticket ?? false,
    station_id: p.station_id ?? null,
    counter_id: p.counter_id ?? null,
    declared_value: p.declared_value ?? 0,
    payment_status: p.payment_status ?? 'paye',
    created_at: p.created_at ?? trustedNowIso(),
  };
}

function mapBagageUpdate(payload: Record<string, unknown>): Record<string, unknown> | null {
  const p = payload;
  const result: Record<string, unknown> = {};
  if (p.payment_status !== undefined) result.payment_status = p.payment_status;
  if (p.paid_at !== undefined) result.paid_at = p.paid_at;
  if (p.paid_by !== undefined) result.paid_by = p.paid_by;
  if (p.destination !== undefined) result.destination = p.destination;
  if (p.price !== undefined) result.price = p.price;
  if (p.description !== undefined) result.description = p.description;
  if (p.owner_name !== undefined) result.owner_name = p.owner_name;
  if (p.owner_phone !== undefined) result.owner_phone = storedPhoneOrEmpty(p.owner_phone);
  if (Object.keys(result).length === 0) return null;
  return result;
}

const EXPENSE_TYPE_MAP: Record<string, string> = {
  'carburant compl.': 'carburant_complement',
  'carburant': 'carburant_complement',
  'péage': 'peage',
  'péages': 'peage',
  'peage': 'peage',
  'peages': 'peage',
  'paeges': 'peage',
  'frais de route': 'ration',
  'frais route': 'ration',
  'ration': 'ration',
  'rations': 'ration',
  'ratios': 'ration',
  'ratio': 'ration',
  'autre': 'autres',
  'autres': 'autres',
};

export function normalizeExpenseType(raw: string | undefined): string {
  if (!raw) return 'autres';
  const key = raw.trim().toLowerCase();
  return EXPENSE_TYPE_MAP[key] ?? 'autres';
}

/**
 * Expense types of a departure: one expense of each type per departure, never added up (audit M3).
 * The guichetier modifies the recorded expense; a second one of the same type is refused.
 */
export const UNIQUE_CHARGE_TYPES = new Set(['ration', 'carburant_complement', 'peage', 'autres']);

/** Server without the function of the 04/11/2026 migration (not applied yet). */
function isMissingFunction(error: { code?: string; message?: string } | null): boolean {
  return !!error && (error.code === 'PGRST202' || error.code === '42883');
}

/**
 * Sends the device's expense as it is now (creation or modification): the server keeps one
 * expense per departure and type, whose amount is REPLACED by this one, not added to it. Sending
 * it again (cut, retry, insert then update in the queue) gives the same result.
 */
async function sendDepense(payload: Record<string, unknown>): Promise<void> {
  const id = String(payload.id ?? '');
  const current = ((id ? await db.depenses.get(id) : undefined) as Record<string, unknown> | undefined) ?? payload;
  if (current.description === '__deleted__') return;
  const scheduleId = (current.depart_id as string) || null;
  if (!scheduleId) return; // not attached to a departure: nothing the server can record
  const chargeType = normalizeExpenseType((current.type as string) ?? (current.label as string));
  const description = (current.description as string) || (current.label as string) || '';
  const amount = Number(current.amount ?? 0);
  const chargeDate = (current.expense_date as string) || trustedNowIso().slice(0, 10);

  const { error } = await supabase.rpc('save_counter_charge', {
    p_id: id || null,
    p_schedule_id: scheduleId,
    p_charge_type: chargeType,
    p_amount: amount,
    p_description: description,
    p_charge_date: chargeDate,
    p_counter_id: (current.counter_id as string) || null,
    p_station_id: (current.station_id as string) || null,
    p_bus_id: (current.bus_id as string) || null,
    p_created_at: (current.created_at as string) || null,
  });
  if (!error) return;
  if (!isMissingFunction(error)) throw error;

  // Until the migration is applied: same rule with the table itself (a validated expense cannot
  // be modified this way: the server refuses it, the change stays in the queue with the error)
  const { data: existing, error: findError } = await supabase
    .from('counter_charges')
    .select('id')
    .eq('schedule_id', scheduleId)
    .eq('charge_type', chargeType)
    .order('created_at', { ascending: true })
    .limit(1);
  if (findError) throw findError;
  const target = (existing ?? [])[0] as { id: string } | undefined;
  if (target) {
    const { data, error: updateError } = await supabase
      .from('counter_charges')
      .update({ amount, description, charge_date: chargeDate, updated_at: trustedNowIso() })
      .eq('id', target.id)
      .select('id');
    if (updateError) throw updateError;
    if ((data ?? []).length === 0) throw new RefusedByServer('Modification refusée par le serveur (dépense déjà validée) : appliquez la migration du 04/11/2026');
    return;
  }
  const userId = await getCurrentUserId();
  const { error: insertError } = await supabase.from('counter_charges').upsert({
    id: id || undefined,
    schedule_id: scheduleId,
    counter_id: current.counter_id ?? null,
    station_id: current.station_id ?? null,
    bus_id: current.bus_id ?? null,
    charge_type: chargeType,
    description,
    amount,
    charge_date: chargeDate,
    status: 'en_attente',
    created_at: current.created_at ?? trustedNowIso(),
    ...(userId ? { created_by: userId } : {}),
  });
  if (insertError) throw insertError;
}

// ── Change requests executed by the admin ──
// The change request keeps the guichet device's copy of the operation, with its own field names
// (price, depart_id, ticket_number…). The admin's screen sent that whole copy as the new values:
// the server only applied the fields named like its columns, so most changes were lost, and the
// fields left as they were overwrote the server's copy with the device's old values.

/** Server columns for a change of the device's copy, or null when none of it can be applied. */
export function localChangeToServer(store: StoreName, patch: Record<string, unknown>): Record<string, unknown> | null {
  let result: Record<string, unknown> | null = null;
  if (store === 'departs') result = mapDepartUpdate(patch);
  else if (store === 'tickets') result = mapTicketUpdate(patch);
  else if (store === 'bagages') result = mapBagageUpdate(patch);
  else if (store === 'depenses') {
    result = {};
    if (patch.amount !== undefined) result.amount = patch.amount;
    if (patch.description !== undefined || patch.label !== undefined) result.description = patch.description ?? patch.label;
    if (patch.type !== undefined) result.charge_type = normalizeExpenseType(String(patch.type));
    if (patch.expense_date !== undefined) result.charge_date = patch.expense_date;
  }
  if (!result) return null;
  // Set by the server itself
  const { updated_at: _set, ...columns } = result;
  void _set;
  return Object.keys(columns).length > 0 ? columns : null;
}

// ── Who sends what ──
// Each operation is sent with the account of the guichetier who made it. On a shared device the
// server session may still be the previous guichetier's (logged out offline, or the next one
// logged in offline): sending with it recorded the sale under the other guichetier's name, and
// an expense was refused (it must come from the counter's own guichetier). Such an operation now
// waits until its author logs in online on the device.

/** Guichetier logged in on the device (POS session): author of the operations recorded now. */
async function currentSellerId(): Promise<string | undefined> {
  try {
    return (await db.session.toArray())[0]?.user_id || undefined;
  } catch {
    return undefined;
  }
}

/** Account of the server session the requests are sent with (read on the device, no request). */
async function serverSessionUserId(): Promise<string | undefined> {
  try {
    return (await supabase.auth.getSession()).data.session?.user.id;
  } catch {
    return undefined;
  }
}

/**
 * The server session's account is of the device's station (another guichetier of the same station):
 * the server accepts everything of the station from it. An account of another station (logged in
 * earlier in this browser) would have the station's departures refused, then their tickets.
 */
const accountStationCache = new Map<string, string | null>();
async function serverAccountOfDeviceStation(serverUserId: string): Promise<boolean> {
  try {
    const deviceStation = (await db.session.toArray())[0]?.station_id;
    if (!deviceStation) return false;
    if (!accountStationCache.has(serverUserId)) {
      const { data, error } = await supabase.from('users').select('station_id').eq('id', serverUserId).maybeSingle();
      if (error) return false;
      let station = (data as { station_id?: string | null } | null)?.station_id ?? null;
      if (station !== deviceStation) {
        // The station of its counter counts too (an account moved to another counter)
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

/** The server session belongs to another account than the guichetier logged in on the device. */
export async function isServerSessionOfAnotherUser(): Promise<boolean> {
  const [sellerId, serverUserId] = await Promise.all([currentSellerId(), serverSessionUserId()]);
  return Boolean(sellerId && serverUserId && sellerId !== serverUserId);
}

/** Operations recorded before this version have no author: they are sent as before. */
function sentBy(item: Pick<SyncQueueItem, 'user_id'>, serverUserId: string | undefined): boolean {
  return !item.user_id || item.user_id === serverUserId;
}

// ── Queue operations ──

/** Change of the device's copy, saved in the same transaction as the operation that sends it. */
export interface LocalWrite {
  table: Table<any, any>;
  write: () => Promise<unknown>;
}

/**
 * Saves the operation in the queue, together with the change of the device's copy when given:
 * both are saved, or neither (a record saved on the device always has its operation).
 */
async function saveInQueue(item: SyncQueueItem, local?: LocalWrite): Promise<number> {
  if (!local) return db.sync_queue.add(item);
  return db.transaction('rw', local.table, db.sync_queue, async () => {
    await local.write();
    return db.sync_queue.add(item);
  });
}

// An operation sent at once (online) was put in the queue only after a failed send. If the page
// closed during the send (up to 15 s: tab closed, reload after an update, power cut), the sale
// stayed on the device, in no queue, and never reached the server. The operation is now in the
// queue before it is sent, marked 'syncing': an interrupted send is sent again by the queue.

/**
 * Sends an operation now when online and the server session is its author's; otherwise (offline,
 * network failure, another guichetier's server session) keeps it in the queue for later.
 */
async function sendOrQueue(
  store: StoreName,
  op: SyncQueueItem['op'],
  payload: Record<string, unknown>,
  send: () => Promise<void>,
  meta?: Record<string, unknown>,
  local?: LocalWrite,
): Promise<{ queued: boolean; error?: string }> {
  const userId = await currentSellerId();
  const sendNow = isOnline() && sentBy({ user_id: userId }, await serverSessionUserId());
  const queueId = await saveInQueue({
    entity: store,
    op,
    payload,
    created_at: nowIso(),
    tries: sendNow ? 1 : 0,
    status: sendNow ? 'syncing' : 'pending',
    ...(sendNow ? { sending_since: nowIso() } : {}),
    ...(userId ? { user_id: userId } : {}),
    ...(meta ? { meta } : {}),
  }, local);
  if (!sendNow) return { queued: true };

  try {
    await send();
  } catch (err: any) {
    // Network failed mid-operation — sent again by the queue; refused by the server — kept, to deal with
    const refused = isPermanentError(err);
    await db.sync_queue.update(queueId, refused
      ? { ...failureState(err), sending_since: undefined }
      : { status: 'pending', tries: 0, sending_since: undefined, last_error: err?.message })
      .catch(() => { /* stays 'syncing': sent again once the send is considered interrupted */ });
    return { queued: true, error: err?.message };
  }
  try {
    await db.sync_queue.delete(queueId);
    if (op !== 'delete') await markSyncedIfNothingLeft(store, String(payload.id ?? ''));
  } catch {
    // Left in the queue: sent once more later, without effect (same id)
  }
  return { queued: false };
}

/**
 * Insert: sent now if possible, otherwise queued. `meta`: kept with a queued operation only, never
 * sent (e.g. what the convoy list shows until the convoy reaches the server). `local`: the saving
 * of the record on the device, done together with the queueing.
 */
export async function enqueueInsert(
  store: StoreName,
  record: Record<string, unknown>,
  meta?: Record<string, unknown>,
  local?: LocalWrite,
): Promise<{ queued: boolean; error?: string }> {
  return sendOrQueue(store, 'insert', record, () => executeInsert(store, record), meta, local);
}

/** Update: sent now if possible, otherwise queued. */
export async function enqueueUpdate(
  store: StoreName,
  id: string,
  patch: Record<string, unknown>,
  local?: LocalWrite,
  /** `before`: bus and driver the departure had on this device before the change */
  meta?: { before?: Assignment },
): Promise<{ queued: boolean; error?: string }> {
  return sendOrQueue(store, 'update', { id, ...patch }, () => executeUpdate(store, id, onlyWhatChanged(patch, meta?.before)), meta, local);
}

/** Delete: sent now if possible, otherwise queued. */
export async function enqueueDelete(
  store: StoreName,
  id: string,
  local?: LocalWrite,
): Promise<{ queued: boolean; error?: string }> {
  return sendOrQueue(store, 'delete', { id }, () => executeDelete(store, id), undefined, local);
}

// ── Execute individual operations against Supabase ──

async function executeInsert(
  store: StoreName,
  record: Record<string, unknown>,
  /** Account of the server session, already read by the sending (undefined: read here) */
  knownUserId?: string | null,
): Promise<void> {
  const table = TABLE_MAP[store];
  let payload: Record<string, unknown>;

  if (store === 'departs') {
    payload = mapDepartInsert(record);
    const userId = knownUserId !== undefined ? knownUserId : await getCurrentUserId();
    if (userId) payload.created_by = userId;
  } else if (store === 'tickets') {
    payload = mapTicketInsert(record);
    const userId = knownUserId !== undefined ? knownUserId : await getCurrentUserId();
    if (userId) payload.booked_by = userId;
  } else if (store === 'bagages') {
    payload = mapBagageInsert(record);
    const userId = knownUserId !== undefined ? knownUserId : await getCurrentUserId();
    if (userId) payload.sold_by = userId;
  } else if (store === 'depenses') {
    await sendDepense(record);
    return;
  } else if (RAW_ROW_STORES.has(store)) {
    // Rows written as they are, all in one request; ids made on the device, so a retry is a no-op
    const rows = (record.rows as Record<string, unknown>[] | undefined) ?? [];
    const authorColumn = RAW_AUTHOR_COLUMN[store];
    const userId = authorColumn ? (knownUserId !== undefined ? knownUserId : await getCurrentUserId()) : null;
    const toSend = rows.map(r => (authorColumn && userId ? { ...r, [authorColumn]: userId } : r));
    if (INSERT_ONLY_STORES.has(store)) {
      for (const row of toSend) {
        const { error } = await supabase.from(table).insert(row);
        if (error && !isAlreadyReceived(error)) throw error;
      }
      return;
    }
    const { error } = await supabase.from(table).upsert(toSend);
    if (error) throw error;
    return;
  } else {
    return;
  }

  // A creation is inserted, never rewritten: the upsert (insert or update) sent again a ticket
  // already on the server (resend after a cut, records recovered at start) as an update, which
  // the access rules refuse to a guichetier (« row-level security policy (USING expression) »):
  // hundreds of tickets already on the server showed as refused. A row already there (same id)
  // counts as sent, and the server's copy is left as it is.
  let { error } = await supabase.from(table).insert(payload);
  // Server not updated yet: the departure is sent without the columns it does not have
  for (let col = store === 'departs' ? missingDepartColumn(error) : undefined; col && col in payload; col = missingDepartColumn(error)) {
    delete payload[col];
    ({ error } = await supabase.from(table).insert(payload));
  }
  if (error && !isAlreadyReceived(error) && store === 'departs' && error.code === '42501') {
    // Refused by the access rules: a guichetier creates departures of his own station only. The
    // server does not say which station was sent: the refusal now does (26-27/11/2026)
    throw new RefusedByServer(await departRefusalReason(record));
  }
  if (error && !isAlreadyReceived(error)) {
    // Baggage number taken: another guichet made the same number (each guichet counted its own
    // baggage of the day, so its first baggage had the number of every other guichet's first).
    // The second number was taken after the highest number the guichetier could read on the
    // server, his own baggage only: it was taken too, and the baggage stayed on the device,
    // refused again and again (01/12/2026: 11 guichets, hundreds of refusals). A number that
    // cannot exist now, tried up to three times.
    if (store === 'bagages' && isBaggageNumberTaken(error)) {
      let lastError: typeof error = error;
      for (let attempt = 0; attempt < 3; attempt++) {
        const newNumber = uniqueBagageNumber();
        payload.baggage_number = newNumber;
        const { error: retryError } = await supabase.from(table).insert(payload);
        if (!retryError || isAlreadyReceived(retryError)) {
          // Already on the server (sent before under another number): its number is kept
          let kept = newNumber;
          if (retryError) {
            const { data } = await supabase.from(table).select('baggage_number').eq('id', payload.id as string).maybeSingle();
            kept = (data?.baggage_number as string | undefined) ?? newNumber;
          }
          const localId = record.id as string;
          const existing = await (db.bagages as any).get(localId);
          if (existing) await (db.bagages as any).put({ ...existing, bagage_number: kept, synced: true });
          return;
        }
        if (!isBaggageNumberTaken(retryError)) throw retryError;
        lastError = retryError;
      }
      throw lastError;
    }
    // Ticket number taken (14/12/2026): the number is drawn at random on the device (8 characters)
    // and another ticket of the network already had it. The server refused the sale for good, so
    // a ticket sold, paid and printed at the guichet never reached the platform (Bouaké, 10 and
    // 11/12: the bordereau and the platform differed by one ticket each day). Now:
    // - the same sale already on the server under that number (same departure, same seat):
    //   nothing to send, the server keeps its copy;
    // - another ticket: this one gets a number that cannot exist and is sent again.
    if (store === 'tickets' && isTicketNumberTaken(error)) {
      const taken = String(payload.booking_reference ?? '');
      const { data: other } = await supabase.from(table).select('id, schedule_id, seat_numbers').eq('booking_reference', taken).maybeSingle();
      const seats = (v: unknown) => (Array.isArray(v) ? v.map(String).sort().join(',') : '');
      if (other && other.schedule_id === payload.schedule_id && seats(other.seat_numbers) === seats(payload.seat_numbers)) return;
      let lastError: typeof error = error;
      for (let attempt = 0; attempt < 3; attempt++) {
        const newNumber = uniqueTicketNumber();
        payload.booking_reference = newNumber;
        const { error: retryError } = await supabase.from(table).insert(payload);
        if (!retryError || isAlreadyReceived(retryError)) {
          const localId = record.id as string;
          const existing = await db.tickets.get(localId);
          if (existing) await db.tickets.put({ ...existing, ticket_number: retryError ? existing.ticket_number : newNumber, synced: true });
          return;
        }
        if (!isTicketNumberTaken(retryError)) throw retryError;
        lastError = retryError;
      }
      throw lastError;
    }
    throw error;
  }
}

/** The server refused the ticket because its number exists (not because the ticket itself does) */
function isTicketNumberTaken(error: { code?: string; message?: string } | null): boolean {
  return !!error && error.code === '23505' && /booking_reference/.test(error.message ?? '');
}

/** A ticket number no other ticket can have: the year and 12 random characters */
function uniqueTicketNumber(): string {
  return `${trustedNow().getFullYear()}-${uuidV4().replace(/-/g, '').slice(0, 12).toUpperCase()}`;
}

/** Why the server refused a departure: its station, and the guichetier's now. */
async function departRefusalReason(record: Record<string, unknown>): Promise<string> {
  const departStation = String(record.station_name ?? '') || String(record.station_id ?? '') || 'aucune';
  const session = (await db.session.toArray().catch(() => []))[0];
  const mine = session?.station_name || session?.station_id || '';
  const sameStation = !!record.station_id && session?.station_id === record.station_id;
  return sameStation
    ? `Départ refusé par le serveur (règle d'accès) : gare « ${departStation} », celle de ce poste. Le compte connecté au serveur n'a pas cette gare : déconnectez-vous puis reconnectez-vous avec Internet`
    : `Départ refusé par le serveur (règle d'accès) : il est enregistré pour la gare « ${departStation} »${mine ? `, alors que ce guichet est à la gare « ${mine} »` : ''}. Le compte n'a pas le droit de créer un départ pour cette gare`;
}

/** The server refused the baggage because its number exists (not because the baggage itself does) */
function isBaggageNumberTaken(error: { code?: string; message?: string } | null): boolean {
  return !!error && error.code === '23505' && /baggage_number/.test(error.message ?? '');
}

/** Day, then the time to the millisecond and a random part: no other guichet can have it */
function uniqueBagageNumber(): string {
  const now = trustedNow();
  const day = `${String(now.getDate()).padStart(2, '0')}${String(now.getMonth() + 1).padStart(2, '0')}${now.getFullYear()}`;
  const rand = Math.floor(Math.random() * 46656).toString(36).toUpperCase().padStart(3, '0');
  return `${day}-${Date.now().toString(36).toUpperCase()}${rand}`;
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
  let remotePayload: Record<string, unknown> | null = null;

  if (store === 'depenses') {
    // The expense is sent whole as it is now on the device (amount replaced on the server)
    await sendDepense({ id, ...patch });
    return;
  }
  if (store === 'departs') {
    remotePayload = mapDepartUpdate({ id, ...patch });
  } else if (store === 'tickets') {
    // A ticket moved to another departure or seat goes through the server's function: a direct
    // change is allowed only on the tickets this account sold, so moving the tickets of another
    // counter or of the partner station was refused (« droits insuffisants », DALOA, 20/11/2026)
    if (patch.depart_id !== undefined || patch.seat_number !== undefined) {
      const local = await (db.tickets as any).get(id);
      const scheduleId = String(patch.depart_id ?? local?.depart_id ?? '');
      const seat = patch.seat_number !== undefined ? Number(patch.seat_number) : null;
      const { data: given, error: moveError } = await supabase.rpc('pos_move_ticket', {
        p_reservation_id: id, p_schedule_id: scheduleId, p_seat: seat,
      });
      const missingFn = !!moveError && (moveError.code === 'PGRST202' || /pos_move_ticket/i.test(String(moveError.message ?? '')) && /function|schema cache/i.test(String(moveError.message ?? '')));
      if (moveError && !missingFn) {
        throw new RefusedByServer(`Déplacement du ticket refusé par le serveur : ${moveError.message}`);
      }
      if (!moveError) {
        // The server may give another free seat: the device follows
        if (local && typeof given === 'number' && given !== local.seat_number) {
          await (db.tickets as any).put({ ...local, seat_number: given, seat_numbers: [String(given)] });
        }
        // A passenger moved offline after a change of bus, whose seat was taken meanwhile: the
        // ticket printed with the first seat must be reprinted (01/01/2027)
        if (patch.reseat_note === true && seat !== null && typeof given === 'number' && given !== seat) {
          addReseatNotice({ depart_id: scheduleId, unplaced: [], moved: [{ reservation_id: id, ticket: local?.ticket_number ?? null, passenger: local?.passenger_name ?? null, from: seat, to: given }] });
        }
        const { depart_id: _d, seat_number: _s, seat_numbers: _n, ...rest } = patch;
        void _d; void _s; void _n;
        remotePayload = mapTicketUpdate({ id, ...rest });
        if (!remotePayload) return;
      } else {
        remotePayload = mapTicketUpdate({ id, ...patch });
      }
    } else {
      remotePayload = mapTicketUpdate({ id, ...patch });
    }
  } else if (store === 'bagages') {
    remotePayload = mapBagageUpdate({ id, ...patch });
  } else if (RAW_ROW_STORES.has(store)) {
    remotePayload = Object.keys(patch).length > 0 ? patch : null;
  }

  if (!remotePayload) return;
  let { data, error } = await supabase.from(table).update(remotePayload).eq('id', id).select('id');
  for (let col = store === 'departs' ? missingDepartColumn(error) : undefined; col && col in remotePayload; col = missingDepartColumn(error)) {
    delete remotePayload[col];
    if (Object.keys(remotePayload).length <= 1) return;
    ({ data, error } = await supabase.from(table).update(remotePayload).eq('id', id).select('id'));
  }
  if (error && !error.message.includes('0 rows')) throw error;
  if (!error && (data ?? []).length === 0) await checkNothingChanged(store, table, id);

  // Change of bus made offline (01/01/2027): once the server has the new bus, it puts the tickets
  // of the seats that bus does not have on its free seats, those of the other counters included.
  // This device's own passengers were already moved on the device (queued seat moves, sent next).
  if (store === 'departs' && patch.reseat_after_bus_change === true && patch.bus_id) {
    const mine = await queuedLocalMoves(id);
    let result;
    try {
      result = await reseatOnServer(id, String(patch.bus_id), mine);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/fetch|network|timeout/i.test(msg)) throw err;
      throw new RefusedByServer(msg);
    }
    addReseatNotice({ depart_id: id, moved: result.moved.filter(m => !mine.has(m.reservation_id)), unplaced: result.unplaced });
  }
}

async function executeDelete(store: StoreName, id: string): Promise<void> {
  const table = TABLE_MAP[store];
  const { data, error } = await supabase.from(table).delete().eq('id', id).select('id');
  if (error && !error.message.includes('0 rows')) throw error;
  if (!error && (data ?? []).length === 0) await checkNothingChanged(store, table, id);
}

// ── Flush: process all pending queue items ──
// Tickets sold offline are sent as they are, even if another guichet sold the same seat of the
// departure meanwhile: different guichets may sell the same seat (business rule). The former
// check blocked such a sale forever, so the money collected never reached the server.

export interface FlushResult {
  processed: number;
  succeeded: number;
  failed: number;
  /** Operations of another guichetier, kept until he logs in online on this device */
  waitingOtherUser: number;
}

// Retry delays, interrupted sends and refusals: rules shared with the courrier queue (queueRules)
export { retryDelayMs, nextRetryAt };

/** State after a failed send: refused by the server (no automatic resend) or passing failure. */
function failureState(err: unknown): Pick<SyncQueueItem, 'status' | 'last_error'> {
  return {
    status: isPermanentError(err) ? 'failed' : 'error',
    last_error: (err as { message?: string } | null)?.message ?? 'Unknown error',
  };
}

/**
 * Once its last queued change has reached the server, the device's copy is marked synced. Without
 * it, a record made offline stayed « not synced » for good, and the pulls from the server skip such
 * records: a ticket cancelled on the server afterwards was never updated on the device.
 */
async function markSyncedIfNothingLeft(entity: StoreName, id: string): Promise<void> {
  // Convoys have no copy on the device to mark
  if (!id || RAW_ROW_STORES.has(entity)) return;
  const left = await db.sync_queue
    .where('entity').equals(entity)
    .filter(i => String(i.payload?.id ?? '') === id)
    .count();
  if (left === 0) await (db as any)[entity].update(id, { synced: true });
}

// ── Long queues (many sales made offline) ──
// The queue was sent one operation at a time, and after each one the device read the whole queue
// again to know whether the record had another operation waiting: 1 000 sales took 2 min 30 s on
// a good connection (20 s of it for the network), longer and longer as the queue grew. Now:
// - updates made of fields kept on the device only (a sale's cash totals on its departure) are
//   taken out of the queue at once: nothing is sent for them;
// - consecutive ticket sales are inserted in batches, in one request (size: see below); a batch refused
//   as a whole (a ticket already on the server, one ticket refused…) is sent again one by one, so
//   that the others still go;
// - the records sent are marked synced once, at the end of the sending.

// Size of a batch of tickets: it adapts to the server. A batch of 100 could take longer than the
// time limits (the guichet stops waiting after 15 s, the database cancels a request after about
// 8 s): the whole batch failed, then its 100 tickets were sent one request each, and the next
// batch failed the same way — 600 to 1 000 operations took many minutes, the queue barely moved.
// Now: start at 25; a quick answer doubles the batch (up to 100), a slow one halves it.
const TICKET_BATCH_MAX = 100;
const TICKET_BATCH_MIN = 5;
const TICKET_BATCH_START = 25;
const BATCH_QUICK_MS = 2_000;
const BATCH_SLOW_MS = 5_000;
let ticketBatchSize = TICKET_BATCH_START;

/** Next batch size after a batch sent in `ms`. */
function adaptBatchSize(size: number, ms: number): number {
  if (ms > BATCH_SLOW_MS) return Math.max(TICKET_BATCH_MIN, Math.floor(size / 2));
  if (ms < BATCH_QUICK_MS) return Math.min(TICKET_BATCH_MAX, size * 2);
  return size;
}

/** An update of fields kept on the device only: nothing to send for it. */
function sendsNothing(item: SyncQueueItem): boolean {
  if (item.op !== 'update') return false;
  if (item.entity === 'departs') return mapDepartUpdate(item.payload) === null;
  if (item.entity === 'tickets') return mapTicketUpdate(item.payload) === null;
  if (item.entity === 'bagages') return mapBagageUpdate(item.payload) === null;
  return false;
}

/** Tickets inserted in one request: null when sent, otherwise the error (refusal, timeout, network). */
async function insertTicketBatch(records: Record<string, unknown>[], userId: string | null): Promise<{ code?: string; message?: string } | null> {
  const rows = records.map(r => ({ ...mapTicketInsert(r), ...(userId ? { booked_by: userId } : {}) }));
  try {
    const { error } = await supabase.from('reservations').insert(rows);
    return error ?? null;
  } catch (err) {
    return (err as { message?: string }) ?? { message: 'Erreur réseau' };
  }
}

/**
 * Tickets of a failed batch already on the server: a batch the guichet stopped waiting for may
 * have been saved all the same. Null when the server could not be asked.
 */
async function ticketsAlreadyOnServer(ids: string[]): Promise<Set<string> | null> {
  try {
    const { data, error } = await supabase.from('reservations').select('id').in('id', ids);
    if (error) return null;
    return new Set((data ?? []).map((r: { id: string }) => r.id));
  } catch {
    return null;
  }
}

/** The records sent are marked synced when no operation of theirs is left in the queue (one read). */
async function markSentRecordsSynced(sent: Array<[StoreName, string]>): Promise<void> {
  const candidates = sent.filter(([entity, id]) => id && !RAW_ROW_STORES.has(entity));
  if (candidates.length === 0) return;
  const left = new Set((await db.sync_queue.toArray()).map(i => `${i.entity}:${String(i.payload?.id ?? '')}`));
  const byStore = new Map<StoreName, Set<string>>();
  for (const [entity, id] of candidates) {
    if (left.has(`${entity}:${id}`)) continue;
    if (!byStore.has(entity)) byStore.set(entity, new Set());
    byStore.get(entity)!.add(id);
  }
  for (const [entity, ids] of byStore) {
    await (db as any)[entity].where(':id').anyOf([...ids]).modify({ synced: true });
  }
}

const OUTDATED_ASSIGNMENT = 'Car ou chauffeur déjà changé depuis : cette ancienne modification n\'a pas remplacé la plus récente';

/**
 * A change of bus or driver from the queue, compared with the server before it is sent (see
 * departAssignment). Returns what is left to send, and whether the bus and driver were set aside
 * because someone changed them since: the device then takes the server's.
 */
async function checkQueuedAssignment(
  item: SyncQueueItem, id: string, patch: Record<string, unknown>,
): Promise<{ patch: Record<string, unknown>; outdated: boolean }> {
  const before = (item.meta as { before?: Assignment } | undefined)?.before;
  const changed = onlyWhatChanged(patch, before);
  if (!changesAssignment(changed)) return { patch: changed, outdated: false };

  const { data: server, error } = await supabase.from('schedules').select('bus_id, driver_id, updated_at').eq('id', id).maybeSingle();
  if (error) throw error;
  // Not on the server (its creation waits): executeUpdate deals with it
  if (!server) return { patch: changed, outdated: false };

  // An earlier change of this device may still be waiting (it failed, this one goes first)
  const earlier = await db.sync_queue.where('entity').equals('departs')
    .filter(i => i.op === 'update' && (i.id ?? 0) < (item.id ?? 0) && NOT_SENT_STATUSES.includes(i.status)
      && String(i.payload?.id ?? '') === id)
    .toArray();
  const startedFrom = [before, ...earlier.map(i => (i.meta as { before?: Assignment } | undefined)?.before)]
    .filter((b): b is Assignment => Boolean(b));

  const verdict = judgeQueuedAssignment(changed, server, Date.parse(item.created_at) + clockOffsetMs(), startedFrom);
  if (verdict === 'send') return { patch: changed, outdated: false };
  if (verdict === 'outdated') await takeServerAssignment(id, server);
  return { patch: withoutAssignment(changed), outdated: verdict === 'outdated' };
}

/** The device shows (and prints) the server's bus and driver, also on a past day no longer read again. */
async function takeServerAssignment(id: string, server: Assignment): Promise<void> {
  try {
    const { fetchBusAndDriverNames } = await import('./offlineStore');
    const { plates, drivers } = await fetchBusAndDriverNames(server.bus_id ? [server.bus_id] : [], server.driver_id ? [server.driver_id] : []);
    const plate = server.bus_id ? plates.get(server.bus_id) : undefined;
    const driver = server.driver_id ? drivers.get(server.driver_id) : undefined;
    await (db.departs as Table<any, string>).update(id, {
      ...(plate ? { bus_id: server.bus_id, bus_plate: plate, bus_name: plate } : {}),
      ...(driver ? { driver_id: server.driver_id, driver_name: driver } : {}),
    });
  } catch { /* taken again at the next reading of the departures */ }
}

let flushing = false;

/**
 * Ramassage notifications refused by the access rules with the former way of sending (upsert):
 * kept in the queue as refused, they never reached the destination station. Sent again with
 * the insert, which the server accepts.
 */
/**
 * Baggage refused because its number was taken by another guichet (until 01/12/2026 the second
 * number was often taken too): sent again, now with a number no other guichet can have.
 */
async function retryRefusedBaggageNumbers(): Promise<void> {
  try {
    const refused = await db.sync_queue.where('entity').equals('bagages')
      .filter(i => i.op === 'insert' && i.status === 'failed' && /baggage_number/i.test(i.last_error ?? ''))
      .primaryKeys();
    for (const id of refused) {
      await db.sync_queue.update(id, { status: 'pending', tries: 0, last_error: undefined });
    }
  } catch { /* sent again at the next flush */ }
}

async function retryRefusedRamassages(): Promise<void> {
  try {
    const refused = await db.sync_queue.where('entity').equals('ramassages')
      .filter(i => i.op === 'insert' && i.status === 'failed' && /row-level security/i.test(i.last_error ?? ''))
      .primaryKeys();
    for (const id of refused) {
      await db.sync_queue.update(id, { status: 'pending', tries: 0, last_error: undefined });
    }
  } catch { /* sent again at the next flush */ }
}

/**
 * Tickets, baggage and departures already on the server, refused when sent again with the former
 * upsert (an update, which the access rules refuse: « (USING expression) »). Sent again with the
 * insert, which counts them as sent. Only that refusal: it cannot come back with the insert.
 */
async function retryRefusedReinserts(): Promise<void> {
  try {
    const refused = await db.sync_queue.where('status').equals('failed')
      .filter(i => i.op === 'insert' && ['tickets', 'bagages', 'departs'].includes(i.entity)
        && /row-level security policy \(USING expression\)/i.test(i.last_error ?? ''))
      .primaryKeys();
    for (const id of refused) {
      await db.sync_queue.update(id, { status: 'pending', tries: 0, sending_since: undefined, last_error: undefined });
    }
  } catch { /* sent again at the next flush */ }
}

// ── Sales of a departure the server does not have ──
// A departure refused by the server (access rules) stayed on the device, while its tickets,
// baggage and expenses were sent again every 10 minutes, without end, each one refused (« Key is
// not present in table schedules »): 1 446 refusals in 17 h for one guichet (26-27/11/2026). These
// sales now wait for their departure, listed with it among the refused operations; once the
// departure reaches the server (« Réessayer »), they are sent.

/** Operations that refer to a departure (their payload's depart_id). */
const SALE_STORES = new Set<string>(['tickets', 'bagages', 'depenses']);

/** Reason given to a sale held because its departure is not on the server. */
export const HELD_FOR_DEPART = 'En attente de son départ, refusé par le serveur : réessayez ou traitez d\'abord le départ';
const DEPART_MISSING = 'Départ introuvable sur le poste et sur le serveur : vente à traiter';

function isDepartCreation(item: Pick<SyncQueueItem, 'entity' | 'op'>): boolean {
  return item.entity === 'departs' && item.op === 'insert';
}

function departOf(item: Pick<SyncQueueItem, 'entity' | 'op' | 'payload'>): string {
  return SALE_STORES.has(item.entity) && item.op === 'insert' ? String(item.payload?.depart_id ?? '') : '';
}

/** « Key is not present in table schedules »: the departure of the sale is not on the server. */
function isMissingDepartError(message: string | undefined): boolean {
  return /schedule_id_fkey|not present in table "schedules"/i.test(message ?? '');
}

/** Departures whose creation the server refused, or that a guichetier gave up. */
async function unsendableDeparts(): Promise<Set<string>> {
  const items = await db.sync_queue.where('entity').equals('departs')
    .filter(i => i.op === 'insert' && (i.status === 'failed' || i.status === 'abandoned'))
    .toArray();
  return new Set(items.map(i => String(i.payload?.id ?? '')).filter(Boolean));
}

/** Sales held for a departure that has now reached the server: sent at the next sending. */
async function releaseHeldSales(departId: string): Promise<void> {
  if (!departId) return;
  await db.sync_queue.where('status').equals('failed')
    .filter(i => i.last_error === HELD_FOR_DEPART && departOf(i) === departId)
    .modify({ status: 'pending', tries: 0, sending_since: undefined, last_error: undefined });
}

/**
 * Sales refused because their departure is missing on the server, with no operation of that
 * departure left on the device (lost, or recorded by an older version): the departure saved on
 * the device is queued again, ahead of them; without one, the sale is listed as refused.
 */
const departsRequeued = new Set<string>();
async function requeueMissingDeparts(): Promise<void> {
  try {
    const orphans = await db.sync_queue.where('status').anyOf(['error', 'pending'])
      .filter(i => departOf(i) !== '' && isMissingDepartError(i.last_error))
      .toArray();
    if (orphans.length === 0) return;
    const departIds = [...new Set(orphans.map(departOf))].filter(id => !departsRequeued.has(id));
    if (departIds.length === 0) return;
    const queued = new Set((await db.sync_queue.where('entity').equals('departs').toArray())
      .map(i => String(i.payload?.id ?? '')));
    const toCheck = departIds.filter(id => !queued.has(id));
    if (toCheck.length === 0) return;
    const { data, error } = await supabase.from('schedules').select('id').in('id', toCheck);
    if (error) return; // checked again at the next sending
    const onServer = new Set((data ?? []).map((r: { id: string }) => r.id));
    for (const id of toCheck) {
      departsRequeued.add(id);
      if (onServer.has(id)) continue; // it arrived meanwhile: the sales go at the next sending
      const local = await db.departs.get(id);
      // A convoy's departure is sent by its own operation (« convoi_trajets »), never as an ordinary one
      if (local?.convoy) continue;
      if (local) {
        await db.sync_queue.add({
          entity: 'departs', op: 'insert', payload: local as unknown as Record<string, unknown>,
          created_at: String(local.created_at ?? nowIso()), tries: 0, status: 'pending',
        });
      } else {
        await db.sync_queue.where('status').anyOf(['error', 'pending'])
          .filter(i => departOf(i) === id && isMissingDepartError(i.last_error))
          .modify({ status: 'failed', last_error: DEPART_MISSING });
      }
    }
  } catch { /* checked again at the next sending */ }
}

export async function flushSyncQueue(): Promise<FlushResult> {
  if (flushing) return { processed: 0, succeeded: 0, failed: 0, waitingOtherUser: 0 };
  if (!isOnline()) return { processed: 0, succeeded: 0, failed: 0, waitingOtherUser: 0 };

  flushing = true;
  let processed = 0;
  let succeeded = 0;
  let failed = 0;
  let waitingOtherUser = 0;

  try {
    await retryRefusedRamassages();
    await retryRefusedBaggageNumbers();
    await retryRefusedReinserts();
    await requeueMissingDeparts();
    const serverUserId = await serverSessionUserId();
    const waiting = (await db.sync_queue.where('status').anyOf(NOT_SENT_STATUSES).toArray())
      .filter(isWaitingToSend);
    // Every operation of the device is sent, also those of a guichetier who worked before on it
    // (sent with the session of the one logged in now, in the name of their author: booked_by,
    // sold_by…). They used to wait for their author's next online login on this device: the sales
    // of a guichetier who ended his day offline did not reach the server the next day (23/11/2026).
    // Only when the server session is the one of the guichetier logged in on the device (he logged
    // in online). A server session of another account (an account of another station, logged in
    // earlier in this browser) had the departure refused, then all its tickets (YOP-DIVO tests,
    // 23/11/2026): then, as before, only the operations of that account are sent.
    const posUserId = await currentSellerId();
    const sameAccount = !posUserId || !serverUserId || posUserId === serverUserId
      || await serverAccountOfDeviceStation(serverUserId);
    const pending = sameAccount ? waiting : waiting.filter(item => sentBy(item, serverUserId));
    waitingOtherUser = waiting.filter(item => !sentBy(item, serverUserId)).length;
    // Sort by created_at to preserve operation order
    pending.sort(byQueueOrder);
    // Departures first: a departure queued after its sales (sent again after a recovery) had them
    // refused for want of their departure (« not present in table schedules »)
    pending.sort((a, b) => Number(isDepartCreation(b)) - Number(isDepartCreation(a)));

    // Sales of a departure the server refused: held with it, not sent (refused every 10 minutes)
    const blockedDeparts = await unsendableDeparts();
    if (blockedDeparts.size > 0) {
      const held = pending.filter(i => blockedDeparts.has(departOf(i)));
      if (held.length > 0) {
        await db.sync_queue.where(':id').anyOf(held.map(i => i.id!).filter(Boolean))
          .modify({ status: 'failed', last_error: HELD_FOR_DEPART, sending_since: undefined });
        failed += held.length;
        const heldSet = new Set(held);
        pending.splice(0, pending.length, ...pending.filter(i => !heldSet.has(i)));
      }
    }

    const sent: Array<[StoreName, string]> = [];

    // Nothing to send for these: out of the queue at once
    const nothingToSend = pending.filter(sendsNothing);
    if (nothingToSend.length > 0) {
      await db.sync_queue.bulkDelete(nothingToSend.map(i => i.id!).filter(Boolean));
      for (const i of nothingToSend) sent.push([i.entity as StoreName, String(i.payload.id ?? '')]);
      processed += nothingToSend.length;
      succeeded += nothingToSend.length;
    }
    const skipped = new Set(nothingToSend);
    const toSend = pending.filter(i => !skipped.has(i));
    const userId = serverUserId ?? null;
    // The author of an operation: the guichetier who made it (the server session's otherwise)
    const authorOf = (item: SyncQueueItem): string | null => item.user_id || userId;
    // After a refused batch, its operations go one by one up to this position
    let oneByOneUntil = 0;

    for (let index = 0; index < toSend.length;) {
      const item = toSend[index];
      if (!item.id) { index++; continue; }

      // Consecutive ticket sales: one request for a batch of them (size adapted to the server)
      if (index >= oneByOneUntil && item.entity === 'tickets' && item.op === 'insert') {
        const batch = [item];
        while (batch.length < ticketBatchSize) {
          const next = toSend[index + batch.length];
          if (!next?.id || next.entity !== 'tickets' || next.op !== 'insert') break;
          // One author per batch (each ticket keeps the name of its seller)
          if (authorOf(next) !== authorOf(item)) break;
          batch.push(next);
        }
        if (batch.length > 1) {
          const ids = batch.map(b => b.id!);
          await db.sync_queue.where(':id').anyOf(ids).modify(i => {
            i.status = 'syncing';
            i.tries = (i.tries ?? 0) + 1;
            i.sending_since = nowIso();
          });
          const started = Date.now();
          const error = await insertTicketBatch(batch.map(b => b.payload), authorOf(item));
          if (!error) {
            ticketBatchSize = adaptBatchSize(batch.length, Date.now() - started);
            await db.sync_queue.bulkDelete(ids);
            for (const b of batch) sent.push(['tickets', String(b.payload.id ?? '')]);
            processed += batch.length;
            succeeded += batch.length;
            index += batch.length;
            continue;
          }
          // Failed batch. The tickets the server has anyway are sent (a batch the guichet stopped
          // waiting for may have been saved, and a ticket already there makes the whole batch fail)
          const onServer = await ticketsAlreadyOnServer(batch.map(b => String(b.payload.id ?? '')));
          if (onServer === null) {
            // Server out of reach: the batch waits for the next sending
            await db.sync_queue.where(':id').anyOf(ids).modify(i => {
              i.status = 'error';
              i.last_error = error.message ?? 'Erreur réseau';
            });
            failed += batch.length;
            break;
          }
          const arrived = batch.filter(b => onServer.has(String(b.payload.id ?? '')));
          if (arrived.length > 0) {
            await db.sync_queue.bulkDelete(arrived.map(b => b.id!));
            for (const b of arrived) sent.push(['tickets', String(b.payload.id ?? '')]);
            processed += arrived.length;
            succeeded += arrived.length;
          }
          const rest = batch.filter(b => !onServer.has(String(b.payload.id ?? '')));
          if (rest.length > 0) {
            await db.sync_queue.where(':id').anyOf(rest.map(b => b.id!)).modify(i => { i.status = 'pending'; i.sending_since = undefined; });
          }
          // The batch's place in the list now holds only the tickets still to send
          toSend.splice(index, batch.length, ...rest);
          if (rest.length === 0) continue;
          if (isPermanentError(error) && !isAlreadyReceived(error)) {
            // A ticket refused by the server: these go one by one, so that the others still go
            oneByOneUntil = index + rest.length;
          } else {
            // Too slow or connection cut: smaller batches; at the smallest, wait for the next sending
            if (!isOnline()) break;
            if (ticketBatchSize <= TICKET_BATCH_MIN && rest.length <= TICKET_BATCH_MIN) {
              await db.sync_queue.where(':id').anyOf(rest.map(b => b.id!)).modify(i => {
                i.status = 'error';
                i.sending_since = nowIso();
                i.last_error = error.message ?? 'Le serveur ne répond pas';
              });
              failed += rest.length;
              break;
            }
            ticketBatchSize = Math.max(TICKET_BATCH_MIN, Math.floor(Math.min(ticketBatchSize, rest.length) / 2));
            continue;
          }
        }
      }

      index++;
      processed++;
      try {
        // Mark as syncing
        await db.sync_queue.update(item.id, { status: 'syncing', tries: (item.tries ?? 0) + 1, sending_since: nowIso() });

        if (item.op === 'insert') {
          await executeInsert(item.entity as StoreName, item.payload, authorOf(item));
        } else if (item.op === 'update') {
          const id = item.payload.id as string;
          const { id: _removed, ...queuedPatch } = item.payload;
          void _removed;
          let patch: Record<string, unknown> = queuedPatch;
          let outdated = false;
          if (item.entity === 'departs' && changesAssignment(queuedPatch)) {
            ({ patch, outdated } = await checkQueuedAssignment(item, id, queuedPatch));
          }
          if (Object.keys(patch).length > 0) await executeUpdate(item.entity as StoreName, id, patch);
          if (outdated) {
            // Kept in the queue window as a trace, never sent
            await db.sync_queue.update(item.id, {
              status: 'abandoned', abandon_reason: OUTDATED_ASSIGNMENT, abandoned_at: nowIso(),
              abandoned_by: 'l\'application', sending_since: undefined, last_error: undefined,
            });
            succeeded++;
            continue;
          }
        } else if (item.op === 'delete') {
          const id = item.payload.id as string;
          await executeDelete(item.entity as StoreName, id);
        }

        await db.sync_queue.delete(item.id);
        if (item.op !== 'delete') sent.push([item.entity as StoreName, String(item.payload.id ?? '')]);
        succeeded++;
        // Its sales held while it was refused go at the next sending
        if (isDepartCreation(item)) await releaseHeldSales(String(item.payload.id ?? ''));
      } catch (err: any) {
        // Refused by the server: kept, no longer sent by itself (it would be refused again)
        const state = failureState(err);
        await db.sync_queue.update(item.id, state);
        failed++;
        // A departure refused now: its sales still to send in this sending wait with it
        if (isDepartCreation(item) && state.status === 'failed') {
          const departId = String(item.payload.id ?? '');
          blockedDeparts.add(departId);
          const later = toSend.slice(index);
          const held = later.filter(i => departOf(i) === departId);
          if (held.length > 0) {
            await db.sync_queue.where(':id').anyOf(held.map(i => i.id!).filter(Boolean))
              .modify({ status: 'failed', last_error: HELD_FOR_DEPART, sending_since: undefined });
            failed += held.length;
            toSend.splice(index, later.length, ...later.filter(i => departOf(i) !== departId));
          }
        }
        // If network drops mid-flush, stop processing
        if (!isOnline()) break;
      }
    }

    await markSentRecordsSynced(sent);
  } finally {
    flushing = false;
  }

  return { processed, succeeded, failed, waitingOtherUser };
}

/**
 * Operations not yet on the server: waiting, being sent, failed or refused (abandoned ones are
 * not counted).
 */
export async function getPendingCount(): Promise<number> {
  return db.sync_queue.where('status').anyOf(NOT_SENT_STATUSES).count();
}

/** Operations not yet on the server, then the abandoned ones, oldest first (queue window). */
export async function getQueueItems(): Promise<SyncQueueItem[]> {
  const items = await db.sync_queue.where('status').anyOf([...NOT_SENT_STATUSES, 'abandoned']).toArray();
  return items.sort(byQueueOrder);
}

/** Sends a failed or refused operation again at the next sending, without waiting. */
export async function retryQueueItem(id: number): Promise<void> {
  await db.sync_queue.update(id, { status: 'pending', tries: 0, sending_since: undefined });
}

/** « Tout réessayer »: every refused operation sent again at the next sending (one click, not one per line). */
export async function retryAllRefused(): Promise<number> {
  return db.sync_queue.where('status').equals('failed').modify({ status: 'pending', tries: 0, sending_since: undefined });
}

let sharedPcExpensesRetried = false;

/**
 * Expenses refused because the guichetier logged in was not the one of the departure's guichet
 * (14/12/2026): a guichet PC shared by two guichetiers sent the first one's expenses with the
 * second one's session (ADJAME-BOUAKE, 10/12/2026). The server now accepts a guichetier of the
 * same station: once per session these are sent again, without anyone clicking. Returns how many.
 */
export async function retryRefusedSharedPcExpenses(): Promise<number> {
  if (sharedPcExpensesRetried) return 0;
  sharedPcExpensesRetried = true;
  return db.sync_queue.where('status').equals('failed')
    .filter(i => i.entity === 'depenses' && /pas celui de votre guichet|celle d.un autre guichet/i.test(String(i.last_error ?? '')))
    .modify({ status: 'pending', tries: 0, sending_since: undefined });
}

let takenNumbersRetried = false;

/**
 * Tickets refused because their number was taken (14/12/2026): before the new number was given
 * automatically, these sales stayed refused on the device for good (Bouaké, 4 tickets). Once per
 * session they are sent again, without anyone clicking « Tout réessayer ». Returns how many.
 */
export async function retryTakenTicketNumbers(): Promise<number> {
  if (takenNumbersRetried) return 0;
  takenNumbersRetried = true;
  return db.sync_queue.where('status').equals('failed')
    .filter(i => i.entity === 'tickets' && i.op === 'insert' && /booking_reference/.test(String(i.last_error ?? '')))
    .modify({ status: 'pending', tries: 0, sending_since: undefined });
}

/**
 * Gives up a failed or refused operation, with the reason written by the guichetier. It stays on
 * the device as a trace (never sent, no longer counted): a sale is money already collected.
 */
export async function abandonQueueItem(id: number, reason: string, by: string): Promise<void> {
  const text = reason.trim();
  if (text.length < MIN_ABANDON_REASON) throw new Error(`Justification trop courte (${MIN_ABANDON_REASON} caractères au moins)`);
  const item = await db.sync_queue.get(id);
  if (!item || (item.status !== 'error' && item.status !== 'failed')) throw new Error('Seule une opération en échec peut être abandonnée');
  await db.sync_queue.update(id, { status: 'abandoned', abandon_reason: text, abandoned_at: nowIso(), abandoned_by: by });
}

/** Message of the banner: refused operations to deal with first, else the latest failure. */
export async function getLastSyncError(): Promise<string | null> {
  const refused = await db.sync_queue.where('status').equals('failed').count();
  if (refused > 0) {
    return `${refused} opération${refused > 1 ? 's' : ''} refusée${refused > 1 ? 's' : ''} par le serveur : à traiter dans la liste`;
  }
  const errors = await db.sync_queue.where('status').equals('error').toArray();
  errors.sort((a, b) => byQueueOrder(b, a));
  return errors[0]?.last_error ?? null;
}

// ── Records left out of the queue ──
// Before the queue-first sending above, a record whose send was cut (page closed during the send)
// stayed on the device « not synced », with no operation: it never reached the server. Once per
// session, online: each such record is looked for on the server; there, it is marked synced;
// missing, its creation is queued again, at the end of the queue.

const RECOVERABLE_STORES: Array<'departs' | 'tickets' | 'bagages' | 'depenses'> = ['departs', 'tickets', 'bagages', 'depenses'];
let recoveryDone = false;

/** Queues again the records not synced that have no operation. Returns how many were queued. */
export async function recoverUnqueuedRecords(): Promise<number> {
  if (recoveryDone || !isOnline()) return 0;
  const tables = RECOVERABLE_STORES.map(s => db[s] as Table<any, string>);
  // Records and queue read together: a record saved meanwhile comes with its operation
  const orphans = await db.transaction('r', [...tables, db.sync_queue], async () => {
    const queued = new Set((await db.sync_queue.toArray()).map(i => `${i.entity}:${String(i.payload?.id ?? '')}`));
    const found: Array<{ store: StoreName; record: Record<string, unknown> }> = [];
    for (const store of RECOVERABLE_STORES) {
      const rows = await (db[store] as Table<any, string>).filter(r => r.synced === false && !queued.has(`${store}:${r.id}`)).toArray();
      for (const record of rows) found.push({ store, record });
    }
    return found;
  });

  let requeued = 0;
  for (const store of RECOVERABLE_STORES) {
    const records = orphans.filter(o => o.store === store).map(o => o.record);
    for (let i = 0; i < records.length; i += 100) {
      const chunk = records.slice(i, i + 100);
      const { data, error } = await supabase.from(TABLE_MAP[store]).select('id').in('id', chunk.map(r => String(r.id)));
      if (error) throw error; // tried again at the next sync
      const onServer = new Set((data ?? []).map((r: { id: string }) => r.id));
      for (const record of chunk) {
        const id = String(record.id);
        if (onServer.has(id)) {
          await (db[store] as Table<any, string>).update(id, { synced: true });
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
  recoveryDone = true;
  return requeued;
}

export async function generateId(): Promise<string> {
  return uuid();
}
