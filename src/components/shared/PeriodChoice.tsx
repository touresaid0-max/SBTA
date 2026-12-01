import { useMemo, useState } from 'react';
import { Calendar as CalendarIcon } from 'lucide-react';

/**
 * Choice of a period (Jour, Hier, 7 derniers jours, Semaine, Mois, Mois dernier, Année, Plage
 * personnalisée), the same as the guichet's « Recette bagage » screen. Used by the chef de gare's
 * « Ramassage » page (01/12/2026).
 */
export type Period = 'day' | 'yesterday' | 'last7' | 'week' | 'month' | 'last_month' | 'year' | 'custom';

const DATE_LONG: Intl.DateTimeFormatOptions = { weekday: 'long', day: '2-digit', month: 'long', year: 'numeric' };
const DATE_SHORT: Intl.DateTimeFormatOptions = { day: '2-digit', month: 'short', year: 'numeric' };

const PERIOD_BUTTONS: { key: Period; label: string }[] = [
  { key: 'day', label: 'Jour' },
  { key: 'yesterday', label: 'Hier' },
  { key: 'last7', label: '7 derniers jours' },
  { key: 'week', label: 'Semaine' },
  { key: 'month', label: 'Mois' },
  { key: 'last_month', label: 'Mois dernier' },
  { key: 'year', label: 'Année' },
  { key: 'custom', label: 'Plage personnalisée' },
];

function startOfDay(d: Date): Date { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; }
function endOfDay(d: Date): Date { const x = new Date(d); x.setHours(23, 59, 59, 999); return x; }

/** YYYY-MM-DD of a local date, the format of the date fields */
export function toInputDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function fromInputDate(value: string): Date {
  const [y, m, d] = value.split('-').map(Number);
  return new Date(y, m - 1, d);
}
function rangeLabel(from: Date, to: Date): string {
  if (toInputDate(from) === toInputDate(to)) return from.toLocaleDateString('fr-FR', DATE_LONG);
  return `Du ${from.toLocaleDateString('fr-FR', DATE_SHORT)} au ${to.toLocaleDateString('fr-FR', DATE_SHORT)}`;
}

export interface PeriodRange { from: Date; to: Date; label: string }

export function getPeriodRange(period: Period, customFrom: string, customTo: string): PeriodRange {
  const now = new Date();
  const today = startOfDay(now);
  const to = endOfDay(now);
  switch (period) {
    case 'day':
      return { from: today, to, label: today.toLocaleDateString('fr-FR', DATE_LONG) };
    case 'yesterday': {
      const y = new Date(today);
      y.setDate(y.getDate() - 1);
      return { from: y, to: endOfDay(y), label: y.toLocaleDateString('fr-FR', DATE_LONG) };
    }
    case 'last7': {
      const from = new Date(today);
      from.setDate(from.getDate() - 6);
      return { from, to, label: rangeLabel(from, to) };
    }
    case 'week': {
      // Week starting on Monday
      const from = new Date(today);
      const day = from.getDay();
      from.setDate(from.getDate() + (day === 0 ? -6 : 1) - day);
      return { from, to, label: rangeLabel(from, to) };
    }
    case 'month': {
      const from = new Date(today.getFullYear(), today.getMonth(), 1);
      return { from, to, label: from.toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' }) };
    }
    case 'last_month': {
      const from = new Date(today.getFullYear(), today.getMonth() - 1, 1);
      const end = endOfDay(new Date(today.getFullYear(), today.getMonth(), 0));
      return { from, to: end, label: from.toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' }) };
    }
    case 'year': {
      const from = new Date(today.getFullYear(), 0, 1);
      return { from, to, label: String(from.getFullYear()) };
    }
    case 'custom': {
      let from = customFrom ? fromInputDate(customFrom) : today;
      let end = customTo ? fromInputDate(customTo) : today;
      // Dates entered in the wrong order are swapped rather than giving an empty list
      if (from > end) [from, end] = [end, from];
      return { from, to: endOfDay(end), label: rangeLabel(from, end) };
    }
  }
}

/** The chosen period and its dates */
export function usePeriodChoice(initial: Period = 'day') {
  const [period, setPeriod] = useState<Period>(initial);
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const range = useMemo(() => getPeriodRange(period, customFrom, customTo), [period, customFrom, customTo]);
  const choose = (next: Period) => {
    // The range starts from the period shown, so it only needs adjusting
    if (next === 'custom' && !customFrom && !customTo) {
      setCustomFrom(toInputDate(range.from));
      setCustomTo(toInputDate(range.to));
    }
    setPeriod(next);
  };
  return { period, choose, customFrom, setCustomFrom, customTo, setCustomTo, range };
}

export default function PeriodChoice({ choice, title = 'Période' }: {
  choice: ReturnType<typeof usePeriodChoice>;
  title?: string;
}) {
  const { period, choose, customFrom, setCustomFrom, customTo, setCustomTo, range } = choice;
  const todayInput = toInputDate(new Date());
  const inputStyle = { borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' };
  return (
    <div className="rounded-xl p-3" style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--border)' }}>
      <div className="flex flex-wrap items-center gap-2 mb-3">
        <CalendarIcon className="w-4 h-4" style={{ color: 'var(--text-muted)' }} />
        <span className="text-xs font-bold" style={{ color: 'var(--text-muted)' }}>{title}</span>
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {PERIOD_BUTTONS.map(p => {
          const active = period === p.key;
          return (
            <button
              key={p.key}
              type="button"
              onClick={() => choose(p.key)}
              className="py-2 rounded-lg font-bold text-sm transition-all active:scale-95"
              style={{
                backgroundColor: active ? 'var(--primary)' : 'var(--surface-raised)',
                color: active ? 'white' : 'var(--text-secondary)',
                border: `1px solid ${active ? 'var(--primary)' : 'var(--border)'}`,
              }}
            >
              {p.label}
            </button>
          );
        })}
      </div>
      {period === 'custom' && (
        <div className="mt-3 grid grid-cols-2 gap-2">
          <label className="block">
            <span className="mb-1 block text-xs font-bold" style={{ color: 'var(--text-secondary)' }}>Du</span>
            <input type="date" value={customFrom} max={customTo || todayInput} onChange={e => setCustomFrom(e.target.value)}
              className="w-full rounded-lg border px-3 py-2 text-sm" style={inputStyle} />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-bold" style={{ color: 'var(--text-secondary)' }}>Au</span>
            <input type="date" value={customTo} min={customFrom || undefined} onChange={e => setCustomTo(e.target.value)}
              className="w-full rounded-lg border px-3 py-2 text-sm" style={inputStyle} />
          </label>
        </div>
      )}
      <p className="text-xs mt-3 capitalize" style={{ color: 'var(--text-muted)' }}>{range.label}</p>
    </div>
  );
}
