// Direct ramassage (02/12/2026): it is entered by the station the bus arrives at, which cashes the
// money (destination_station). The town the guichetier chooses is the one the bus comes from; it is
// kept in the name: « Ramassage direct — BOUAKE ». Shown everywhere as « Ramassage direct — de BOUAKE ».

export const DIRECT_RAMASSAGE_PREFIX = 'Ramassage direct — ';

/** « Ramassage direct — BOUAKE » → « BOUAKE »; anything else → null */
export function directRamassageCity(routeName?: string | null): string | null {
  const name = routeName ?? '';
  if (!name.startsWith(DIRECT_RAMASSAGE_PREFIX)) return null;
  return name.slice(DIRECT_RAMASSAGE_PREFIX.length).trim() || null;
}

/** The name to show: « Ramassage direct — de BOUAKE » for a direct ramassage, the line otherwise */
export function ramassageRouteLabel(routeName?: string | null): string {
  const city = directRamassageCity(routeName);
  if (city) return `${DIRECT_RAMASSAGE_PREFIX}de ${city}`;
  return routeName?.trim() || '—';
}
