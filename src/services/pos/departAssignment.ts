// The bus and driver of a departure, changed on several devices or sent late (29/12/2026).
// A change kept in the queue of a device was applied when it reached the server, whatever had been
// changed since: at YOP-DALOA on 26/12/2026, a change of bus made in the morning was sent again at
// 21:05 and put back the former bus on two departures, over the right one entered at 12:21. The
// till report then showed the wrong bus. A late change is now compared with the server's bus and
// driver: it is applied only when nobody has changed them since.

export type Assignment = { bus_id?: string | null; driver_id?: string | null };

/** Number of seats sent with a change of bus: they follow the bus, sent or not with it */
const BUS_FIELDS = ['bus_id', 'bus_plate', 'bus_name', 'seats_total', 'seats_capacity', 'seats_from'];
const DRIVER_FIELDS = ['driver_id', 'driver_name'];

const same = (a: unknown, b: unknown): boolean => (a || null) === (b || null);

export function changesAssignment(patch: Record<string, unknown>): boolean {
  return patch.bus_id !== undefined || patch.driver_id !== undefined;
}

function without(patch: Record<string, unknown>, fields: string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(patch).filter(([k]) => !fields.includes(k)));
}

/**
 * The change without the bus or the driver the guichetier left as it was: the « Modifier » window
 * always gives both, so changing the driver alone also sent this device's bus, possibly outdated.
 */
export function onlyWhatChanged(patch: Record<string, unknown>, before?: Assignment): Record<string, unknown> {
  if (!before) return patch;
  let result = patch;
  if (patch.bus_id !== undefined && same(patch.bus_id, before.bus_id)) result = without(result, BUS_FIELDS);
  if (patch.driver_id !== undefined && same(patch.driver_id, before.driver_id)) result = without(result, DRIVER_FIELDS);
  return result;
}

/**
 * What to do with a change of bus or driver coming from the queue:
 * - 'send': nothing changed on the server since it was made, or the server still has the bus and
 *   driver this device started from (only sales, a closing… came in between);
 * - 'done': the server already has them (sent before, its answer was lost);
 * - 'outdated': someone changed the bus or the driver since. The two go together: a former bus is
 *   not mixed with a newer driver.
 */
export function judgeQueuedAssignment(
  patch: Record<string, unknown>,
  server: Assignment & { updated_at?: string | null },
  /** When the change was made (ms, server time) */
  madeAt: number,
  /** Bus and driver the device had: before this change, and before its earlier ones still to send */
  startedFrom: Assignment[],
): 'send' | 'done' | 'outdated' {
  const fields = (['bus_id', 'driver_id'] as const).filter(f => patch[f] !== undefined);
  if (fields.every(f => same(patch[f], server[f]))) return 'done';
  const lastChange = Date.parse(String(server.updated_at ?? ''));
  if (Number.isFinite(lastChange) && Number.isFinite(madeAt) && lastChange <= madeAt) return 'send';
  const untouched = startedFrom.some(b => same(b.bus_id, server.bus_id) && same(b.driver_id, server.driver_id));
  return untouched ? 'send' : 'outdated';
}

/** The change without its bus and driver (what is left of it is still sent). */
export function withoutAssignment(patch: Record<string, unknown>): Record<string, unknown> {
  return without(patch, [...BUS_FIELDS, ...DRIVER_FIELDS]);
}
