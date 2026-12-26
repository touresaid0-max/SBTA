import { Outlet } from 'react-router-dom';
import { ConnectionProvider } from '@/services/courrier/ConnectionContext';
import { useAutoSync } from '@/services/courrier/useAutoSync';
import { useCourrierUser } from '@/services/courrier/useCourrierUser';
import { useAuthStore } from '@/store/authStore';

/** Sends the queued parcels and keeps the device up to date, whatever the page shown. */
function SyncedPages() {
  const { station_id } = useCourrierUser();
  useAutoSync(station_id ?? undefined);
  return <Outlet />;
}

/**
 * Common frame of the courier agents' pages (23/12/2026), as POSLayout for the guichet.
 *
 * Each page had its own connection state, and only the dashboard sent the queue: a parcel
 * registered without network waited for the agent to come back to it. One state and one sync are
 * now shared by all these pages, and kept from one page to the next.
 */
export function AgentColisSync() {
  const role = useAuthStore(s => s.user?.role);
  // The supervisor also opens the SMS fees report: nothing to send from there
  if (role !== 'agent_colis') return <Outlet />;
  return <ConnectionProvider><SyncedPages /></ConnectionProvider>;
}
