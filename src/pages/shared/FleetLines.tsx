import { useEffect, useMemo, useState } from 'react';
import { Bus, Route as RouteIcon, Search, RefreshCw, Loader2 } from 'lucide-react';
import { safeFormat } from '@/utils/safeFormat';
import { supabase } from '@/services/supabase';

/**
 * Flotte & lignes, en lecture seule (01/12/2026).
 *
 * Demande : voir, pour un car qu'on a devant soi, à quel groupe (société) il appartient, quelle
 * ligne il fait et qui le conduit, sans attendre la mise à jour officielle de sa fiche. Un car n'a
 * pas de ligne fixe : la ligne vient de ses départs (saisis au guichet), le plus récent faisant foi.
 * Rien ne se modifie ici.
 */

const DAYS = 30;

const STATUS: Record<string, { label: string; color: string; bg: string }> = {
  disponible: { label: 'Disponible', color: '#047857', bg: 'rgba(16,185,129,0.12)' },
  en_service: { label: 'En service', color: '#1D4ED8', bg: 'rgba(59,130,246,0.12)' },
  panne_route: { label: 'En panne', color: '#B91C1C', bg: 'rgba(239,68,68,0.12)' },
  reception_garage: { label: 'Au garage', color: '#B45309', bg: 'rgba(245,158,11,0.14)' },
  diagnostic: { label: 'Au garage', color: '#B45309', bg: 'rgba(245,158,11,0.14)' },
  attente_ot: { label: 'Au garage', color: '#B45309', bg: 'rgba(245,158,11,0.14)' },
  maintenance: { label: 'En maintenance', color: '#B45309', bg: 'rgba(245,158,11,0.14)' },
  controle_qualite: { label: 'Au garage', color: '#B45309', bg: 'rgba(245,158,11,0.14)' },
  hors_service: { label: 'Hors service', color: '#6B7280', bg: 'rgba(107,114,128,0.14)' },
};

interface BusRow {
  id: string; plate: string; brand: string; seats: number; status: string; archived: boolean;
  companyId: string | null; company: string;
}
interface Trip { busId: string; routeId: string | null; route: string; driver: string; station: string; at: string }

const norm = (s: string) => s.toLowerCase().replace(/[\s-]/g, '');

export default function FleetLines() {
  const [tab, setTab] = useState<'flotte' | 'lignes'>('flotte');
  const [search, setSearch] = useState('');
  const [company, setCompany] = useState('');
  const [buses, setBuses] = useState<BusRow[]>([]);
  const [trips, setTrips] = useState<Trip[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setLoading(true); setError(null);
    try {
      // The server function (logistique, admin, DG): cars, companies, departures and drivers in one
      // read, whatever the reading rights of the role on each table
      const rpc = await supabase.rpc('get_fleet_overview', { p_days: DAYS });
      if (!rpc.error && Array.isArray(rpc.data)) {
        const rows = rpc.data as Record<string, unknown>[];
        setBuses(rows.filter(r => r.kind === 'bus').map(b => ({
          id: String(b.bus_id), plate: String(b.plate ?? ''), brand: String(b.brand ?? ''), seats: Number(b.seats ?? 0),
          status: String(b.status ?? ''), archived: Boolean(b.archived), companyId: (b.company_id as string) ?? null,
          company: String(b.company ?? '') || '—',
        })).sort((x, y) => x.plate.localeCompare(y.plate)));
        setTrips(rows.filter(r => r.kind === 'trip').map(t => ({
          busId: String(t.bus_id), routeId: (t.route_id as string) ?? null, route: String(t.route ?? '') || 'Ligne inconnue',
          driver: String(t.driver ?? '') || '—', station: String(t.station ?? '') || '—', at: String(t.at),
        })).sort((x, y) => y.at.localeCompare(x.at)));
        return;
      }
      // Server function not installed yet: read the tables directly
      const since = new Date(Date.now() - DAYS * 86400_000).toISOString();
      const [busRes, schedRes] = await Promise.all([
        supabase.from('buses').select('id, registration_number, brand, total_seats, status, archived_at, company_id').order('registration_number'),
        supabase.from('schedules').select('bus_id, route_id, route_name, driver_id, departure_station_id, departure_datetime, status')
          .gte('departure_datetime', since).not('bus_id', 'is', null).neq('status', 'annule')
          .order('departure_datetime', { ascending: false }).limit(5000),
      ]);
      if (busRes.error) throw busRes.error;
      if (schedRes.error) throw schedRes.error;
      const busList = (busRes.data ?? []) as Record<string, unknown>[];
      const scheds = (schedRes.data ?? []) as Record<string, unknown>[];
      const ids = (k: string, rows: Record<string, unknown>[]) => [...new Set(rows.map(r => r[k]).filter(Boolean) as string[])];
      const [companies, routes, drivers, stations] = await Promise.all([
        ids('company_id', busList).length ? supabase.from('companies').select('id, name').in('id', ids('company_id', busList)) : Promise.resolve({ data: [] }),
        ids('route_id', scheds).length ? supabase.from('routes').select('id, name').in('id', ids('route_id', scheds)) : Promise.resolve({ data: [] }),
        ids('driver_id', scheds).length ? supabase.from('users').select('id, full_name').in('id', ids('driver_id', scheds)) : Promise.resolve({ data: [] }),
        ids('departure_station_id', scheds).length ? supabase.from('stations').select('id, name').in('id', ids('departure_station_id', scheds)) : Promise.resolve({ data: [] }),
      ]);
      const nameMap = (res: { data: unknown }, key = 'name') =>
        new Map(((res.data ?? []) as Record<string, string>[]).map(r => [r.id, r[key]]));
      const cName = nameMap(companies), rName = nameMap(routes), dName = nameMap(drivers, 'full_name'), sName = nameMap(stations);
      setBuses(busList.map(b => ({
        id: String(b.id), plate: String(b.registration_number ?? ''), brand: String(b.brand ?? ''),
        seats: Number(b.total_seats ?? 0), status: String(b.status ?? ''), archived: Boolean(b.archived_at),
        companyId: (b.company_id as string) ?? null, company: cName.get(String(b.company_id)) ?? '—',
      })));
      setTrips(scheds.map(s => ({
        busId: String(s.bus_id), routeId: (s.route_id as string) ?? null,
        route: (s.route_id ? rName.get(String(s.route_id)) : undefined) || String(s.route_name ?? '') || 'Ligne inconnue',
        driver: (s.driver_id ? dName.get(String(s.driver_id)) : undefined) || '—',
        station: (s.departure_station_id ? sName.get(String(s.departure_station_id)) : undefined) || '—',
        at: String(s.departure_datetime),
      })));
    } catch {
      setError('Impossible de charger la flotte. Réessayez.');
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { void load(); }, []);

  // The most recent departure of each bus: its current line
  const lastTrip = useMemo(() => {
    const m = new Map<string, Trip & { count: number }>();
    for (const t of trips) {
      const cur = m.get(t.busId);
      if (!cur) m.set(t.busId, { ...t, count: 1 }); else cur.count += 1;
    }
    return m;
  }, [trips]);

  const companies = useMemo(() => [...new Map(buses.filter(b => b.companyId).map(b => [b.companyId!, b.company])).entries()]
    .sort((a, b) => a[1].localeCompare(b[1], 'fr')), [buses]);

  const q = norm(search.trim());
  const fleet = useMemo(() => buses
    .filter(b => !b.archived && (!company || b.companyId === company))
    .filter(b => {
      if (!q) return true;
      const t = lastTrip.get(b.id);
      return [b.plate, b.brand, b.company, t?.route ?? '', t?.driver ?? ''].some(v => norm(v).includes(q));
    }), [buses, company, q, lastTrip]);

  const lines = useMemo(() => {
    const busById = new Map(buses.map(b => [b.id, b]));
    const m = new Map<string, { route: string; buses: Map<string, { bus: BusRow; driver: string; at: string; n: number }> }>();
    for (const t of trips) {
      const b = busById.get(t.busId);
      if (!b || (company && b.companyId !== company)) continue;
      const key = t.routeId ?? t.route;
      const g = m.get(key) ?? { route: t.route, buses: new Map() };
      const cur = g.buses.get(b.id);
      if (!cur) g.buses.set(b.id, { bus: b, driver: t.driver, at: t.at, n: 1 }); else cur.n += 1;
      m.set(key, g);
    }
    return [...m.values()]
      .filter(g => !q || norm(g.route).includes(q) || [...g.buses.values()].some(x => norm(x.bus.plate).includes(q)))
      .sort((a, b) => a.route.localeCompare(b.route, 'fr'));
  }, [trips, buses, company, q]);

  const th = 'px-3 py-2 text-left text-xs font-semibold whitespace-nowrap';
  const td = 'px-3 py-2.5 text-sm whitespace-nowrap';
  const fmtDate = (iso: string) => safeFormat(iso, 'dd/MM HH:mm');

  return (
    <div className="p-4 sm:p-6 max-w-7xl mx-auto space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold" style={{ color: 'var(--text-primary)' }}>Flotte &amp; lignes</h1>
          <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>
            Consultation seule · la ligne d'un car est celle de son dernier départ ({DAYS} derniers jours)
          </p>
        </div>
        <button type="button" onClick={() => void load()} className="flex items-center gap-2 rounded-lg border px-3 py-2 text-sm font-semibold"
          style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' }}>
          <RefreshCw className="h-4 w-4" /> Actualiser
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <label className="relative flex-1 min-w-[240px]">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2" style={{ color: 'var(--text-muted)' }} />
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Matricule, ligne, chauffeur…" aria-label="Rechercher"
            className="w-full rounded-xl border py-2.5 pl-9 pr-3 text-sm" style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' }} />
        </label>
        <select value={company} onChange={e => setCompany(e.target.value)} className="rounded-xl border px-3 py-2.5 text-sm"
          style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' }}>
          <option value="">Toutes les sociétés</option>
          {companies.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
      </div>

      <div className="flex gap-1 border-b" style={{ borderColor: 'var(--border)' }}>
        {([['flotte', 'Flotte', Bus, fleet.length], ['lignes', 'Lignes', RouteIcon, lines.length]] as const).map(([id, label, Icon, n]) => (
          <button key={id} type="button" onClick={() => setTab(id)} className="-mb-px flex items-center gap-2 border-b-2 px-4 py-2 text-sm font-semibold"
            style={{ borderColor: tab === id ? 'var(--primary)' : 'transparent', color: tab === id ? 'var(--primary)' : 'var(--text-secondary)' }}>
            <Icon className="h-4 w-4" /> {label} <span className="rounded-full px-2 text-xs" style={{ backgroundColor: 'var(--bg-subtle)' }}>{n}</span>
          </button>
        ))}
      </div>

      {loading ? (
        <div className="flex justify-center py-16"><Loader2 className="h-6 w-6 animate-spin" style={{ color: 'var(--primary)' }} /></div>
      ) : error ? (
        <p className="py-10 text-center text-sm" style={{ color: '#B91C1C' }}>{error}</p>
      ) : tab === 'flotte' ? (
        <div className="overflow-x-auto rounded-xl border" style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)' }}>
          <table className="w-full">
            <thead><tr style={{ backgroundColor: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}>
              {['Matricule', 'Société / groupe', 'Marque', 'Places', 'État', 'Ligne actuelle', 'Dernier départ', 'Chauffeur', 'Départs (30 j)'].map(h => <th key={h} className={th}>{h}</th>)}
            </tr></thead>
            <tbody>
              {fleet.map(b => {
                const t = lastTrip.get(b.id);
                const st = STATUS[b.status] ?? { label: b.status || '—', color: 'var(--text-secondary)', bg: 'var(--bg-subtle)' };
                return (
                  <tr key={b.id} className="border-t" style={{ borderColor: 'var(--border)' }}>
                    <td className={`${td} font-bold`} style={{ color: 'var(--text-primary)' }}>{b.plate}</td>
                    <td className={td} style={{ color: 'var(--text-primary)' }}>{b.company}</td>
                    <td className={td} style={{ color: 'var(--text-secondary)' }}>{b.brand || '—'}</td>
                    <td className={td} style={{ color: 'var(--text-secondary)' }}>{b.seats || '—'}</td>
                    <td className={td}><span className="rounded-full px-2 py-0.5 text-xs font-semibold" style={{ color: st.color, backgroundColor: st.bg }}>{st.label}</span></td>
                    <td className={`${td} font-semibold`} style={{ color: t ? 'var(--text-primary)' : 'var(--text-muted)' }}>{t ? t.route : 'Aucun départ récent'}</td>
                    <td className={td} style={{ color: 'var(--text-secondary)' }}>{t ? `${fmtDate(t.at)} · ${t.station}` : '—'}</td>
                    <td className={td} style={{ color: 'var(--text-primary)' }}>{t ? t.driver : '—'}</td>
                    <td className={td} style={{ color: 'var(--text-secondary)' }}>{t ? t.count : 0}</td>
                  </tr>
                );
              })}
              {fleet.length === 0 && <tr><td colSpan={9} className="px-3 py-8 text-center text-sm" style={{ color: 'var(--text-muted)' }}>Aucun car ne correspond.</td></tr>}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="space-y-3">
          {lines.map(g => (
            <div key={g.route} className="rounded-xl border" style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)' }}>
              <div className="flex items-center justify-between border-b px-4 py-2.5" style={{ borderColor: 'var(--border)' }}>
                <p className="font-bold" style={{ color: 'var(--text-primary)' }}>{g.route}</p>
                <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>{g.buses.size} car{g.buses.size > 1 ? 's' : ''} sur {DAYS} jours</span>
              </div>
              <table className="w-full">
                <tbody>
                  {[...g.buses.values()].sort((a, b) => b.at.localeCompare(a.at)).map(x => (
                    <tr key={x.bus.id} className="border-t first:border-t-0" style={{ borderColor: 'var(--border)' }}>
                      <td className={`${td} font-bold w-40`} style={{ color: 'var(--text-primary)' }}>{x.bus.plate}</td>
                      <td className={td} style={{ color: 'var(--text-primary)' }}>{x.bus.company}</td>
                      <td className={td} style={{ color: 'var(--text-secondary)' }}>Chauffeur : {x.driver}</td>
                      <td className={td} style={{ color: 'var(--text-secondary)' }}>Dernier départ : {fmtDate(x.at)}</td>
                      <td className={td} style={{ color: 'var(--text-secondary)' }}>{x.n} départ{x.n > 1 ? 's' : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
          {lines.length === 0 && <p className="py-8 text-center text-sm" style={{ color: 'var(--text-muted)' }}>Aucune ligne ne correspond.</p>}
        </div>
      )}
    </div>
  );
}
