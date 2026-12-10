import { useEffect, useMemo, useState } from 'react';
import { MapPin, Search, X, RotateCcw, AlertTriangle } from 'lucide-react';
import { supabase } from '../../services/supabase';

/**
 * Destinations of a courier agent (agent_colis), in the admin user form (07/12/2026).
 *
 * Proposed: the stations served by the lines of the active guichets of the agent's station (server
 * function courier_line_destinations, same rule as for a guichetier). The admin removes some of them
 * (« retrait ») or adds any other active station (« ajout »). Only these differences are saved
 * (agent_colis_destinations): a line added later to a guichet of the station adds its stations by itself.
 */

export type CourierDestinationMode = 'ajout' | 'retrait';
export type CourierDestinationOverrides = Record<string, CourierDestinationMode>;

export interface CourierStation { id: string; name: string; city_name?: string }

interface Props {
  stationId: string;
  stations: CourierStation[];
  overrides: CourierDestinationOverrides;
  onChange: (next: CourierDestinationOverrides) => void;
  /** A guichet (11/12/2026): the stations of its own lines are proposed, not those of the station */
  counterId?: string | null;
}

const GREEN = '#0B7439';
const BLUE = '#1D6FA4';

const byName = (a: CourierStation, b: CourierStation) => a.name.localeCompare(b.name, 'fr');
const cityOf = (s: CourierStation) => (s.city_name || 'Sans ville').toUpperCase();

function groupByCity(list: CourierStation[]): [string, CourierStation[]][] {
  const groups = new Map<string, CourierStation[]>();
  for (const s of list) {
    const city = cityOf(s);
    groups.set(city, [...(groups.get(city) ?? []), s]);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b, 'fr'))
    .map(([city, items]) => [city, items.sort(byName)]);
}

/** The station ids the agent will see: proposed by the lines, minus removals, plus additions. */
export function courierDestinationIds(autoIds: Set<string>, overrides: CourierDestinationOverrides, ownStationId: string): Set<string> {
  const ids = new Set<string>();
  for (const id of autoIds) if (overrides[id] !== 'retrait') ids.add(id);
  for (const [id, mode] of Object.entries(overrides)) if (mode === 'ajout') ids.add(id);
  ids.delete(ownStationId);
  return ids;
}

export default function CourierDestinationsEditor({ stationId, stations, overrides, onChange, counterId }: Props) {
  const forCounter = counterId !== undefined;
  const [routes, setRoutes] = useState<string[]>([]);
  const [autoIds, setAutoIds] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!stationId) return;
    let cancelled = false;
    setLoading(true);
    setLoadError(false);
    // A new guichet has no lines yet: only the stations added by hand
    if (forCounter && !counterId) { setLoading(false); setRoutes([]); setAutoIds(new Set()); return; }
    const request = forCounter
      ? supabase.rpc('courier_counter_line_destinations', { p_counter_id: counterId })
      : supabase.rpc('courier_line_destinations', { p_station_id: stationId });
    request.then(({ data, error }) => {
      if (cancelled) return;
      setLoading(false);
      if (error || !data) { setLoadError(true); setRoutes([]); setAutoIds(new Set()); return; }
      const res = data as { routes?: string[]; station_ids?: string[] };
      setRoutes(res.routes ?? []);
      setAutoIds(new Set(res.station_ids ?? []));
    });
    return () => { cancelled = true; };
  }, [stationId, counterId, forCounter]);

  const stationById = useMemo(() => new Map(stations.map(s => [s.id, s])), [stations]);
  const known = (id: string) => stationById.get(id);

  const proposed = useMemo(() => [...autoIds].map(known).filter((s): s is CourierStation => !!s), [autoIds, stationById]);
  const kept = proposed.filter(s => overrides[s.id] !== 'retrait');
  const removed = proposed.filter(s => overrides[s.id] === 'retrait').sort(byName);
  const added = Object.entries(overrides)
    .filter(([id, mode]) => mode === 'ajout' && !autoIds.has(id) && id !== stationId)
    .map(([id]) => known(id))
    .filter((s): s is CourierStation => !!s);
  const total = courierDestinationIds(autoIds, overrides, stationId);
  const count = [...total].filter(id => stationById.has(id)).length;

  const proposedByCity = useMemo(() => {
    const totals = new Map<string, number>();
    for (const s of proposed) totals.set(cityOf(s), (totals.get(cityOf(s)) ?? 0) + 1);
    return totals;
  }, [proposed]);

  const set = (id: string, mode: CourierDestinationMode | null) => {
    const next = { ...overrides };
    if (mode) next[id] = mode; else delete next[id];
    onChange(next);
  };
  const removeOne = (s: CourierStation) => set(s.id, autoIds.has(s.id) ? 'retrait' : null);
  const restore = (s: CourierStation) => set(s.id, null);
  const removeCity = (items: CourierStation[]) => {
    const next = { ...overrides };
    for (const s of items) next[s.id] = 'retrait';
    onChange(next);
  };
  const addStation = (s: CourierStation) => {
    set(s.id, autoIds.has(s.id) ? null : 'ajout');
    setSearch('');
    setOpen(false);
  };

  const q = search.trim().toLowerCase();
  const results = q
    ? stations
        .filter(s => s.id !== stationId && (s.name.toLowerCase().includes(q) || (s.city_name ?? '').toLowerCase().includes(q)))
        .sort(byName)
        .slice(0, 12)
    : [];

  const chip = (s: CourierStation, kind: 'auto' | 'ajout') => {
    const color = kind === 'auto' ? GREEN : BLUE;
    return (
      <span key={s.id} className="inline-flex items-center gap-1.5 rounded-lg pl-2.5 pr-1 py-1 text-xs font-semibold"
        style={{ backgroundColor: kind === 'auto' ? '#F0FAF4' : '#EAF3FB', border: `1px solid ${color}`, color }}>
        {s.name}
        {kind === 'ajout' && <span className="rounded px-1 text-[10px] font-semibold text-white" style={{ backgroundColor: BLUE }}>Ajoutée</span>}
        <button type="button" onClick={() => removeOne(s)} className="p-0.5 rounded hover:bg-white/70" title="Retirer cette destination">
          <X className="w-3.5 h-3.5" />
        </button>
      </span>
    );
  };

  return (
    <div className="p-4 rounded-lg" style={{ backgroundColor: '#f0faf4', border: `1px solid ${GREEN}` }}>
      <div className="flex items-center justify-between gap-2 mb-1">
        <div className="flex gap-2 items-center">
          <MapPin className="w-5 h-5 flex-shrink-0" style={{ color: GREEN }} />
          <label className="text-sm font-medium" style={{ color: GREEN }}>Destinations du courrier</label>
        </div>
        {stationId && !loading && !loadError && (
          <span className="text-xs font-bold text-white rounded-full px-2.5 py-0.5" style={{ backgroundColor: count === 0 ? '#B42318' : GREEN }}>
            {count} destination{count > 1 ? 's' : ''}
          </span>
        )}
      </div>

      {!stationId ? (
        <div className="text-sm rounded-lg p-3 mt-2" style={{ color: '#6B7280', backgroundColor: '#F9FAFB', border: '1px dashed #D1D5DB' }}>
          Choisissez d'abord la gare d'affectation : ses destinations s'afficheront ici.
        </div>
      ) : loading ? (
        <p className="text-xs mt-2" style={{ color: GREEN }}>Chargement des destinations…</p>
      ) : loadError ? (
        <div className="text-xs rounded-lg p-3 mt-2" style={{ color: '#92400E', backgroundColor: '#FFF8EC', border: '1px solid #F5C77E' }}>
          Les destinations n'ont pas pu être lues. Réessayez plus tard ; les réglages déjà enregistrés sont conservés.
        </div>
      ) : (
        <>
          {routes.length > 0 ? (
            <>
              <p className="text-xs mb-2" style={{ color: GREEN }}>
                {forCounter
                  ? <>Gares que ce guichet pourra choisir comme gare d'arrivée. Proposées à partir des lignes de ce guichet :</>
                  : <>Gares que cet agent pourra choisir comme gare d'arrivée. Proposées à partir des lignes des guichets de {known(stationId)?.name ?? 'sa gare'} :</>}
              </p>
              <div className="flex flex-wrap gap-1.5 mb-3">
                {routes.map(r => (
                  <span key={r} className="text-xs rounded-md px-2 py-0.5" style={{ border: '1px dashed #8AA898', color: '#3d5a48', backgroundColor: '#F7FBF8' }}>{r}</span>
                ))}
              </div>
            </>
          ) : (
            <div className="flex gap-2 text-xs rounded-lg p-3 my-2" style={{ color: '#92400E', backgroundColor: '#FFF8EC', border: '1px solid #F5C77E' }}>
              <AlertTriangle className="w-4 h-4 flex-shrink-0" />
              <span>
                {forCounter ? 'Aucune ligne n\'est affectée à ce guichet.' : 'Aucune ligne n\'est affectée aux guichets de cette gare.'}
                {count === 0
                  ? ` Ajoutez au moins une destination, sinon ${forCounter ? 'le guichet' : 'l\'agent'} ne pourra enregistrer aucun courrier.`
                  : ` Seules les gares ajoutées ci-dessous sont proposées ${forCounter ? 'au guichet' : 'à l\'agent'}.`}
              </span>
            </div>
          )}

          {groupByCity(kept).map(([city, items]) => (
            <div key={city} className="mb-2.5">
              <div className="flex items-center justify-between mb-1.5">
                <span className="text-xs font-bold tracking-wide" style={{ color: '#4B5563' }}>
                  {city} · {items.length} sur {proposedByCity.get(city) ?? items.length}
                </span>
                <button type="button" onClick={() => removeCity(items)} className="text-xs font-semibold hover:underline" style={{ color: '#B42318' }}>
                  Tout retirer
                </button>
              </div>
              <div className="flex flex-wrap gap-1.5">{items.map(s => chip(s, 'auto'))}</div>
            </div>
          ))}

          {groupByCity(added).map(([city, items]) => (
            <div key={`ajout-${city}`} className="mb-2.5">
              <div className="text-xs font-bold tracking-wide mb-1.5" style={{ color: '#4B5563' }}>{city} · ajoutée{items.length > 1 ? 's' : ''} à la main</div>
              <div className="flex flex-wrap gap-1.5">{items.map(s => chip(s, 'ajout'))}</div>
            </div>
          ))}

          {removed.length > 0 && (
            <div className="mt-1 pt-2.5" style={{ borderTop: '1px dashed #CFE0D6' }}>
              <div className="text-xs font-bold tracking-wide mb-1.5" style={{ color: '#4B5563' }}>RETIRÉES · {removed.length}</div>
              <div className="flex flex-wrap gap-1.5">
                {removed.map(s => (
                  <span key={s.id} className="inline-flex items-center gap-1.5 rounded-lg pl-2.5 pr-1.5 py-1 text-xs font-semibold"
                    style={{ backgroundColor: '#F3F4F6', border: '1px dashed #9CA3AF', color: '#6B7280' }}>
                    <span className="line-through">{s.name}</span>
                    <button type="button" onClick={() => restore(s)} className="inline-flex items-center gap-0.5 font-semibold hover:underline" style={{ color: GREEN }} title="Rétablir cette destination">
                      <RotateCcw className="w-3 h-3" />Rétablir
                    </button>
                  </span>
                ))}
              </div>
            </div>
          )}

          <div className="relative mt-3">
            <Search className="absolute left-3 top-3 w-4 h-4 text-[#9CA3AF] pointer-events-none" />
            <input
              value={search}
              onChange={e => { setSearch(e.target.value); setOpen(true); }}
              onFocus={() => setOpen(true)}
              onBlur={() => setTimeout(() => setOpen(false), 150)}
              className="w-full border rounded-xl px-3 py-2.5 pl-9 text-sm bg-white focus:outline-none focus:ring-2"
              style={{ borderColor: GREEN }}
              placeholder="Ajouter une gare de destination…"
            />
            {open && q && (
              <div className="absolute z-20 mt-1 w-full max-h-60 overflow-auto bg-white border rounded-xl shadow-lg" style={{ borderColor: '#E2EAE5' }}>
                {results.length === 0 ? (
                  <div className="px-3 py-2.5 text-sm" style={{ color: '#8AA898' }}>Aucune gare ne correspond à « {search} »</div>
                ) : results.map(s => {
                  const inList = total.has(s.id);
                  const wasRemoved = overrides[s.id] === 'retrait';
                  return (
                    <button
                      key={s.id}
                      type="button"
                      disabled={inList}
                      onMouseDown={e => e.preventDefault()}
                      onClick={() => addStation(s)}
                      className="w-full flex justify-between gap-3 text-left px-3 py-2.5 text-sm hover:bg-[#F0FAF4] disabled:hover:bg-white disabled:cursor-default"
                    >
                      <span className="font-semibold" style={{ color: inList ? '#9CA3AF' : '#1A2E22' }}>{s.name}</span>
                      <span className="text-xs" style={{ color: inList ? '#9CA3AF' : '#8AA898' }}>
                        {cityOf(s)} · {inList ? 'déjà proposée' : wasRemoved ? '↺ Rétablir' : '+ Ajouter'}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="flex flex-wrap gap-3.5 text-[11px] mt-3" style={{ color: '#4B5563' }}>
            <span className="inline-flex items-center gap-1.5"><i className="inline-block w-3 h-3 rounded-sm" style={{ backgroundColor: '#F0FAF4', border: `1px solid ${GREEN}` }} />Proposée par les lignes</span>
            <span className="inline-flex items-center gap-1.5"><i className="inline-block w-3 h-3 rounded-sm" style={{ backgroundColor: '#EAF3FB', border: `1px solid ${BLUE}` }} />Ajoutée par l'administrateur</span>
            <span className="inline-flex items-center gap-1.5"><i className="inline-block w-3 h-3 rounded-sm" style={{ backgroundColor: '#F3F4F6', border: '1px dashed #9CA3AF' }} />Retirée ({forCounter ? 'le guichet' : "l'agent"} ne la voit pas)</span>
          </div>
          <p className="text-[11px] rounded-md px-2.5 py-1.5 mt-2" style={{ color: '#3d5a48', backgroundColor: '#F7FBF8' }}>
            Si une ligne est ajoutée plus tard {forCounter ? 'à ce guichet' : 'à un guichet de la gare'}, ses gares s'ajoutent toutes seules ici (sauf celles que vous avez retirées).
          </p>
        </>
      )}
    </div>
  );
}

/** Saves the agent's differences: replaces the rows of the user (none when the user is no longer a courier agent). */
export async function saveCourierDestinations(userId: string, overrides: CourierDestinationOverrides | null): Promise<void> {
  const { error: delError } = await supabase.from('agent_colis_destinations').delete().eq('user_id', userId);
  if (delError) throw delError;
  const rows = Object.entries(overrides ?? {}).map(([station_id, mode]) => ({ user_id: userId, station_id, mode }));
  if (rows.length === 0) return;
  const { error } = await supabase.from('agent_colis_destinations').insert(rows);
  if (error) throw error;
}

/** A guichet's differences (11/12/2026), saved apart from the agents' ones. */
export async function saveCounterCourierDestinations(counterId: string, overrides: CourierDestinationOverrides | null): Promise<void> {
  const { error: delError } = await supabase.from('counter_courier_destinations').delete().eq('counter_id', counterId);
  if (delError) throw delError;
  const rows = Object.entries(overrides ?? {}).map(([station_id, mode]) => ({ counter_id: counterId, station_id, mode }));
  if (rows.length === 0) return;
  const { error } = await supabase.from('counter_courier_destinations').insert(rows);
  if (error) throw error;
}

export async function loadCounterCourierDestinations(counterId: string): Promise<CourierDestinationOverrides> {
  const { data, error } = await supabase.from('counter_courier_destinations').select('station_id, mode').eq('counter_id', counterId);
  if (error) throw error;
  const overrides: CourierDestinationOverrides = {};
  for (const r of data ?? []) overrides[r.station_id as string] = r.mode as CourierDestinationMode;
  return overrides;
}

/** The agent's saved differences, for the admin form. */
export async function loadCourierDestinations(userId: string): Promise<CourierDestinationOverrides> {
  const { data, error } = await supabase.from('agent_colis_destinations').select('station_id, mode').eq('user_id', userId);
  if (error) throw error;
  const overrides: CourierDestinationOverrides = {};
  for (const r of data ?? []) overrides[r.station_id as string] = r.mode as CourierDestinationMode;
  return overrides;
}
