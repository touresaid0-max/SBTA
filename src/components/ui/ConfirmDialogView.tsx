import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, HelpCircle } from 'lucide-react';
import type { ConfirmOptions } from './ConfirmDialog';

/** The window drawn by confirmDialog / reasonDialog (ConfirmDialog.tsx) */
/** Same rule as the deletion of a departure (DeleteScheduleDialog) */
const normalizeName = (v: string) => v.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[‐‑‒–—−]/g, '-').replace(/\s*-\s*/g, ' - ').replace(/\s+/g, ' ').trim().toLowerCase();

function guessDanger(text: string): boolean {
  return /supprim|annul|rejet|suspend|clôtur|clotur|irréversible|effac|retir|lever/i.test(text);
}

export default function ConfirmDialogView({ options, onDone }: { options: ConfirmOptions; onDone: (value: string | null) => void }) {
  const danger = options.danger ?? guessDanger(`${options.title ?? ''} ${options.message}`);
  const needsReason = (options.reasonMinLength ?? 0) > 0;
  const [reason, setReason] = useState('');
  const okRef = useRef<HTMLButtonElement>(null);
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const [typed, setTyped] = useState('');
  const needsName = !!options.typeToConfirm;
  const nameOk = !needsName || normalizeName(typed) === normalizeName(options.typeToConfirm ?? '');
  const reasonOk = !needsReason || reason.trim().length >= (options.reasonMinLength ?? 0);
  const canConfirm = reasonOk && nameOk;
  const nameRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    (needsReason ? reasonRef.current : needsName ? nameRef.current : okRef.current)?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onDone(null); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [needsReason, needsName, onDone]);

  const color = danger ? '#DC2626' : 'var(--primary, #0B7439)';
  const Icon = danger ? AlertTriangle : HelpCircle;
  return (
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-[100000] flex items-center justify-center p-4"
      style={{ backgroundColor: 'rgba(0,0,0,0.45)' }}
      onMouseDown={e => { if (e.target === e.currentTarget) onDone(null); }}
    >
      <div className="w-full max-w-md rounded-2xl bg-white shadow-2xl" style={{ color: 'var(--text-primary, #111)' }}>
        <div className="flex items-start gap-3 p-5">
          <div className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-full" style={{ backgroundColor: danger ? '#FEE2E2' : '#E8F5EE' }}>
            <Icon className="h-5 w-5" style={{ color }} />
          </div>
          <div className="min-w-0 flex-1">
            <h3 className="text-base font-bold">{options.title ?? (danger ? 'Confirmer' : 'Confirmation')}</h3>
            <p className="mt-1 whitespace-pre-line text-sm" style={{ color: 'var(--text-secondary, #4B5563)' }}>{options.message}</p>
            {needsReason && (
              <label className="mt-3 block text-sm font-medium">
                {options.reasonLabel ?? 'Motif'} <span style={{ color: '#DC2626' }}>*</span>
                <textarea
                  ref={reasonRef}
                  value={reason}
                  onChange={e => setReason(e.target.value)}
                  rows={3}
                  className="mt-1 w-full rounded-lg border px-3 py-2 text-sm outline-none"
                  style={{ borderColor: 'var(--border, #D1D5DB)' }}
                  placeholder={`${options.reasonMinLength} caractères au moins`}
                />
              </label>
            )}
            {needsName && (
              <div className="mt-3 space-y-1">
                <label className="block text-sm" style={{ color: 'var(--text-secondary, #374151)' }}>
                  Pour confirmer, tapez le nom {options.typeToConfirmWhat ?? ''} <strong style={{ color: 'var(--text-primary, #111827)' }}>{options.typeToConfirm}</strong>
                </label>
                <input
                  ref={nameRef}
                  value={typed}
                  onChange={e => setTyped(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter' && canConfirm) onDone(reason.trim()); }}
                  autoComplete="off"
                  className="w-full rounded-lg border px-3 py-2 text-sm outline-none"
                  style={{ borderColor: nameOk && typed.trim() ? '#12B76A' : typed.trim() ? '#F04438' : 'var(--border, #D1D5DB)' }}
                />
                {typed.trim() !== '' && (
                  <p className="text-xs" style={{ color: nameOk ? '#067647' : '#B42318' }}>{nameOk ? '✓ Nom correct' : 'Le nom ne correspond pas'}</p>
                )}
              </div>
            )}
          </div>
        </div>
        <div className="flex justify-end gap-2 rounded-b-2xl border-t px-5 py-3" style={{ borderColor: 'var(--border, #E5E7EB)', backgroundColor: '#F9FAFB' }}>
          <button type="button" onClick={() => onDone(null)} className="rounded-lg border px-4 py-2 text-sm font-medium" style={{ borderColor: 'var(--border, #D1D5DB)' }}>
            {options.cancelLabel ?? 'Annuler'}
          </button>
          <button
            ref={okRef}
            type="button"
            disabled={!canConfirm}
            onClick={() => onDone(reason.trim())}
            className="rounded-lg px-4 py-2 text-sm font-bold text-white disabled:opacity-50"
            style={{ backgroundColor: color }}
          >
            {options.confirmLabel ?? (danger ? 'Oui, confirmer' : 'Confirmer')}
          </button>
        </div>
      </div>
    </div>
  );
}

