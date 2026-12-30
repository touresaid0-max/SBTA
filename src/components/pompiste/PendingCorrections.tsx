import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { CheckCircle, XCircle, ShieldAlert, Image as ImageIcon } from 'lucide-react';
import {
  fetchPendingRequests, decideCorrection, fieldLabel, showValue, openDepotagePhoto,
  type CorrectionRequest, type FuelEntity,
} from '../../services/fuelCorrections';

/**
 * Corrections asked by the pompistes, waiting for the superviseur pompiste (30/12/2026): what
 * would change (old → new), the reason, who asked; « Autoriser » applies it, « Refuser » (with
 * a reason) leaves the line as it is. The pompiste is told of the decision.
 */
export default function PendingCorrections({ entity, describe, onDecided }: {
  entity: FuelEntity;
  /** The line the request is about (bus and date, tank and BL…) */
  describe: (entityId: string) => string;
  onDecided: () => void;
}) {
  const [requests, setRequests] = useState<CorrectionRequest[]>([]);
  const [refusing, setRefusing] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => { setRequests(await fetchPendingRequests(entity)); }, [entity]);
  useEffect(() => { void load(); }, [load]);

  if (requests.length === 0) return null;

  const decide = async (r: CorrectionRequest, approve: boolean) => {
    if (!approve && !note.trim()) { toast.error('Indiquez la raison du refus'); return; }
    setBusy(r.id);
    try {
      await decideCorrection(r.id, approve, approve ? undefined : note.trim());
      toast.success(approve ? 'Correction autorisée et appliquée — le pompiste est prévenu' : 'Correction refusée — le pompiste est prévenu');
      setRefusing(null); setNote('');
      await load();
      onDecided();
    } catch (e) {
      toast.error((e as { message?: string })?.message || 'Décision impossible');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="mb-5 rounded-xl border-2 p-4" style={{ borderColor: '#F59E0B', backgroundColor: '#FFFBEB' }}>
      <p className="mb-3 flex items-center gap-2 text-sm font-bold" style={{ color: '#92400E' }}>
        <ShieldAlert className="h-5 w-5" /> {requests.length} correction{requests.length > 1 ? 's' : ''} à autoriser
      </p>
      <div className="space-y-3">
        {requests.map(r => (
          <div key={r.id} className="rounded-xl border bg-white p-3" style={{ borderColor: '#FCD34D' }}>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-bold" style={{ color: 'var(--text-primary)' }}>{describe(r.entity_id)}</p>
                <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  Demandée par {r.requester_name || 'le pompiste'} le {new Date(r.requested_at).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })}
                </p>
                <ul className="mt-2 space-y-0.5 text-sm">
                  {Object.entries(r.preview ?? {}).map(([field, c]) => (
                    <li key={field} style={{ color: 'var(--text-secondary)' }}>
                      <b>{fieldLabel(field)}</b> : <span className="line-through">{field === 'photo' ? (c.old ? 'ancienne photo' : '—') : showValue(c.old)}</span>
                      {' → '}
                      {field === 'photo' && typeof c.new === 'string'
                        ? <button onClick={() => openDepotagePhoto(c.new as string).catch(() => toast.error('Photo introuvable'))} className="inline-flex items-center gap-1 font-bold" style={{ color: '#1D6FA4' }}><ImageIcon className="h-3.5 w-3.5" /> voir la nouvelle photo</button>
                        : <b style={{ color: '#DC2626' }}>{showValue(c.new)}</b>}
                    </li>
                  ))}
                </ul>
                <p className="mt-1 text-sm" style={{ color: '#92400E' }}>Motif : {r.reason}</p>
              </div>
              {refusing !== r.id && (
                <div className="flex gap-2">
                  <button onClick={() => decide(r, true)} disabled={busy === r.id} className="inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-sm font-bold text-white disabled:opacity-50" style={{ backgroundColor: '#16A34A' }}>
                    <CheckCircle className="h-4 w-4" /> Autoriser
                  </button>
                  <button onClick={() => { setRefusing(r.id); setNote(''); }} disabled={busy === r.id} className="inline-flex items-center gap-1.5 rounded-xl border-2 bg-white px-3 py-2 text-sm font-bold disabled:opacity-50" style={{ borderColor: '#DC2626', color: '#DC2626' }}>
                    <XCircle className="h-4 w-4" /> Refuser
                  </button>
                </div>
              )}
            </div>
            {refusing === r.id && (
              <div className="mt-3 flex flex-wrap gap-2">
                <input autoFocus value={note} maxLength={300} onChange={e => setNote(e.target.value)} placeholder="Raison du refus (le pompiste la verra)"
                  className="min-w-0 flex-1 rounded-xl border px-3 py-2 text-sm outline-none" style={{ borderColor: '#DC2626' }} />
                <button onClick={() => decide(r, false)} disabled={busy === r.id || !note.trim()} className="rounded-xl px-3 py-2 text-sm font-bold text-white disabled:opacity-50" style={{ backgroundColor: '#DC2626' }}>Confirmer le refus</button>
                <button onClick={() => setRefusing(null)} className="rounded-xl border px-3 py-2 text-sm font-semibold" style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}>Retour</button>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
