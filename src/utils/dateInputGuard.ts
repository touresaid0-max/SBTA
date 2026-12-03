// Guard for every date field of the app (03/12/2026). A year typed with too many digits (20269,
// 20000) used to be saved as is and then blanked whole pages. Installed once in main.tsx, so it
// covers every <input type="date|datetime-local|month">, including fields added later:
//  - each such field gets min/max bounds (1900 to 2100) when the page did not set its own;
//  - a value whose year is outside 1900–2100 never reaches the page (its React onChange is not
//    called): the field goes back to its last valid value and a message is shown.
import toast from 'react-hot-toast';

export const DATE_MIN_YEAR = 1900;
export const DATE_MAX_YEAR = 2100;
export const INVALID_YEAR_MESSAGE = `Date invalide : l'année doit être comprise entre ${DATE_MIN_YEAR} et ${DATE_MAX_YEAR}.`;

const BOUNDS: Record<string, { min: string; max: string }> = {
  date: { min: `${DATE_MIN_YEAR}-01-01`, max: `${DATE_MAX_YEAR}-12-31` },
  'datetime-local': { min: `${DATE_MIN_YEAR}-01-01T00:00`, max: `${DATE_MAX_YEAR}-12-31T23:59` },
  month: { min: `${DATE_MIN_YEAR}-01`, max: `${DATE_MAX_YEAR}-12` },
};

/** Year of a date field value (« 2026-12-03 », « 2026-12-03T10:00 », « 2026-12 »); null when empty */
function yearOf(value: string): number | null {
  const m = /^(\d+)-/.exec(value);
  return m ? Number(m[1]) : null;
}

/** True when the value is empty or its year is between 1900 and 2100 */
export function isAcceptedDateValue(value: string | null | undefined): boolean {
  if (!value) return true;
  const year = yearOf(value);
  return year !== null && year >= DATE_MIN_YEAR && year <= DATE_MAX_YEAR;
}

function dateField(target: EventTarget | null): HTMLInputElement | null {
  if (!(target instanceof HTMLInputElement)) return null;
  return BOUNDS[target.type] ? target : null;
}

function addBounds(input: HTMLInputElement) {
  const bounds = BOUNDS[input.type];
  if (!bounds) return;
  if (!input.hasAttribute('min')) input.setAttribute('min', bounds.min);
  if (!input.hasAttribute('max')) input.setAttribute('max', bounds.max);
}

function addBoundsIn(root: ParentNode) {
  root.querySelectorAll<HTMLInputElement>('input[type="date"], input[type="datetime-local"], input[type="month"]').forEach(addBounds);
}

const lastValid = new WeakMap<HTMLInputElement, string>();

function refuse(input: HTMLInputElement) {
  input.value = lastValid.get(input) ?? '';
  toast.error(INVALID_YEAR_MESSAGE, { id: 'invalid-date-year' });
}

let installed = false;

export function installDateInputGuard() {
  if (installed || typeof document === 'undefined') return;
  installed = true;

  // Remember the value a field had before the user changed it
  document.addEventListener('focusin', (e) => {
    const input = dateField(e.target);
    if (input && isAcceptedDateValue(input.value)) lastValid.set(input, input.value);
  }, true);

  // Capture phase on document: runs before React, which listens on its root element
  const onValue = (e: Event) => {
    const input = dateField(e.target);
    if (!input) return;
    if (isAcceptedDateValue(input.value)) {
      lastValid.set(input, input.value);
      return;
    }
    e.stopImmediatePropagation();
    // While the year is being typed the browser goes through 0002, 0020, 0202: only refuse a year
    // that is already too big; a too small one is checked when the user leaves the field
    const year = yearOf(input.value);
    if (year !== null && year > DATE_MAX_YEAR) refuse(input);
  };
  document.addEventListener('input', onValue, true);
  document.addEventListener('change', onValue, true);

  document.addEventListener('focusout', (e) => {
    const input = dateField(e.target);
    if (input && !isAcceptedDateValue(input.value)) refuse(input);
  }, true);

  addBoundsIn(document);
  new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.type === 'attributes') {
        if (m.target instanceof HTMLInputElement) addBounds(m.target);
        continue;
      }
      m.addedNodes.forEach((node) => {
        if (node instanceof HTMLInputElement) addBounds(node);
        else if (node instanceof Element) addBoundsIn(node);
      });
    }
  }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['type', 'min', 'max'] });
}
