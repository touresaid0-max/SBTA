/**
 * Courier code shown to the agents and the clients (21-22/12/2026).
 *
 * The code kept is departure (2) + arrival (2) + post (1) + number (3 at least), e.g. 17271002:
 * the post digit keeps it unique, even offline. It is not shown, nor the zeros before the number:
 * receipts and screens show departure + arrival + number, e.g. 17272, 172710, 1727100 — as short
 * as possible for agents and clients who read little. The QR code, the tracking link and the server keep the whole code; a code typed with
 * 7 digits is found too. Older codes (7 digits, 6 digits, « H ») are shown as they are.
 */
const WITH_POST = /^(\d{4})[1-9](\d{3,8})$/

export function displayParcelCode(code: string | null | undefined): string {
  const c = String(code ?? '')
  const m = WITH_POST.exec(c)
  return m ? `${m[1]}${Number(m[2])}` : c
}

/**
 * Number of the code alone, without its zeros (« 2 », « 10 », « 100 »), for the CODE box of the
 * receipt: departure and arrival are already in the reference printed next to it. Older codes:
 * the code shown.
 */
export function parcelCodeNumber(code: string | null | undefined): string {
  const c = String(code ?? '')
  const m = WITH_POST.exec(c)
  return m ? String(Number(m[2])) : displayParcelCode(c)
}

/** Reference « MM/DD-HHMM-code », shown with the code without its post digit. */
export function displayParcelReference(reference: string | null | undefined): string {
  const r = String(reference ?? '')
  return r.replace(/-(\d{8,13})$/, (_, code: string) => `-${displayParcelCode(code)}`)
}

/** The code typed or searched is this parcel's: its whole code, or the code shown. */
export function parcelCodeMatches(code: string | null | undefined, typed: string): boolean {
  const q = typed.trim().toUpperCase()
  if (!q) return false
  const c = String(code ?? '').toUpperCase()
  if (c === q || displayParcelCode(c) === q) return true
  // The 7-digit form shown on 21/12 (1727002) is still found
  const m = WITH_POST.exec(c)
  return !!m && `${m[1]}${m[2]}` === q
}

/** Search: part of the whole code or of the code shown. */
export function parcelCodeIncludes(code: string | null | undefined, search: string): boolean {
  const q = search.trim().toLowerCase()
  if (!q) return true
  const c = String(code ?? '').toLowerCase()
  return c.includes(q) || displayParcelCode(c).includes(q)
}
