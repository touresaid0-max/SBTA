import { db } from './db';
import { supabase } from '@/services/supabase';

/**
 * Arrival stations a courier agent (agent_colis) may choose (07/12/2026): the stations served by the
 * lines of the guichets of their station, with the additions and removals set by the admin (server
 * function my_courier_destinations). Kept on the device for offline use.
 *
 * null: not known (server without the function, never read on this device), then no filter, as before.
 */

const KEY = 'my_courier_destinations';

interface CachedDestinations { user_id: string; station_ids: string[] }

async function fetchFromServer(): Promise<string[] | null> {
  const { data, error } = await supabase.rpc('my_courier_destinations');
  if (error || !data) return null;
  const ids = (data as { station_ids?: unknown }).station_ids;
  return Array.isArray(ids) ? ids.map(String) : null;
}

async function keep(userId: string, stationIds: string[]): Promise<void> {
  const row: CachedDestinations = { user_id: userId, station_ids: stationIds };
  await db.referentiels.put({ key: KEY, type: 'stations', data: [row], updated_at: new Date().toISOString() });
}

/** Read from the server and kept on the device (called with the other lists of the courier app). */
export async function refreshMyCourierDestinations(): Promise<void> {
  const { data: { session } } = await supabase.auth.getSession();
  const userId = session?.user?.id;
  if (!userId) return;
  const ids = await fetchFromServer();
  if (ids) await keep(userId, ids);
}

/** The agent's destinations: from the server when online, otherwise the list kept on the device. */
export async function loadMyCourierDestinations(userId: string, online: boolean): Promise<Set<string> | null> {
  if (online) {
    try {
      const ids = await fetchFromServer();
      if (ids) {
        await keep(userId, ids).catch(() => undefined);
        return new Set(ids);
      }
    } catch { /* network failed: the list kept on the device */ }
  }
  const record = await db.referentiels.get(KEY).catch(() => undefined);
  const row = (record?.data as CachedDestinations[] | undefined)?.[0];
  return row && row.user_id === userId ? new Set(row.station_ids) : null;
}
