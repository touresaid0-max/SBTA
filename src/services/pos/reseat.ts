/**
 * Passengers put back in the bus after a change of bus (01/01/2027).
 *
 * A departure moved to a smaller bus keeps tickets on seats the new bus does not have. The server
 * puts them on free seats (reseat_after_bus_change): it alone knows the tickets of every counter.
 * Online, the edit window calls it at once. Offline, the change of bus is kept in the sending
 * queue with `reseat_after_bus_change`: the queue calls the server right after sending the new
 * bus, and this device's own passengers are already moved on it (ordinary seat moves, queued too).
 * What the server did then, when the window is long closed, is kept here for the departures list:
 * « réimprimez ces tickets ».
 */
import { supabase } from '@/services/supabase';
import { db, type DepartRecord } from './db';

/** Tickets put back on a free seat of the bus after the change (server answer) */
export interface ReseatResult {
  moved: { reservation_id: string; ticket?: string | null; passenger?: string | null; from: number; to: number }[];
  unplaced: { reservation_id: string; ticket?: string | null; passenger?: string | null; seat: number }[];
}

/**
 * Asks the server to put the tickets of the seats the new bus does not have on its free seats,
 * and follows its answer on the device. `keepLocal`: tickets this device moved itself (queued
 * seat moves, sent right after): their seat on the device is left as it is.
 */
export async function reseatOnServer(scheduleId: string, busId: string, keepLocal: Set<string> = new Set()): Promise<ReseatResult> {
  const { data, error } = await supabase.rpc('reseat_after_bus_change', { p_schedule_id: scheduleId, p_bus_id: busId });
  if (error) {
    const msg = String(error.message ?? '');
    throw new Error(/reseat_after_bus_change|PGRST202/i.test(msg) || error.code === 'PGRST202'
      ? 'Car modifié, mais le serveur n\'est pas encore à jour pour replacer les passagers (SQL à exécuter).'
      : `Car modifié, mais les passagers n'ont pas été replacés : ${msg}`);
  }
  const res = (data ?? {}) as ReseatResult & { seat_allocations?: DepartRecord['seat_allocations'] };
  const result: ReseatResult = { moved: res.moved ?? [], unplaced: res.unplaced ?? [] };
  // The device follows at once (the next sync would bring the same)
  if (Array.isArray(res.seat_allocations) && res.seat_allocations.length > 0) {
    await db.departs.update(scheduleId, { seat_allocations: res.seat_allocations });
  }
  for (const m of result.moved) {
    if (keepLocal.has(m.reservation_id)) continue;
    const t = await db.tickets.get(m.reservation_id);
    if (t) await db.tickets.put({ ...t, seat_number: m.to, seat_numbers: [String(m.to)] });
  }
  return result;
}

// ── « Réimprimez ces tickets » : what the server changed after an offline change of bus ──

export interface ReseatNotice {
  id: string;
  depart_id: string;
  at: string;
  moved: ReseatResult['moved'];
  unplaced: ReseatResult['unplaced'];
}

const KEY = 'sbta_reseat_notices_v1';
export const RESEAT_NOTICE_EVENT = 'sbta-reseat-notice';

export function getReseatNotices(): ReseatNotice[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function save(list: ReseatNotice[]): void {
  try { localStorage.setItem(KEY, JSON.stringify(list.slice(-50))); } catch { /* storage full: the queue window still has it */ }
  try { window.dispatchEvent(new Event(RESEAT_NOTICE_EVENT)); } catch { /* not in a page */ }
}

export function addReseatNotice(n: Omit<ReseatNotice, 'id' | 'at'>): void {
  if (n.moved.length === 0 && n.unplaced.length === 0) return;
  save([...getReseatNotices(), { ...n, id: `${n.depart_id}:${Date.now()}`, at: new Date().toISOString() }]);
}

export function dismissReseatNotice(id: string): void {
  save(getReseatNotices().filter(n => n.id !== id));
}

/** Tickets of a departure moved by this device after a change of bus, still waiting to be sent */
export async function queuedLocalMoves(scheduleId: string): Promise<Set<string>> {
  const items = await db.sync_queue.where('entity').equals('tickets').toArray().catch(() => []);
  const ids = new Set<string>();
  for (const it of items) {
    if (it.op !== 'update' || it.payload?.reseat_note !== true) continue;
    const id = String(it.payload.id ?? '');
    const t = id ? await db.tickets.get(id) : undefined;
    if (t && t.depart_id === scheduleId) ids.add(id);
  }
  return ids;
}
