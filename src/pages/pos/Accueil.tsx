import { useNavigate } from 'react-router-dom';
import { useEffect, useState } from 'react';
import {
  PlusCircle, Ticket, Receipt, Lock,
  Settings as SettingsIcon, LogOut, Bus, Truck, Wallet, Package, UploadCloud, Loader2,
} from 'lucide-react';
import { supabase } from '@/services/supabase';
import { usePOSSession } from '@/services/pos/POSSessionContext';
import { PWAUpdateBanner } from '@/components/pos/PWAUpdateBanner';
import { ConnectionBanner } from '@/components/pos/ConnectionBanner';
import { StorageAlert } from '@/components/pos/StorageAlert';
import { useAutoSync } from '@/services/pos/useAutoSync';
import { flushSyncQueue, getPendingCount, isOnline, isServerSessionOfAnotherUser, retryAllRefused } from '@/services/pos/syncEngine';
import { confirmDialog } from '@/components/ui/ConfirmDialog';

interface TileConfig {
  label: string;
  icon: typeof PlusCircle;
  path: string;
  color: string;
  bgColor: string;
}

export default function POSAccueil() {
  const navigate = useNavigate();
  const { session, logout } = usePOSSession();
  const [pendingRamassage, setPendingRamassage] = useState(0);
  const courrierEnabled = session?.courrier_enabled === true;
  useAutoSync(session?.station_id, session?.courrier_enabled === true);

  // Operations not yet sent stay on the device and leave as soon as it has Internet, whoever is
  // logged in on it then (each in its author's name): say so before logging out
  const handleLogout = async () => {
    const pending = await getPendingCount();
    const many = pending > 1;
    if (pending > 0 && !await confirmDialog(
      `${pending} opération${many ? 's' : ''} pas encore envoyée${many ? 's' : ''} au serveur. `
      + `${many ? 'Elles resteront' : 'Elle restera'} sur ce poste et ${many ? 'partiront' : 'partira'} `
      + 'automatiquement dès qu\'il aura Internet, même si un autre guichetier s\'y connecte. Ne videz pas le navigateur.\n\n'
      + 'Se déconnecter quand même ?',
    )) return;
    await logout();
    navigate('/guichet/connexion');
  };

  // « Fin de service »: everything recorded on this device is sent now; without network it stays
  // on the device and leaves by itself as soon as it has Internet, also with the next guichetier
  const [endBusy, setEndBusy] = useState(false);
  const [endResult, setEndResult] = useState<{ ok: boolean; text: string } | null>(null);
  const handleEndOfService = async () => {
    setEndBusy(true);
    setEndResult(null);
    try {
      if (isOnline()) {
        // The operations refused earlier are sent again too (a departure refused, its tickets after)
        await retryAllRefused();
        await flushSyncQueue();
      }
      const pending = await getPendingCount();
      const many = pending > 1;
      if (pending > 0 && isOnline() && await isServerSessionOfAnotherUser()) {
        setEndResult({ ok: false, text: `${pending} opération${many ? 's' : ''} pas encore ${many ? 'envoyées' : 'envoyée'} : ce navigateur est connecté au serveur avec le compte d'un autre guichetier (d'une autre gare). Déconnectez-vous, reconnectez-vous avec votre compte et Internet, puis cliquez à nouveau sur « Fin de service ».` });
      } else if (pending === 0) {
        setEndResult({ ok: true, text: 'Fin de service : tout est envoyé au serveur. Vous pouvez vous déconnecter.' });
      } else if (!isOnline()) {
        setEndResult({ ok: false, text: `Pas de connexion : ${pending} opération${many ? 's restent' : ' reste'} sur ce poste. ${many ? 'Elles partiront' : 'Elle partira'} automatiquement dès qu'il aura Internet, même si un autre guichetier s'y connecte demain. Ne videz pas le navigateur.` });
      } else {
        setEndResult({ ok: false, text: `${pending} opération${many ? 's' : ''} pas encore ${many ? 'acceptées' : 'acceptée'} par le serveur : cliquez sur « Voir » dans le bandeau pour ${many ? 'les' : 'la'} traiter. Le reste est envoyé.` });
      }
    } finally {
      setEndBusy(false);
    }
  };

  useEffect(() => {
    if (!session?.station_id) return;
    let cancelled = false;
    const load = async () => {
      const { count } = await supabase
        .from('ramassage_notifications')
        .select('id', { count: 'exact', head: true })
        .eq('destination_station_id', session.station_id)
        .eq('status', 'pending');
      if (!cancelled) setPendingRamassage(count ?? 0);
    };
    load();
    const ch = supabase
      .channel('ramassage_notifs_' + session.station_id)
      .on('postgres_changes', {
        event: '*',
        schema: 'public',
        table: 'ramassage_notifications',
        filter: `destination_station_id=eq.${session.station_id}`,
      }, load)
      .subscribe();
    return () => { cancelled = true; supabase.removeChannel(ch); };
  }, [session?.station_id]);

  const allTiles: TileConfig[] = [
    { label: 'Nouveau départ', icon: PlusCircle, path: '/guichet/depart/nouveau', color: '#0B7439', bgColor: '#d4edda' },
    { label: 'Vente des tickets', icon: Ticket, path: '/guichet/departs', color: '#1D6FA4', bgColor: '#DBEAFE' },
    { label: 'Recette bagage', icon: Wallet, path: '/guichet/recette-bagage', color: '#047857', bgColor: '#D1FAE5' },
    { label: 'Nouvelles dépenses', icon: Receipt, path: '/guichet/depenses', color: '#AF3029', bgColor: '#f8d7d5' },
    { label: 'Ramassage', icon: Bus, path: '/guichet/ramassage', color: '#0EA5E9', bgColor: '#E0F2FE' },
    { label: 'Convoi', icon: Truck, path: '/guichet/convois', color: '#D97706', bgColor: '#FEF3C7' },
    ...(courrierEnabled
      ? [{ label: 'COURRIER', icon: Package, path: '/guichet/courrier', color: '#7C3AED', bgColor: '#EDE9FE' }]
      : []),
    { label: 'Clôture', icon: Lock, path: '/guichet/cloture', color: '#4A6B55', bgColor: '#E2EAE5' },
  ];

  return (
    <div className="min-h-screen flex flex-col" style={{ backgroundColor: 'var(--bg-subtle)' }}>
      <header
        className="px-4 py-4 sticky top-0 z-30"
        style={{ backgroundColor: 'var(--primary)', color: 'white' }}
      >
        <div className="flex items-center justify-between">
          <div className="min-w-0">
            <p className="text-sm font-bold leading-tight truncate">
              {session?.station_name ?? 'Gare'}
            </p>
            <p className="text-xs opacity-80 leading-tight truncate">
              {session?.full_name ?? 'Terminal de vente'}
            </p>
          </div>
          <div className="flex items-center gap-2 flex-shrink-0">
            <button
              onClick={handleEndOfService}
              disabled={endBusy}
              className="flex items-center gap-1.5 px-3 h-11 rounded-xl text-sm font-bold transition-colors disabled:opacity-60"
              style={{ backgroundColor: 'white', color: 'var(--primary)' }}
              title="Envoyer au serveur tout ce qui a été fait sur ce poste"
            >
              {endBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <UploadCloud className="w-4 h-4" />} Fin de service
            </button>
            <button
              onClick={() => navigate('/guichet/parametres')}
              className="flex items-center justify-center w-11 h-11 rounded-xl transition-colors hover:bg-white/15"
              aria-label="Paramètres"
            >
              <SettingsIcon className="w-5 h-5" />
            </button>
            <button
              onClick={handleLogout}
              className="flex items-center justify-center w-11 h-11 rounded-xl transition-colors hover:bg-white/15"
              aria-label="Déconnexion"
            >
              <LogOut className="w-5 h-5" />
            </button>
          </div>
        </div>
      </header>

      <ConnectionBanner />
      <StorageAlert />
      {endResult && (
        <div role="status" className="mx-4 mt-3 rounded-xl px-3 py-2.5 text-sm font-bold sm:mx-6"
          style={{ backgroundColor: endResult.ok ? 'var(--success-light)' : 'var(--warning-light, #FEF3C7)', color: endResult.ok ? 'var(--success)' : 'var(--warning, #B45309)' }}>
          {endResult.text}
        </div>
      )}

      <main className="flex-1 px-4 py-6 sm:px-6">
        <h2 className="text-lg font-bold mb-4" style={{ color: 'var(--text-primary)' }}>
          Menu principal
        </h2>

        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 sm:gap-4">
          {allTiles.map(tile => {
            const Icon = tile.icon;
            return (
              <button
                key={tile.path + tile.label}
                onClick={() => navigate(tile.path)}
                className="relative flex flex-col items-center justify-center gap-3 p-4 sm:p-6 rounded-2xl border-2 transition-all active:scale-95 hover:shadow-md min-h-[140px] sm:min-h-[160px]"
                style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)' }}
              >
                {tile.label === 'Ramassage' && pendingRamassage > 0 && (
                  <span className="absolute top-2 right-2 min-w-[24px] h-6 px-1.5 rounded-full text-white text-xs font-bold flex items-center justify-center animate-pulse" style={{ backgroundColor: '#DC2626' }}>
                    {pendingRamassage}
                  </span>
                )}
                <div
                  className="w-14 h-14 sm:w-16 sm:h-16 rounded-2xl flex items-center justify-center transition-transform"
                  style={{ backgroundColor: tile.bgColor, color: tile.color }}
                >
                  <Icon className="w-7 h-7 sm:w-8 sm:h-8" strokeWidth={2} />
                </div>
                <span className="text-sm sm:text-base font-bold text-center leading-tight" style={{ color: 'var(--text-primary)' }}>
                  {tile.label}
                </span>
              </button>
            );
          })}
        </div>

        <div className="mt-8 text-center">
          <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
            Sélectionnez une action pour commencer
          </p>
        </div>
      </main>

      <PWAUpdateBanner />
    </div>
  );
}
