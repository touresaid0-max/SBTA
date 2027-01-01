import { useEffect, useState } from 'react';
import { Printer, X, AlertTriangle } from 'lucide-react';
import { db } from '@/services/pos/db';
import { PrintService } from '@/services/pos/printService';
import { fetchPendingReprints, consumeReprint } from '@/services/ticketReprint.service';
import { getReseatNotices, dismissReseatNotice, RESEAT_NOTICE_EVENT, type ReseatNotice } from '@/services/pos/reseat';

/**
 * « Réimprimez ces tickets » (01/01/2027): after a change of bus made offline, the server placed
 * passengers once the change was sent, when the edit window was long closed. Tickets of this
 * device are reprinted here (DUPLICATA with the new seat); those of another counter by that counter.
 */
export default function ReseatNoticesBanner() {
  const [notices, setNotices] = useState<ReseatNotice[]>(() => getReseatNotices());
  const [names, setNames] = useState<Record<string, string>>({});
  // Tickets sold on this device (reprinted here); the others by the counter that sold them
  const [onDevice, setOnDevice] = useState<Set<string>>(new Set());
  useEffect(() => {
    const refresh = () => setNotices(getReseatNotices());
    window.addEventListener(RESEAT_NOTICE_EVENT, refresh);
    window.addEventListener('storage', refresh);
    return () => { window.removeEventListener(RESEAT_NOTICE_EVENT, refresh); window.removeEventListener('storage', refresh); };
  }, []);
  useEffect(() => {
    void (async () => {
      const out: Record<string, string> = {};
      const here = new Set<string>();
      for (const n of notices) {
        for (const m of n.moved) if (await db.tickets.get(m.reservation_id)) here.add(m.reservation_id);
        const d = await db.departs.get(n.depart_id);
        if (d) out[n.depart_id] = `Départ #${d.route_number ?? d.departure_number ?? ''} — ${d.route_name ?? ''} (${d.bus_plate ?? ''})`;
      }
      setNames(out);
      setOnDevice(here);
    })();
  }, [notices]);
  if (notices.length === 0) return null;

  const reprint = async (n: ReseatNotice) => {
    const depart = await db.departs.get(n.depart_id);
    if (!depart) return;
    const auths = await fetchPendingReprints(n.depart_id).catch(() => []);
    for (const m of n.moved) {
      const t = await db.tickets.get(m.reservation_id);
      if (!t) continue;
      const ok = await PrintService.printTicket({ ticket: { ...t, seat_number: m.to, seat_numbers: [String(m.to)] }, depart, stationName: depart.station_name, duplicate: true });
      const auth = auths.find(a => a.reservation_id === m.reservation_id);
      if (ok && auth) await consumeReprint(auth.id);
    }
  };

  return (
    <div className="mb-4 space-y-2">
      {notices.map(n => (
        <div key={n.id} className="rounded-xl p-4" style={{ backgroundColor: 'var(--warning-light, #FEF3C7)', border: '1px solid var(--warning, #D97706)' }}>
          <div className="flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 flex-shrink-0 mt-0.5" style={{ color: 'var(--warning, #D97706)' }} />
            <div className="flex-1 text-sm" style={{ color: 'var(--text-primary)' }}>
              <p className="font-bold">Changement de car envoyé : des passagers ont changé de siège</p>
              <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>{names[n.depart_id] ?? 'Départ'} — réimprimez leur ticket.</p>
              <ul className="mt-2 space-y-0.5 text-xs">
                {n.moved.map(m => <li key={m.reservation_id}>{m.ticket ?? 'Ticket'}{m.passenger ? ` · ${m.passenger}` : ''} : siège <b>{m.from}</b> → <b>{m.to}</b>{!onDevice.has(m.reservation_id) && <span style={{ color: 'var(--text-muted)' }}> (vendu par un autre guichet : à réimprimer là-bas)</span>}</li>)}
                {n.unplaced.map(u => <li key={u.reservation_id} style={{ color: 'var(--danger)' }}>{u.ticket ?? 'Ticket'}{u.passenger ? ` · ${u.passenger}` : ''} : siège {u.seat}, aucune place libre dans ce car — transférez-le vers un autre départ</li>)}
              </ul>
            </div>
            <div className="flex flex-col gap-2">
              {n.moved.some(m => onDevice.has(m.reservation_id)) && (
                <button onClick={() => void reprint(n)} className="flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-bold text-white" style={{ backgroundColor: 'var(--primary)' }}>
                  <Printer className="w-3.5 h-3.5" /> Réimprimer
                </button>
              )}
              <button onClick={() => dismissReseatNotice(n.id)} className="flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-bold border" style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}>
                <X className="w-3.5 h-3.5" /> J'ai compris
              </button>
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}
