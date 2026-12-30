import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Bell } from 'lucide-react';
import { supabase } from '../../services/supabase';
import { useAuthStore } from '../../store/authStore';

interface FuelNotif { id: string; message: string; lu: boolean; created_at: string; entity: string | null }

/**
 * Bell of the pompiste space (30/12/2026). The superviseur pompiste receives each correction asked
 * by a pompiste (to authorise or refuse); the pompiste receives the decision. A click opens the
 * list concerned.
 */
export default function FuelCorrectionsBell() {
  const user = useAuthStore(s => s.user);
  const navigate = useNavigate();
  const [notifs, setNotifs] = useState<FuelNotif[]>([]);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const unread = notifs.filter(n => !n.lu);

  useEffect(() => {
    if ((user?.role !== 'superviseur_pompiste' && user?.role !== 'pompiste') || !user?.id) return;
    const load = async () => {
      const { data } = await supabase
        .from('fuel_notifications')
        .select('id, message, lu, created_at, entity')
        .eq('destinataire_id', user.id)
        .order('created_at', { ascending: false })
        .limit(30);
      if (data) setNotifs(data as FuelNotif[]);
    };
    void load();
    const channel = supabase
      .channel(`fuel-notifs-${user.id}`)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'fuel_notifications', filter: `destinataire_id=eq.${user.id}` }, () => { void load(); })
      .subscribe();
    return () => { supabase.removeChannel(channel); };
  }, [user?.role, user?.id]);

  useEffect(() => {
    const handler = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  if (user?.role !== 'superviseur_pompiste' && user?.role !== 'pompiste') return null;
  const supervisor = user.role === 'superviseur_pompiste';

  const openNotif = async (n: FuelNotif) => {
    if (!n.lu) {
      setNotifs(list => list.map(x => (x.id === n.id ? { ...x, lu: true } : x)));
      await supabase.from('fuel_notifications').update({ lu: true }).eq('id', n.id);
    }
    setOpen(false);
    navigate(n.entity === 'enlevement' ? '/pompiste/enlevements' : '/pompiste/depotages');
  };
  const markAll = async () => {
    if (!user?.id) return;
    setNotifs(list => list.map(x => ({ ...x, lu: true })));
    await supabase.from('fuel_notifications').update({ lu: true }).eq('destinataire_id', user.id).eq('lu', false);
  };

  return (
    <div className="relative" ref={ref}>
      <button onClick={() => setOpen(v => !v)} className="relative p-2 rounded-xl hover:bg-gray-100 transition-colors" title={supervisor ? 'Corrections à autoriser' : 'Réponses à vos demandes de correction'}>
        <Bell className="w-4 h-4 sm:w-5 sm:h-5" style={{ color: unread.length > 0 ? '#DC2626' : 'var(--text-secondary)' }} />
        {unread.length > 0 && (
          <span className="absolute -top-0.5 -right-0.5 min-w-4 h-4 px-1 rounded-full text-white font-bold flex items-center justify-center" style={{ backgroundColor: '#DC2626', fontSize: 10 }}>
            {unread.length > 9 ? '9+' : unread.length}
          </span>
        )}
      </button>
      {open && (
        <div className="absolute right-0 top-full mt-2 w-80 sm:w-96 rounded-2xl shadow-xl overflow-hidden z-50 max-h-[70vh] flex flex-col" style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--border)' }}>
          <div className="px-4 py-3 border-b flex items-center justify-between" style={{ borderColor: 'var(--border)', backgroundColor: '#FEE2E2' }}>
            <span className="text-sm font-semibold" style={{ color: '#991B1B' }}>
              {supervisor ? 'Corrections à autoriser' : 'Vos demandes de correction'} — {unread.length} non lue{unread.length > 1 ? 's' : ''}
            </span>
            {unread.length > 0 && <button onClick={markAll} className="text-xs font-medium" style={{ color: 'var(--primary)' }}>Tout marquer lu</button>}
          </div>
          <div className="overflow-y-auto">
            {notifs.length === 0 && <p className="px-4 py-6 text-sm text-center" style={{ color: 'var(--text-muted)' }}>Aucune notification pour l'instant</p>}
            {notifs.map(n => (
              <button key={n.id} onClick={() => openNotif(n)} className="block w-full text-left px-4 py-3 border-b last:border-0 hover:bg-gray-50" style={{ borderColor: 'var(--border)' }}>
                <div className="flex items-start gap-2">
                  {!n.lu && <span className="w-2 h-2 rounded-full flex-shrink-0 mt-1.5" style={{ backgroundColor: '#DC2626' }} />}
                  <div className="flex-1 min-w-0">
                    <p className="text-sm" style={{ color: 'var(--text-primary)', fontWeight: n.lu ? 400 : 600 }}>{n.message}</p>
                    <p className="text-xs mt-0.5" style={{ color: 'var(--text-muted)' }}>{new Date(n.created_at).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })}</p>
                  </div>
                </div>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
