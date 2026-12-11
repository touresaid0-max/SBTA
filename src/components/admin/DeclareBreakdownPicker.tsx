import { useEffect, useMemo, useState } from 'react';
import { Wrench, X, Loader2, Search, Bus as BusIcon, User } from 'lucide-react';
import { fetchBreakdownCandidates, type BreakdownCandidate } from '../../services/breakdown.service';
import DeclareBreakdownModal, { type BreakdownTarget } from './DeclareBreakdownModal';
import { safeFormat } from '@/utils/safeFormat';
import { trustedNowIso } from '@/services/offline/deviceClock';

/**
 * The DAF's « Signaler une panne » (Gestion des pannes, 11/12/2026): it has no Planification page, so
 * the departure is chosen here (a day, then a departure of that day not cancelled, finished or
 * already broken down), then the same window as the chef de gare's and the admin's.
 */
export default function DeclareBreakdownPicker({ onClose, onDeclared }: { onClose: () => void; onDeclared: () => void }) {
  const [date, setDate] = useState(() => trustedNowIso().slice(0, 10));
  const [rows, setRows] = useState<BreakdownCandidate[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [target, setTarget] = useState<BreakdownTarget | null>(null);

  useEffect(() => {
    let alive = true;
    setRows(null); setError(null);
    fetchBreakdownCandidates(date)
      .then(r => { if (alive) setRows(r); })
      .catch(e => { if (alive) setError(/breakdown_candidate_schedules|schema cache|could not find/i.test(String(e?.message)) ? 'La déclaration de panne n\'est pas encore installée sur le serveur (SQL à exécuter).' : String(e?.message || 'Erreur de chargement')); });
    return () => { alive = false; };
  }, [date]);

  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    if (!rows) return [];
    return t ? rows.filter(r => [r.route_name, r.station_name, r.bus_registration, r.driver_name].some(v => (v ?? '').toLowerCase().includes(t))) : rows;
  }, [rows, q]);

  if (target) {
    return <DeclareBreakdownModal schedule={target} onClose={() => setTarget(null)} onDeclared={onDeclared} />;
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ backgroundColor: 'rgba(0,0,0,0.5)' }}
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="rounded-2xl shadow-xl w-full max-w-3xl max-h-[calc(100vh-2rem)] flex flex-col" style={{ backgroundColor: 'var(--surface, #fff)', border: '1px solid var(--border, #E5E7EB)' }}>
        <div className="flex items-center justify-between px-6 py-5 border-b" style={{ borderColor: 'var(--border, #E5E7EB)' }}>
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl flex items-center justify-center" style={{ backgroundColor: '#FEF2F2' }}>
              <Wrench className="w-5 h-5" style={{ color: '#DC2626' }} />
            </div>
            <div>
              <p className="font-bold" style={{ color: 'var(--text-primary, #111827)' }}>Signaler une panne</p>
              <p className="text-xs" style={{ color: 'var(--text-secondary, #374151)' }}>Choisissez le départ du car en panne</p>
            </div>
          </div>
          <button onClick={onClose} className="p-2 rounded-lg hover:bg-gray-100" aria-label="Fermer"><X className="w-5 h-5" style={{ color: 'var(--text-muted, #6B7280)' }} /></button>
        </div>

        <div className="px-6 pt-4 flex flex-wrap gap-3">
          <input type="date" value={date} onChange={e => setDate(e.target.value)}
            className="px-3 py-2 rounded-lg border text-sm" style={{ borderColor: 'var(--border, #E5E7EB)' }} />
          <div className="relative flex-1 min-w-[220px]">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4" style={{ color: 'var(--text-muted, #9CA3AF)' }} />
            <input value={q} onChange={e => setQ(e.target.value)} placeholder="Gare, ligne, car ou chauffeur…"
              className="w-full pl-9 pr-3 py-2 rounded-lg border text-sm" style={{ borderColor: 'var(--border, #E5E7EB)' }} />
          </div>
        </div>

        <div className="px-6 py-4 overflow-y-auto flex-1">
          {error ? (
            <p className="text-sm" style={{ color: '#B42318' }}>{error}</p>
          ) : !rows ? (
            <p className="text-sm flex items-center gap-2" style={{ color: 'var(--text-muted, #6B7280)' }}><Loader2 className="w-4 h-4 animate-spin" /> Chargement des départs…</p>
          ) : shown.length === 0 ? (
            <p className="text-sm" style={{ color: 'var(--text-muted, #6B7280)' }}>Aucun départ à déclarer en panne ce jour-là (annulés, terminés et déjà en panne exclus).</p>
          ) : (
            <div className="rounded-lg border overflow-hidden" style={{ borderColor: 'var(--border, #E5E7EB)' }}>
              <table className="w-full text-sm">
                <thead style={{ backgroundColor: 'var(--surface-raised, #F8FAF8)' }}>
                  <tr className="text-left text-xs" style={{ color: 'var(--text-muted, #6B7280)' }}>
                    <th className="px-3 py-2">Gare</th><th className="px-3 py-2">N°</th><th className="px-3 py-2">Ligne</th>
                    <th className="px-3 py-2">Car / chauffeur</th><th className="px-3 py-2 text-right">Passagers</th><th className="px-3 py-2"></th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map(r => (
                    <tr key={r.id} className="border-t" style={{ borderColor: 'var(--border, #E5E7EB)' }}>
                      <td className="px-3 py-2 font-semibold" style={{ color: 'var(--text-primary, #111827)' }}>{r.station_name ?? '—'}</td>
                      <td className="px-3 py-2">{r.departure_number ?? '—'}</td>
                      <td className="px-3 py-2">{r.route_name ?? '—'}<div className="text-xs" style={{ color: 'var(--text-muted, #6B7280)' }}>{safeFormat(r.departure_datetime, 'HH:mm')}</div></td>
                      <td className="px-3 py-2">
                        <div className="flex items-center gap-1"><BusIcon className="w-3.5 h-3.5" style={{ color: 'var(--text-muted, #6B7280)' }} />{r.bus_registration ?? '—'}</div>
                        <div className="flex items-center gap-1 text-xs" style={{ color: 'var(--text-muted, #6B7280)' }}><User className="w-3 h-3" />{r.driver_name ?? '—'}</div>
                      </td>
                      <td className="px-3 py-2 text-right whitespace-nowrap">{r.seats_reserved}/{r.capacity || '—'}</td>
                      <td className="px-3 py-2 text-right">
                        <button type="button"
                          onClick={() => setTarget({
                            id: r.id, route: r.route_name ?? 'Départ', when: safeFormat(r.departure_datetime, "dd/MM/yyyy 'à' HH:mm"),
                            bus: r.bus_registration, driver: r.driver_name, seats: r.seats_reserved, capacity: r.capacity, fillRate: Number(r.fill_rate ?? 0),
                          })}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-white" style={{ backgroundColor: '#DC2626' }}>
                          <Wrench className="w-3.5 h-3.5" /> Panne
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
