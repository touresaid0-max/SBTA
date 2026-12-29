import { changesAssignment } from './departAssignment';
import { db, type BagageRecord, type DepenseRecord, type DepartRecord, type TicketRecord, type SeatAllocation, type SeatTransfer, type DepartConvoy } from './db';
import { supabase } from '@/services/supabase';
import { useAuthStore } from '@/store/authStore';
import { enqueueInsert, enqueueUpdate, enqueueDelete, isOnline, getPendingCount, normalizeExpenseType, isServerSessionOfAnotherUser } from './syncEngine';
import { trustedNow, trustedNowIso } from '@/services/offline/deviceClock';
import { convoySeatRange } from './convoySeats';
import { isDepartSaleOver, refreshLateClosureRule } from './closureRule';
import { uuidV4 } from '@/utils/uuid';

function uuid(): string {
  return uuidV4();
}

function nowIso(): string {
  return trustedNowIso();
}

type StoreName = 'departs' | 'tickets' | 'bagages' | 'depenses';

// Fields that are LOCAL ONLY — updates containing ONLY these should not be sent to remote
const LOCAL_ONLY_UPDATE_FIELDS = new Set([
  'mt_ticket', 'mt_bagage', 'tot_depense', 'solde', 'caisse',
  'cloture_at', 'cloture_by', 'departure_number',
  'bus_plate', 'bus_name', 'driver_name', 'convoyeur_id', 'convoyeur_name',
  'apprenti_id', 'apprenti_name', 'departure_date', 'departure_time',
  'seats_from', 'station_name',
  'counter_id', 'other_station_id', 'other_station_name',
  'synced', 'updated_at', 'id',
  'printed', 'printed_at', 'reopened_at',
]);

function hasRemoteMappableFields(entity: StoreName, patch: Record<string, unknown>): boolean {
  const keys = Object.keys(patch).filter(k => !LOCAL_ONLY_UPDATE_FIELDS.has(k));
  if (keys.length === 0) return false;

  if (entity === 'departs') {
    const remoteMappable = ['route_id', 'bus_id', 'driver_id', 'station_id', 'arrival_station_id', 'is_ramassage', 'is_no_ac', 'departure_datetime', 'status', 'seats_total', 'seats_sold', 'route_name', 'route_number', 'confirmed', 'cancelled', 'cloture'];
    return keys.some(k => remoteMappable.includes(k));
  }
  if (entity === 'tickets') {
    const remoteMappable = ['depart_id', 'seat_number', 'seat_numbers', 'destination', 'destination_id', 'passenger_name', 'passenger_phone', 'price', 'status'];
    return keys.some(k => remoteMappable.includes(k));
  }
  if (entity === 'bagages') {
    const remoteMappable = ['payment_status', 'paid_at', 'paid_by', 'destination', 'price', 'description', 'owner_name', 'owner_phone'];
    return keys.some(k => remoteMappable.includes(k));
  }
  if (entity === 'depenses') {
    // A modified expense is sent to the server (it used to stay on the device only)
    const remoteMappable = ['amount', 'label', 'type', 'description', 'expense_date'];
    return keys.some(k => remoteMappable.includes(k));
  }
  return false;
}

// ── Public API: offline-first — always write locally, then sync/queue ──

export async function localInsert<
  T extends { id: string; created_at: string; updated_at: string; synced?: boolean },
>(
  store: StoreName,
  record: Omit<T, 'id' | 'created_at' | 'updated_at' | 'synced'> & Partial<T>,
): Promise<T> {
  const id = record.id ?? uuid();
  const ts = nowIso();
  // Not synced until the server confirmed it (sent now, or later from the queue)
  const full = {
    ...record,
    id,
    created_at: record.created_at ?? ts,
    updated_at: ts,
    synced: false,
  } as unknown as T;

  // Saved on the device together with its queued operation, then sent at once when online
  // (marked synced once the server has it, or later from the queue)
  await enqueueInsert(store, full as unknown as Record<string, unknown>, undefined, {
    table: db[store], write: () => (db[store] as any).put(full),
  });

  return full;
}

export async function localUpdate<
  T extends { id: string; updated_at: string; synced?: boolean },
>(
  store: StoreName,
  id: string,
  patch: Partial<T>,
): Promise<T | null> {
  const existing = await (db[store] as any).get(id);
  if (!existing) return null;

  const updated = {
    ...existing,
    ...patch,
    id,
    updated_at: nowIso(),
    synced: false,
  } as unknown as T;

  const patchRecord = patch as unknown as Record<string, unknown>;
  if (hasRemoteMappableFields(store, patchRecord)) {
    // Saved on the device together with its queued operation (see localInsert)
    // Bus or driver of a departure: what the device had before goes with the operation, to tell
    // later whether someone else changed them meanwhile (departAssignment)
    const isAssignment = store === 'departs' && changesAssignment(patchRecord);
    await enqueueUpdate(store, id, patchRecord, {
      table: db[store], write: () => (db[store] as any).put(updated),
    }, isAssignment ? { before: { bus_id: existing.bus_id ?? null, driver_id: existing.driver_id ?? null } } : undefined);
  } else {
    // No remote-mappable fields — mark as synced since there's nothing to send
    await (db[store] as any).put({ ...updated, synced: true });
  }

  return updated;
}

export async function localDelete(store: StoreName, id: string): Promise<void> {
  // Deleted on the device together with the queueing of the deletion
  await enqueueDelete(store, id, { table: db[store], write: () => (db[store] as any).delete(id) });
}

export async function getAll<T>(store: StoreName): Promise<T[]> {
  return await (db[store] as any).toArray();
}

/**
 * Tickets, baggage or expenses of these departures only, read by the depart_id index. The tables
 * keep every day of the station (pulled from the server and sold here) and grow all day long
 * offline: reading them whole before each sale took 0,5 s per read with 30 000 tickets, several
 * times per sale, more and more as the day went on.
 */
export async function getByDeparts<T>(store: 'tickets' | 'bagages' | 'depenses', departIds: string[]): Promise<T[]> {
  const ids = [...new Set(departIds.filter(Boolean))];
  if (ids.length === 0) return [];
  // One indexed read per departure, in parallel: anyOf() was 8 times slower (580 ms against 76 ms
  // for 30 departures out of 30 000 tickets)
  const parts = await Promise.all(ids.map(id => (db[store] as any).where('depart_id').equals(id).toArray() as Promise<T[]>));
  return parts.flat();
}

/** Records grouped by their departure (one pass). */
export function groupByDepart<T extends { depart_id: string }>(rows: T[]): Map<string, T[]> {
  const byDepart = new Map<string, T[]>();
  for (const row of rows) {
    const list = byDepart.get(row.depart_id);
    if (list) list.push(row); else byDepart.set(row.depart_id, [row]);
  }
  return byDepart;
}

export async function getById<T extends { id: string }>(
  store: StoreName,
  id: string,
): Promise<T | undefined> {
  return await (db[store] as any).get(id);
}

export async function pendingCount(): Promise<number> {
  return getPendingCount();
}

// ── Sync from server: pull schedule & ticket changes made externally (e.g. admin change requests) ──

function computeArrivalDatetime(departureIso: string): string {
  const dep = new Date(departureIso);
  if (isNaN(dep.getTime())) return new Date(Date.now() + 8 * 3600_000).toISOString();
  dep.setHours(dep.getHours() + 8);
  return dep.toISOString();
}

function mapRemoteScheduleToLocal(s: Record<string, unknown>): Record<string, unknown> {
  const bus = s.buses as { seats_sold_from?: number } | null | undefined;
  const seatsSoldFrom = Math.max(1, Number(bus?.seats_sold_from ?? 1));
  const depIso = s.departure_datetime as string;
  const depDate = depIso ? depIso.slice(0, 10) : trustedNowIso().slice(0, 10);
  const depTime = depIso ? depIso.slice(11, 16) : '00:00';
  // The server holds the NUMBER of seats; on the device seats_total is the LAST seat number. A
  // bus sold from n°2 keeps its capacity, only its numbering moves: 63 seats → 2 to 64 (it was
  // taken as the last number: 2 to 63, one seat lost). Same rule as lastSeatNumber (departService).
  const seatsCount = Math.max(0, Number(s.seats_total ?? (Number(s.seats_available ?? 0) + Number(s.seats_reserved ?? 0))) || 0);
  return {
    id: s.id,
    route_id: s.route_id ?? null,
    route_name: s.route_name ?? null,
    bus_id: s.bus_id ?? null,
    driver_id: s.driver_id ?? null,
    departure_datetime: depIso,
    departure_date: depDate,
    departure_time: depTime,
    // Its creation at the guichet: the time of a late departure entered without one (27/11/2026)
    ...(s.created_at ? { created_at: s.created_at } : {}),
    status: s.status ?? 'planifie',
    seats_total: seatsCount > 0 ? seatsSoldFrom + seatsCount - 1 : 0,
    seats_from: seatsSoldFrom,
    seats_capacity: seatsCount,
    seats_sold: s.seats_reserved ?? 0,
    station_id: s.departure_station_id ?? null,
    station_name: s.station_name ?? null,
    counter_id: s.counter_id ?? null,
    company_id: s.company_id ?? null,
    is_ac: false,
    is_ramassage: s.is_ramassage ?? false,
    ramassage_notified: false,
    reopened_at: s.admin_reactivated_at ?? null,
    confirmed: s.status === 'en_cours',
    cancelled: s.status === 'annule',
    cloture: s.status === 'termine',
    is_panne: s.status === 'panne',
    is_convoi: s.status === 'convoi',
    is_retard: s.status === 'retard',
    departure_number: s.departure_number ?? null,
    route_number: (s as any).route_number ?? s.route_number ?? null,
    mt_ticket: 0,
    mt_bagage: 0,
    tot_depense: 0,
    solde: 0,
    caisse: 0,
    breakdown_transfer: 0,
  };
}

function mapRemoteReservationToLocalTicket(r: Record<string, unknown>): Record<string, unknown> {
  const seatNumbers = Array.isArray(r.seat_numbers) ? r.seat_numbers as string[] : [];
  const firstSeat = seatNumbers.length > 0 ? parseInt(seatNumbers[0], 10) : 0;
  const status = r.status as string;
  return {
    id: r.id,
    depart_id: r.schedule_id,
    ticket_number: r.booking_reference ?? r.id,
    seat_number: firstSeat,
    seat_numbers: seatNumbers,
    destination: r.destination_city_name ?? '',
    destination_id: null,
    passenger_name: r.passenger_name ?? '',
    passenger_phone: r.passenger_phone ?? '',
    price: Number(r.total_price ?? 0),
    original_price: Number(r.total_price ?? 0),
    is_reduced: false,
    is_reported: false,
    is_ac: false,
    print_ticket: true,
    payment_method: 'cash',
    status: status === 'annulee' ? 'cancelled' : 'sold',
    loyalty_card_number: r.loyalty_card_number ?? null,
    loyalty_name: null,
  };
}

// Supabase's maximum number of rows per request
const RESERVATION_PAGE_SIZE = 1000;

// Past-day departures are closed by the database every night (cron job sbta-cloture-minuit).
// As a fallback, each device asks for it once per day and station, not on every sync.
const AUTO_TERMINATE_KEY = 'sbta_auto_terminate_day';

function autoTerminateDoneToday(stationId: string | undefined, todayStr: string): boolean {
  try {
    return localStorage.getItem(`${AUTO_TERMINATE_KEY}:${stationId ?? 'all'}`) === todayStr;
  } catch {
    return false;
  }
}

function markAutoTerminateDone(stationId: string | undefined, todayStr: string): void {
  try {
    localStorage.setItem(`${AUTO_TERMINATE_KEY}:${stationId ?? 'all'}`, todayStr);
  } catch { /* storage unavailable: the call is simply repeated next sync */ }
}

// Departures of the last days are pulled again once per day and station, so that the tickets,
// baggage and expenses recorded on other counters after a departure's day reach this device too.
// The other syncs of the day only pull today's and future departures, to stay light.
const HISTORY_DAYS = 7;
// Departures re-opened by the admin within these days are pulled whatever their date
const REOPENED_DAYS = 60;

const SCHEDULE_COLUMNS = 'id, route_id, route_name, bus_id, driver_id, departure_datetime, created_at, status, seats_total, seats_available, seats_reserved, departure_station_id, counter_id, is_ramassage, departure_number, route_number, fill_rate, admin_reactivated_at, buses:bus_id(seats_sold_from)';
const HISTORY_SYNC_KEY = 'sbta_history_sync_day';

function historySyncDoneToday(stationId: string | undefined, todayStr: string): boolean {
  try {
    return localStorage.getItem(`${HISTORY_SYNC_KEY}:${stationId ?? 'all'}`) === todayStr;
  } catch {
    return false;
  }
}

function markHistorySyncDone(stationId: string | undefined, todayStr: string): void {
  try {
    localStorage.setItem(`${HISTORY_SYNC_KEY}:${stationId ?? 'all'}`, todayStr);
  } catch { /* storage unavailable: the history is simply pulled again next sync */ }
}

type RemoteSchedule = { id: string; bus_id: string | null; driver_id: string | null } & Record<string, unknown>;

// A long list of ids in one `in` filter makes the request URL too long
const SCHEDULE_ID_CHUNK = 100;
// Tickets, baggage and expenses: read for 25 departures at a time. Each request checks the access
// rule of every row of its departures (for a guichetier, a lookup in schedules per ticket): with
// 100 departures, Yopougon's reading ran over the server's time limit (16/11/2026).
const ROW_SCHEDULE_CHUNK = 25;

// ── Reading only the departures that changed (04/12/2026) ──
// Every device read again, every 30 s, ALL the tickets, baggage and expenses of its departures:
// 76 % of the database's time. The server now gives first a short fingerprint per departure and
// table (pos_sync_digest), which changes as soon as a row is added, changed or deleted; only the
// departures whose fingerprint changed since this device's last reading are read in full.
// Everything is read in full once a day, at start / reconnection and on « Recharger depuis le serveur ».
type PullDigest = { t?: string; b?: string; c?: string };
/** Set once every expense was read again after the removal of the deleted ones (17/12/2026) */
const CHARGES_CLEANUP_KEY = 'pos_charges_cleanup_20261217';
const PULL_DIGEST_KEY = 'sbta_pull_digest_v1';
const PULL_DIGEST_MAX = 3000;

function readPullDigests(): Record<string, PullDigest> {
  try {
    const raw = localStorage.getItem(PULL_DIGEST_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed as Record<string, PullDigest> : {};
  } catch {
    return {};
  }
}

function writePullDigests(digests: Record<string, PullDigest>): void {
  try {
    localStorage.setItem(PULL_DIGEST_KEY, JSON.stringify(digests));
  } catch { /* storage full or unavailable: everything is simply read again next time */ }
}

/** The server's fingerprints of these departures, or null (server without the function, error). */
async function fetchPullDigests(scheduleIds: string[]): Promise<Map<string, Required<PullDigest>> | null> {
  const out = new Map<string, Required<PullDigest>>();
  for (let i = 0; i < scheduleIds.length; i += SCHEDULE_ID_CHUNK) {
    const { data, error } = await supabase.rpc('pos_sync_digest', { p_schedule_ids: scheduleIds.slice(i, i + SCHEDULE_ID_CHUNK) });
    if (error) return null;
    for (const row of (data ?? []) as { schedule_id: string; tickets: string | null; baggage: string | null; charges: string | null }[]) {
      out.set(row.schedule_id, { t: row.tickets ?? '', b: row.baggage ?? '', c: row.charges ?? '' });
    }
  }
  return out;
}

/**
 * Reads every row of `table` attached to the given departures, page by page.
 * Returns null if any request fails, so that callers never work from a partial list.
 */
async function fetchRowsForSchedules(
  table: string,
  columns: string,
  scheduleIds: string[],
): Promise<Record<string, unknown>[] | null> {
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < scheduleIds.length; i += ROW_SCHEDULE_CHUNK) {
    const chunk = scheduleIds.slice(i, i + ROW_SCHEDULE_CHUNK);
    // A page shorter than asked did not mean « last page »: the server can answer fewer rows
    // per request than RESERVATION_PAGE_SIZE. The reading stopped after its first page, the most
    // recent sales were missing, the departures showed 0 seat sold and the tickets already sent
    // were removed from the device as « deleted on the server » (Yopougon, Abidjan – Daloa,
    // 14/11/2026: 457 tickets on the server, 0 on the counter). Pages are now read up to an empty
    // one: a partial list is never used.
    //
    // Sorted by departure first. Sorted by creation date only, the server walked the whole
    // reservations table in date order (its created_at index), checking the guichetier's access
    // rule on every ticket of every station, until it found the ones of these departures: at
    // Yopougon every reading ran over the time limit (« canceling statement due to statement
    // timeout », 16/11/2026), no ticket was read and the departures showed 0 F. The exact total
    // asked with the first page (a second count of all the rows, in the same request) is no
    // longer asked: reading up to an empty page already proves that everything was read.
    const seen = new Set<string>();
    for (let from = 0; ; ) {
      const { data, error } = await supabase
        .from(table)
        .select(columns)
        .in('schedule_id', chunk)
        .order('schedule_id', { ascending: true })
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .range(from, from + RESERVATION_PAGE_SIZE - 1);
      if (error) {
        console.warn(`[sync] Failed to read ${table}:`, error.message);
        return null;
      }
      const page = (data ?? []) as unknown as Record<string, unknown>[];
      if (page.length === 0) break;
      for (const row of page) {
        const id = String(row.id ?? '');
        if (id && seen.has(id)) continue;
        if (id) seen.add(id);
        rows.push(row);
      }
      from += page.length;
    }
  }
  return rows;
}

/** Ids of the records of a store that still have a local change waiting to be sent. */
async function getPendingIds(entity: StoreName): Promise<Set<string>> {
  const waiting = (i: { status: string }) => i.status !== 'done' && i.status !== 'abandoned';
  const items = await db.sync_queue.where('entity').equals(entity).toArray();
  const ids = new Set(
    items
      .filter(waiting)
      .map(i => String((i.payload as Record<string, unknown> | undefined)?.id ?? '')),
  );
  if (entity === 'departs') {
    // The departures of a convoy are sent by their own operation, both legs together
    const trips = await db.sync_queue.where('entity').equals('convoi_trajets').toArray();
    for (const i of trips.filter(waiting)) {
      for (const row of ((i.payload as { rows?: { id?: string }[] } | undefined)?.rows ?? [])) if (row.id) ids.add(String(row.id));
    }
  }
  return ids;
}

/**
 * The convoys of these departures, as the server has them; null when they cannot be read (the
 * device then keeps what it knows). The return leg of a round trip is the one another convoy
 * points to.
 */
async function fetchConvoysOfSchedules(scheduleIds: string[]): Promise<Map<string, DepartConvoy> | null> {
  type Row = { id: string; schedule_id: string; amount: number | null; trip_type: string | null; passengers_count: number | null; ratio_amount: number | null; carburant_amount: number | null; peage_amount: number | null; autres_amount: number | null; return_convoy_id: string | null };
  try {
    const rows: Row[] = [];
    for (let i = 0; i < scheduleIds.length; i += SCHEDULE_ID_CHUNK) {
      const { data, error } = await supabase
        .from('convoys')
        .select('id, schedule_id, amount, trip_type, passengers_count, ratio_amount, carburant_amount, peage_amount, autres_amount, return_convoy_id')
        .in('schedule_id', scheduleIds.slice(i, i + SCHEDULE_ID_CHUNK));
      if (error) return null;
      rows.push(...((data ?? []) as unknown as Row[]));
    }
    // Return leg → its outward leg, whose amount and expenses are the ones counted
    const outwardOf = new Map(rows.filter(r => r.return_convoy_id).map(r => [r.return_convoy_id as string, r]));
    // Outward leg on a day not read here: asked to the server
    const unknown = rows.filter(r => r.trip_type === 'aller_retour' && !r.return_convoy_id && !outwardOf.has(r.id)).map(r => r.id);
    for (let i = 0; i < unknown.length; i += SCHEDULE_ID_CHUNK) {
      const { data, error } = await supabase.from('convoys').select('id, schedule_id, amount, trip_type, passengers_count, ratio_amount, carburant_amount, peage_amount, autres_amount, return_convoy_id').in('return_convoy_id', unknown.slice(i, i + SCHEDULE_ID_CHUNK));
      if (error) return null;
      for (const r of (data ?? []) as unknown as Row[]) if (r.return_convoy_id) outwardOf.set(r.return_convoy_id, r);
    }
    return new Map(rows.map(r => {
      const counted = outwardOf.get(r.id) ?? r;
      return [r.schedule_id, {
        passengers: Number(r.passengers_count ?? 0),
        amount: Number(counted.amount ?? 0),
        ratio: Number(counted.ratio_amount ?? 0),
        carburant: Number(counted.carburant_amount ?? 0),
        peage: Number(counted.peage_amount ?? 0),
        autres: Number(counted.autres_amount ?? 0),
        ...(outwardOf.has(r.id) ? { is_return: true } : {}),
      }];
    }));
  } catch {
    return null;
  }
}

/**
 * Departures and tickets on the device with no operation left to send, at this moment. Every
 * sale is written with its queue entry in one transaction, and leaves the queue only once the
 * server has it: a ticket in this list is on the server (or was deleted there).
 */
async function sentIdsBeforeRead(): Promise<{ departs: Set<string>; tickets: Set<string> }> {
  const [departIds, ticketIds, pendingDeparts, pendingTickets] = await Promise.all([
    db.departs.toCollection().primaryKeys(),
    db.tickets.toCollection().primaryKeys(),
    getPendingIds('departs'),
    getPendingIds('tickets'),
  ]);
  return {
    departs: new Set((departIds as string[]).filter(id => !pendingDeparts.has(id))),
    tickets: new Set((ticketIds as string[]).filter(id => !pendingTickets.has(id))),
  };
}

/**
 * Among ids the read did not return, the ones the server still has (it is asked by id, whatever the
 * read rights). Nothing is confirmed (null) when it cannot answer: then nothing is removed. An
 * empty answer (session expired, no read right) made the guichet remove its own sales: the 30
 * tickets of YAMOUSSOUKRO on the departure #8 of DALOA (20/11/2026) vanished from its screen.
 */
async function idsStillOnServer(kind: 'reservations' | 'schedules' | 'counter_charges', ids: string[]): Promise<Set<string> | null> {
  const still = new Set<string>();
  for (let i = 0; i < ids.length; i += 500) {
    const { data, error } = await supabase.rpc('pos_existing_ids', { p_kind: kind, p_ids: ids.slice(i, i + 500) });
    if (error) return null;
    for (const row of (data ?? []) as (string | { pos_existing_ids?: string })[]) {
      const id = typeof row === 'string' ? row : row?.pos_existing_ids;
      if (id) still.add(String(id));
    }
  }
  return still;
}

/** Among these departures, those still departures of this station on the server (null: no answer). */
async function idsStillAtStation(ids: string[], stationId: string): Promise<Set<string> | null> {
  const here = new Set<string>();
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await supabase
      .from('schedules')
      .select('id')
      .in('id', ids.slice(i, i + 200))
      .eq('departure_station_id', stationId);
    if (error) return null;
    for (const row of (data ?? []) as { id: string }[]) here.add(row.id);
  }
  return here;
}

/**
 * A departure deleted on the server: removed from the device, with its tickets, baggage and
 * expenses already sent (one still waiting to be sent is kept, so that nothing unsent is lost).
 */
async function removeDeletedDepart(departId: string): Promise<void> {
  const [pendingTickets, pendingBagages, pendingDepenses] = await Promise.all([
    getPendingIds('tickets'), getPendingIds('bagages'), getPendingIds('depenses'),
  ]);
  await db.transaction('rw', [db.departs, db.tickets, db.bagages, db.depenses], async () => {
    await db.tickets.where('depart_id').equals(departId).filter(t => !pendingTickets.has(t.id)).delete();
    await db.bagages.where('depart_id').equals(departId).filter(b => !pendingBagages.has(b.id)).delete();
    await db.depenses.where('depart_id').equals(departId).filter(d => !pendingDepenses.has(d.id)).delete();
    await db.departs.delete(departId);
  });
}

/** Registration numbers of the buses and names of the drivers, for the given ids. */
export async function fetchBusAndDriverNames(
  busIds: string[],
  driverIds: string[],
): Promise<{ plates: Map<string, string>; drivers: Map<string, string> }> {
  const plates = new Map<string, string>();
  const drivers = new Map<string, string>();
  try {
    if (busIds.length > 0) {
      const { data } = await supabase.from('buses').select('id, registration_number').in('id', busIds);
      for (const b of data ?? []) if (b.registration_number) plates.set(b.id, b.registration_number);
    }
    if (driverIds.length > 0) {
      const { data } = await supabase.from('users').select('id, full_name').in('id', driverIds);
      for (const u of data ?? []) if (u.full_name) drivers.set(u.id, u.full_name);
    }
  } catch { /* names are only displayed: the departures stay usable without them */ }
  return { plates, drivers };
}

function mapRemoteBaggageToLocal(b: Record<string, unknown>): Record<string, unknown> {
  return {
    id: b.id,
    depart_id: b.schedule_id,
    bagage_number: b.baggage_number ?? '',
    ticket_id: b.reservation_id ?? undefined,
    linked_seat_number: b.seat_number ?? undefined,
    with_ticket: Boolean(b.has_ticket),
    with_ticket_report: false,
    price: Number(b.price ?? 0),
    destination: b.destination ?? '',
    description: b.description ?? '',
    car_plate: b.bus_registration ?? '',
    owner_name: b.owner_name ?? '',
    owner_phone: b.owner_phone ?? '',
    print_bagage: false,
    declared_value: Number(b.declared_value ?? 0),
    station_id: b.station_id ?? undefined,
    counter_id: b.counter_id ?? undefined,
    payment_status: b.payment_status === 'en_attente' ? 'en_attente' : 'paye',
    paid_at: b.paid_at ?? undefined,
    paid_by: b.paid_by ?? undefined,
    sold_by: b.sold_by ?? undefined,
  };
}

const CHARGE_TYPE_LABELS: Record<string, { type: string; label: string }> = {
  ration: { type: 'ratio', label: 'Ratio' },
  carburant_complement: { type: 'carburant', label: 'Carburant' },
  peage: { type: 'péages', label: 'Péages' },
  autres: { type: 'autres', label: 'Autres' },
};

function mapRemoteChargeToLocal(c: Record<string, unknown>): Record<string, unknown> {
  const kind = CHARGE_TYPE_LABELS[String(c.charge_type)] ?? CHARGE_TYPE_LABELS.autres;
  return {
    id: c.id,
    depart_id: c.schedule_id,
    type: kind.type,
    label: kind.label,
    amount: Number(c.amount ?? 0),
    description: c.description ?? '',
    station_id: c.station_id ?? '',
    bus_id: c.bus_id ?? undefined,
    counter_id: c.counter_id ?? undefined,
    expense_date: c.charge_date ?? '',
  };
}

/**
 * @param sinceDate Optional YYYY-MM-DD: also pull the departures from that day on, when the
 *   guichetier looks at a period older than what the device keeps (filter by period / range).
 */
/** Outcome of a reading of the server: `ok` only when everything was read in full. */
export interface ServerSyncResult {
  ok: boolean;
  reason?: 'offline' | 'incomplete' | 'error';
}

// Last time the departures, tickets, baggage and expenses were read in full from the server, per
// station: the Départs screen says how old its figures are when a reading fails
const LAST_SERVER_SYNC_KEY = 'sbta_last_server_sync';

export function lastServerSyncAt(stationId?: string): string | null {
  try {
    return localStorage.getItem(`${LAST_SERVER_SYNC_KEY}:${stationId ?? 'all'}`);
  } catch {
    return null;
  }
}

function markServerSyncDone(stationId: string | undefined): void {
  try {
    localStorage.setItem(`${LAST_SERVER_SYNC_KEY}:${stationId ?? 'all'}`, trustedNowIso());
  } catch { /* storage unavailable: only the « last update » note is missing */ }
}

/** counterId: the departures this counter made at another station before being moved are pulled too */
/**
 * options.full: tickets, baggage and expenses of every departure read again, whatever their
 * fingerprint (start, reconnection, « Recharger depuis le serveur », an older period).
 */
/**
 * Departures deleted on the server, removed from the device: only within what was just read in full
 * (this station, from fromStr on), never one with a change not sent yet, and only once the server
 * confirms by id that it no longer exists (or no longer belongs to this station).
 */
async function removeDepartsGoneFromServer(
  stationId: string | undefined,
  fromStr: string,
  scheduleIds: string[],
  sentBeforeRead: { departs: Set<string> },
  pendingDeparts: Set<string>,
): Promise<void> {
  // Departures deleted on the server (a deletion request executed by the admin) stayed on the
  // device for good: the guichet kept showing them. They are removed here too, with their
  // tickets, baggage and expenses kept on the device — only within what was just read in full
  // (this station, from fromStr on), and never one with a change not sent yet.
  if (stationId) {
    const onServer = new Set(scheduleIds);
    const gone = ((await db.departs.toArray()) as DepartRecord[]).filter(d =>
      sentBeforeRead.departs.has(d.id) &&
      d.station_id === stationId &&
      d.synced !== false &&
      !pendingDeparts.has(d.id) &&
      !onServer.has(d.id) &&
      // By its date, as the server read it (« 2026-12-11T00:00:00 » made on the device was taken
      // as the PC's local time: on a PC not set to Abidjan time, a departure at 00:00 fell on the
      // day before and was never removed)
      (d.departure_date || String(d.departure_datetime ?? '').slice(0, 10)) >= fromStr,
    );
    // Removed only when the server confirms the departure no longer exists
    const stillDeparts = gone.length > 0 ? await idsStillOnServer('schedules', gone.map(d => d.id)) : new Set<string>();
    if (stillDeparts) {
      for (const d of gone) if (!stillDeparts.has(d.id)) await removeDeletedDepart(d.id);
      // Still on the server, but no longer a departure of this station (30/11/2026): the return
      // trip of a convoy recorded at the first station of its destination city (ABOBO for
      // Abidjan), given back to the station of its convoy. Removed from this device too. Not
      // with the server session of another account: it does not read this station's departures.
      const moved = gone.filter(d => stillDeparts.has(d.id)).map(d => d.id);
      if (moved.length > 0 && !(await isServerSessionOfAnotherUser())) {
        const here = await idsStillAtStation(moved, stationId);
        if (here) for (const id of moved) if (!here.has(id)) await removeDeletedDepart(id);
      }
    }
  }
}

/** Sent on window after an automatic server reading succeeded: open screens read the device again. */
export const POS_SERVER_SYNCED_EVENT = 'pos:server-synced';

export async function syncDepartsAndTicketsFromServer(stationId?: string, sinceDate?: string, counterId?: string, options?: { full?: boolean }): Promise<ServerSyncResult> {
  // A failure used to be swallowed: the Départs screen kept showing the figures of the last
  // reading (0 seat sold) without saying that they were not up to date
  if (!isOnline()) return { ok: false, reason: 'offline' };
  try {
    const todayStr = trustedNowIso().slice(0, 10);

    // Auto-close departures from past days (server UTC midnight rollover)
    // This runs BEFORE syncing so closed status is reflected in the pulled data
    if (!autoTerminateDoneToday(stationId, todayStr)) {
      try {
        const { error } = await supabase.rpc('auto_terminate_past_schedules', {
          p_station_id: stationId ?? null,
        });
        if (!error) markAutoTerminateDone(stationId, todayStr);
      } catch {
        // Non-critical: continue with sync even if auto-terminate fails
      }
    }

    // Auto-close locally cached departs from past days that are still open.
    // The server RPC already closed them in Supabase, but local IndexedDB may
    // still have stale rows with cloture=false. We only pull today+ schedules
    // below, so past-day rows would never get their cloture flag updated.
    // A late departure (from 20h) stays open at least 5 h, as on the server (27/11/2026).
    await refreshLateClosureRule();
    try {
      const allLocal = await (db.departs as any).toArray();
      const toClose = allLocal.filter(
        (d: Record<string, unknown>) =>
          (d as any).departure_date < todayStr &&
          isDepartSaleOver(d as { departure_datetime: string; created_at?: string | null }) &&
          !(d as any).cloture &&
          !(d as any).cancelled &&
          !(d as { reopened_at?: string | null }).reopened_at,
      );
      for (const d of toClose) {
        await (db.departs as any).put({
          ...d,
          cloture: true,
          cloture_at: trustedNowIso(),
          status: 'termine',
          updated_at: trustedNowIso(),
          synced: true,
        });
      }
    } catch { /* non-critical */ }

    const withHistory = !historySyncDoneToday(stationId, todayStr);
    const fromDate = trustedNow();
    if (withHistory) fromDate.setUTCDate(fromDate.getUTCDate() - HISTORY_DAYS);
    const defaultFrom = fromDate.toISOString().slice(0, 10);
    const fromStr = sinceDate && sinceDate < defaultFrom ? sinceDate : defaultFrom;

    // Departures and tickets this device had already sent BEFORE reading the server: only these
    // can be "deleted on the server" below. A sale made while the server is being read is sent at
    // once and marked synced, but the server answered before receiving it: it was taken for a
    // deleted ticket and removed from the device, its seat looked free and was sold again
    // (seat 27 sold twice by the same guichet, 31 s apart). Keys only: no record is read.
    const sentBeforeRead = await sentIdsBeforeRead();

    // Page by page: a long period chosen in the filter can hold more than 1 000 departures,
    // and a truncated list would drop the most recent ones
    const remoteSchedules: RemoteSchedule[] = [];
    // Read up to an empty page (a page shorter than asked is not the last one, see
    // fetchRowsForSchedules): a truncated list made departures look « deleted on the server »
    for (let from = 0; ; ) {
      let scheduleQuery = supabase
        .from('schedules')
        .select(SCHEDULE_COLUMNS)
        .gte('departure_datetime', `${fromStr}T00:00:00`);
      // Only this station's departures: other stations' ones are never shown here (shared
      // buses rely on seat allocations kept on the device, not on pulled rows)
      if (stationId) scheduleQuery = scheduleQuery.eq('departure_station_id', stationId);

      const { data, error: schedError } = await scheduleQuery
        .order('departure_datetime', { ascending: true })
        .order('id', { ascending: true })
        .range(from, from + RESERVATION_PAGE_SIZE - 1);
      if (schedError) throw schedError;
      if (!data || data.length === 0) break;
      remoteSchedules.push(...(data as unknown as RemoteSchedule[]));
      from += data.length;
    }

    // Departures of earlier days the admin re-opened: pulled too, so that the guichet sees them
    // open again and can correct them (older than the days pulled above otherwise)
    try {
      const reopenedSince = new Date(trustedNow().getTime() - REOPENED_DAYS * 86_400_000).toISOString();
      let reopenedQuery = supabase
        .from('schedules')
        .select(SCHEDULE_COLUMNS)
        .gte('admin_reactivated_at', reopenedSince)
        .lt('departure_datetime', `${fromStr}T00:00:00`);
      if (stationId) reopenedQuery = reopenedQuery.eq('departure_station_id', stationId);
      const { data: reopened } = await reopenedQuery.limit(RESERVATION_PAGE_SIZE);
      const known = new Set(remoteSchedules.map(s => s.id));
      for (const s of (reopened ?? []) as unknown as RemoteSchedule[]) if (!known.has(s.id)) remoteSchedules.push(s);
    } catch { /* server without the column: the usual days only */ }

    // Departures this counter made at its former station (the admin moved the counter to another
    // station: guichet BLANDINE, Gare Yopougon until 17/11/2026, then YOP-DALOA). Only this
    // station's departures were read: the guichetière no longer saw her former departures.
    const formerIds = new Set<string>();
    if (stationId && counterId) {
      try {
        const known = new Set(remoteSchedules.map(s => s.id));
        const { data: former, error: formerError } = await supabase
          .from('schedules')
          .select(SCHEDULE_COLUMNS)
          .eq('counter_id', counterId)
          .neq('departure_station_id', stationId)
          .gte('departure_datetime', `${fromStr}T00:00:00`)
          .order('departure_datetime', { ascending: true })
          .limit(RESERVATION_PAGE_SIZE);
        if (!formerError) {
          for (const s of (former ?? []) as unknown as RemoteSchedule[]) {
            formerIds.add(s.id);
            if (!known.has(s.id)) remoteSchedules.push(s);
          }
        }
      } catch { /* read again at the next sync */ }
    }

    // Departures of another station shared with this one (« Charger dans une autre gare »): the
    // main station's guichet gave this station a range of seats. Without them, the other station
    // never saw the departure. Ignored on a server without the column (migration not run).
    const sharedIds = new Set<string>();
    if (stationId) {
      try {
        const known = new Set(remoteSchedules.map(s => s.id));
        const { data: shared, error: sharedError } = await supabase
          .from('schedules')
          .select(SCHEDULE_COLUMNS)
          .contains('shared_station_ids', [stationId])
          .gte('departure_datetime', `${fromStr}T00:00:00`)
          .limit(RESERVATION_PAGE_SIZE);
        if (!sharedError) {
          for (const s of (shared ?? []) as unknown as RemoteSchedule[]) {
            sharedIds.add(s.id);
            if (!known.has(s.id)) remoteSchedules.push(s);
          }
        }
      } catch { /* read again at the next sync */ }
    }

    // Departures shown re-opened on this device: read again by id. When the admin closes one again,
    // the server clears its re-opening date, so the query above no longer returns it (nor the
    // usual days, for a departure of an earlier day): it stayed « Rouvert (admin) » at the guichet
    // for good. Read by id, it gets its closing back.
    try {
      const known = new Set(remoteSchedules.map(s => s.id));
      const shownReopened = ((await db.departs.toArray()) as DepartRecord[])
        .filter(d => d.reopened_at && !d.cloture && !d.cancelled && !known.has(d.id) && (!stationId || d.station_id === stationId))
        .map(d => d.id);
      for (let i = 0; i < shownReopened.length; i += SCHEDULE_ID_CHUNK) {
        const { data, error } = await supabase
          .from('schedules')
          .select(SCHEDULE_COLUMNS)
          .in('id', shownReopened.slice(i, i + SCHEDULE_ID_CHUNK));
        if (error) break;
        remoteSchedules.push(...((data ?? []) as unknown as RemoteSchedule[]));
      }
    } catch { /* read again at the next sync */ }

    if (remoteSchedules && remoteSchedules.length > 0) {
      const scheduleIds = remoteSchedules.map(s => s.id);

      // The schedules only hold the bus and driver ids: without their registration and name,
      // the Matricule and Chauffeur columns stayed empty for departures planned on the server
      // (chef de gare, another counter) or pulled again on a new device.
      const { plates, drivers } = await fetchBusAndDriverNames(
        Array.from(new Set(remoteSchedules.map(s => s.bus_id).filter(Boolean))) as string[],
        Array.from(new Set(remoteSchedules.map(s => s.driver_id).filter(Boolean))) as string[],
      );

      // Departures with a change made here and not sent yet (a closing, for instance)
      const pendingDeparts = await getPendingIds('departs');

      // Seat allocations kept on the server (shared buses) and the « Non climatisé » choice, read apart:
      // a server without these columns still gives the departures themselves
      const serverAllocations = new Map<string, SeatAllocation[]>();
      const serverNoAc = new Map<string, boolean>();
      // Seat transfers between the stations of a shared bus, as the server keeps them: a transfer
      // made at the other station reached this one only this way (it stayed on the other device)
      const serverTransfers = new Map<string, SeatTransfer[]>();
      try {
        let columns = 'id, seat_allocations, is_no_ac, seat_transfers';
        for (let i = 0; i < scheduleIds.length; i += SCHEDULE_ID_CHUNK) {
          let { data, error }: { data: unknown[] | null; error: unknown } = await supabase
            .from('schedules')
            .select(columns)
            .in('id', scheduleIds.slice(i, i + SCHEDULE_ID_CHUNK));
          if (error && columns.includes('is_no_ac')) {
            // Server without the column (migration 20261117150000 not run yet)
            columns = 'id, seat_allocations, seat_transfers';
            ({ data, error } = await supabase
              .from('schedules')
              .select(columns)
              .in('id', scheduleIds.slice(i, i + SCHEDULE_ID_CHUNK)));
          }
          if (error && columns.includes('seat_transfers')) {
            columns = 'id, seat_allocations';
            ({ data, error } = await supabase
              .from('schedules')
              .select(columns)
              .in('id', scheduleIds.slice(i, i + SCHEDULE_ID_CHUNK)));
          }
          if (error) break;
          for (const row of (data ?? []) as { id: string; seat_allocations: SeatAllocation[] | null; is_no_ac?: boolean | null; seat_transfers?: SeatTransfer[] | null }[]) {
            if (Array.isArray(row.seat_allocations) && row.seat_allocations.length > 0) {
              serverAllocations.set(row.id, row.seat_allocations);
              if (columns.includes('seat_transfers')) {
                serverTransfers.set(row.id, Array.isArray(row.seat_transfers) ? row.seat_transfers : []);
              }
            }
            if (typeof row.is_no_ac === 'boolean') serverNoAc.set(row.id, row.is_no_ac);
          }
        }
      } catch { /* allocations kept on the device */ }

      // Convoys: their amount, expenses and number of passengers (the seats left are sold here)
      const serverConvoys = await fetchConvoysOfSchedules(scheduleIds);

      // Departures new on this device: their tickets, baggage and expenses are read whatever the fingerprints
      const freshDeparts = new Set<string>();
      for (const s of remoteSchedules) {
        const localRecord = mapRemoteScheduleToLocal(s as unknown as Record<string, unknown>);
        const plate = s.bus_id ? plates.get(s.bus_id) : undefined;
        const driverName = s.driver_id ? drivers.get(s.driver_id) : undefined;
        const existing = await (db.departs as any).get(s.id);
        const convoy: DepartConvoy | undefined = serverConvoys?.get(s.id) ?? existing?.convoy;
        if (convoy) {
          localRecord.convoy = convoy;
          Object.assign(localRecord, convoySeatRange(Number(localRecord.seats_from), Number(localRecord.seats_capacity), convoy.passengers));
        }
        if (existing) {
          // A past-day departure already closed on this device stays closed, even if the
          // server has not closed it yet (its nightly closing may not have run) — unless the
          // admin re-opened it: the guichet then sees it open and can correct it. A closing
          // made here and not sent yet is kept too.
          const reopenedByAdmin = Boolean(localRecord.reopened_at) && localRecord.cloture === false;
          const keepClosed = existing.cloture && (
            pendingDeparts.has(s.id) ||
            (String(localRecord.departure_date) < todayStr && !reopenedByAdmin)
          );
          await (db.departs as any).put({
            ...existing,
            ...localRecord,
            ...(keepClosed ? { cloture: true, status: existing.status, cloture_at: existing.cloture_at } : {}),
            mt_ticket: existing.mt_ticket,
            mt_bagage: existing.mt_bagage,
            tot_depense: existing.tot_depense,
            solde: existing.mt_ticket + existing.mt_bagage - existing.tot_depense,
            caisse: existing.mt_ticket + existing.mt_bagage - existing.tot_depense,
            // The device's allocations while a change made here is not sent yet; else the server's
            seat_allocations: pendingDeparts.has(s.id)
              ? existing.seat_allocations
              : (serverAllocations.get(s.id) ?? existing.seat_allocations),
            // Transfers are recorded on the server only (never queued on the device): its list wins
            seat_transfers: serverTransfers.get(s.id) ?? existing.seat_transfers,
            // Non climatisé: the device's choice while a change made here is not sent yet; else the server's
            is_no_ac: pendingDeparts.has(s.id)
              ? existing.is_no_ac === true
              : (serverNoAc.get(s.id) ?? existing.is_no_ac === true),
            // Numbering and capacity from the server (bus « vendu à partir de », number of
            // seats): this also gives back the seat lost by the departures created before (2 to
            // 63 for 63 seats). Kept as on the device while a change made here is not sent yet
            // (a bus changed offline), or if the server gives no number of seats.
            ...(pendingDeparts.has(s.id) || (!convoy && !(Number(localRecord.seats_capacity) > 0))
              ? { seats_from: existing.seats_from ?? localRecord.seats_from, seats_total: existing.seats_total, seats_capacity: existing.seats_capacity }
              : { seats_from: localRecord.seats_from, seats_total: localRecord.seats_total, seats_capacity: localRecord.seats_capacity }),
            bus_plate: plate ?? existing.bus_plate,
            bus_name: plate ?? existing.bus_name,
            driver_name: driverName ?? existing.driver_name,
            convoyeur_id: existing.convoyeur_id,
            convoyeur_name: existing.convoyeur_name,
            apprenti_id: existing.apprenti_id,
            apprenti_name: existing.apprenti_name,
            other_station_id: existing.other_station_id,
            other_station_name: existing.other_station_name,
            ramassage_notified: existing.ramassage_notified,
            arrival_station_id: existing.arrival_station_id,
            is_ramassage: existing.is_ramassage ?? localRecord.is_ramassage,
            source: existing.source,
            breakdown_transfer: existing.breakdown_transfer ?? 0,
          });
        } else {
          freshDeparts.add(s.id);
          const allocations = serverAllocations.get(s.id);
          // A departure of another station shared with this one: named after its main station
          const mainAlloc = allocations?.find(a => a.station_id === s.departure_station_id);
          await (db.departs as any).put({
            ...localRecord,
            is_no_ac: serverNoAc.get(s.id) ?? false,
            ...(allocations ? { seat_allocations: allocations } : {}),
            ...(serverTransfers.has(s.id) ? { seat_transfers: serverTransfers.get(s.id) } : {}),
            ...(sharedIds.has(s.id) && mainAlloc ? { station_name: mainAlloc.station_name } : {}),
            bus_plate: plate ?? '',
            bus_name: plate ?? '',
            driver_name: driverName ?? '',
            // The server's creation time (that of the guichet that made it): the time of pulling
            // made a departure of another guichet look created now (closing of late departures)
            created_at: (localRecord.created_at as string | undefined) ?? trustedNowIso(),
            updated_at: trustedNowIso(),
            synced: true,
          });
        }
      }

      await removeDepartsGoneFromServer(stationId, fromStr, scheduleIds, sentBeforeRead, pendingDeparts);

      // Supabase returns at most 1 000 rows per request, and a busy station sells more than that
      // in a day: read the tickets page by page until the last one. If any page fails, nothing
      // below is updated, so a departure's cash total is never computed from a partial list.
      // Only columns that exist on `reservations`: the former list also asked for
      // loyalty_card_number (a column of `users`), so the request always failed and no ticket
      // sold on another counter ever reached this device — MT Ticket, Solde and Caisse stayed at 0.
      //
      // Only the departures whose tickets / baggage / expenses changed since the last reading are
      // read (see pos_sync_digest). The fingerprints are asked BEFORE the rows: a change made in
      // between is read now and seen again as a change next time, never missed.
      const digests = await fetchPullDigests(scheduleIds);
      const fullRead = withHistory || options?.full === true || !digests;
      const storedDigests = readPullDigests();
      const changedFor = (kind: keyof PullDigest) => (fullRead
        ? scheduleIds
        : scheduleIds.filter(id => {
          if (freshDeparts.has(id)) return true;
          const now = digests?.get(id);
          return !now || storedDigests[id]?.[kind] !== now[kind];
        }));
      const ticketIds = changedFor('t');
      const baggageIds = changedFor('b');
      // Once after the update of 17/12/2026: every expense read again, so that those deleted on the
      // server before it (read then, kept on the device) are removed too
      const chargesCleanupDone = (() => { try { return localStorage.getItem(CHARGES_CLEANUP_KEY) === '1'; } catch { return true; } })();
      const chargeIds = chargesCleanupDone ? changedFor('c') : scheduleIds;
      const ticketDeparts = new Set(ticketIds);

      const remoteReservations = await fetchRowsForSchedules(
        'reservations',
        'id, schedule_id, seat_numbers, total_price, total_seats, passenger_name, passenger_phone, status, booking_reference, destination_city_name, created_at',
        ticketIds,
      );

      if (remoteReservations) {
        const pendingTickets = await getPendingIds('tickets');

        // Tickets deleted on the server (deletion request executed by the admin): removed here too.
        // All the tickets of these departures were just read: one missing is no longer on the server.
        const remoteTicketIds = new Set(remoteReservations.map(r => String(r.id)));
        const pulledDeparts = ticketDeparts;
        // Not on a departure of the counter's former station: a server where the guichetier cannot
        // read the tickets other accounts sold there (migration 20261118200000 not run) would
        // have them taken for deleted
        const goneTickets = ((await db.tickets.toArray()) as TicketRecord[]).filter(t =>
          sentBeforeRead.tickets.has(t.id) &&
          pulledDeparts.has(t.depart_id) &&
          !formerIds.has(t.depart_id) &&
          t.synced !== false &&
          !pendingTickets.has(t.id) &&
          !remoteTicketIds.has(t.id),
        );
        if (goneTickets.length > 0) {
          // Removed only when the server confirms the ticket no longer exists: a ticket this
          // account may not read (or a read made with an expired session) is still a sale
          const stillTickets = await idsStillOnServer('reservations', goneTickets.map(t => t.id));
          if (stillTickets) {
            const deleted = goneTickets.filter(t => !stillTickets.has(t.id)).map(t => t.id);
            if (deleted.length > 0) await db.tickets.bulkDelete(deleted);
          }
        }

        for (const r of remoteReservations) {
          const id = String(r.id);
          // A local change not yet sent is more recent than the server copy
          if (pendingTickets.has(id)) continue;
          const ticketRecord = mapRemoteReservationToLocalTicket(r);
          const existingTicket = await (db.tickets as any).get(id);
          if (existingTicket) {
            if (existingTicket.synced === false) continue;
            // Only what the server knows: the fields kept on the device only (reduction, payment
            // method, original price, printing…) must not be reset to defaults.
            await (db.tickets as any).put({
              ...existingTicket,
              depart_id: ticketRecord.depart_id,
              seat_number: ticketRecord.seat_number,
              seat_numbers: ticketRecord.seat_numbers,
              passenger_name: ticketRecord.passenger_name,
              passenger_phone: ticketRecord.passenger_phone,
              price: ticketRecord.price,
              status: ticketRecord.status,
              destination: ticketRecord.destination || existingTicket.destination,
              updated_at: trustedNowIso(),
            });
          } else {
            await (db.tickets as any).put({ ...ticketRecord, created_at: r.created_at ?? trustedNowIso(), updated_at: trustedNowIso(), synced: true });
          }
        }

        // Shared departures: the station that sold each ticket (the ticket counts for it in the
        // bordereaux and the clôture). A database without the function: the seat rule, as before.
        const sharedIds = remoteSchedules
          .filter(s => ticketDeparts.has(s.id) && Array.isArray(serverAllocations.get(s.id)) && (serverAllocations.get(s.id)?.length ?? 0) > 0)
          .map(s => s.id);
        for (let i = 0; i < sharedIds.length; i += SCHEDULE_ID_CHUNK) {
          const { data: sellers, error: sellersError } = await supabase
            .rpc('get_reservation_seller_stations', { p_schedule_ids: sharedIds.slice(i, i + SCHEDULE_ID_CHUNK) });
          if (sellersError) break;
          for (const row of (sellers ?? []) as { reservation_id: string; station_id: string | null }[]) {
            if (!row.station_id) continue;
            const t = await (db.tickets as any).get(row.reservation_id);
            if (t && t.sold_station_id !== row.station_id) await (db.tickets as any).put({ ...t, sold_station_id: row.station_id });
          }
        }

        const breakdownMap = new Map<string, number>();
        for (let i = 0; i < scheduleIds.length; i += SCHEDULE_ID_CHUNK) {
          const { data: breakdownData } = await supabase
            .from('schedule_receipt_summary')
            .select('schedule_id, breakdown_transfer')
            .in('schedule_id', scheduleIds.slice(i, i + SCHEDULE_ID_CHUNK))
            .gt('breakdown_transfer', 0);
          for (const b of breakdownData ?? []) {
            breakdownMap.set(b.schedule_id, Number(b.breakdown_transfer ?? 0));
          }
        }

        for (const sid of scheduleIds) {
          if (!ticketDeparts.has(sid)) {
            // Tickets unchanged (not read again): only a change of the breakdown transfer applies
            const existing = await (db.departs as any).get(sid);
            const breakdownTransfer = breakdownMap.get(sid) ?? 0;
            const before = Number(existing?.breakdown_transfer ?? 0);
            if (existing && before !== breakdownTransfer) {
              const mtTicket = Number(existing.mt_ticket ?? 0) + before - breakdownTransfer;
              await (db.departs as any).put({
                ...existing,
                mt_ticket: mtTicket,
                breakdown_transfer: breakdownTransfer,
                solde: mtTicket + existing.mt_bagage - existing.tot_depense,
                caisse: mtTicket + existing.mt_bagage - existing.tot_depense,
                updated_at: trustedNowIso(),
              });
            }
            continue;
          }
          const activeTickets = remoteReservations
            .filter(r => r.schedule_id === sid && r.status !== 'annulee');
          // Seats, not reservations: a grouped reservation holds several seats
          const newSeatsSold = activeTickets.reduce((sum, t) => sum + Math.max(1, Number(t.total_seats ?? 1)), 0);
          const grossMtTicket = activeTickets.reduce((sum, t) => sum + Number(t.total_price ?? 0), 0);
          const breakdownTransfer = breakdownMap.get(sid) ?? 0;
          const newMtTicket = grossMtTicket - breakdownTransfer;
          const existing = await (db.departs as any).get(sid);
          if (existing) {
            await (db.departs as any).put({
              ...existing,
              seats_sold: newSeatsSold,
              mt_ticket: newMtTicket,
              breakdown_transfer: breakdownTransfer,
              solde: newMtTicket + existing.mt_bagage - existing.tot_depense,
              caisse: newMtTicket + existing.mt_bagage - existing.tot_depense,
              updated_at: trustedNowIso(),
            });
          }
        }
      }

      const baggageOk = await syncBaggageFromServer(baggageIds);
      const chargesOk = await syncChargesFromServer(chargeIds);
      if (chargesOk && !chargesCleanupDone) { try { localStorage.setItem(CHARGES_CLEANUP_KEY, '1'); } catch { /* read again next time */ } }

      // Fingerprints kept for the next reading: those of the tables read without error only (a
      // failed table keeps its former fingerprint and is read again next time)
      if (digests) {
        const next: Record<string, PullDigest> = Object.keys(storedDigests).length > PULL_DIGEST_MAX ? {} : { ...storedDigests };
        for (const id of scheduleIds) {
          const now = digests.get(id);
          if (!now) continue;
          const before = storedDigests[id] ?? {};
          next[id] = {
            t: remoteReservations ? now.t : before.t,
            b: baggageOk ? now.b : before.b,
            c: chargesOk ? now.c : before.c,
          };
        }
        writePullDigests(next);
      }

      const complete = Boolean(remoteReservations && baggageOk && chargesOk);
      if (!complete) return { ok: false, reason: 'incomplete' };
      if (withHistory) markHistorySyncDone(stationId, todayStr);
    } else {
      // No departure at all on the server for this station from fromStr on: the ones deleted there
      // (the last departure of the day deleted by the admin) must still leave the device. They were
      // only removed while handling a non-empty list, so the last one deleted stayed at the guichet.
      await removeDepartsGoneFromServer(stationId, fromStr, [], sentBeforeRead, await getPendingIds('departs'));
      if (withHistory) markHistorySyncDone(stationId, todayStr);
    }
    markServerSyncDone(stationId);
    return { ok: true };
  } catch (err) {
    console.warn('[sync] Failed to sync from server:', err);
    return { ok: false, reason: 'error' };
  }
}

/**
 * Baggage recorded on another device (another counter, the TPE) was never pulled: the MT Bagage
 * column only counted the baggage sold on this device. Returns false if the server could not be read.
 */
async function syncBaggageFromServer(scheduleIds: string[]): Promise<boolean> {
  const rows = await fetchRowsForSchedules('baggage_tickets', '*', scheduleIds);
  if (!rows) return false;
  const pending = await getPendingIds('bagages');
  for (const row of rows) {
    const id = String(row.id);
    if (pending.has(id)) continue;
    const remote = mapRemoteBaggageToLocal(row);
    const existing = await db.bagages.get(id);
    if (existing) {
      if (existing.synced === false) continue;
      // What the server holds wins: the payment (paid at the TPE) and every field an authorised
      // change request may correct (owner, phone, destination, seat, bus, departure, value —
      // 30/11/2026: a corrected baggage kept its old owner or destination on the guichet). The
      // fields kept on the device only (printing, ticket flags) stay as they are.
      await db.bagages.put({
        ...existing,
        depart_id: (remote.depart_id as string | null) || existing.depart_id,
        destination: (remote.destination as string) || existing.destination,
        owner_name: (remote.owner_name as string) || existing.owner_name,
        owner_phone: (remote.owner_phone as string) || existing.owner_phone,
        linked_seat_number: (remote.linked_seat_number as string | undefined) ?? existing.linked_seat_number,
        car_plate: (remote.car_plate as string) || existing.car_plate,
        declared_value: Number(remote.declared_value ?? existing.declared_value ?? 0),
        price: remote.price,
        payment_status: remote.payment_status,
        paid_at: remote.paid_at ?? existing.paid_at,
        paid_by: remote.paid_by ?? existing.paid_by,
        sold_by: existing.sold_by ?? remote.sold_by,
        description: remote.description,
        updated_at: trustedNowIso(),
      } as BagageRecord);
    } else {
      await db.bagages.put({
        ...remote,
        created_at: row.created_at ?? trustedNowIso(),
        updated_at: trustedNowIso(),
        synced: true,
      } as unknown as BagageRecord);
    }
  }
  return true;
}

/**
 * Expenses of the departures from the server. One expense per departure and type (audit M3): the
 * server's amount is the one that counts (modified on another device of the counter, or
 * corrected at the office), unless the device has a change of it not sent yet. Former entries
 * of a type added up on the device are replaced by the server's expense. The departures'
 * Tot Dépense, Solde and Caisse are then computed again. Returns false if the server could not
 * be read.
 */
async function syncChargesFromServer(scheduleIds: string[]): Promise<boolean> {
  const rows = await fetchRowsForSchedules('counter_charges', '*', scheduleIds);
  if (!rows) return false;
  const pending = await getPendingIds('depenses');
  const local = (await db.depenses.toArray()).filter(d => d.description !== '__deleted__');
  const localIds = new Set(local.map(d => d.id));
  const touched = new Set<string>();

  // Server expenses by departure and type
  const groups = new Map<string, Record<string, unknown>[]>();
  for (const row of rows) {
    if (row.status === 'rejete') continue;
    const key = `${row.schedule_id}|${row.charge_type}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }

  for (const group of groups.values()) {
    if (group.length > 1) {
      // Several « autres » recorded before the rule: added as they are, until one is modified
      for (const row of group) {
        if (localIds.has(String(row.id)) || pending.has(String(row.id))) continue;
        await db.depenses.put({ ...mapRemoteChargeToLocal(row), created_at: row.created_at ?? trustedNowIso(), updated_at: trustedNowIso(), synced: true } as unknown as DepenseRecord);
        touched.add(String(row.schedule_id));
      }
      continue;
    }
    const row = group[0];
    const id = String(row.id);
    const chargeType = String(row.charge_type);
    const same = local.filter(d => d.depart_id === row.schedule_id && normalizeExpenseType(d.type ?? d.label) === chargeType);
    // A change made on the device and not sent yet wins until it is sent
    if (pending.has(id) || same.some(d => pending.has(d.id))) continue;
    const remote = mapRemoteChargeToLocal(row) as unknown as DepenseRecord;

    if (same.length === 1 && same[0].id === id) {
      const mine = same[0];
      if (mine.amount === remote.amount && mine.description === remote.description && mine.expense_date === remote.expense_date) continue;
      await db.depenses.put({ ...mine, amount: remote.amount, description: remote.description, expense_date: remote.expense_date || mine.expense_date, updated_at: trustedNowIso(), synced: true });
    } else {
      await db.transaction('rw', db.depenses, async () => {
        await db.depenses.bulkDelete(same.map(d => d.id));
        await db.depenses.put({ ...remote, created_at: (row.created_at as string) ?? trustedNowIso(), updated_at: trustedNowIso(), synced: true } as DepenseRecord);
      });
    }
    touched.add(String(row.schedule_id));
  }

  // Expenses deleted on the server (deletion request executed by the admin): removed here too. All
  // the expenses of these departures were just read; one missing is removed only once the server
  // confirms it no longer exists, and never one not sent yet. Kept on the device, it was still
  // printed on the bordereau (17/12/2026, Attécoubé, departure Attécoubé – Odienné: 6 000 + 7 000
  // entered on the wrong departure, deleted by a change request, still on the bordereau).
  const remoteIds = new Set(rows.map(r => String(r.id)));
  const readDeparts = new Set(scheduleIds);
  const pendingNow = await getPendingIds('depenses');
  const gone = ((await db.depenses.toArray()) as DepenseRecord[]).filter(d =>
    readDeparts.has(d.depart_id) &&
    !remoteIds.has(d.id) &&
    !pending.has(d.id) && !pendingNow.has(d.id) &&
    d.synced !== false &&
    d.description !== '__deleted__');
  if (gone.length > 0) {
    const still = await idsStillOnServer('counter_charges', gone.map(d => d.id));
    if (still) {
      const deleted = gone.filter(d => !still.has(d.id));
      if (deleted.length > 0) {
        await db.depenses.bulkDelete(deleted.map(d => d.id));
        for (const d of deleted) touched.add(d.depart_id);
      }
    }
  }

  // Tot Dépense, Solde and Caisse of the departures whose expenses changed (device only)
  for (const departId of touched) {
    const depart = await db.departs.get(departId);
    if (!depart) continue;
    const total = (await db.depenses.where('depart_id').equals(departId).toArray())
      .filter(d => d.description !== '__deleted__')
      .reduce((sum, d) => sum + Number(d.amount || 0), 0);
    if (total === depart.tot_depense) continue;
    await db.departs.put({ ...depart, tot_depense: total, solde: depart.mt_ticket - total, caisse: depart.mt_ticket - total });
  }
  return true;
}

// Ensure auth store is initialized (side-effect import to avoid tree-shaking)
void useAuthStore;
