import { useCallback, useEffect, useState } from 'react';
import { KeyRound, Loader2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { supabase } from '@/services/supabase';
import { useAuthStore } from '@/store/authStore';
import { login as courrierLogin } from '@/services/courrier/offlineAuth';
import { flushSyncQueue, getPendingCount } from '@/services/courrier/syncEngine';
import type { ConnectionStatus } from '@/services/courrier/ConnectionContext';

/**
 * The browser holds a server session of this account, still valid. getSession renews an expired
 * one by itself; no renewal is asked here, so as not to race the automatic one (a renewal token
 * used twice ends the session).
 */
async function hasServerSessionFor(userId: string): Promise<boolean> {
  try {
    const { data: { session } } = await supabase.auth.getSession();
    return session?.user?.id === userId && (!session.expires_at || session.expires_at * 1000 > Date.now());
  } catch {
    return true; // unknown: nothing asked of the agent
  }
}

const CHECK_EVERY_MS = 60_000;

/**
 * Back on the Internet after an offline login (29/12/2026).
 *
 * An agent signed in without network has no session on the server: when the network came back,
 * the parcels waiting on the device did not leave (« Session expirée… ») and the server's lists
 * stayed empty, until the agent thought of logging out and in again. YOP-GAGNOA, 28/12: parcels
 * registered from 12:46 reached the server at 14:34. The agent now types the password here, on
 * the page where they are, and what waits is sent at once.
 */
export function CourrierReconnectPrompt({ status, pendingCount }: { status: ConnectionStatus; pendingCount: number }) {
  const user = useAuthStore(s => s.user);
  const [needed, setNeeded] = useState(false);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const check = useCallback(async () => {
    if (status !== 'online' || !user?.id || user.role !== 'agent_colis' || document.hidden) return;
    setNeeded(!(await hasServerSessionFor(user.id)));
  }, [status, user?.id, user?.role]);

  useEffect(() => {
    if (status !== 'online') { setNeeded(false); return; }
    void check();
    const timer = setInterval(() => { void check(); }, CHECK_EVERY_MS);
    return () => clearInterval(timer);
  }, [status, check]);

  // Courier agents only: the guichet has its own login and its own reconnection
  if (!needed || !user?.email || user.role !== 'agent_colis') return null;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setError(null);
    const result = await courrierLogin(user.email, password);
    if (!result.success || result.offline) {
      setBusy(false);
      setError(result.offline
        ? 'Le serveur ne répond pas encore : réessayez dans un instant.'
        : (result.error ?? 'Connexion refusée'));
      return;
    }
    const waiting = await getPendingCount();
    try { await flushSyncQueue(); } catch { /* sent by the automatic sync */ }
    const left = await getPendingCount();
    setBusy(false);
    setPassword('');
    setNeeded(false);
    const sent = Math.max(0, waiting - left);
    toast.success(sent > 0
      ? `Reconnecté : ${sent} opération${sent > 1 ? 's' : ''} envoyée${sent > 1 ? 's' : ''} au serveur`
      : 'Reconnecté au serveur');
  };

  return (
    <form
      onSubmit={submit}
      className="mx-4 mt-3 rounded-xl p-4 flex flex-col gap-3"
      style={{ backgroundColor: '#FFFBEB', border: '2px solid #F59E0B' }}
    >
      <div className="flex items-start gap-3">
        <KeyRound className="w-5 h-5 flex-shrink-0 mt-0.5" style={{ color: '#B45309' }} />
        <div className="text-sm" style={{ color: '#78350F' }}>
          <p className="font-bold">Internet est revenu : entrez votre mot de passe</p>
          <p className="mt-0.5">
            Vous êtes connecté hors ligne. {pendingCount > 0
              ? <>Les <strong>{pendingCount}</strong> opération{pendingCount > 1 ? 's' : ''} en attente partiront dès la reconnexion.</>
              : <>Reconnectez-vous pour voir les courriers du serveur.</>}
            {' '}Vous restez sur cette page.
          </p>
        </div>
      </div>
      <div className="flex flex-col sm:flex-row gap-2">
        <input
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={e => setPassword(e.target.value)}
          placeholder={`Mot de passe de ${user.email}`}
          className="flex-1 px-3 py-2.5 rounded-lg border text-sm"
          style={{ borderColor: '#F59E0B', backgroundColor: '#fff' }}
          disabled={busy}
        />
        <button
          type="submit"
          disabled={busy || !password}
          className="px-4 py-2.5 rounded-lg text-sm font-bold text-white flex items-center justify-center gap-2 disabled:opacity-60"
          style={{ backgroundColor: '#B45309' }}
        >
          {busy && <Loader2 className="w-4 h-4 animate-spin" />}
          Se reconnecter
        </button>
      </div>
      {error && <p className="text-sm font-semibold" style={{ color: '#B91C1C' }}>{error}</p>}
    </form>
  );
}
