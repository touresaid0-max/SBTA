// Date display that never breaks a page (03/12/2026). date-fns format() throws « Invalid time value »
// on a date it cannot read (e.g. a year saved as 20269), which blanked the whole page. These
// helpers give the same result as format(new Date(value), …) / format(parseISO(value), …) and
// show « Date invalide » instead of throwing.
import { format, parseISO } from 'date-fns';

export const INVALID_DATE_LABEL = 'Date invalide';

type DateValue = string | number | Date | null | undefined;
type FormatOptions = Parameters<typeof format>[2];

/** format(new Date(value), pattern, options), or « Date invalide » */
export function safeFormat(value: DateValue, pattern: string, options?: FormatOptions): string {
  const d = value instanceof Date ? value : new Date(value as string | number);
  if (isNaN(d.getTime())) return INVALID_DATE_LABEL;
  return format(d, pattern, options);
}

/** format(parseISO(value), pattern, options), or « Date invalide » */
export function safeFormatISO(value: string | null | undefined, pattern: string, options?: FormatOptions): string {
  const d = value ? parseISO(value) : new Date(NaN);
  if (isNaN(d.getTime())) return INVALID_DATE_LABEL;
  return format(d, pattern, options);
}
