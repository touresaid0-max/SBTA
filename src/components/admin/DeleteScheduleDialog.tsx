import { useEffect, useState } from 'react';
import { AlertTriangle, Trash2, X, Loader2, Ban } from 'lucide-react';
import toast from 'react-hot-toast';
import { supabase } from '../../services/supabase';

/**
 * Deleting a departure (Admin › Planification, 11/12/2026). It used to be the browser's confirm()
 * then a delete refused by the database (« violates foreign key constraint
 * departure_sequence_schedule_id_fkey ») — and without that refusal the tickets sold on it would
 * have been erased with it (reservations: ON DELETE CASCADE). Now: what the departure holds is
 * shown first; a departure with sales is not deleted (cancel it instead); an empty one is deleted
 * on the server in one step (admin_delete_schedule), only after the itinerary name has been typed
 * (like deleting a GitHub repository), and the server writes who/when in the audit journal.
 */
export interface ScheduleToDelete {
  id: string;
  route: string;
  when: string;
  bus?: string | null;
}

interface Contents {
  tickets: number;
  bagages: number;
  courriers: number;
  depenses: number;
  ramassages: number;
  departs_lies: number;
  autres: number;
}

/** « Adjame – Daloa » typed as « adjame - daloa » counts: case, dash kind and spaces don't matter. */
const normalizeName = (v: string) => v.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[‐‑‒–—−]/g, '-').replace(/\s*-\s*/g, ' - ').replace(/\s+/g, ' ').trim().toLowerCase();

const LABELS: [keyof Contents, string, string][] = [
  ['tickets', 'ticket vendu', 'tickets vendus'],
  ['bagages', 'bagage', 'bagages'],
  ['courriers', 'courrier', 'courriers'],
  ['depenses', 'dépense', 'dépenses'],
  ['ramassages', 'ramassage', 'ramassages'],
  ['departs_lies', 'départ partagé lié', 'départs partagés liés'],
  ['autres', 'autre enregistrement (convoi, carnet du chauffeur…)', 'autres enregistrements (convoi, carnet du chauffeur…)'],
];

export default function DeleteScheduleDialog({ schedule, onClose, onDeleted }: {
  schedule: ScheduleToDelete;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const [contents, setContents] = useState<Contents | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [typed, setTyped] = useState('');

  useEffect(() => {
    let cancelled = false;
    supabase.rpc('schedule_delete_check', { p_schedule_id: schedule.id }).then(({ data, error }) => {
      if (cancelled) return;
      if (error || !data) setCheckError('Le contenu du départ n\'a pas pu être vérifié. Réessayez dans un instant.');
      else setContents(data as Contents);
    });
    return () => { cancelled = true; };
  }, [schedule.id]);

  const held = contents ? LABELS.filter(([k]) => (contents[k] ?? 0) > 0) : [];
  const blocked = held.length > 0;
  const confirmed = normalizeName(typed) === normalizeName(schedule.route);

  const remove = async () => {
    if (!confirmed) return;
    setDeleting(true);
    const { error } = await supabase.rpc('admin_delete_schedule', { p_schedule_id: schedule.id });
    setDeleting(false);
    if (error) {
      toast.error(/DEPART_NON_VIDE/.test(error.message ?? '')
        ? 'Suppression refusée : ce départ contient des ventes ou des enregistrements.'
        : 'La suppression n\'a pas pu se faire. Réessayez ; si cela continue, prévenez le support.', { duration: 8000 });
      return;
    }
    toast.success('Départ supprimé');
    onDeleted();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ backgroundColor: 'rgba(0,0,0,0.5)' }} onClick={onClose}>
      <div className="w-full max-w-md rounded-2xl shadow-2xl" style={{ backgroundColor: 'var(--surface, #fff)' }} onClick={e => e.stopPropagation()}>
        <div className="px-5 py-4 flex items-center justify-between" style={{ borderBottom: '1px solid var(--border, #E5E7EB)' }}>
          <h3 className="font-bold text-base flex items-center gap-2" style={{ color: 'var(--text-primary, #111827)' }}>
            <Trash2 className="w-5 h-5" style={{ color: '#B42318' }} /> Supprimer ce départ ?
          </h3>
          <button onClick={onClose} className="p-1 rounded-lg hover:bg-gray-100" aria-label="Fermer">
            <X className="w-5 h-5" style={{ color: 'var(--text-muted, #6B7280)' }} />
          </button>
        </div>

        <div className="p-5 space-y-4">
          <div className="rounded-lg px-3 py-2.5 text-sm" style={{ backgroundColor: '#F8FAF8', border: '1px solid #E2EAE5' }}>
            <p className="font-semibold" style={{ color: '#1A2E22' }}>{schedule.route}</p>
            <p className="text-xs mt-0.5" style={{ color: '#6B7280' }}>{schedule.when}{schedule.bus ? ` · Car ${schedule.bus}` : ''}</p>
          </div>

          {!contents && !checkError && (
            <p className="text-sm flex items-center gap-2" style={{ color: '#6B7280' }}><Loader2 className="w-4 h-4 animate-spin" /> Vérification du contenu du départ…</p>
          )}
          {checkError && <p className="text-sm" style={{ color: '#B42318' }}>{checkError}</p>}

          {contents && blocked && (
            <div className="rounded-lg px-3 py-3 space-y-2" style={{ backgroundColor: '#FEF3F2', border: '1px solid #FDA29B' }}>
              <p className="text-sm font-bold flex items-center gap-2" style={{ color: '#B42318' }}>
                <Ban className="w-4 h-4" /> Suppression impossible
              </p>
              <p className="text-sm" style={{ color: '#7A271A' }}>Ce départ contient :</p>
              <ul className="text-sm list-disc pl-5" style={{ color: '#7A271A' }}>
                {held.map(([k, one, many]) => <li key={k}><strong>{contents[k]}</strong> {contents[k] > 1 ? many : one}</li>)}
              </ul>
              <p className="text-xs" style={{ color: '#7A271A' }}>
                Le supprimer effacerait ces ventes et fausserait la caisse. Pour l'arrêter, modifiez-le et mettez son statut sur
                <strong> « Annulé »</strong> : il reste dans l'historique avec ses ventes.
              </p>
            </div>
          )}

          {contents && !blocked && (
            <div className="rounded-lg px-3 py-2.5 flex gap-2 text-sm" style={{ backgroundColor: '#FFFBEB', border: '1px solid #FCD34D', color: '#92400E' }}>
              <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5" />
              <span>Ce départ est vide (aucun ticket, bagage, courrier ni dépense). Il sera supprimé définitivement. Votre nom, la date et l'heure seront notés dans le Journal d'audit.</span>
            </div>
          )}

          {contents && !blocked && (
            <div className="space-y-1.5">
              <label htmlFor="confirm-schedule-name" className="text-sm block" style={{ color: 'var(--text-secondary, #374151)' }}>
                Pour confirmer, tapez le nom de l'itinéraire <strong style={{ color: 'var(--text-primary, #111827)' }}>{schedule.route}</strong>
              </label>
              <input
                id="confirm-schedule-name"
                value={typed}
                onChange={e => setTyped(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter' && confirmed && !deleting) remove(); }}
                onPaste={e => e.preventDefault()}
                autoComplete="off"
                autoFocus
                className="w-full px-3 py-2 rounded-lg text-sm border outline-none focus:ring-2"
                style={{ borderColor: confirmed ? '#B42318' : 'var(--border, #D1D5DB)' }}
              />
            </div>
          )}
        </div>

        <div className="px-5 py-4 flex gap-3" style={{ borderTop: '1px solid var(--border, #E5E7EB)' }}>
          <button onClick={onClose} className="flex-1 px-4 py-2.5 rounded-lg text-sm font-medium border" style={{ borderColor: 'var(--border, #E5E7EB)', color: 'var(--text-secondary, #374151)' }}>
            {blocked ? 'Fermer' : 'Annuler'}
          </button>
          {contents && !blocked && (
            <button onClick={remove} disabled={deleting || !confirmed} className="flex-1 px-4 py-2.5 rounded-lg text-sm font-semibold text-white disabled:opacity-50" style={{ backgroundColor: '#B42318' }}>
              {deleting ? 'Suppression…' : 'Supprimer définitivement'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
