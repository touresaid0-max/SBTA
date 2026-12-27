import { useCallback, useEffect, useRef } from 'react';
import { useConnection } from './ConnectionContext';
import { flushSyncQueue, getPendingCount, onOnlineChange, isOnline, getLastSyncError, recoverUnqueuedRecords } from './syncEngine';
import { syncParcelsFromServer } from './offlineStore';
import { ensureAuthSession } from './offlineAuth';
import { refreshAllReferentiels } from './referentiels';
import { syncServerClock } from '@/services/offline/deviceClock';

// Like the guichet's sales: queued operations leave fast, server data is pulled less often
// (it used to be the whole parcel history every 5 seconds).
const SEND_INTERVAL_MS = 5_000;
const PULL_INTERVAL_MS = 30_000;
const REFERENTIELS_INTERVAL_MS = 60 * 60_000;

/**
 * Kept while the application is open, not per mounting (27/12/2026): the courrier page of the
 * guichet mounts this hook each time it is opened, and each opening read the station's parcels of
 * 30 days again in full. Everything is read in full the first time for a station and after a time
 * offline; in between, only what changed.
 */
const syncState = {
  running: false,
  lastPull: 0,
  lastReferentiels: 0,
  lastClock: 0,
  fullReadFor: null as string | null,
  lastStatus: null as string | null,
  forceWanted: false,
};

/** enabled false: the sync already runs in the frame around the page. */
export function useAutoSync(stationId?: string, enabled = true) {
  const {
    status,
    setSyncing,
    setPendingCount,
    setLastSyncedAt,
    setLastSyncError,
  } = useConnection();
  const stationRef = useRef(stationId);
  stationRef.current = stationId;

  const updateQueueState = useCallback(async () => {
    const count = await getPendingCount();
    setPendingCount(count);
    setLastSyncError(await getLastSyncError());
    return count;
  }, [setLastSyncError, setPendingCount]);

  // force: pull and refresh reference data now (on start, on reconnection). A forced run asked
  // while another one runs (or offline) is made at the next run, not lost.
  const runSync = useCallback(async (forceAsked = false) => {
    if (syncState.running || !isOnline()) {
      if (forceAsked) syncState.forceWanted = true;
      await updateQueueState();
      return;
    }
    const force = forceAsked || syncState.forceWanted;
    syncState.forceWanted = false;

    syncState.running = true;
    setSyncing(true);
    setLastSyncError(null);

    try {
      // Gap between this device's clock and the server's: used to date what is recorded (deviceClock)
      if (force || Date.now() - syncState.lastClock >= REFERENTIELS_INTERVAL_MS) {
        syncState.lastClock = Date.now();
        await syncServerClock();
      }
      let result = { failed: 0, conflicts: [] as unknown[] };
      // Parcels whose send was cut before this version, in no queue: queued again (once per session)
      await recoverUnqueuedRecords().catch(() => { /* tried again at the next sync */ });
      if (await getPendingCount() > 0) {
        const authValid = await ensureAuthSession();
        if (!authValid) {
          setLastSyncError('Session expirée. Veuillez vous reconnecter pour synchroniser les opérations en attente.');
          await updateQueueState();
          return;
        }
        result = await flushSyncQueue();
        if (!isOnline()) return;
      }

      const now = Date.now();
      const visible = typeof document === 'undefined' || document.visibilityState === 'visible';
      if (force || (visible && now - syncState.lastPull >= PULL_INTERVAL_MS)) {
        syncState.lastPull = now;
        await syncParcelsFromServer(stationRef.current, { full: force });
        if (force) syncState.fullReadFor = stationRef.current ?? '';
      }
      if (force || now - syncState.lastReferentiels >= REFERENTIELS_INTERVAL_MS) {
        syncState.lastReferentiels = now;
        await refreshAllReferentiels(stationRef.current);
      }

      const remaining = await updateQueueState();
      if (result.failed === 0 && result.conflicts.length === 0 && remaining === 0) {
        setLastSyncedAt(new Date().toISOString());
      }
    } catch (error) {
      setLastSyncError(error instanceof Error ? error.message : 'Erreur inconnue pendant la synchronisation');
      await updateQueueState();
    } finally {
      syncState.running = false;
      setSyncing(false);
    }
  }, [setLastSyncError, setLastSyncedAt, setSyncing, updateQueueState]);

  useEffect(() => {
    if (!enabled) return;
    const unsubscribe = onOnlineChange((online) => {
      if (online) void runSync(true);
    });
    return unsubscribe;
  }, [enabled, runSync]);

  // Opening: everything read in full only the first time for the station and after a time offline
  useEffect(() => {
    if (!enabled) return;
    const before = syncState.lastStatus;
    syncState.lastStatus = status;
    if (status !== 'online') return;
    void runSync(syncState.fullReadFor !== (stationId ?? '') || before === 'offline');
  }, [enabled, runSync, status, stationId]);

  useEffect(() => {
    if (!enabled) return;
    const interval = setInterval(() => {
      if (status === 'online') void runSync();
      else void updateQueueState();
    }, SEND_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [enabled, runSync, status, updateQueueState]);
}
