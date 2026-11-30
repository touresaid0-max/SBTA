import { useEffect, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';

/**
 * A list where several entries are ticked (01/12/2026: « cocher les lignes concernées » in the
 * reports, instead of one line at a time and a calculator). Nothing ticked = all. The choice is
 * applied with « Valider »; « Tout cocher » / « Tout décocher » help with many lines.
 */
interface Option { id: string; label: string }

export default function MultiCheckSelect({ options, value, onChange, allLabel, unit, className, style }: {
  options: Option[];
  value: string[];
  onChange: (ids: string[]) => void;
  /** Shown when nothing is ticked, e.g. « Toutes les lignes » */
  allLabel: string;
  /** « ligne » → « 3 lignes cochées » */
  unit: string;
  className?: string;
  style?: React.CSSProperties;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string[]>(value);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => { if (!open) setDraft(value); }, [value, open]);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);

  const label = value.length === 0
    ? allLabel
    : value.length === 1
      ? (options.find(o => o.id === value[0])?.label ?? `1 ${unit} cochée`)
      : `${value.length} ${unit}s cochées`;
  const toggle = (id: string) => setDraft(d => (d.includes(id) ? d.filter(x => x !== id) : [...d, id]));

  return (
    <div ref={box} className="relative">
      <button type="button" onClick={() => setOpen(o => !o)} className={`${className ?? ''} flex items-center justify-between gap-2 text-left`} style={style}>
        <span className="truncate">{label}</span>
        <ChevronDown className="w-4 h-4 flex-shrink-0 opacity-60" />
      </button>
      {open && (
        <div className="absolute z-50 mt-1 w-full min-w-[240px] rounded-xl border shadow-xl"
          style={{ backgroundColor: 'var(--surface, #fff)', borderColor: 'var(--border, #E5E7EB)' }}>
          <div className="flex items-center justify-between px-3 py-2 border-b text-xs font-semibold" style={{ borderColor: 'var(--border, #E5E7EB)' }}>
            <button type="button" onClick={() => setDraft(options.map(o => o.id))} style={{ color: '#0B7439' }}>Tout cocher</button>
            <button type="button" onClick={() => setDraft([])} style={{ color: 'var(--text-secondary, #6B7280)' }}>Tout décocher</button>
          </div>
          <div className="max-h-64 overflow-y-auto py-1">
            {options.length === 0 && <p className="px-3 py-2 text-xs" style={{ color: 'var(--text-muted, #9CA3AF)' }}>Aucune {unit}</p>}
            {options.map(o => (
              <label key={o.id} className="flex items-center gap-2 px-3 py-1.5 text-sm cursor-pointer hover:bg-black/5" style={{ color: 'var(--text-primary, #111827)' }}>
                <input type="checkbox" checked={draft.includes(o.id)} onChange={() => toggle(o.id)} className="w-4 h-4 accent-green-700" />
                <span className="truncate">{o.label}</span>
              </label>
            ))}
          </div>
          <div className="flex items-center justify-between gap-2 px-3 py-2 border-t" style={{ borderColor: 'var(--border, #E5E7EB)' }}>
            <span className="text-xs" style={{ color: 'var(--text-muted, #9CA3AF)' }}>
              {draft.length === 0 ? allLabel : `${draft.length} cochée${draft.length > 1 ? 's' : ''}`}
            </span>
            <button type="button" onClick={() => { onChange(draft.length === options.length ? [] : draft); setOpen(false); }}
              className="px-3 py-1.5 rounded-lg text-xs font-bold text-white" style={{ backgroundColor: '#0B7439' }}>
              Valider
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
