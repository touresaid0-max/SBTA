import type { RouteCityStopRef, StationRef } from './ticketService'

// ── Destinations of a baggage (08/12/2026) ──
// The list held every station of the company (ADJAME-DIVO, BONDOUKOU, GAGNOA - AGBOVILLE…): on a
// departure Adjamé – San Pedro the bagagiste scrolled through all of them. Only the cities of the
// departure's line are offered now, in the order of the trip, as for the tickets. Each city is
// linked to one of its stations, used to find the fare as before. A line without its cities set
// keeps the former list.
export interface DestinationOption { id: string; name: string }
const normName = (v: string) => v.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toUpperCase()

export function lineDestinations(
  routeId: string | null | undefined,
  ownStationId: string | null | undefined,
  stops: RouteCityStopRef[],
  stations: StationRef[],
): DestinationOption[] {
  const own = stations.find(s => s.id === ownStationId)
  const line = stops
    .filter(st => st.route_id === routeId && (!own?.city_id || st.city_id !== own.city_id))
    .sort((a, b) => a.position - b.position)
  if (line.length === 0) {
    return stations.filter(s => s.id !== ownStationId).map(s => ({ id: s.id, name: s.name }))
  }
  const seen = new Set<string>()
  const out: DestinationOption[] = []
  for (const st of line) {
    const inCity = stations.filter(s => s.city_id === st.city_id && s.is_active !== false)
    const station = inCity.find(s => normName(s.name) === normName(st.city_name)) ?? inCity[0]
    const id = station?.id ?? `city:${st.city_id}`
    if (seen.has(id)) continue
    seen.add(id)
    out.push({ id, name: normName(st.city_name) })
  }
  return out
}

/** The option of a ticket's destination (city name or station), if it is on the list. */
export function matchDestination(options: DestinationOption[], stations: StationRef[], destination: string, destinationId?: string | null): DestinationOption | undefined {
  const name = normName(destination || '')
  const byStation = destinationId ? stations.find(s => s.id === destinationId) : undefined
  return options.find(o => o.id === destinationId)
    ?? options.find(o => normName(o.name) === name)
    ?? (byStation?.city_id ? options.find(o => stations.find(s => s.id === o.id)?.city_id === byStation.city_id) : undefined)
    ?? (name ? options.find(o => normName(o.name).includes(name) || name.includes(normName(o.name))) : undefined)
}
