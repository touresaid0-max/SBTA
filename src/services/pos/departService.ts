import { type DepartRecord, type SeatAllocation, type SeatTransfer, type TicketRecord } from './db';
import { localInsert, localUpdate, getAll, getById, getByDeparts } from './offlineStore';
import { enqueueInsert, isOnline } from './syncEngine';
import { getReferentiel, SECONDARY_STATIONS_READY } from './referentiels';
import { supabase } from '@/services/supabase';
import { trustedNow, trustedNowIso } from '@/services/offline/deviceClock';
import { uuidV4 } from '@/utils/uuid';

export type { DepartRecord, SeatAllocation, SeatTransfer };

/** base_price: tarif standard (climatisé); base_price_no_ac: tarif non climatisé (null: no sale on a
 *  departure « Non climatisé ») */
export interface LigneRef { id: string; name: string; origin_station_id: string; destination_station_id: string; destination_city_id?: string; base_price: number; base_price_no_ac?: number | null; is_active: boolean }
export interface VehiculeRef { id: string; plate_number: string; capacity: number; company_id: string; status: string; brand?: string; model?: string; seats_sold_from?: number }
export interface ChauffeurRef { id: string; full_name: string; email: string; role: string; employee_id?: string; phone?: string }
/** sequential_departure_numbers: the station numbers its departures of the day #1, #2, #3… whatever
 *  the line or the counter (admin › Gares); otherwise each line has its own numbers */
export interface GareRef { id: string; name: string; city: string; city_id: string; agency_code: string; is_active: boolean; sequential_departure_numbers?: boolean }

export async function getLignes(): Promise<LigneRef[]> {
  return getReferentiel<LigneRef>('lignes');
}

export async function getAssignedRouteIds(counterId: string): Promise<string[]> {
  try {
    const { data, error } = await supabase
      .from('counter_routes')
      .select('route_id')
      .eq('counter_id', counterId);
    if (error) throw error;
    return (data ?? []).map(r => r.route_id as string);
  } catch {
    return [];
  }
}
export async function getVehicules(): Promise<VehiculeRef[]> {
  return getReferentiel<VehiculeRef>('vehicules');
}
export async function getChauffeurs(): Promise<ChauffeurRef[]> {
  // The list holds the convoyeurs too (01/01/2027): a single download, split by role
  return (await getReferentiel<ChauffeurRef>('chauffeurs')).filter(c => c.role !== 'convoyeur');
}
/** Convoyeurs of the ramassages, created by the administrator (role « convoyeur ») */
export async function getConvoyeurs(): Promise<ChauffeurRef[]> {
  return (await getReferentiel<ChauffeurRef>('chauffeurs')).filter(c => c.role === 'convoyeur');
}
export async function getGares(): Promise<GareRef[]> {
  return getReferentiel<GareRef>('gares');
}

export interface RouteSecondaryStationRef { route_id: string; station_id: string; secondary_route_id?: string | null }

/**
 * The route a secondary station sells on, for a departure of `routeId` loaded there: its
 * secondary route linked to that station (one assigned to the guichet first). null when there is
 * none: the departure's own route is used.
 */
export async function getSaleRouteForStation(
  routeId: string | undefined,
  stationId: string | undefined,
  preferredRouteIds: string[] = [],
): Promise<string | null> {
  if (!routeId || !stationId) return null;
  const rows = await getReferentiel<RouteSecondaryStationRef>('route_secondary_stations').catch(() => []);
  const candidates = rows
    .filter(r => r.route_id === routeId && r.station_id === stationId && r.secondary_route_id)
    .map(r => r.secondary_route_id as string)
    .sort();
  if (candidates.length === 0) return null;
  const preferred = new Set(preferredRouteIds);
  return candidates.find(id => preferred.has(id)) ?? candidates[0];
}

/**
 * Stations allowed as « Gare de vente secondaire », per route: the stations of the route's
 * secondary routes (admin › Itinéraires). null when this is not known (server without the
 * secondary routes, or list never read on this device): every station is then offered, as before.
 */
export async function getSecondaryStationsByRoute(): Promise<Map<string, Set<string>> | null> {
  const rows = await getReferentiel<{ route_id: string; station_id: string }>('route_secondary_stations').catch(() => []);
  if (!rows.some(r => r.route_id === SECONDARY_STATIONS_READY)) return null;
  const byRoute = new Map<string, Set<string>>();
  for (const r of rows) {
    if (!r.station_id || r.route_id === SECONDARY_STATIONS_READY) continue;
    if (!byRoute.has(r.route_id)) byRoute.set(r.route_id, new Set());
    byRoute.get(r.route_id)!.add(r.station_id);
  }
  return byRoute;
}

// ── Departure and line numbers (audit m6) ──
// Each counter numbers its own departures of the day (n° de départ) and, per line, its line
// departures (n° de ligne). They were computed from the departures kept on THIS device only: a
// second device on the same counter, or a new device, gave a number already used. The database
// refuses a departure number used twice by a counter on the same day (departure_sequence): the
// whole departure, and the tickets sold on it, were then refused.
// Online, the numbers already used on the server are now taken into account. Offline, the device
// keeps its own count, and the database gives the next free number if it was taken meanwhile
// (migration 20261104150000_departure_numbers_server_safe.sql); the device gets it at the next sync.

function nextDay(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** Highest numbers already used on the server for this counter (or station) and day; null offline. */
async function serverMaxNumbers(
  stationId: string,
  counterId: string | undefined,
  departureDate: string | undefined,
  routeId?: string,
  withoutCancelled = false,
): Promise<{ departure: number; route: number } | null> {
  if (!isOnline() || !departureDate) return null;
  try {
    let query = supabase
      .from('schedules')
      .select('departure_number, route_number, route_id, status')
      .eq('departure_station_id', stationId)
      .gte('departure_datetime', `${departureDate}T00:00:00`)
      .lt('departure_datetime', `${nextDay(departureDate)}T00:00:00`);
    if (counterId) query = query.eq('counter_id', counterId);
    const { data, error } = await query;
    if (error || !data) return null;
    const rows = (data as Array<{ departure_number: number | null; route_number: number | null; route_id: string | null; status: string | null }>)
      .filter(r => !withoutCancelled || r.status !== 'annule');
    return {
      departure: Math.max(0, ...rows.map(r => r.departure_number ?? 0)),
      route: Math.max(0, ...rows.filter(r => !routeId || r.route_id === routeId).map(r => r.route_number ?? 0)),
    };
  } catch {
    return null; // the device's own count is used
  }
}

export async function nextDepartureNumber(stationId: string, counterId?: string, departureDate?: string): Promise<number> {
  const all = await getAll<DepartRecord>('departs');
  let stationDeparts = all.filter(d => d.station_id === stationId && d.departure_date === departureDate);
  if (counterId) {
    stationDeparts = stationDeparts.filter(d => d.counter_id === counterId);
  }
  const localMax = Math.max(0, ...stationDeparts.map(d => d.departure_number ?? 0));
  const server = await serverMaxNumbers(stationId, counterId, departureDate);
  return Math.max(localMax, server?.departure ?? 0) + 1;
}

/** Cancelled departure (flag or status kept on the device) */
function isCancelledDepart(d: DepartRecord): boolean {
  return d.cancelled === true || (d.status as string | undefined) === 'cancelled' || (d.status as string | undefined) === 'annule';
}

/** The station numbers its departures continuously (admin › Gares), not per line */
export async function isSequentialNumberingStation(stationId: string): Promise<boolean> {
  try {
    const gares = await getGares();
    return gares.find(g => g.id === stationId)?.sequential_departure_numbers === true;
  } catch {
    return false;
  }
}

export async function nextRouteNumber(stationId: string, routeId: string, counterId?: string, departureDate?: string): Promise<number> {
  // Continuous numbering: after the highest number of the station's departures of the day, all
  // lines and all counters together (ADJAME-DIVO: #1, #2, #3… instead of #1 on each line)
  const sequential = await isSequentialNumberingStation(stationId);
  const all = await getAll<DepartRecord>('departs');
  let routeDeparts = all.filter(d => d.station_id === stationId && (sequential || d.route_id === routeId) && d.departure_date === departureDate);
  if (counterId && !sequential) {
    routeDeparts = routeDeparts.filter(d => d.counter_id === counterId);
  }
  // Per line, the cancelled departures no longer take a number (11/12/2026): after #1, #2, #3 and
  // two cancelled departures the next one is #4, not #6 (Soubré, 10/12/2026). The stations with
  // continuous numbering (ADJAME-DIVO) keep their own rule.
  if (!sequential) routeDeparts = routeDeparts.filter(d => !isCancelledDepart(d));
  const localMax = Math.max(0, ...routeDeparts.map(d => d.route_number ?? 0));
  const server = sequential
    ? await serverMaxNumbers(stationId, undefined, departureDate)
    : await serverMaxNumbers(stationId, counterId, departureDate, routeId, true);
  return Math.max(localMax, server?.route ?? 0) + 1;
}

export async function createDepart(
  data: Omit<DepartRecord, 'id' | 'created_at' | 'updated_at' | 'synced' | 'departure_number' | 'route_number' | 'seats_sold' | 'cloture' | 'mt_ticket' | 'mt_bagage' | 'tot_depense' | 'solde' | 'caisse' | 'confirmed' | 'cancelled'>,
): Promise<DepartRecord> {
  const departureNumber = await nextDepartureNumber(data.station_id, data.counter_id, data.departure_date);
  const routeNumber = await nextRouteNumber(data.station_id, data.route_id, data.counter_id, data.departure_date);

  return localInsert<DepartRecord>('departs', {
    ...data,
    departure_number: departureNumber,
    route_number: routeNumber,
    seats_sold: 0,
    cloture: false,
    mt_ticket: 0,
    mt_bagage: 0,
    tot_depense: 0,
    solde: 0,
    caisse: 0,
    confirmed: false,
    cancelled: false,
  });
}

export async function updateDepart(
  id: string,
  patch: Partial<DepartRecord>,
): Promise<DepartRecord | null> {
  return localUpdate<DepartRecord>('departs', id, patch);
}

export async function renumberDepartsAfterCancellation(
  cancelledDepart: DepartRecord,
): Promise<void> {
  // Continuous numbering: the numbers follow each other across all the station's lines
  const sequential = await isSequentialNumberingStation(cancelledDepart.station_id);
  const all = await getAll<DepartRecord>('departs');
  const siblings = all
    .filter(d =>
      d.id !== cancelledDepart.id &&
      (sequential || d.route_id === cancelledDepart.route_id) &&
      // Per line, each counter has its own numbers: another counter's departures keep theirs
      (sequential || !cancelledDepart.counter_id || d.counter_id === cancelledDepart.counter_id) &&
      d.station_id === cancelledDepart.station_id &&
      d.departure_date === cancelledDepart.departure_date &&
      !isCancelledDepart(d),
    )
    .sort((a, b) => (a.route_number ?? 0) - (b.route_number ?? 0));

  let nextNumber = 1;
  for (const d of siblings) {
    if ((d.route_number ?? 0) !== nextNumber) {
      await localUpdate<DepartRecord>('departs', d.id, { route_number: nextNumber });
      try {
        await supabase
          .from('departure_sequence')
          .update({ departure_order: nextNumber, departure_number: nextNumber })
          .eq('schedule_id', d.id);
      } catch { /* offline: local-only renumber */ }
    }
    nextNumber++;
  }
}

/**
 * Whether a counter works on this departure: its own departures, and those of another station
 * shared with its station (« Charger dans une autre gare »), which belong to a counter of the
 * main station. The list, the sale and the baggage screens use the same rule: the list showed a
 * shared departure, but the sale refused it (« Ce départ n'est pas affecté à votre guichet »).
 */
export function isDepartForCounter(d: DepartRecord, stationId?: string | null, counterId?: string | null): boolean {
  if (!counterId || !d.counter_id || d.counter_id === counterId) return true;
  return !!stationId && d.station_id !== stationId && (d.seat_allocations?.some(a => a.station_id === stationId) ?? false);
}

/**
 * A departure this counter made at another station, before the admin moved the counter (guichet
 * BLANDINE: Gare Yopougon until 17/11/2026, then YOP-DALOA). Shown at the guichet with its figures,
 * read only: the guichetière keeps her former departures, tickets and bordereaux.
 */
export function isFormerStationDepart(d: DepartRecord, stationId?: string | null, counterId?: string | null): boolean {
  return !!stationId && !!counterId && d.counter_id === counterId && d.station_id !== stationId &&
    !(d.seat_allocations?.some(a => a.station_id === stationId) ?? false) &&
    d.other_station_id !== stationId;
}

/** The station whose share of a departure the guichet shows: its former one for such a departure */
export function scopeStationFor(d: DepartRecord, stationId?: string, counterId?: string): string | undefined {
  return isFormerStationDepart(d, stationId, counterId) ? d.station_id : stationId;
}

export async function getAllDeparts(stationId?: string, counterId?: string): Promise<DepartRecord[]> {
  const all = await getAll<DepartRecord>('departs');
  let result = all;
  if (stationId) {
    result = result.filter(d =>
      d.station_id === stationId ||
      (d.seat_allocations?.some(a => a.station_id === stationId) ?? false) ||
      d.other_station_id === stationId ||
      // Made by this counter at its former station
      (!!counterId && d.counter_id === counterId),
    );
  }
  if (counterId) {
    result = result.filter(d => d.counter_id === counterId || isDepartForCounter(d, stationId, counterId));
  }
  return result;
}

export async function getDepartById(id: string): Promise<DepartRecord | undefined> {
  // By its key: called several times per sale, it read every departure kept on the device
  return id ? getById<DepartRecord>('departs', id) : undefined;
}

/**
 * On a shared departure, the tickets that count for a station: the ones its counters sold (the
 * cash is there), as in the reports (« le billet va à la gare qui l'a vendu », 18/11/2026); a
 * ticket whose seller station is unknown, or not one of the departure's stations, by its seat.
 * Not shared: every ticket. Cancelled tickets are left to the caller.
 */
export function ticketsOfStation<T extends { seat_number: number; sold_station_id?: string | null }>(
  tickets: T[], d: DepartRecord, stationId: string,
): T[] {
  if (!d.seat_allocations || d.seat_allocations.length === 0) return tickets;
  const stations = new Set<string>([d.station_id, ...d.seat_allocations.map(a => a.station_id)]);
  // Seller unknown: the station holding the seat (after the transfers)
  const mine = new Set(stationSeatsNow(d, stationId));
  return tickets.filter(t => {
    if (t.sold_station_id && stations.has(t.sold_station_id)) return t.sold_station_id === stationId;
    return mine.has(t.seat_number);
  });
}

/** Seats of the station now: its range, less the seats given, plus the seats received */
export function seatsAllocatedForStation(d: DepartRecord, stationId: string): number {
  return stationSeatsNow(d, stationId).length;
}

export function seatsVendusForStation(tickets: import('./db').TicketRecord[], d: DepartRecord, stationId: string): number {
  const sold = ticketsOfStation(tickets.filter(t => t.depart_id === d.id && t.status !== 'cancelled'), d, stationId);
  if (stationSeatsNow(d, stationId).length === 0 && sold.length === 0) return d.seats_sold;
  return sold.length;
}

/** Seats the station holds now (its own and the ones received) that hold a ticket, whoever sold it */
function seatsTakenForStation(tickets: import('./db').TicketRecord[], d: DepartRecord, stationId: string): number {
  const mine = new Set(stationSeatsNow(d, stationId));
  const seats = new Set<number>();
  for (const t of tickets) {
    if (t.depart_id !== d.id || t.status === 'cancelled') continue;
    if (mine.has(t.seat_number)) seats.add(t.seat_number);
  }
  return seats.size;
}

/**
 * Last seat number of a bus of `capacity` seats numbered from `seatsFrom` (bus setting « vendu à
 * partir de »). The number of seats stays the capacity: only the numbering moves (63 seats from
 * n°2 → 2 to 64). It used to be the capacity itself: a bus sold from n°2 lost a seat (2 to 63).
 */
export function lastSeatNumber(seatsFrom: number | undefined, capacity: number): number {
  return Math.max(1, seatsFrom || 1) + Math.max(0, capacity) - 1;
}

/** Number of seats of a departure (its seat numbers from seats_from to seats_total) */
export function seatsCommercialisables(d: DepartRecord): number {
  const sellableFrom = Math.max(1, d.seats_from || 1);
  return Math.max(0, d.seats_total - sellableFrom + 1);
}

/**
 * A convoy shown among the departures (17/12/2026): seats are left to sell, and it has its number.
 * The full convoys, and the ones recorded before, stay in the Convoi screen only.
 */
export function isConvoyOnSale(d: DepartRecord): boolean {
  return !!d.convoy && (d.route_number ?? 0) > 0 && seatsCommercialisables(d) > 0;
}

/** Amount and expenses of the convoy to count on this departure: once for a round trip, on the outward leg */
export function convoyMoney(d: DepartRecord): { amount: number; ratio: number; carburant: number; peage: number; autres: number; charges: number } {
  if (!isConvoyOnSale(d)) return { amount: 0, ratio: 0, carburant: 0, peage: 0, autres: 0, charges: 0 };
  return convoyEntered(d);
}

/** The same for any convoy, full ones included (Dépenses screen) */
export function convoyEntered(d: DepartRecord): { amount: number; ratio: number; carburant: number; peage: number; autres: number; charges: number } {
  const c = d.convoy;
  if (!c || c.is_return) return { amount: 0, ratio: 0, carburant: 0, peage: 0, autres: 0, charges: 0 };
  return { amount: c.amount, ratio: c.ratio, carburant: c.carburant, peage: c.peage, autres: c.autres, charges: c.ratio + c.carburant + c.peage + c.autres };
}

export function seatsLibres(d: DepartRecord): number {
  return Math.max(0, seatsCommercialisables(d) - d.seats_sold);
}

export function seatsLibresForStation(tickets: import('./db').TicketRecord[], d: DepartRecord, stationId: string): number {
  // Free seats: the station's seats without a ticket (a ticket sold here on another station's seat
  // does not free one of ours)
  const allocated = seatsAllocatedForStation(d, stationId);
  return Math.max(0, allocated - seatsTakenForStation(tickets, d, stationId));
}

export function computeSolde(d: DepartRecord): number {
  return d.mt_ticket + d.mt_bagage - d.tot_depense;
}

export interface StationScopedTotals {
  /** Tickets sold, plus the amount of the convoy (convoy_amount) */
  mt_ticket: number;
  mt_bagage: number;
  tot_depense: number;
  solde: number;
  caisse: number;
  tickets_count: number;
  bagages_count: number;
  scoped: boolean;
  /** Part of mt_ticket and of tot_depense that comes from the convoy */
  convoy_amount: number;
  convoy_charges: number;
}

export function computeStationScopedTotals(
  depart: DepartRecord,
  tickets: import('./db').TicketRecord[],
  bagages: import('./db').BagageRecord[],
  depenses: import('./db').DepenseRecord[],
  stationId: string | undefined,
): StationScopedTotals {
  const hasAllocations = !!(depart.seat_allocations && depart.seat_allocations.length > 0);
  // The convoy belongs to the station that recorded it
  const convoy = !stationId || stationId === depart.station_id ? convoyMoney(depart) : { amount: 0, charges: 0 };

  if (!stationId || !hasAllocations) {
    const totDepense = convoy.charges + depenses
      .filter(d => d.depart_id === depart.id && d.description !== '__deleted__')
      .reduce((s, d) => s + d.amount, 0);
    const ticketsForDepart = tickets.filter(t => t.depart_id === depart.id && t.status !== 'cancelled');
    const bagagesForDepart = bagages.filter(b => b.depart_id === depart.id && b.description !== '__deleted__' && b.payment_status !== 'en_attente');
    const grossTicket = ticketsForDepart.reduce((s, t) => s + t.price, 0);
    const breakdownTransfer = depart.breakdown_transfer ?? 0;
    const mtTicket = convoy.amount + grossTicket - breakdownTransfer;
    const mtBagage = bagagesForDepart.reduce((s, b) => s + b.price, 0);
    return {
      mt_ticket: mtTicket,
      mt_bagage: mtBagage,
      tot_depense: totDepense,
      solde: mtTicket - totDepense,
      caisse: mtTicket - totDepense,
      tickets_count: ticketsForDepart.length,
      bagages_count: bagagesForDepart.length,
      scoped: false,
      convoy_amount: convoy.amount,
      convoy_charges: convoy.charges,
    };
  }

  const stationTickets = ticketsOfStation(
    tickets.filter(t => t.depart_id === depart.id && t.status !== 'cancelled'), depart, stationId);
  const stationTicketIds = new Set(stationTickets.map(t => t.id));

  const primaryStationId = depart.station_id;
  const stationBagages = bagages.filter(b => {
    if (b.depart_id !== depart.id) return false;
    if (b.description === '__deleted__') return false;
    if (b.payment_status === 'en_attente') return false;
    if (b.ticket_id && stationTicketIds.has(b.ticket_id)) return true;
    if (b.ticket_id) return false;
    return stationId === primaryStationId;
  });

  const stationDepenses = depenses.filter(d =>
    d.depart_id === depart.id &&
    d.description !== '__deleted__' &&
    d.station_id === stationId,
  );

  const grossTicket = stationTickets.reduce((s, t) => s + t.price, 0);
  const breakdownTransfer = depart.breakdown_transfer ?? 0;
  const mtTicket = convoy.amount + grossTicket - breakdownTransfer;
  const mtBagage = stationBagages.reduce((s, b) => s + b.price, 0);
  const totDepense = convoy.charges + stationDepenses.reduce((s, d) => s + d.amount, 0);

  return {
    mt_ticket: mtTicket,
    mt_bagage: mtBagage,
    tot_depense: totDepense,
    solde: mtTicket - totDepense,
    caisse: mtTicket - totDepense,
    tickets_count: stationTickets.length,
    bagages_count: stationBagages.length,
    scoped: true,
    convoy_amount: convoy.amount,
    convoy_charges: convoy.charges,
  };
}

export async function cloturerDepart(
  departId: string,
  userName?: string,
): Promise<DepartRecord | null> {
  const existing = (await getAll<DepartRecord>('departs')).find(d => d.id === departId) ?? null;
  const updated = await localUpdate<DepartRecord>('departs', departId, {
    cloture: true,
    cloture_at: trustedNowIso(),
    cloture_by: userName,
  });

  if (existing?.is_ramassage && !existing.ramassage_notified) {
    // The destination station must learn that this bus will pass by for a ramassage. The
    // notification was written straight to the server: closing the departure without network lost
    // it for good. It now goes through the sending queue, after the departure itself, and the
    // destination is found in the lists kept on the device.
    const [lignes, gares] = await Promise.all([getLignes(), getGares()]);
    let arrivalStationId = existing.arrival_station_id;
    if (!arrivalStationId && existing.route_id) {
      const route = lignes.find(l => l.id === existing.route_id);
      arrivalStationId = route?.destination_station_id
        || gares
          .filter(g => g.is_active !== false && g.city_id === route?.destination_city_id)
          .sort((a, b) => a.name.localeCompare(b.name))[0]?.id;
    }

    if (!arrivalStationId) {
      // No destination station found; cannot send notification
      return updated;
    }

    const notificationId = uuidV4();
    await enqueueInsert('ramassages', {
      id: notificationId,
      rows: [{
        id: notificationId,
        local_depart_id: existing.id,
        schedule_id: existing.id,
        route_id: existing.route_id || null,
        route_name: existing.route_name ?? null,
        departure_number: existing.departure_number ?? null,
        bus_id: existing.bus_id || null,
        bus_registration: existing.bus_plate || existing.bus_name || null,
        driver_name: existing.driver_name ?? null,
        // Only when one was chosen: the column exists once the convoyeur script has run (01/01/2027)
        ...(existing.convoyeur_name ? { convoyeur_id: existing.convoyeur_id ?? null, convoyeur_name: existing.convoyeur_name } : {}),
        departure_datetime: existing.departure_datetime ?? null,
        seats_total: existing.seats_total ?? null,
        seats_sold: existing.seats_sold ?? null,
        company_id: existing.company_id ?? null,
        origin_station_id: existing.station_id || null,
        origin_station_name: gares.find(g => g.id === existing.station_id)?.name ?? existing.station_name ?? null,
        destination_station_id: arrivalStationId,
        destination_station_name: gares.find(g => g.id === arrivalStationId)?.name ?? null,
        status: 'pending',
        created_at: trustedNowIso(),
      }],
    });

    // is_ramassage lets the destination station identify the departure; both are sent by the queue
    await localUpdate<DepartRecord>('departs', departId, {
      is_ramassage: true,
      ramassage_notified: true,
      arrival_station_id: arrivalStationId,
    });
  }

  return updated;
}

// Departures of other stations loaded in this one. They belong to a counter of the other station:
// keeping only this counter's departures (as before) left the list empty on every other device.
export async function getDepartsForOtherStations(currentStationId: string, _counterId?: string): Promise<DepartRecord[]> {
  const all = await getAll<DepartRecord>('departs');
  return all.filter(d => {
    if (d.cancelled) return false;
    if (d.station_id === currentStationId) return false;
    if (d.seat_allocations && d.seat_allocations.some(a => a.station_id === currentStationId)) return true;
    if (d.other_station_id === currentStationId) return true;
    return false;
  });
}

export function getSeatRangeForStation(
  depart: DepartRecord,
  stationId: string,
): { from: number; to: number } | null {
  const sellableFrom = Math.max(1, depart.seats_from || 1);
  if (!depart.seat_allocations || depart.seat_allocations.length === 0) {
    if (depart.station_id === stationId) {
      return sellableFrom <= depart.seats_total ? { from: sellableFrom, to: depart.seats_total } : null;
    }
    return null;
  }
  const alloc = depart.seat_allocations.find(a => a.station_id === stationId);
  if (!alloc) {
    // The main station without a range of its own: the guichet records it only for the seats
    // before the first partner range, so a partner range starting at the first seat left it none,
    // and the sale then opened the whole bus, the partner's seats included (seats sold twice,
    // ATTECOUBE, 18/11/2026). It now has the seats no station was given: the largest block of them.
    if (depart.station_id !== stationId) return null;
    const taken = (n: number) => depart.seat_allocations!.some(a => n >= a.seat_from && n <= a.seat_to);
    let best: { from: number; to: number } | null = null;
    let start: number | null = null;
    for (let n = sellableFrom; n <= depart.seats_total + 1; n++) {
      const free = n <= depart.seats_total && !taken(n);
      if (free && start === null) start = n;
      if (!free && start !== null) {
        if (!best || n - 1 - start > best.to - best.from) best = { from: start, to: n - 1 };
        start = null;
      }
    }
    return best;
  }
  const from = Math.max(sellableFrom, alloc.seat_from);
  return from <= alloc.seat_to ? { from, to: alloc.seat_to } : null;
}

/** The seats of a transfer */
function seatsOfTransfer(tr: SeatTransfer): number[] {
  if (tr.seats && tr.seats.length > 0) return tr.seats.map(Number).filter(n => Number.isFinite(n));
  const seats: number[] = [];
  for (let s = Number(tr.seat_from); s <= Number(tr.seat_to); s++) seats.push(s);
  return seats;
}

/**
 * On a shared departure, the station that may sell each seat now: the seats given at the creation
 * (allocations), then each transfer in order (« Charger dans une autre gare »), in both directions
 * and as many times as needed. A transfer moves only seats its station held then. Null when the
 * departure is not shared.
 */
export function seatOwnersOf(depart: DepartRecord): Map<number, string> | null {
  if (!depart.seat_allocations || depart.seat_allocations.length === 0) return null;
  const owners = new Map<number, string>();
  // Every range of the allocations, in order: a station can have several (a departure shared after
  // tickets of another station were moved onto it, 20/11/2026)
  const sellableFrom = Math.max(1, depart.seats_from || 1);
  for (const a of depart.seat_allocations) {
    const from = Math.max(sellableFrom, Number(a.seat_from));
    const to = Math.min(depart.seats_total, Number(a.seat_to));
    for (let n = from; n <= to; n++) if (!owners.has(n)) owners.set(n, a.station_id);
  }
  // The main station without a range of its own: the largest block of seats given to no one
  if (!depart.seat_allocations.some(a => a.station_id === depart.station_id)) {
    const range = getSeatRangeForStation(depart, depart.station_id);
    if (range) for (let n = range.from; n <= range.to; n++) if (!owners.has(n)) owners.set(n, depart.station_id);
  }
  for (const tr of depart.seat_transfers ?? []) {
    for (const n of seatsOfTransfer(tr)) {
      if (owners.get(n) === tr.from_station_id) owners.set(n, tr.to_station_id);
    }
  }
  return owners;
}

/** The seats a station may sell now on a shared departure (its own, given ones out, received ones in) */
export function stationSeatsNow(depart: DepartRecord, stationId: string): number[] {
  const owners = seatOwnersOf(depart);
  if (!owners) {
    const range = getSeatRangeForStation(depart, stationId);
    const seats: number[] = [];
    if (range) for (let n = range.from; n <= range.to; n++) seats.push(n);
    return seats;
  }
  return [...owners].filter(([, st]) => st === stationId).map(([n]) => n).sort((a, b) => a - b);
}

/** The seats of the station's own ranges (given at the creation, before any transfer) */
function ownRangeSeats(depart: DepartRecord, stationId: string): number[] {
  const seats: number[] = [];
  const sellableFrom = Math.max(1, depart.seats_from || 1);
  const allocs = (depart.seat_allocations ?? []).filter(a => a.station_id === stationId);
  if (allocs.length === 0) {
    const range = getSeatRangeForStation(depart, stationId);
    if (range) for (let n = range.from; n <= range.to; n++) seats.push(n);
    return seats;
  }
  for (const a of allocs) {
    for (let n = Math.max(sellableFrom, Number(a.seat_from)); n <= Math.min(depart.seats_total, Number(a.seat_to)); n++) seats.push(n);
  }
  return seats;
}

/** « 22 à 31, 42 à 47 » */
export function seatRangesLabel(seats: number[]): string {
  const sorted = [...new Set(seats)].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const start = sorted[i];
    while (i + 1 < sorted.length && sorted[i + 1] === sorted[i] + 1) i++;
    parts.push(start === sorted[i] ? `${start}` : `${start} à ${sorted[i]}`);
  }
  return parts.join(', ');
}

export function isSeatAllowedForStation(
  depart: DepartRecord,
  stationId: string,
  seatNumber: number,
): boolean {
  const owners = seatOwnersOf(depart);
  if (owners) return owners.get(seatNumber) === stationId;
  const range = getSeatRangeForStation(depart, stationId);
  return !!range && seatNumber >= range.from && seatNumber <= range.to;
}

export function getStationNameForSeat(
  depart: DepartRecord,
  seatNumber: number,
): string | null {
  if (!depart.seat_allocations || depart.seat_allocations.length === 0) return null;
  // The station holding the seat now (after the transfers)
  const owner = seatOwnersOf(depart)?.get(seatNumber);
  if (owner) return depart.seat_allocations.find(a => a.station_id === owner)?.station_name ?? depart.station_name ?? null;
  const alloc = depart.seat_allocations.find(a => seatNumber >= a.seat_from && seatNumber <= a.seat_to);
  return alloc?.station_name ?? null;
}

export function validateSeatAllocations(
  allocations: SeatAllocation[],
  lastSeat: number,
  firstSeat = 1,
): string | null {
  if (allocations.length === 0) return null;
  for (const a of allocations) {
    if (a.seat_from < firstSeat || a.seat_to > lastSeat) {
      return `Les sièges doivent être entre ${firstSeat} et ${lastSeat}`;
    }
    if (a.seat_from > a.seat_to) {
      return `La plage ${a.seat_from}-${a.seat_to} pour ${a.station_name} est invalide`;
    }
  }
  const sorted = [...allocations].sort((a, b) => a.seat_from - b.seat_from);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].seat_from <= sorted[i - 1].seat_to) {
      return `Chevauchement détecté entre ${sorted[i - 1].station_name} (${sorted[i - 1].seat_from}-${sorted[i - 1].seat_to}) et ${sorted[i].station_name} (${sorted[i].seat_from}-${sorted[i].seat_to})`;
    }
  }
  return null;
}

export async function findNextDepartForRoute(
  routeId: string,
  currentDepartId: string,
  stationId?: string,
  counterId?: string,
): Promise<DepartRecord | null> {
  const all = await getAllDeparts(stationId, counterId);
  const now = trustedNow();
  const candidates = all.filter(d =>
    d.id !== currentDepartId &&
    d.route_id === routeId &&
    !d.cancelled &&
    !d.cloture &&
    new Date(d.departure_datetime) > now
  );
  candidates.sort((a, b) =>
    new Date(a.departure_datetime).getTime() - new Date(b.departure_datetime).getTime()
  );
  return candidates[0] ?? null;
}

export async function transferTicketsToDepart(
  surplusTickets: TicketRecord[],
  targetDepart: DepartRecord,
): Promise<void> {
  const targetSold = await getSoldSeatNumbers(targetDepart.id);
  const occupied = new Set(targetSold);
  let nextSeat = targetDepart.seats_from;
  for (const ticket of surplusTickets) {
    while (occupied.has(nextSeat)) nextSeat++;
    if (nextSeat > targetDepart.seats_total) {
      throw new Error(
        `Le départ cible #${targetDepart.route_number} n'a plus de sièges libres pour recevoir tous les tickets.`
      );
    }
    occupied.add(nextSeat);
    await localUpdate<TicketRecord>('tickets', ticket.id, {
      depart_id: targetDepart.id,
      seat_number: nextSeat,
      seat_numbers: [String(nextSeat)],
    });
  }
  const targetActive = (await getByDeparts<TicketRecord>('tickets', [targetDepart.id])).filter(
    t => t.status !== 'cancelled'
  );
  const newSoldCount = targetActive.length;
  const newMtTicket = targetActive.reduce((sum, t) => sum + t.price, 0);
  await localUpdate<DepartRecord>('departs', targetDepart.id, {
    seats_sold: newSoldCount,
    mt_ticket: newMtTicket,
    solde: newMtTicket + targetDepart.mt_bagage - targetDepart.tot_depense,
    caisse: newMtTicket + targetDepart.mt_bagage - targetDepart.tot_depense,
  });
}

export async function getSoldSeatNumbers(departId: string): Promise<number[]> {
  return (await getByDeparts<TicketRecord>('tickets', [departId]))
    .filter(t => t.status !== 'cancelled')
    .map(t => t.seat_number);
}

// ── Seat transfer between stations (same depart) ──

/**
 * Seats of the station's own range that another station holds now (given with « Charger dans une
 * autre gare »): locked here, sold there. A seat given back is the station's again.
 */
export function getTransferredSeatsForStation(
  depart: DepartRecord,
  stationId: string,
): number[] {
  const owners = seatOwnersOf(depart);
  if (!owners) return [];
  const own = ownRangeSeats(depart, stationId);
  return own.filter(n => owners.get(n) !== stationId);
}

export function getReceivedTransfersForStation(
  depart: DepartRecord,
  stationId: string,
): SeatTransfer[] {
  return (depart.seat_transfers ?? []).filter(tr => tr.to_station_id === stationId);
}

/** Seats received from another station that the station holds now (outside its own range) */
export function getReceivedTransferSeatsForStation(
  depart: DepartRecord,
  stationId: string,
): number[] {
  const owners = seatOwnersOf(depart);
  if (!owners) return [];
  const own = new Set(ownRangeSeats(depart, stationId));
  return [...owners]
    .filter(([n, st]) => st === stationId && !own.has(n))
    .map(([n]) => n)
    .sort((a, b) => a - b);
}

/** Seats moved by the transfers, out of and into a station (history, for the « Transférés » column) */
export function transferTotalsForStation(depart: DepartRecord, stationId: string): { out: number; in: number } {
  let out = 0; let inn = 0;
  for (const tr of depart.seat_transfers ?? []) {
    const n = seatsOfTransfer(tr).length;
    if (tr.from_station_id === stationId) out += n;
    if (tr.to_station_id === stationId) inn += n;
  }
  return { out, in: inn };
}

export function isSeatTransferredLocked(
  depart: DepartRecord,
  stationId: string,
  seatNumber: number,
): boolean {
  return getTransferredSeatsForStation(depart, stationId).includes(seatNumber);
}

export function getAvailableSeatsForTransfer(
  depart: DepartRecord,
  tickets: TicketRecord[],
  fromStationId: string,
): number[] {
  // The seats the station holds now (its own and the ones received), without a ticket: a station
  // can pass on seats it received, and give seats back
  const sold = new Set(
    tickets
      .filter(t => t.depart_id === depart.id && t.status !== 'cancelled')
      .map(t => t.seat_number),
  );
  return stationSeatsNow(depart, fromStationId).filter(n => !sold.has(n));
}

export async function transferSeatsBetweenStations(params: {
  departId: string;
  fromStationId: string;
  toStationId: string;
  seatCount: number;
  transferredBy?: string;
}): Promise<DepartRecord> {
  const depart = await getDepartById(params.departId);
  if (!depart) throw new Error('Départ introuvable');
  if (!depart.seat_allocations || depart.seat_allocations.length === 0) {
    throw new Error('Aucune répartition de sièges pour ce départ');
  }
  if (!depart.seat_allocations.some(a => a.station_id === params.toStationId) && depart.station_id !== params.toStationId) {
    throw new Error('Gare destinataire introuvable dans la répartition');
  }
  // Both stations must see the transfer: it is recorded on the server, never on this device only
  // (a transfer kept on the device of YAMOUSSOUKRO stayed unknown to DALOA, 20/11/2026)
  if (!isOnline()) {
    throw new Error('Connexion Internet requise pour transférer des sièges : l\'autre gare doit les recevoir.');
  }

  const departTickets = await getByDeparts<TicketRecord>('tickets', [depart.id]);
  const available = getAvailableSeatsForTransfer(depart, departTickets, params.fromStationId);
  if (available.length === 0) {
    throw new Error('Aucun siège libre disponible au transfert dans cette gare');
  }
  // More than the free seats is refused (a typing slip, 40 for 4), never cut down silently
  if (params.seatCount > available.length) {
    throw new Error(`Il ne reste que ${available.length} siège(s) libre(s) : vous ne pouvez pas en transférer ${params.seatCount}.`);
  }
  // The last free seats first: the station keeps its first seats together
  const count = Math.min(params.seatCount, available.length);
  const seatsToTransfer = available.slice(available.length - count);

  const { data, error } = await supabase.rpc('transfer_schedule_seats', {
    p_schedule_id: params.departId,
    p_from_station_id: params.fromStationId,
    p_to_station_id: params.toStationId,
    p_seats: seatsToTransfer,
    p_transferred_by: params.transferredBy ?? null,
  });
  if (error) {
    const msg = String(error.message ?? '');
    if (/transfer_schedule_seats|function .* does not exist|PGRST202/i.test(msg) || error.code === 'PGRST202') {
      throw new Error('Le serveur n\'est pas encore à jour pour les transferts de sièges (SQL à exécuter).');
    }
    throw new Error(msg || 'Transfert refusé par le serveur');
  }
  const transfers = (Array.isArray(data) ? data : []) as SeatTransfer[];
  const updated = await localUpdate<DepartRecord>('departs', params.departId, { seat_transfers: transfers });
  return updated ?? { ...depart, seat_transfers: transfers };
}
