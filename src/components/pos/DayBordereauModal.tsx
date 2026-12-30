import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, Loader2, Printer, X } from 'lucide-react';
import { loadDayBordereau } from '@/services/pos/dayBordereau';
import { printDayBordereau } from '@/services/pos/printService';
import type { DayBordereauData } from '@/types/counter.types';

interface Props {
  /** YYYY-MM-DD */
  today: string;
  stationName?: string;
  agentName: string;
  phoneLine?: string;
  onClose: () => void;
}

const num = (n: number) => Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '\u202f');
const plural = (n: number) => (n > 1 ? 's' : '');

/**
 * « Bordereau de la journée »: the day of the whole station, one line per agent, checked before it
 * is printed. Every agent is always there: none can be left out of the paper.
 */
export default function DayBordereauModal({ today, stationName, agentName, phoneLine, onClose }: Props) {
  const [day, setDay] = useState(today);
  const [data, setData] = useState<DayBordereauData | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [printing, setPrinting] = useState(false);
  // Only the answer of the last day asked is shown
  const asked = useRef(0);

  const read = useCallback(async (d: string): Promise<DayBordereauData | null> => {
    const n = ++asked.current;
    setLoading(true);
    setError('');
    try {
      const res = await loadDayBordereau(d, agentName);
      if (n !== asked.current) return null;
      setData(res);
      return res;
    } catch (e) {
      if (n === asked.current) {
        setData(null);
        setError(e instanceof Error ? e.message : 'La journée n’a pas pu être lue. Réessayez.');
      }
      return null;
    } finally {
      if (n === asked.current) setLoading(false);
    }
  }, [agentName]);

  useEffect(() => {
    setData(null);
    void read(day);
    return () => { asked.current++; };
  }, [day, read]);

  const print = async () => {
    setPrinting(true);
    try {
      // Read again: the other agents may have sold since the window was opened
      const fresh = await read(day);
      if (fresh && fresh.agents.length > 0) await printDayBordereau({ data: fresh, phoneLine });
    } catch {
      setError('L’impression n’a pas pu être lancée. Réessayez.');
    } finally {
      setPrinting(false);
    }
  };

  const openList = (data?.agents ?? []).filter(a => a.open_numbers.length > 0)
    .map(a => `${a.name}, n° ${a.open_numbers.join(', ')}`).join(' ; ');
  const cell = 'px-2 py-2.5 text-right whitespace-nowrap';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div role="dialog" aria-modal="true" aria-labelledby="day-bordereau-title" className="flex w-full max-w-4xl flex-col overflow-hidden rounded-2xl shadow-2xl" style={{ backgroundColor: 'var(--surface)', maxHeight: '92vh' }}>
        <div className="flex flex-wrap items-start justify-between gap-3 border-b px-5 py-4" style={{ borderColor: 'var(--border)' }}>
          <div className="min-w-0">
            <h2 id="day-bordereau-title" className="text-lg font-bold" style={{ color: 'var(--text-primary)' }}>Bordereau de la journée</h2>
            <p className="mt-0.5 text-sm" style={{ color: 'var(--text-secondary)' }}>
              {data?.station_name ?? stationName} · tous les guichets de la gare
            </p>
          </div>
          <div className="flex items-center gap-2">
            <input
              type="date" aria-label="Jour du bordereau" value={day} max={today} disabled={printing}
              onChange={e => { const v = e.target.value; if (/^20\d{2}-\d{2}-\d{2}$/.test(v) && v <= today) setDay(v); }}
              className="rounded-lg border px-3 py-2 text-sm font-semibold"
              style={{ borderColor: 'var(--border)', color: 'var(--text-primary)', backgroundColor: 'var(--surface)' }}
            />
            <button type="button" onClick={onClose} aria-label="Fermer" className="rounded-lg p-1.5" style={{ color: 'var(--text-muted)' }}>
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        <div className="space-y-3 overflow-y-auto p-5">
          {error && (
            <div role="alert" className="flex items-start gap-2 rounded-xl px-3 py-2.5 text-sm" style={{ backgroundColor: 'var(--danger-light)', color: 'var(--danger)' }}>
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span className="flex-1">{error}</span>
              <button type="button" onClick={() => void read(day)} className="font-bold underline">Réessayer</button>
            </div>
          )}
          {!data && loading && (
            <p className="flex items-center justify-center gap-2 py-10 text-sm" style={{ color: 'var(--text-secondary)' }}>
              <Loader2 className="h-4 w-4 animate-spin" /> Lecture des ventes de la gare…
            </p>
          )}
          {data && data.agents.length === 0 && (
            <p className="py-10 text-center text-sm" style={{ color: 'var(--text-secondary)' }}>Aucun départ dans cette gare le {data.day}.</p>
          )}
          {data && data.agents.length > 0 && (
            <>
              <div className="overflow-x-auto rounded-xl border" style={{ borderColor: 'var(--border)' }}>
                <table className="w-full text-sm" style={{ color: 'var(--text-primary)', fontVariantNumeric: 'tabular-nums' }}>
                  <thead>
                    <tr className="text-xs" style={{ backgroundColor: 'var(--surface-raised)', color: 'var(--text-secondary)' }}>
                      <th className="px-3 py-2 text-left">Agent</th>
                      {['Départs', 'Sièges', 'Tickets', 'Dépenses', 'Solde', 'Bagages', 'État'].map(h => <th key={h} className="px-2 py-2 text-right">{h}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {data.agents.map(a => (
                      <tr key={a.id} className="border-t" style={{ borderColor: 'var(--border)' }}>
                        <td className="px-3 py-2.5">
                          <span className="font-bold">{a.name}</span>
                          {a.from && <span className="block text-xs" style={{ color: 'var(--text-secondary)' }}>de {a.from} à {a.to}</span>}
                        </td>
                        <td className={cell}>{a.totals.departures}</td>
                        <td className={cell}>{num(a.totals.seats_sold)}</td>
                        <td className={cell}>{num(a.totals.total_ticket)}</td>
                        <td className={cell}>{num(a.totals.total_charges)}</td>
                        <td className={`${cell} font-bold`}>{num(a.totals.solde_ticket)}</td>
                        <td className={cell}>{num(a.totals.total_baggage)}</td>
                        <td className={cell}>
                          <span className="rounded-full px-2.5 py-1 text-xs font-bold" style={a.open_numbers.length > 0
                            ? { backgroundColor: 'var(--warning-light)', color: '#8a4b03' }
                            : { backgroundColor: 'var(--primary-light)', color: 'var(--primary)' }}>
                            {a.open_numbers.length > 0 ? `${a.open_numbers.length} ouvert${plural(a.open_numbers.length)}` : 'Clôturés'}
                          </span>
                        </td>
                      </tr>
                    ))}
                    <tr className="font-extrabold" style={{ backgroundColor: 'var(--primary-light)', color: '#1A2E22' }}>
                      <td className="px-3 py-2.5">Total de la gare</td>
                      <td className={cell}>{data.totals.departures}</td>
                      <td className={cell}>{num(data.totals.seats_sold)}</td>
                      <td className={cell}>{num(data.totals.total_ticket)}</td>
                      <td className={cell}>{num(data.totals.total_charges)}</td>
                      <td className={cell}>{num(data.totals.solde_ticket)} F</td>
                      <td className={cell}>{num(data.totals.total_baggage)}</td>
                      <td />
                    </tr>
                  </tbody>
                </table>
              </div>
              {data.ramassage.count > 0 && (
                <p className="text-right text-sm" style={{ color: 'var(--text-primary)' }}>
                  Ramassage ({data.ramassage.count}) : {num(data.ramassage.amount)} F · <b>Solde + ramassage : {num(data.totals.solde_ticket + data.ramassage.amount)} F</b>
                </p>
              )}
              {data.open > 0 && (
                <p className="rounded-xl border px-3 py-2.5 text-sm" style={{ backgroundColor: 'var(--warning-light)', borderColor: 'var(--warning)', color: '#6b3a02' }}>
                  <b>{data.open} départ{plural(data.open)} {data.open > 1 ? 'ne sont' : 'n’est'} pas encore clôturé{plural(data.open)} ({openList}).</b> Les montants peuvent encore changer : le papier portera la mention « JOURNEE NON TERMINEE ».
                </p>
              )}
              {data.unsent > 0 && (
                <p className="rounded-xl border px-3 py-2.5 text-sm" style={{ backgroundColor: 'var(--warning-light)', borderColor: 'var(--warning)', color: '#6b3a02' }}>
                  <b>{data.unsent} opération{plural(data.unsent)} de ce poste {data.unsent > 1 ? 'ne sont pas encore envoyées' : 'n’est pas encore envoyée'} au serveur.</b> {data.unsent > 1 ? 'Elles ne sont pas comptées' : 'Elle n’est pas comptée'} ici.
                </p>
              )}
              <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                Les ventes faites hors ligne sur un autre poste n’apparaissent qu’après leur envoi.
              </p>
            </>
          )}
        </div>

        <div className="flex justify-end gap-2 border-t px-5 py-3" style={{ borderColor: 'var(--border)' }}>
          <button type="button" onClick={onClose} className="rounded-lg border-2 px-4 py-2 text-sm font-bold" style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}>Fermer</button>
          <button
            type="button" onClick={() => void print()} disabled={loading || printing || !data || data.agents.length === 0}
            className="flex items-center gap-1.5 rounded-lg px-4 py-2 text-sm font-bold text-white disabled:cursor-not-allowed disabled:opacity-50"
            style={{ backgroundColor: 'var(--primary)' }}
          >
            {printing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Printer className="h-4 w-4" />} Imprimer le bordereau
          </button>
        </div>
      </div>
    </div>
  );
}
