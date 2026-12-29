import { useCallback, useEffect, useMemo, useState } from 'react';
import { differenceInCalendarDays, format, parseISO } from 'date-fns';
import toast from 'react-hot-toast';
import { AlertTriangle, RefreshCw, Search, UserX } from 'lucide-react';
import { supabase } from '../../services/supabase';
import ExportButton from '../shared/ExportButton';
import Pagination from '../pos/Pagination';
import { usePagination } from '../../hooks/usePagination';
import { useLatestRequest } from '../../hooks/useLatestRequest';
import { safeFormatISO } from '../../utils/safeFormat';
import { exportSearchExcel, exportSearchPdf, type SearchExport } from '../../utils/rhSearchExport';

/**
 * Connexions › « Qui travaillait ? » (RH, 29/12/2026): everybody who worked on a given day or period
 * (one row per agent, with the days worked), found by line or station, without knowing the name. A user connects to a station, not to a line: for a line,
 * those who sold tickets on it come first, then the other agents of its departure station.
 */

export interface PresenceRow {
  user_id: string;
  full_name: string;
  role: string;
  phone: string | null;
  /** Stations of the period, the latest first */
  station_ids: string[];
  station_name: string | null;
  counter_number: string | null;
  first_login: string | null;
  last_logout: string | null;
  end_kind: 'fermee' | 'en_cours' | 'inconnue' | 'sans_connexion';
  /** Days worked in the period, in order (yyyy-MM-dd) */
  days: string[];
  minutes: number;
  logins: number;
  tickets: number;
  line_tickets: number;
  parcels: number;
  on_line_station: boolean;
}

interface Props {
  roleLabels: Record<string, string>;
  roleColors: Record<string, { bg: string; text: string; dot: string }>;
  onOpenHistory: (row: PresenceRow) => void;
}

const hours = (m: number) => `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`;
const plural = (n: number, word: string) => `${n} ${word}${n > 1 ? 's' : ''}`;

const MAX_DAYS = 31;
const NO_ROWS: PresenceRow[] = [];
const dayText = (d: string) => safeFormatISO(d, 'dd/MM');
/** « 28/12 », « du 26/12 au 28/12 » when the days follow each other, otherwise each day */
const daysText = (days: string[]) => {
  if (days.length > 2 && differenceInCalendarDays(parseISO(days[days.length - 1]), parseISO(days[0])) === days.length - 1) {
    return `du ${dayText(days[0])} au ${dayText(days[days.length - 1])}`;
  }
  return days.map(dayText).join(', ');
};
const timeText = (iso: string, withDay: boolean) => safeFormatISO(iso, withDay ? 'dd/MM HH:mm' : 'HH:mm');

const loginText = (r: PresenceRow, withDay: boolean) => (r.first_login ? timeText(r.first_login, withDay) : 'Non enregistrée');
const endText = (r: PresenceRow, withDay: boolean) => {
  if (r.end_kind === 'fermee' && r.last_logout) return timeText(r.last_logout, withDay);
  if (r.end_kind === 'en_cours') return 'En cours';
  return r.end_kind === 'sans_connexion' ? '—' : 'Fin non enregistrée';
};
const activityText = (r: PresenceRow, ofLine: boolean) => {
  const parts: string[] = [];
  const tickets = ofLine ? r.line_tickets : r.tickets;
  if (tickets > 0) parts.push(plural(tickets, 'billet'));
  if (r.parcels > 0) parts.push(`${r.parcels} courrier${r.parcels > 1 ? 's' : ''}`);
  return parts.join(', ') || '—';
};

const field = 'mt-1 block w-full h-10 px-3 border border-gray-200 rounded-lg text-sm font-normal text-gray-800 bg-white focus:outline-none focus:ring-2 focus:ring-emerald-500/30 focus:border-emerald-500';
const labelCls = 'block text-xs font-semibold text-gray-500';

export default function WhoWorkedTab({ roleLabels, roleColors, onOpenHistory }: Props) {
  const today = format(new Date(), 'yyyy-MM-dd');
  const [from, setFrom] = useState(today);
  const [to, setTo] = useState(today);
  const [routeId, setRouteId] = useState('');
  const [station, setStation] = useState('');
  const [role, setRole] = useState('');
  const [search, setSearch] = useState('');
  const [routes, setRoutes] = useState<{ id: string; name: string; is_active: boolean | null }[]>([]);
  const [stations, setStations] = useState<{ id: string; name: string }[]>([]);
  const [rows, setRows] = useState<PresenceRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const beginRequest = useLatestRequest();

  useEffect(() => {
    supabase.from('routes').select('id, name, is_active').order('name').then(({ data }) => setRoutes(data ?? []));
    supabase.from('stations').select('id, name').order('name').then(({ data }) => setStations(data ?? []));
  }, []);

  const periodError = !from || !to ? 'Choisissez une date de début et une date de fin.'
    : to < from ? 'La date de fin est avant la date de début.'
    : differenceInCalendarDays(parseISO(to), parseISO(from)) >= MAX_DAYS ? `Choisissez une période de ${MAX_DAYS} jours au plus.`
    : null;
  const several = !periodError && from !== to;

  const load = useCallback(async () => {
    const isCurrent = beginRequest();
    if (periodError) { setRows([]); setError(null); setLoading(false); return; }
    setLoading(true);
    const { data, error: err } = await supabase.rpc('get_rh_presence_period', { p_from: from, p_to: to, p_route_id: routeId || null });
    if (!isCurrent()) return;
    if (err) {
      console.error('get_rh_presence_period:', err.message);
      setRows([]);
      setError('Impossible de charger les agents. Vérifiez la connexion Internet puis réessayez.');
    } else {
      setRows((data ?? []) as PresenceRow[]);
      setError(null);
    }
    setLoading(false);
  }, [from, to, periodError, routeId, beginRequest]);

  useEffect(() => { void load(); }, [load]);

  const routeName = routes.find(r => r.id === routeId)?.name ?? '';
  const stationName = stations.find(s => s.id === station)?.name ?? '';
  const roleName = (r: string) => roleLabels[r] || r;

  const shown = useMemo(() => {
    const plain = (t: string) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    const words = plain(search).split(/\s+/).filter(Boolean);
    return rows.filter(r =>
      (!station || r.station_ids.includes(station)) && (!role || r.role === role)
      && words.every(w => plain(r.full_name).includes(w)));
  }, [rows, station, role, search]);

  const groups = useMemo(() => {
    if (!routeId) {
      return [{ key: 'tous', title: 'Agents connectés', hint: 'Toutes les lignes', ofLine: false, list: shown }];
    }
    // Station shared by the agents of the line's station: those who also worked elsewhere are left out of the title
    const inStation = rows.filter(r => r.on_line_station);
    const single = inStation.filter(r => r.station_ids.length === 1);
    const stationNames = [...new Set((single.length > 0 ? single : inStation).map(r => r.station_name).filter(Boolean))].join(', ');
    return [
      { key: 'ligne', title: `Ont vendu sur la ligne ${routeName}`, hint: `Au moins un billet vendu sur cette ligne ${several ? 'pendant la période' : 'ce jour-là'}`, ofLine: true, list: shown.filter(r => r.line_tickets > 0) },
      { key: 'gare', title: `Autres agents de la gare ${stationNames}`, hint: 'Bagages, courrier et guichets qui ont vendu sur une autre ligne', ofLine: false, list: shown.filter(r => r.line_tickets === 0) },
    ];
  }, [rows, shown, routeId, routeName, several]);

  // Same pagination as the bus list, one per table: back to page 1 when a filter changes
  const resetKey = `${from}|${to}|${routeId}|${station}|${role}|${search}`;
  const firstPages = usePagination(groups[0].list, 'sbta_rh_presence_page_size', resetKey);
  const secondPages = usePagination(groups[1]?.list ?? NO_ROWS, 'sbta_rh_presence_station_page_size', resetKey);

  const roles = useMemo(() => [...new Set(rows.map(r => r.role))].sort((a, b) => roleName(a).localeCompare(roleName(b))), [rows]); // eslint-disable-line react-hooks/exhaustive-deps
  const fromLabel = safeFormatISO(from, 'dd/MM/yyyy');
  const toLabel = safeFormatISO(to, 'dd/MM/yyyy');

  const buildExport = (): SearchExport<{ row: PresenceRow; group: string; ofLine: boolean }> => ({
    title: 'QUI TRAVAILLAIT ?',
    filters: [
      several ? ['Période', `du ${fromLabel} au ${toLabel}`] : ['Date', fromLabel],
      ['Ligne', routeName || 'Toutes les lignes'],
      ['Gare', stationName || 'Toutes les gares'],
      ['Rôle', role ? roleName(role) : 'Tous les rôles'],
      ...(search.trim() ? [['Nom', search.trim()] as [string, string]] : []),
    ],
    columns: [
      { header: 'Agent', width: 40, value: r => r.row.full_name },
      { header: 'Téléphone', width: several ? 31 : 26, value: r => r.row.phone ?? '' },
      { header: 'Rôle', width: 24, value: r => roleName(r.row.role) },
      { header: 'Gare', width: 38, value: r => r.row.station_name ?? '' },
      { header: 'Guichet', width: 24, value: r => r.row.counter_number ?? '' },
      ...(several ? [
        { header: 'Jours', width: 16, value: (r: { row: PresenceRow }) => r.row.days.length },
        { header: 'Dates', width: 38, value: (r: { row: PresenceRow }) => daysText(r.row.days) },
      ] : []),
      { header: '1re connexion', width: several ? 31 : 29, value: r => loginText(r.row, several) },
      { header: several ? 'Dernière déco.' : 'Dernière déconnexion', width: several ? 36 : 41, value: r => endText(r.row, several) },
      { header: several ? 'Temps' : 'Temps connecté', width: several ? 20 : 32, value: r => (r.row.minutes > 0 ? hours(r.row.minutes) : '') },
      { header: 'Activité', width: 34, value: r => activityText(r.row, r.ofLine) },
      ...(routeId ? [{ header: 'Lien avec la ligne', width: 34, value: (r: { group: string }) => r.group }] : []),
    ],
    rows: groups.flatMap(g => g.list.map(row => ({ row, ofLine: g.ofLine, group: g.key === 'ligne' ? 'A vendu sur la ligne' : 'Même gare' }))),
    fileName: `qui_travaillait_${from}${several ? `_${to}` : ''}${routeName ? `_${routeName}` : ''}`,
    note: 'Fin non enregistrée : l’agent a fermé l’application sans se déconnecter. Connexion non enregistrée : l’agent a vendu ou enregistré un courrier sans nouvelle connexion.',
  });
  const canExport = !loading && !error && shown.length > 0;
  const onExport = async (kind: 'excel' | 'pdf') => {
    if (!canExport) { toast.error('Aucun agent à exporter'); return; }
    try {
      if (kind === 'excel') exportSearchExcel(buildExport());
      else await exportSearchPdf(buildExport());
    } catch (e) {
      console.error('Export:', e);
      toast.error('L’export n’a pas abouti');
    }
  };

  const missing = (text: string) => <span className="inline-block px-2 py-0.5 rounded-md bg-amber-50 text-amber-700 text-xs font-medium">{text}</span>;
  const roleBadge = (r: PresenceRow) => (
    <span className={`inline-block px-2.5 py-1 rounded-full text-xs font-medium whitespace-nowrap ${roleColors[r.role]?.bg ?? 'bg-gray-100'} ${roleColors[r.role]?.text ?? 'text-gray-700'}`}>{roleName(r.role)}</span>
  );
  const loginCell = (r: PresenceRow) => (r.first_login ? loginText(r, several) : missing('Non enregistrée'));
  const endCell = (r: PresenceRow) =>
    r.end_kind === 'inconnue' ? missing('Fin non enregistrée')
      : r.end_kind === 'en_cours' ? <span className="font-medium text-emerald-600">En cours</span>
      : endText(r, several);

  return (
    <div className="space-y-4">
      <div className="bg-white rounded-xl border border-gray-200 p-4">
        <div className="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-3">
          <label className={labelCls}>Du
            <input type="date" value={from} max={today} onChange={e => setFrom(e.target.value)} className={field} />
          </label>
          <label className={labelCls}>Au
            <input type="date" value={to} max={today} onChange={e => setTo(e.target.value)} className={field} />
          </label>
          <label className={`${labelCls} col-span-2 lg:col-span-1`}>Ligne
            <select value={routeId} onChange={e => { setRouteId(e.target.value); setStation(''); }} className={field}>
              <option value="">Toutes les lignes</option>
              {routes.map(r => <option key={r.id} value={r.id}>{r.name}{r.is_active === false ? ' (inactive)' : ''}</option>)}
            </select>
          </label>
          <label className={labelCls}>Gare
            <select value={station} onChange={e => { setStation(e.target.value); setRouteId(''); }} className={field}>
              <option value="">Toutes les gares</option>
              {stations.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </label>
          <label className={labelCls}>Rôle
            <select value={role} onChange={e => setRole(e.target.value)} className={field}>
              <option value="">Tous les rôles</option>
              {role && !roles.includes(role) && <option value={role}>{roleName(role)}</option>}
              {roles.map(r => <option key={r} value={r}>{roleName(r)}</option>)}
            </select>
          </label>
          <label className={`${labelCls} col-span-2 lg:col-span-1`}>Nom (facultatif)
            <span className="relative block">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
              <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Rechercher un nom" className={`${field} pl-9`} />
            </span>
          </label>
        </div>
        {periodError && <p className="mt-3 flex items-center gap-1.5 text-sm text-amber-700"><AlertTriangle className="w-4 h-4 flex-shrink-0" />{periodError}</p>}
      </div>

      <div className="flex items-center justify-between gap-3 flex-wrap">
        <p className="text-sm text-gray-600" aria-live="polite">
          {loading ? 'Chargement…' : error || periodError ? '' : (
            <><b className="text-gray-900">{plural(shown.length, 'personne')}</b>{' '}
              {several ? <>du <b className="text-gray-900">{fromLabel}</b> au <b className="text-gray-900">{toLabel}</b></> : <>le <b className="text-gray-900">{fromLabel}</b></>}
              {routeName && <> pour la ligne <b className="text-gray-900">{routeName}</b></>}
              {stationName && <> à la gare <b className="text-gray-900">{stationName}</b></>}</>
          )}
        </p>
        <ExportButton onExportPDF={() => void onExport('pdf')} onExportExcel={() => void onExport('excel')} />
      </div>

      {error && (
        <div className="flex items-center justify-between gap-3 flex-wrap rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          <span className="flex items-center gap-2"><AlertTriangle className="w-4 h-4 flex-shrink-0" />{error}</span>
          <button type="button" onClick={() => void load()} className="font-semibold underline">Réessayer</button>
        </div>
      )}

      {loading && (
        <div className="bg-white rounded-xl border border-gray-200 py-12 text-center text-sm text-gray-500">
          <RefreshCw className="w-6 h-6 animate-spin text-gray-400 mx-auto mb-2" />Chargement…
        </div>
      )}

      {!loading && !error && !periodError && shown.length === 0 && (
        <div className="bg-white rounded-xl border border-gray-200 py-12 text-center text-sm text-gray-500">
          <UserX className="w-8 h-8 text-gray-300 mx-auto mb-2" />
          Personne ne correspond à cette recherche.
          {from < '2026-11-29' && <p className="mt-1">Les connexions ne sont conservées que depuis le 29/11/2026.</p>}
        </div>
      )}

      {!loading && !error && groups.map((g, i) => {
        const pages = i === 0 ? firstPages : secondPages;
        if (g.list.length === 0) return null;
        return (
        <section key={g.key} className="bg-white rounded-xl border border-gray-200 overflow-hidden">
          <div className="px-4 md:px-5 py-3.5 border-b border-gray-200">
            <h2 className="text-sm font-bold text-gray-900">{g.title}</h2>
            <p className="text-xs text-gray-500">{g.hint}</p>
          </div>
          <ul className="md:hidden divide-y divide-gray-100">
            {pages.pageItems.map(r => (
              <li key={r.user_id}>
                <button type="button" onClick={() => onOpenHistory(r)} className="w-full text-left px-4 py-3 space-y-2 active:bg-gray-50">
                  <span className="flex items-start justify-between gap-3">
                    <span className="min-w-0">
                      <span className="block font-medium text-gray-900 text-sm">{r.full_name}</span>
                      <span className="block text-xs text-gray-500">{[r.phone, r.station_name, r.counter_number].filter(Boolean).join(' · ')}</span>
                    </span>
                    {roleBadge(r)}
                  </span>
                  {several && <span className="block text-sm text-gray-800">{plural(r.days.length, 'jour')} <span className="text-xs text-gray-500">({daysText(r.days)})</span></span>}
                  <span className="grid grid-cols-3 gap-2 text-sm tabular-nums">
                    <span><span className="block text-xs text-gray-500">1re connexion</span>{loginCell(r)}</span>
                    <span><span className="block text-xs text-gray-500">Fin</span>{endCell(r)}</span>
                    <span><span className="block text-xs text-gray-500">Activité</span>{activityText(r, g.ofLine)}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
          <div className="hidden md:block overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-gray-50 border-b border-gray-200 text-left text-xs font-semibold text-gray-500">
                  <th className="px-5 py-3 whitespace-nowrap">Agent</th>
                  <th className="px-5 py-3 whitespace-nowrap">Rôle</th>
                  <th className="px-5 py-3 whitespace-nowrap">Gare</th>
                  {several && <th className="px-5 py-3 whitespace-nowrap">Jours travaillés</th>}
                  <th className="px-5 py-3 whitespace-nowrap">1re connexion</th>
                  <th className="px-5 py-3 whitespace-nowrap">Dernière déconnexion</th>
                  <th className="px-5 py-3 whitespace-nowrap">Activité</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {pages.pageItems.map(r => (
                    <tr key={r.user_id} onClick={() => onOpenHistory(r)} className="hover:bg-gray-50 cursor-pointer align-top">
                      <td className="px-5 py-3">
                        <button type="button" onClick={e => { e.stopPropagation(); onOpenHistory(r); }} title="Voir l’historique des connexions"
                          className="font-medium text-gray-900 text-left hover:underline">{r.full_name}</button>
                        {r.phone && <p className="text-xs text-gray-500 whitespace-nowrap">{r.phone}</p>}
                      </td>
                      <td className="px-5 py-3">{roleBadge(r)}</td>
                      <td className="px-5 py-3">
                        <span className="text-gray-800">{r.station_name ?? '—'}</span>
                        {r.counter_number && <p className="text-xs text-gray-500">{r.counter_number}</p>}
                      </td>
                      {several && (
                        <td className="px-5 py-3 tabular-nums">
                          <span className="text-gray-800 whitespace-nowrap">{plural(r.days.length, 'jour')}</span>
                          <p className="text-xs text-gray-500 max-w-[13rem]">{daysText(r.days)}</p>
                        </td>
                      )}
                      <td className="px-5 py-3 whitespace-nowrap tabular-nums">{loginCell(r)}</td>
                      <td className="px-5 py-3 whitespace-nowrap tabular-nums">
                        {endCell(r)}
                        {r.minutes > 0 && <p className="text-xs text-gray-500">{hours(r.minutes)} connecté{r.logins > 1 ? `, ${r.logins} connexions` : ''}</p>}
                      </td>
                      <td className="px-5 py-3 tabular-nums">{activityText(r, g.ofLine)}</td>
                    </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="border-t border-gray-200 px-4 py-2">
            <Pagination
              page={pages.page}
              pageCount={pages.pageCount}
              pageSize={pages.pageSize}
              total={pages.total}
              onPageChange={pages.setPage}
              onPageSizeChange={pages.setPageSize}
              itemLabel={pages.total > 1 ? 'personnes' : 'personne'}
            />
          </div>
        </section>
        );
      })}

      <p className="text-xs text-gray-500 max-w-3xl">
        « Fin non enregistrée » : l’agent a fermé l’application sans se déconnecter. « Non enregistrée » : il a vendu ou enregistré un courrier sans nouvelle connexion. Un clic sur un agent ouvre son historique de connexions.
      </p>
    </div>
  );
}
