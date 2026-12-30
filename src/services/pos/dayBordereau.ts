/**
 * « Bordereau de la journée » (30/12/2026): the whole station on one paper, with a subtotal per
 * agent. Two agents take turns at a station, each with their own guichet and account: the bordereau
 * des recettes prints the departures of its agent only, and the morning was missing from the
 * evening's one. A guichetier cannot read the sales of the others (RLS): the server gives the
 * totals of its station for one day (get_station_day_bordereau), so this needs the network.
 */
import { supabase } from '@/services/supabase';
import { trustedNow } from '@/services/offline/deviceClock';
import type { BordereauRecettesData, DayBordereauAgent, DayBordereauData } from '@/types/counter.types';
import { getPendingCount, isOnline } from './syncEngine';
import { loadStationRamassages } from './ramassageReport';

type RecettesRow = BordereauRecettesData['rows'][number];
type RecettesTotals = BordereauRecettesData['totals'];

interface ServerRow {
  id: string;
  agent_id: string | null;
  agent_name: string | null;
  departure_datetime: string;
  created_at: string | null;
  route_name: string | null;
  plate: string | null;
  number: number | null;
  open: boolean;
  seats: number;
  tickets: number;
  first_sale: string | null;
  last_sale: string | null;
  ration: number;
  carburant: number;
  peage: number;
  autres: number;
  baggage: number;
  convoy: {
    passengers: number; amount: number; ratio: number; carburant: number; peage: number; autres: number;
    is_return: boolean; seat_numbers: (string | null)[];
  } | null;
}

/** Totals of the departures of a bordereau. */
export function sumRecettesRows(rows: RecettesRow[]): RecettesTotals & { convoys: number; convoy_amount: number; convoy_passengers: number } {
  return rows.reduce((acc, r) => ({
    departures: acc.departures + 1,
    seats_sold: acc.seats_sold + r.seats_sold,
    total_ticket: acc.total_ticket + r.total_ticket,
    total_rations: acc.total_rations + r.total_rations,
    total_carburant: acc.total_carburant + r.total_carburant,
    total_peages: acc.total_peages + r.total_peages,
    total_autres: acc.total_autres + r.total_autres,
    total_charges: acc.total_charges + r.total_charges,
    solde_ticket: acc.solde_ticket + r.solde_ticket,
    total_baggage: acc.total_baggage + r.total_baggage,
    convoys: acc.convoys + (r.convoy ? 1 : 0),
    convoy_amount: acc.convoy_amount + (r.convoy?.amount ?? 0),
    convoy_passengers: acc.convoy_passengers + (r.convoy?.passengers ?? 0),
  }), { departures: 0, seats_sold: 0, total_ticket: 0, total_rations: 0, total_carburant: 0, total_peages: 0, total_autres: 0, total_charges: 0, solde_ticket: 0, total_baggage: 0, convoys: 0, convoy_amount: 0, convoy_passengers: 0 });
}

const frDay = (iso: string) => iso.slice(0, 10).split('-').reverse().join('/');
const hour = (iso: string) => iso.slice(11, 16);

function toRow(r: ServerRow, stationName: string): RecettesRow {
  const n = (v: unknown) => Number(v ?? 0) || 0;
  // The return leg of a round trip: its amount and expenses are counted on the outward leg
  const cv = r.convoy && !r.convoy.is_return ? r.convoy : null;
  const rations = n(r.ration) + n(cv?.ratio);
  const carburant = n(r.carburant) + n(cv?.carburant);
  const peages = n(r.peage) + n(cv?.peage);
  const autres = n(r.autres) + n(cv?.autres);
  const charges = rations + carburant + peages + autres;
  const ticket = n(r.tickets) + n(cv?.amount);
  return {
    station_name: stationName,
    route_name: r.route_name ?? '',
    departure_date: frDay(r.departure_datetime),
    registration_number: r.plate ?? '',
    departure_number: r.number ?? 0,
    seats_sold: n(r.seats),
    total_ticket: ticket,
    total_rations: rations,
    total_carburant: carburant,
    total_peages: peages,
    total_autres: autres,
    total_charges: charges,
    solde_ticket: ticket - charges,
    total_baggage: n(r.baggage),
    ...(r.convoy ? {
      convoy: {
        passengers: n(r.convoy.passengers),
        amount: n(cv?.amount),
        charges: n(cv?.ratio) + n(cv?.carburant) + n(cv?.peage) + n(cv?.autres),
        ticket_amount: n(r.tickets),
        seat_numbers: r.convoy.seat_numbers.filter((s): s is string => !!s),
        ...(r.convoy.is_return ? { counted_on_outward: true } : {}),
      },
    } : {}),
  };
}

/** The departures of the day by agent, in the order the agents started. */
export function groupByAgent(rows: ServerRow[], stationName: string): DayBordereauAgent[] {
  const groups = new Map<string, ServerRow[]>();
  for (const r of rows) {
    const key = r.agent_id ?? '';
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  return [...groups.entries()].map(([id, list]) => {
    // Hours of the sales; an agent with no sale: when their departures were created
    const times = list.flatMap(r => [r.first_sale, r.last_sale]).filter((t): t is string => !!t);
    const span = (times.length > 0 ? times : list.map(r => r.created_at).filter((t): t is string => !!t)).sort();
    const sorted = [...list].sort((a, b) =>
      (a.route_name ?? '').localeCompare(b.route_name ?? '') || (a.number ?? 0) - (b.number ?? 0));
    const out = sorted.map(r => toRow(r, stationName));
    return {
      id,
      name: (list[0].agent_name ?? '').trim().replace(/\s+/g, ' ') || 'Agent inconnu',
      start: span[0] ?? '',
      from: span.length > 0 ? hour(span[0]) : '',
      to: span.length > 0 ? hour(span[span.length - 1]) : '',
      open_numbers: sorted.filter(r => r.open).map(r => r.number ?? 0),
      rows: out,
      totals: sumRecettesRows(out),
    };
  }).sort((a, b) => a.start.localeCompare(b.start));
}

/** Reads the day of the whole station on the server. Throws a message to show when it cannot. */
export async function loadDayBordereau(day: string, printedBy: string): Promise<DayBordereauData> {
  if (!isOnline()) throw new Error('Internet est nécessaire : les ventes des autres agents sont lues sur le serveur.');
  const { data, error } = await supabase.rpc('get_station_day_bordereau', { p_day: day });
  if (error) {
    console.warn('[bordereau journée]', error.message);
    throw new Error(error.code === '42501'
      ? 'Ce bordereau est réservé aux guichetiers affectés à un guichet.'
      : 'La journée n’a pas pu être lue sur le serveur. Réessayez.');
  }
  const res = data as { station_id: string; station_name: string; rows: ServerRow[] };
  const agents = groupByAgent(res.rows ?? [], res.station_name);
  const ram = await loadStationRamassages({ stationId: res.station_id, from: day, to: day, withDevice: true });
  // Never a paper with only a part of the ramassages: they are in the total to pay in
  if (ram.deviceOnly) throw new Error('Les ramassages n’ont pas pu être lus sur le serveur. Réessayez.');
  // As for the sales: what this device has not sent yet is not counted, it is announced
  const sent = ram.rows.filter(r => !r.not_sent);
  const now = trustedNow();
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    station_name: res.station_name,
    day: frDay(day),
    agents,
    totals: sumRecettesRows(agents.flatMap(a => a.rows)),
    open: agents.reduce((s, a) => s + a.open_numbers.length, 0),
    ramassage: { count: sent.length, amount: sent.reduce((s, r) => s + (Number(r.collected_amount) || 0), 0) },
    unsent: await getPendingCount().catch(() => 0),
    printed_by: printedBy,
    print_date: `${pad(now.getDate())}/${pad(now.getMonth() + 1)}/${now.getFullYear()}`,
    print_time: `${pad(now.getHours())}:${pad(now.getMinutes())}`,
  };
}
