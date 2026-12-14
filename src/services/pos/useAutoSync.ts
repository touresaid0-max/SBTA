import { useCallback, useEffect, useRef } from 'react';
import { useConnection } from './ConnectionContext';
import { flushSyncQueue, getPendingCount, onOnlineChange, isOnline, getLastSyncError, isServerSessionOfAnotherUser, recoverUnqueuedRecords, retryTakenTicketNumbers, retryRefusedSharedPcExpenses } from './syncEngine';
import { syncDepartsAndTicketsFromServer, POS_SERVER_SYNCED_EVENT } from './offlineStore';
import { refreshAllReferentiels } from './referentiels';
import { ensureAuthSession } from './offlineAuth';
import { syncServerClock } from '@/services/offline/deviceClock';
import { syncCourrierInBackground, setCourrierOnline } from '@/services/courrier/backgroundSync';

// Sending queued sales stays fast; pulling server data is spaced out to spare the database.
const SEND_INTERVAL_MS = 5_000;
const PULL_INTERVAL_MS = 30_000;
const REFERENTIELS_INTERVAL_MS = 10 * 60_000;

/** courrierEnabled: the counter also handles parcels, synced here whatever the page shown. */
export function useAutoSync(stationId?: string, courrierEnabled = false) {
  const {
    status,
    setSyncing,
    setPendingCount,
    setLastSyncedAt,
    setLastSyncError,
  } = useConnection();
  const runningRef = useRef(false);
  const stationRef = useRef(stationId);
  stationRef.current = stationId;
  const courrierRef = useRef(courrierEnabled);
  courrierRef.current = courrierEnabled;
  const lastPullRef = useRef(0);
  const lastReferentielsRef = useRef(0);
  const lastClockRef = useRef(0);

  const updateQueueState = useCallback(async () => {
    const count = await getPendingCount();
    setPendingCount(count);
    setLastSyncError(await getLastSyncError());
    return count;
  }, [setLastSyncError, setPendingCount]);

  // force: pull and refresh reference data now (on start, on reconnection)
  const runSync = useCallback(async (force = false) => {
    if (runningRef.current || !isOnline()) {
      await updateQueueState();
      return;
    }

    runningRef.current = true;
    setSyncing(true);
    setLastSyncError(null);

    try {
      // Gap between this device's clock and the server's: used to date what is recorded (deviceClock)
      if (force || Date.now() - lastClockRef.current >= REFERENTIELS_INTERVAL_MS) {
        lastClockRef.current = Date.now();
        await syncServerClock();
      }
      // 1. Send the operations recorded on this device (sales, cancellations…), if any
      let result = { failed: 0, waitingOtherUser: 0 };
      // Records whose send was cut before this version, in no queue: queued again (once per session)
      await recoverUnqueuedRecords().catch(() => { /* tried again at the next sync */ });
      // Tickets refused for a number already taken: sent again with a new number (once per session)
      await retryTakenTicketNumbers().catch(() => { /* tried again at the next session */ });
      // Expenses refused on a guichet PC shared by two guichetiers: sent again (once per session)
      await retryRefusedSharedPcExpenses().catch(() => { /* tried again at the next session */ });
      if (await getPendingCount() > 0) {
        // Before flushing, ensure the Supabase auth session is still valid.
        // After a long offline period the access token may have expired.
        const authValid = await ensureAuthSession();
        if (!authValid) {
          setLastSyncError('Session expirée. Veuillez vous reconnecter pour synchroniser les opérations en attente.');
          await updateQueueState();
          return;
        }
        result = await flushSyncQueue();
        if (!isOnline()) return;
      }

      // 2. Pull this station's departures and tickets, only while the page is on screen
      const now = Date.now();
      const visible = typeof document === 'undefined' || document.visibilityState === 'visible';
      if (force || (visible && now - lastPullRef.current >= PULL_INTERVAL_MS)) {
        lastPullRef.current = now;
        // force (start, reconnection): everything read again in full; else only what changed
        const pulled = await syncDepartsAndTicketsFromServer(stationRef.current, undefined, undefined, { full: force });
        // The Départs screen already open showed its list as read at opening: a departure deleted
        // (or added) by the admin stayed on screen until the guichetier reloaded (11/12/2026).
        if (pulled.ok && typeof window !== 'undefined') window.dispatchEvent(new Event(POS_SERVER_SYNCED_EVENT));
      }

      // 3. Reference data (lines, buses, drivers, fares, stations) changes rarely
      if (force || now - lastReferentielsRef.current >= REFERENTIELS_INTERVAL_MS) {
        lastReferentielsRef.current = now;
        try {
          await refreshAllReferentiels();
        } catch {
          // Reference data refresh is non-critical for the queued operations.
        }
      }

      // 4. Courrier: parcels registered here without network, parcels to receive
      if (courrierRef.current) {
        try {
          await syncCourrierInBackground(stationRef.current, force);
        } catch {
          // The courrier queue stays on the device and is sent at the next run.
        }
      }

      const remaining = await updateQueueState();
      // The operations of every guichetier of the device are sent, each in its author's name
      // (also those of the one who worked before). The server session of another account still
      // reads the server with that account's rights: the guichetier is asked to log in again.
      if (await isServerSessionOfAnotherUser()) {
        setLastSyncError(remaining === 0
          ? 'Ventes envoyées. Session serveur d\'un autre guichetier sur ce poste : déconnectez-vous puis reconnectez-vous avec Internet pour voir vos chiffres à jour'
          : 'Session serveur d\'un autre guichetier sur ce poste : déconnectez-vous puis reconnectez-vous avec Internet');
      } else if (result.failed === 0 && remaining === 0) {
        setLastSyncedAt(new Date().toISOString());
      }
    } catch (error) {
      setLastSyncError(error instanceof Error ? error.message : 'Erreur inconnue pendant la synchronisation');
      await updateQueueState();
    } finally {
      runningRef.current = false;
      setSyncing(false);
    }
  }, [setLastSyncError, setLastSyncedAt, setSyncing, updateQueueState]);

  useEffect(() => {
    const unsubscribe = onOnlineChange((online) => {
      // The courrier screens then switch to the device's data at once, as the sale does
      if (courrierRef.current) setCourrierOnline(online);
      if (online) void runSync(true);
    });
    return unsubscribe;
  }, [runSync]);

  useEffect(() => {
    if (status === 'online') void runSync(true);
  }, [runSync, status]);

  useEffect(() => {
    const interval = setInterval(() => {
      if (status === 'online') void runSync();
      else void updateQueueState();
    }, SEND_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [runSync, status, updateQueueState]);

  // Back on screen after a while: catch up at once instead of waiting for the next pull
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible' && status === 'online') void runSync();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [runSync, status]);
}
