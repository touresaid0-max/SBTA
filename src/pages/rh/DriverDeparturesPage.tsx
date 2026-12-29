import { useCallback, useEffect, useState } from 'react'
import { differenceInCalendarDays, format, parseISO } from 'date-fns'
import toast from 'react-hot-toast'
import { AlertTriangle, RefreshCw, Search } from 'lucide-react'
import { supabase } from '@/services/supabase'
import ExportButton from '@/components/shared/ExportButton'
import Pagination from '@/components/pos/Pagination'
import { DEFAULT_PAGE_SIZE, PAGE_SIZE_OPTIONS, readPageSize } from '@/hooks/usePagination'
import { useLatestRequest } from '@/hooks/useLatestRequest'
import { safeFormatISO } from '@/utils/safeFormat'
import { exportSearchExcel, exportSearchPdf, type SearchExport } from '@/utils/rhSearchExport'

/**
 * RH › Départs par chauffeur (29/12/2026): which driver drove which bus, on which line and day.
 * The driver is typed by the counter: when he is on several buses the same day, the departure is
 * marked « À vérifier » so that the RH compares it with the bordereau first.
 */

interface DepartureRow {
  schedule_id: string
  departure_date: string
  departure_number: number | null
  route_name: string | null
  station_name: string | null
  driver_id: string | null
  driver_name: string | null
  driver_phone: string | null
  bus_registration: string | null
  tickets: number
  created_by_name: string | null
  cars_that_day: number
  total_count: number
  driver_count: number
}

const PAGE_SIZE_KEY = 'sbta_rh_driver_departures_page_size'
const EXPORT_PAGE = 1000
const EXPORT_MAX = 5000
const MAX_DAYS = 92

const plural = (n: number, word: string) => `${n.toLocaleString('fr-FR')} ${word}${n > 1 ? 's' : ''}`
const checkText = (r: DepartureRow) =>
  !r.driver_id ? 'Chauffeur non renseigné' : r.cars_that_day > 1 ? `À vérifier : ${r.cars_that_day} cars ce jour` : ''

const checkCell = (r: DepartureRow) => r.driver_id && r.cars_that_day > 1 ? (
  <>
    <span className="inline-block px-2 py-0.5 rounded-lg text-xs font-semibold bg-[#FEF3C7] text-[#B45309] whitespace-nowrap">À vérifier</span>
    <div className="text-xs text-[#6B7280] whitespace-nowrap">{r.cars_that_day} cars ce jour</div>
  </>
) : <span className="text-xs text-[#6B7280]">{r.driver_id ? 'Rien à signaler' : 'Chauffeur non renseigné'}</span>

const departureLine = (r: DepartureRow) => [
  safeFormatISO(r.departure_date, 'dd/MM/yyyy'),
  r.departure_number != null ? `n° ${r.departure_number}` : '',
  r.station_name ? `gare ${r.station_name}` : '',
].filter(Boolean).join(', ')

const field = 'mt-1 block w-full h-10 border border-[#E2EAE5] rounded-lg px-3 text-sm font-normal text-[#374151] bg-white'
const labelCls = 'block text-xs font-semibold text-[#6B7280]'

export default function DriverDeparturesPage() {
  const today = format(new Date(), 'yyyy-MM-dd')
  const [from, setFrom] = useState(today)
  const [to, setTo] = useState(today)
  const [routeId, setRouteId] = useState('')
  const [search, setSearch] = useState('')
  const [query, setQuery] = useState('')
  const [routes, setRoutes] = useState<{ id: string; name: string; is_active: boolean | null }[]>([])
  const [rows, setRows] = useState<DepartureRow[]>([])
  const [loading, setLoading] = useState(true)
  // Filters of the rows shown: a page change keeps the table on screen, a filter change does not
  const [loadedKey, setLoadedKey] = useState<string | null>(null)
  const [pageSize, setPageSize] = useState(() => readPageSize(PAGE_SIZE_KEY, PAGE_SIZE_OPTIONS, DEFAULT_PAGE_SIZE))
  const [pageOf, setPageOf] = useState({ key: '', page: 1 })
  const [exporting, setExporting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const beginRequest = useLatestRequest()

  useEffect(() => {
    supabase.from('routes').select('id, name, is_active').order('name').then(({ data }) => setRoutes(data ?? []))
  }, [])

  // The search is sent once the typing stops
  useEffect(() => {
    const t = setTimeout(() => setQuery(search.trim()), 400)
    return () => clearTimeout(t)
  }, [search])

  const periodError = !from || !to ? 'Choisissez une date de début et une date de fin.'
    : to < from ? 'La date de fin est avant la date de début.'
    : differenceInCalendarDays(parseISO(to), parseISO(from)) > MAX_DAYS ? 'Choisissez une période de 3 mois au plus.'
    : null

  // The page belongs to its filters: any other filter starts again at page 1
  const filterKey = `${from}|${to}|${routeId}|${query}`
  const page = pageOf.key === filterKey ? pageOf.page : 1
  const setPage = (n: number) => setPageOf({ key: filterKey, page: n })
  const changePageSize = (size: number) => {
    setPageSize(size)
    setPage(1)
    try { localStorage.setItem(PAGE_SIZE_KEY, String(size)) } catch { /* not remembered */ }
  }

  const fetchPage = useCallback((limit: number, offset: number) =>
    supabase.rpc('get_rh_driver_departures', {
      p_from: from, p_to: to, p_route_id: routeId || null, p_search: query || null, p_limit: limit, p_offset: offset,
    }), [from, to, routeId, query])

  const load = useCallback(async () => {
    const isCurrent = beginRequest()
    if (periodError) { setRows([]); setLoadedKey(null); setError(null); setLoading(false); return }
    setLoading(true)
    const { data, error: err } = await fetchPage(pageSize, (page - 1) * pageSize)
    if (!isCurrent()) return
    if (err) {
      console.error('get_rh_driver_departures:', err.message)
      setRows([])
      setLoadedKey(null)
      setError('Impossible de charger les départs. Vérifiez la connexion Internet puis réessayez.')
    } else if (page > 1 && (data ?? []).length === 0) {
      // Departures were cancelled meanwhile: this page no longer exists
      setPageOf({ key: filterKey, page: 1 })
      return
    } else {
      setRows((data ?? []) as DepartureRow[])
      setLoadedKey(filterKey)
      setError(null)
    }
    setLoading(false)
  }, [fetchPage, periodError, beginRequest, page, pageSize, filterKey])

  useEffect(() => { void load() }, [load])

  const ready = loadedKey === filterKey
  const total = rows[0]?.total_count ?? 0
  const drivers = rows[0]?.driver_count ?? 0
  const routeName = routes.find(r => r.id === routeId)?.name ?? ''
  const fromLabel = safeFormatISO(from, 'dd/MM/yyyy')
  const toLabel = safeFormatISO(to, 'dd/MM/yyyy')

  const onExport = async (kind: 'excel' | 'pdf') => {
    if (exporting) return
    if (loading || error || periodError || total === 0) { toast.error('Aucun départ à exporter'); return }
    if (total > EXPORT_MAX) {
      toast.error(`${total.toLocaleString('fr-FR')} départs : choisissez une ligne ou une période plus courte (5 000 au plus)`)
      return
    }
    setExporting(true)
    try {
      const all: DepartureRow[] = rows.length >= total ? rows : []
      if (all.length === 0) {
        for (let offset = 0; offset < total; offset += EXPORT_PAGE) {
          const { data, error: err } = await fetchPage(EXPORT_PAGE, offset)
          if (err) throw err
          const part = (data ?? []) as DepartureRow[]
          all.push(...part)
          if (part.length < EXPORT_PAGE) break
        }
      }
      const def: SearchExport<DepartureRow> = {
        title: 'DÉPARTS PAR CHAUFFEUR',
        filters: [
          ['Période', from === to ? fromLabel : `du ${fromLabel} au ${toLabel}`],
          ['Ligne', routeName || 'Toutes les lignes'],
          ...(query ? [['Chauffeur ou matricule', query] as [string, string]] : []),
          ['Départs', String(all.length)],
        ],
        columns: [
          { header: 'Date', width: 20, value: r => safeFormatISO(r.departure_date, 'dd/MM/yyyy') },
          { header: 'N°', width: 9, value: r => r.departure_number ?? '' },
          { header: 'Ligne', width: 42, value: r => r.route_name ?? '' },
          { header: 'Gare', width: 38, value: r => r.station_name ?? '' },
          { header: 'Chauffeur', width: 44, value: r => r.driver_name ?? '' },
          { header: 'Téléphone', width: 25, value: r => r.driver_phone ?? '' },
          { header: 'Car', width: 27, value: r => r.bus_registration ?? '' },
          { header: 'Billets', width: 13, value: r => r.tickets },
          { header: 'Saisi par', width: 34, value: r => r.created_by_name ?? '' },
          { header: 'Contrôle', width: 38, value: checkText },
        ],
        rows: all,
        fileName: `departs_chauffeurs_${from}${from === to ? '' : `_${to}`}${routeName ? `_${routeName}` : ''}`,
        note: 'À vérifier : ce chauffeur est saisi sur plusieurs cars le même jour. À comparer avec le bordereau.',
      }
      if (kind === 'excel') exportSearchExcel(def)
      else await exportSearchPdf(def)
    } catch (e) {
      console.error('Export:', e)
      toast.error('L’export n’a pas abouti')
    } finally {
      setExporting(false)
    }
  }

  return (
    <div className="space-y-5 p-6">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h1 className="text-2xl font-bold text-[#1A2E22]">Départs par chauffeur</h1>
          <p className="text-sm text-[#6B7280] mt-1">Quel chauffeur a conduit quel car, sur quelle ligne et quel jour</p>
        </div>
        <ExportButton label={exporting ? 'Export en cours…' : 'Exporter'} onExportPDF={() => void onExport('pdf')} onExportExcel={() => void onExport('excel')} />
      </div>

      <div className="bg-white rounded-2xl border border-[#E2EAE5] p-4">
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <label className={labelCls}>Du
            <input type="date" value={from} onChange={e => setFrom(e.target.value)} className={field} />
          </label>
          <label className={labelCls}>Au
            <input type="date" value={to} onChange={e => setTo(e.target.value)} className={field} />
          </label>
          <label className={`${labelCls} col-span-2 lg:col-span-1`}>Ligne
            <select value={routeId} onChange={e => setRouteId(e.target.value)} className={field}>
              <option value="">Toutes les lignes</option>
              {routes.map(r => <option key={r.id} value={r.id}>{r.name}{r.is_active === false ? ' (inactive)' : ''}</option>)}
            </select>
          </label>
          <label className={`${labelCls} col-span-2 lg:col-span-1`}>Chauffeur ou matricule
            <span className="relative block">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-[#9CA3AF]" />
              <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Nom ou matricule du car" className={`${field} pl-9`} />
            </span>
          </label>
        </div>
        {periodError && <p className="mt-3 flex items-center gap-1.5 text-sm text-[#B45309]"><AlertTriangle className="w-4 h-4" />{periodError}</p>}
      </div>

      {ready && !error && !periodError && (
        <p className="text-sm text-[#4A6B55]" aria-live="polite">
          <b className="text-[#1A2E22]">{plural(total, 'départ')}</b>, <b className="text-[#1A2E22]">{plural(drivers, 'chauffeur')}</b>{' '}
          {from === to ? <>le <b className="text-[#1A2E22]">{fromLabel}</b></> : <>du <b className="text-[#1A2E22]">{fromLabel}</b> au <b className="text-[#1A2E22]">{toLabel}</b></>}
          {routeName && <> sur la ligne <b className="text-[#1A2E22]">{routeName}</b></>}
        </p>
      )}

      {error && (
        <div className="flex items-center justify-between gap-3 flex-wrap rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          <span className="flex items-center gap-2"><AlertTriangle className="w-4 h-4 flex-shrink-0" />{error}</span>
          <button type="button" onClick={() => void load()} className="font-semibold underline">Réessayer</button>
        </div>
      )}

      {!error && !periodError && (
        <div className="bg-white rounded-2xl border border-[#E2EAE5] overflow-hidden">
          {!ready ? (
            <div className="py-12 text-center text-sm text-[#6B7280]"><RefreshCw className="w-6 h-6 animate-spin mx-auto mb-2 text-[#9CA3AF]" />Chargement…</div>
          ) : rows.length === 0 ? (
            <p className="py-12 text-center text-sm text-[#6B7280]">Aucun départ ne correspond à cette recherche.</p>
          ) : (
            <div className={loading ? 'opacity-50 pointer-events-none' : ''} aria-busy={loading}>
            <ul className="md:hidden divide-y divide-[#E2EAE5]">
              {rows.map(r => (
                <li key={r.schedule_id} className="px-4 py-3 space-y-2 text-sm">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="font-semibold text-[#1A2E22]">{r.driver_name ?? 'Non renseigné'}</div>
                      {r.driver_phone && <div className="text-xs text-[#6B7280]">{r.driver_phone}</div>}
                    </div>
                    <span className="font-mono font-bold text-[#0B7439] whitespace-nowrap">{r.bus_registration ?? '—'}</span>
                  </div>
                  <div className="text-[#1A2E22]">
                    {r.route_name ?? '—'}
                    <div className="text-xs text-[#6B7280]">{departureLine(r)}</div>
                  </div>
                  <div className="flex items-end justify-between gap-3 text-xs text-[#6B7280]">
                    <span>{plural(r.tickets, 'billet')}{r.created_by_name ? `, saisi par ${r.created_by_name}` : ''}</span>
                    <span className="text-right">{checkCell(r)}</span>
                  </div>
                </li>
              ))}
            </ul>
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-[#F8FAF8]">
                  <tr className="text-left text-[#4A6B55]">
                    {['Date', 'Départ', 'Chauffeur', 'Car', 'Billets', 'Saisi par', 'Contrôle'].map(h => (
                      <th key={h} className="px-4 py-3 font-semibold whitespace-nowrap">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map(r => (
                    <tr key={r.schedule_id} className="border-t border-[#E2EAE5] hover:bg-[#F8FAF8] align-top">
                      <td className="px-4 py-3 whitespace-nowrap tabular-nums">{safeFormatISO(r.departure_date, 'dd/MM/yyyy')}</td>
                      <td className="px-4 py-3">
                        <div className="text-[#1A2E22]">{r.route_name ?? '—'}</div>
                        <div className="text-xs text-[#6B7280]">{r.departure_number != null ? `n° ${r.departure_number}, ` : ''}{r.station_name ? `gare ${r.station_name}` : ''}</div>
                      </td>
                      <td className="px-4 py-3">
                        <div className="font-semibold text-[#1A2E22]">{r.driver_name ?? 'Non renseigné'}</div>
                        {r.driver_phone && <div className="text-xs text-[#6B7280] whitespace-nowrap">{r.driver_phone}</div>}
                      </td>
                      <td className="px-4 py-3 font-mono font-bold text-[#0B7439] whitespace-nowrap">{r.bus_registration ?? '—'}</td>
                      <td className="px-4 py-3 tabular-nums">{r.tickets}</td>
                      <td className="px-4 py-3 text-[#4A6B55]">{r.created_by_name ?? '—'}</td>
                      <td className="px-4 py-3">{checkCell(r)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            </div>
          )}
          {ready && total > 0 && (
            <div className="border-t border-[#E2EAE5] px-4 py-2">
              <Pagination
                page={page}
                pageCount={Math.max(1, Math.ceil(total / pageSize))}
                pageSize={pageSize}
                total={total}
                onPageChange={setPage}
                onPageSizeChange={changePageSize}
                itemLabel={total > 1 ? 'départs' : 'départ'}
              />
            </div>
          )}
        </div>
      )}

      <p className="text-xs text-[#6B7280] max-w-3xl">
        « À vérifier » : ce chauffeur est saisi sur plusieurs cars le même jour. Comparez avec le bordereau avant de le convoquer. Les départs annulés ne sont pas affichés.
      </p>
    </div>
  )
}
