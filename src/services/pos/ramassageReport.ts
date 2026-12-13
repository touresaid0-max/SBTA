/**
 * Ramassage report of the guichet without network: the report read the server alone, so a
 * ramassage direct recorded offline (kept in the sending queue only) or a collection validated
 * offline did not appear in it. The report now also uses:
 * - the ramassages already received from the server, kept on the device (report and Collecte
 *   lists);
 * - the ramassages and collections recorded on this device and not yet sent (queue).
 */
import { db } from './db';
import { supabase } from '@/services/supabase';
import { isOnline } from './syncEngine';
import { byQueueOrder } from '@/services/offline/queueRules';

export interface ReportRamassage {
  id: string;
  created_at: string;
  collected_at: string | null;
  status: string;
  destination_station_id?: string | null;
  route_id?: string | null;
  [key: string]: unknown;
}

// Ramassages kept for the report on the device (the period the guichet looks back on)
const KEEP_DAYS = 62;

const reportKey = (stationId: string) => `ramassage_report:${stationId}`;
const collecteKey = (stationId: string) => `ramassage_list:${stationId}`;

async function cached(key: string): Promise<ReportRamassage[]> {
  try {
    return ((await db.referentiels.get(key))?.data as ReportRamassage[] | undefined) ?? [];
  } catch {
    return [];
  }
}

/** Keeps the ramassages received from the server, for the report without network. */
export async function keepReportRows(stationId: string, rows: ReportRamassage[]): Promise<void> {
  const limit = new Date(Date.now() - KEEP_DAYS * 86_400_000).toISOString();
  const byId = new Map((await cached(reportKey(stationId))).map(r => [r.id, r]));
  for (const row of rows) byId.set(row.id, row);
  const kept = [...byId.values()].filter(r => (r.collected_at ?? r.created_at ?? '') >= limit);
  await db.referentiels.put({ key: reportKey(stationId), type: 'ramassage_report', data: kept, updated_at: new Date().toISOString() }).catch(() => {});
}

/** Ramassages received from the server earlier, kept on the device (report and Collecte lists). */
export async function cachedReportRows(stationId: string): Promise<ReportRamassage[]> {
  const byId = new Map((await cached(reportKey(stationId))).map(r => [r.id, r]));
  for (const row of await cached(collecteKey(stationId))) byId.set(row.id, row);
  return [...byId.values()];
}

/**
 * The given ramassages with what this device recorded and has not sent yet: ramassages direct
 * created offline, collections validated offline. Returns the ids of those not yet sent.
 */
export async function withDeviceChanges(stationId: string, rows: ReportRamassage[]): Promise<{ rows: ReportRamassage[]; notSent: Set<string> }> {
  const items = await db.sync_queue.where('entity').equals('ramassages').toArray().catch(() => []);
  const byId = new Map(rows.map(r => [r.id, r]));
  const notSent = new Set<string>();
  // A collection validated offline is still « pending » on the server, which does not send it
  // back with the report: its row is taken from the copy kept on the device
  let kept: Map<string, ReportRamassage> | null = null;
  for (const item of items.sort(byQueueOrder)) {
    if (item.status === 'done' || item.status === 'abandoned') continue;
    if (item.op === 'insert') {
      for (const r of (item.payload.rows as ReportRamassage[] | undefined) ?? []) {
        if (r.destination_station_id !== stationId) continue;
        if (!byId.has(r.id)) byId.set(r.id, r);
        notSent.add(r.id);
      }
    } else if (item.op === 'update') {
      const id = String(item.payload.id ?? '');
      if (!byId.has(id)) {
        kept ??= new Map((await cachedReportRows(stationId)).map(r => [r.id, r]));
        const copy = kept.get(id);
        if (copy && copy.destination_station_id === stationId) byId.set(id, copy);
      }
      const current = byId.get(id);
      if (current) {
        byId.set(id, { ...current, ...(item.payload as Partial<ReportRamassage>), id });
        notSent.add(id);
      }
    }
  }
  return { rows: [...byId.values()], notSent };
}

/**
 * Day of a ramassage in every report, the same as the platform (13/12/2026):
 * - a ramassage direct: the day it was encashed (the system's time). The date typed by the
 *   guichetier is not reliable: at Bouaké, ramassages encashed on the 8th and 9th at night were
 *   typed with the next day;
 * - a ramassage de ligne: the day of its departure (the platform counts it with the departure).
 */
export function ramassageDay(r: { is_direct?: unknown; departure_datetime?: unknown; collected_at?: string | null; created_at?: string | null }): string {
  const dep = typeof r.departure_datetime === 'string' ? r.departure_datetime : '';
  const day = r.is_direct ? (r.collected_at || dep || r.created_at) : (dep || r.collected_at || r.created_at);
  return (day || '').slice(0, 10);
}

export interface LoadRamassagesOptions {
  stationId: string;
  from: string;
  to: string;
  /** Guichet: also the ramassages kept on this device and those not yet sent */
  withDevice?: boolean;
  routeId?: string | null;
}

/**
 * The validated ramassages of a station over a period, by their day (ramassageDay): the
 * guichet's report and the bordereau des recettes read the same list (13/12/2026).
 * `deviceOnly`: the server did not answer, the list comes from the device.
 */
export async function loadStationRamassages(opts: LoadRamassagesOptions): Promise<{ rows: (ReportRamassage & { not_sent?: boolean })[]; deviceOnly: boolean }> {
  const { stationId, from, to, withDevice = false, routeId = null } = opts;
  let serverRows: ReportRamassage[] | null = null;
  if (!withDevice || isOnline()) {
    try {
      const start = `${from}T00:00:00`, end = `${to}T23:59:59`;
      let q = supabase
        .from('ramassage_notifications')
        .select('*')
        .eq('status', 'done')
        .eq('destination_station_id', stationId)
        // Direct: by the encashment day; ligne: by the departure day (ramassageDay)
        .or(`and(is_direct.eq.true,collected_at.gte.${start},collected_at.lte.${end}),and(is_direct.eq.false,departure_datetime.gte.${start},departure_datetime.lte.${end}),and(is_direct.eq.false,departure_datetime.is.null,collected_at.gte.${start},collected_at.lte.${end})`)
        .order('collected_at', { ascending: false });
      if (routeId) q = q.eq('route_id', routeId);
      const { data, error } = await q;
      if (!error) serverRows = (data as ReportRamassage[]) ?? [];
    } catch {
      // network cut: the device's copy below
    }
  }
  if (!withDevice) return { rows: serverRows ?? [], deviceOnly: false };

  if (serverRows) void keepReportRows(stationId, serverRows);
  // Server's list (or, without network, the copy kept on the device) + what was recorded on this
  // device and not yet sent
  const base = serverRows ?? (await cachedReportRows(stationId));
  const { rows: merged, notSent } = await withDeviceChanges(stationId, base);
  const rows = merged
    .filter(r => r.status === 'done' && (r.destination_station_id ?? stationId) === stationId)
    .filter(r => { const day = ramassageDay(r); return day >= from && day <= to; })
    .filter(r => !routeId || r.route_id === routeId)
    .map(r => (notSent.has(r.id) ? { ...r, not_sent: true } : r))
    .sort((a, b) => (b.collected_at ?? b.created_at ?? '').localeCompare(a.collected_at ?? a.created_at ?? ''));
  return { rows, deviceOnly: !serverRows };
}

/**
 * Registration of each bus as the platform shows it today (13/12/2026): the report printed the
 * registration copied on the ramassage when it was entered, the platform the bus's own one.
 * Empty without network: the copied registration stays.
 */
export async function currentBusPlates(busIds: string[]): Promise<Record<string, string>> {
  const ids = [...new Set(busIds.filter(Boolean))];
  if (ids.length === 0 || !isOnline()) return {};
  try {
    const { data } = await supabase.from('buses').select('id, registration_number').in('id', ids);
    return Object.fromEntries(((data ?? []) as { id: string; registration_number: string | null }[])
      .filter(b => b.registration_number).map(b => [b.id, String(b.registration_number)]));
  } catch {
    return {};
  }
}
