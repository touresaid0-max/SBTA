import { useState } from 'react';
import { Wrench, X, Loader2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { declareBreakdown } from '../../services/breakdown.service';

export interface BreakdownTarget {
  id: string;
  route: string;
  when: string;
  bus?: string | null;
  driver?: string | null;
  seats: number;
  capacity: number;
  fillRate: number;
}

/** « Signaler une panne » from Admin › Planification (11/12/2026): the same window and record as the chef de gare's. */
export default function DeclareBreakdownModal({ schedule, onClose, onDeclared }: {
  schedule: BreakdownTarget;
  onClose: () => void;
  onDeclared: () => void;
}) {
  const [reason, setReason] = useState('');
  const [observation, setObservation] = useState('');
  const [saving, setSaving] = useState(false);

  const submit = async () => {
    if (!reason.trim()) { toast.error('Veuillez renseigner le motif de la panne'); return; }
    setSaving(true);
    try {
      await declareBreakdown({ scheduleId: schedule.id, reason, observation });
      toast.success('Panne signalée. Le gestionnaire de la société a été notifié.');
      onDeclared();
    } catch (e) {
      toast.error((e as Error)?.message || 'Erreur lors du signalement');
    } finally {
      setSaving(false);
    }
  };

  const info = (label: string, value: string) => (
    <div><span style={{ color: 'var(--text-muted, #6B7280)' }}>{label} :</span><span className="ml-1 font-semibold" style={{ color: 'var(--text-primary, #111827)' }}>{value}</span></div>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ backgroundColor: 'rgba(0,0,0,0.5)' }}
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="rounded-2xl shadow-xl w-full max-w-lg max-h-[calc(100vh-2rem)] overflow-y-auto" style={{ backgroundColor: 'var(--surface, #fff)', border: '1px solid var(--border, #E5E7EB)' }}>
        <div className="flex items-center justify-between px-6 py-5 border-b" style={{ borderColor: 'var(--border, #E5E7EB)' }}>
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl flex items-center justify-center" style={{ backgroundColor: '#FEF2F2' }}>
              <Wrench className="w-5 h-5" style={{ color: '#DC2626' }} />
            </div>
            <div>
              <p className="font-bold" style={{ color: 'var(--text-primary, #111827)' }}>Signaler une panne</p>
              <p className="text-xs" style={{ color: 'var(--text-secondary, #374151)' }}>{schedule.when} — {schedule.route}</p>
            </div>
          </div>
          <button onClick={onClose} className="p-2 rounded-lg hover:bg-gray-100" aria-label="Fermer"><X className="w-5 h-5" style={{ color: 'var(--text-muted, #6B7280)' }} /></button>
        </div>

        <div className="mx-6 mt-5 p-4 rounded-xl border" style={{ backgroundColor: 'var(--surface-raised, #F8FAF8)', borderColor: 'var(--border, #E5E7EB)' }}>
          <div className="grid grid-cols-2 gap-3 text-sm">
            {info('Bus', schedule.bus || '—')}
            {info('Chauffeur', schedule.driver || '—')}
            {info('Passagers', `${schedule.seats}/${schedule.capacity || '—'}`)}
            {info('Remplissage', `${Math.round(schedule.fillRate || 0)} %`)}
          </div>
        </div>

        <div className="px-6 py-5 space-y-4">
          <div>
            <label htmlFor="bd-reason" className="block text-sm font-semibold mb-2" style={{ color: 'var(--text-secondary, #374151)' }}>Motif de la panne *</label>
            <input id="bd-reason" type="text" value={reason} onChange={e => setReason(e.target.value)} autoFocus
              placeholder="Ex: Problème moteur, crevaison, surchauffe..."
              className="w-full px-4 py-3 rounded-xl border text-sm focus:outline-none focus:ring-2"
              style={{ borderColor: 'var(--border, #E5E7EB)' }} />
          </div>
          <div>
            <label htmlFor="bd-obs" className="block text-sm font-semibold mb-2" style={{ color: 'var(--text-secondary, #374151)' }}>Observations (optionnel)</label>
            <textarea id="bd-obs" value={observation} onChange={e => setObservation(e.target.value)} rows={3}
              placeholder="Détails complémentaires, localisation, gravité..."
              className="w-full px-4 py-3 rounded-xl border text-sm focus:outline-none focus:ring-2 resize-none"
              style={{ borderColor: 'var(--border, #E5E7EB)' }} />
          </div>
          <div className="p-3 rounded-lg border" style={{ backgroundColor: '#FEF3C7', borderColor: '#FCD34D' }}>
            <p className="text-xs" style={{ color: '#92400E' }}>
              Le voyage passera au statut « Panne » et le gestionnaire de la société recevra une notification pour gérer le remplacement et la répartition.
            </p>
          </div>
        </div>

        <div className="flex gap-3 px-6 pb-6">
          <button onClick={onClose} className="flex-1 py-3 rounded-xl border text-sm font-semibold" style={{ borderColor: 'var(--border, #E5E7EB)', color: 'var(--text-secondary, #374151)' }}>Annuler</button>
          <button onClick={submit} disabled={saving || !reason.trim()} className="flex-1 py-3 rounded-xl text-sm font-semibold text-white flex items-center justify-center gap-2 disabled:opacity-50" style={{ backgroundColor: '#DC2626' }}>
            {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Wrench className="w-4 h-4" />} {saving ? 'Signalement…' : 'Signaler la panne'}
          </button>
        </div>
      </div>
    </div>
  );
}
