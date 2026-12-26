import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Fuel, MoreHorizontal, Ticket, Utensils, X } from 'lucide-react';

/** The four expense types of a trip, as entered at the counter */
export interface ExpenseSplit {
  fuel: number;
  ration: number;
  toll: number;
  other: number;
}

const TYPES: { key: keyof ExpenseSplit; label: string; icon: typeof Fuel }[] = [
  { key: 'fuel', label: 'Carburant', icon: Fuel },
  { key: 'ration', label: 'Ratio', icon: Utensils },
  { key: 'toll', label: 'Péages', icon: Ticket },
  { key: 'other', label: 'Autres', icon: MoreHorizontal },
];

const fmtF = (n: number) => {
  const r = Math.round(n);
  return (r < 0 ? '-' : '') + Math.abs(r).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' F';
};

function ExpenseDetailDialog({ split, context, onClose }: { split: ExpenseSplit; context: string; onClose: () => void }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const total = TYPES.reduce((s, t) => s + split[t.key], 0);

  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      // One button only in the window: the focus stays on it
      if (e.key === 'Tab') { e.preventDefault(); closeRef.current?.focus(); }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  return createPortal(
    <div role="dialog" aria-modal="true" aria-label="Détail des dépenses"
      className="fixed inset-0 z-[100000] flex items-center justify-center p-4"
      style={{ backgroundColor: 'rgba(0,0,0,0.45)' }}
      onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="w-full max-w-md max-h-[90vh] overflow-y-auto rounded-2xl shadow-2xl" style={{ backgroundColor: 'var(--surface)' }}>
        <div className="flex items-start justify-between gap-3 border-b px-5 py-4" style={{ borderColor: 'var(--border)' }}>
          <div className="min-w-0">
            <h3 className="text-base font-bold" style={{ color: 'var(--text-primary)' }}>Détail des dépenses</h3>
            <p className="mt-0.5 text-xs" style={{ color: 'var(--text-secondary)' }}>{context}</p>
          </div>
          <button ref={closeRef} type="button" onClick={onClose} aria-label="Fermer" className="flex-shrink-0 rounded-lg p-1.5 hover:opacity-70">
            <X className="h-5 w-5" style={{ color: 'var(--text-secondary)' }} />
          </button>
        </div>
        <div className="px-5 pt-2">
          {TYPES.map(({ key, label, icon: Icon }) => {
            const amount = split[key];
            const share = total > 0 ? (amount / total) * 100 : 0;
            return (
              <div key={key} className="py-2.5">
                <div className="flex items-center gap-2.5 text-sm" style={{ color: amount ? 'var(--text-primary)' : 'var(--text-muted)' }}>
                  <Icon className="h-4 w-4 flex-shrink-0" style={{ color: 'var(--text-secondary)' }} />
                  <span className="flex-1">{label}</span>
                  <span className="whitespace-nowrap font-semibold">{fmtF(amount)}</span>
                  <span className="w-14 whitespace-nowrap text-right text-xs" style={{ color: 'var(--text-secondary)' }}>
                    {share.toFixed(1).replace('.', ',')} %
                  </span>
                </div>
                <div className="mt-1.5 h-1 rounded-full" style={{ backgroundColor: 'var(--border)' }}>
                  <div className="h-1 rounded-full" style={{ width: `${Math.min(100, Math.max(0, share))}%`, backgroundColor: '#EA580C' }} />
                </div>
              </div>
            );
          })}
        </div>
        <div className="mx-5 mt-1 flex justify-between border-t pb-5 pt-3 font-bold" style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}>
          <span>Total dépenses</span>
          <span style={{ color: '#EA580C' }}>{fmtF(total)}</span>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * An expense total that opens its detail (fuel, ration, tolls, others) on click.
 * It keeps its own open state: the report around it (up to thousands of departures) is not
 * redrawn, and its table keeps its horizontal scroll.
 */
export default function ExpenseAmount({ split, context }: { split: ExpenseSplit; context: string }) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef(() => { setOpen(false); buttonRef.current?.focus(); });
  const total = TYPES.reduce((s, t) => s + split[t.key], 0);
  if (TYPES.every(t => !split[t.key])) return <>{fmtF(total)}</>;
  return (
    <>
      <button ref={buttonRef} type="button" onClick={() => setOpen(true)} title="Voir le détail des dépenses"
        aria-label={`Détail des dépenses : ${fmtF(total)}`}
        className="whitespace-nowrap underline underline-offset-4 hover:opacity-70" style={{ color: '#EA580C', fontWeight: 'inherit' }}>
        {fmtF(total)}
      </button>
      {open && <ExpenseDetailDialog split={split} context={context} onClose={closeRef.current} />}
    </>
  );
}
