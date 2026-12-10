/** Short names of a station's place, written out (YOP-DALOA → YOPOUGON) */
const PLACE_NAMES: Record<string, string> = { YOP: 'YOPOUGON' }

/**
 * Place of a station, shown as a parcel's destination (11/12/2026): the part of its name before
 * the dash (ADJAME-BOUAKE → ADJAME, YOP-DALOA → YOPOUGON, DIVO → DIVO). In Abidjan the city
 * (« ABIDJAN ») said nothing: all its stations have it (Yamoussoukro, 10/12/2026).
 */
export function stationPlace(stationName: string | null | undefined): string {
  const place = (stationName ?? '').trim().split(/\s*-\s*/)[0].trim().toUpperCase()
  return PLACE_NAMES[place] ?? place
}
