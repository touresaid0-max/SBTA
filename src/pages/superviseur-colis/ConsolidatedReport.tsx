import { useState, useEffect, useCallback, useMemo } from 'react'
import { BarChart3, Loader2, FileText, FileSpreadsheet, Building2, Hash, Banknote, MessageSquare, Wallet, TrendingDown, Calculator, Filter, ChevronRight, ChevronDown } from 'lucide-react'
import { format, startOfDay, endOfDay, startOfMonth, endOfMonth, startOfYear, endOfYear, subMonths } from 'date-fns'
import { supabase } from '@/services/supabase'
import jsPDF from 'jspdf'
import toast from 'react-hot-toast'
import { useLatestRequest } from '@/hooks/useLatestRequest';
import { parcelRevenue } from '@/utils/parcelRevenue'
import { postPrefixOfCode } from '@/services/courrier/parcelCodeGenerator'

const SMS_UNIT_COST = 100

// The same periods as the Rapport Bagage (08/12/2026): the month, the quarter or the year
// around a reference date, written in English in the PDF (« monthly | 2026-12-08 »), were not.
type PeriodType = 'jour' | 'mois' | 'semestre' | 'annee' | 'custom'

const PERIOD_OPTIONS: { value: PeriodType; label: string }[] = [
  { value: 'jour', label: 'Jour' },
  { value: 'mois', label: 'Mois' },
  { value: 'semestre', label: 'Semestre' },
  { value: 'annee', label: 'Année' },
  { value: 'custom', label: 'Personnalisé' },
]

interface CourierAgent {
  user_id: string
  full_name: string | null
  role: string | null
  station_name: string | null
  parcel_count: number
}

const ROLE_LABELS: Record<string, string> = {
  guichetier: 'guichetier',
  agent_colis: 'agent courrier',
  superviseur_colis: 'superviseur courrier',
  admin: 'admin',
}

const frDate = (d: Date) => format(d, 'dd/MM/yyyy')

interface Amounts {
  operations: number
  revenue: number
  smsFees: number
  depenses: number
  ratios: number
  deductions: number
  soldeNet: number
}

/** One courier agent of a station (14/12/2026): his couriers and the expenses he entered */
interface AgentDetail extends Amounts {
  key: string
  /** « 152 — YAO Marc »: his courier code (agency code + his digit) and his name */
  label: string
}

interface StationDetail extends Amounts {
  stationId: string
  stationName: string
  /** The station's total split by agent: their sum is the station's line */
  agents: AgentDetail[]
}

const PAGE = 1000
const emptyAmounts = (): Amounts => ({ operations: 0, revenue: 0, smsFees: 0, depenses: 0, ratios: 0, deductions: 0, soldeNet: 0 })

// Same computation as the Rapport Bagage: the current day, month or year, the last 6 months, or the dates chosen
function getDateRange(period: PeriodType, customFrom: string, customTo: string) {
  const now = new Date()
  let start: Date, end: Date
  switch (period) {
    case 'jour': start = startOfDay(now); end = endOfDay(now); break
    case 'mois': start = startOfMonth(now); end = endOfMonth(now); break
    case 'semestre': start = subMonths(now, 6); end = now; break
    case 'annee': start = startOfYear(now); end = endOfYear(now); break
    case 'custom': start = startOfDay(new Date(customFrom)); end = endOfDay(new Date(customTo)); break
  }
  return {
    start, end,
    from: format(start, 'yyyy-MM-dd'), to: format(end, 'yyyy-MM-dd'),
    isoFrom: start.toISOString(), isoTo: end.toISOString(),
  }
}

export default function ConsolidatedReport() {
  const [period, setPeriod] = useState<PeriodType>('mois')
  const [customFrom, setCustomFrom] = useState(format(new Date(), 'yyyy-MM-dd'))
  const [customTo, setCustomTo] = useState(format(new Date(), 'yyyy-MM-dd'))
  const [loading, setLoading] = useState(true)
  const [details, setDetails] = useState<StationDetail[]>([])
  const [stationFilter, setStationFilter] = useState('')
  const [stations, setStations] = useState<{ id: string; name: string }[]>([])
  const [agentFilter, setAgentFilter] = useState('')
  const [agents, setAgents] = useState<CourierAgent[]>([])

  const range = useMemo(() => getDateRange(period, customFrom, customTo), [period, customFrom, customTo])
  // Kept when the agent has no courier in a new period, so his name stays in the list and the PDF
  const [agentInfo, setAgentInfo] = useState<CourierAgent | null>(null)
  const selectedAgent = agents.find(a => a.user_id === agentFilter) ?? (agentInfo?.user_id === agentFilter ? agentInfo : undefined)
  const selectedStation = stations.find(s => s.id === stationFilter)

  // The agents who registered couriers in the period (and the station), with their number of couriers
  const beginAgentsRequest = useLatestRequest();
  useEffect(() => {
    const isCurrent = beginAgentsRequest();
    supabase.rpc('courier_report_agents', {
      p_from: range.isoFrom,
      p_to: range.isoTo,
      p_station_id: stationFilter || null,
    }).then(({ data, error }) => {
      if (!isCurrent()) return
      if (error) { console.warn('[ConsolidatedReport] agents', error.message); setAgents([]); return }
      setAgents(((data ?? []) as CourierAgent[]).map(a => ({ ...a, parcel_count: Number(a.parcel_count) || 0 })))
    })
  }, [range.isoFrom, range.isoTo, stationFilter, beginAgentsRequest])

  useEffect(() => {
    supabase.from('stations').select('id, name').eq('is_active', true).order('name').then(({ data }) => {
      if (data) setStations(data)
    })
  }, [])

  // Only the answer to the last request is shown (a slower, older period no longer replaces it)
  const beginRequest = useLatestRequest();
  const fetchData = useCallback(async () => {
    const isCurrent = beginRequest();
    setLoading(true)

    // Page by page: a month of every station holds more than the 1 000 rows of one answer, and the
    // totals were then cut without warning (as in Recettes par gare)
    type ParcelRow = {
      id: string; parcel_code: string | null; registered_by: string | null; origin_station_id: string | null
      total_amount: number | null; delivery_fee: number | null; sms_tracking_fee: number | null
      origin_station: { name: string | null; agency_code: string | null } | null
    }
    const parcels: ParcelRow[] = []
    for (let from = 0; ; from += PAGE) {
      let parcelsQ = supabase
        .from('parcels')
        .select('id, parcel_code, registered_by, origin_station_id, total_amount, delivery_fee, sms_tracking_fee, origin_station:stations!origin_station_id(id, name, agency_code)')
        .gte('created_at', range.isoFrom)
        .lte('created_at', range.isoTo)
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .range(from, from + PAGE - 1)
      if (stationFilter) parcelsQ = parcelsQ.eq('origin_station_id', stationFilter)
      // One agent: his couriers
      if (agentFilter) parcelsQ = parcelsQ.eq('registered_by', agentFilter)
      const { data: page, error } = await parcelsQ
      if (!isCurrent()) return
      if (error) { toast.error('Erreur de chargement des courriers'); setLoading(false); return }
      parcels.push(...((page ?? []) as unknown as ParcelRow[]))
      if (!page || page.length < PAGE) break
    }

    let expQ = supabase
      .from('parcel_service_expenses')
      .select('station_id, agent_id, expense_type, amount, station:stations!station_id(id, name)')
      .gte('expense_date', range.from)
      .lte('expense_date', range.to)
    if (stationFilter) expQ = expQ.eq('station_id', stationFilter)
    // One agent: the expenses he entered
    if (agentFilter) expQ = expQ.eq('agent_id', agentFilter)

    const [expRes, namesRes] = await Promise.all([
      expQ,
      supabase.rpc('courier_report_agents', { p_from: range.isoFrom, p_to: range.isoTo, p_station_id: stationFilter || null }),
    ])
    if (!isCurrent()) return;

    const names = new Map<string, string>()
    for (const a of (namesRes.data ?? []) as { user_id: string; full_name: string | null }[]) names.set(a.user_id, a.full_name || 'Agent sans nom')

    const map = new Map<string, StationDetail & { agentMap: Map<string, AgentDetail> }>()
    const ensure = (sid: string, sname: string) => {
      if (!map.has(sid)) map.set(sid, { stationId: sid, stationName: sname, ...emptyAmounts(), agents: [], agentMap: new Map() })
      return map.get(sid)!
    }
    const agentOf = (row: StationDetail & { agentMap: Map<string, AgentDetail> }, who: string | null) => {
      const key = who ?? 'inconnu'
      if (!row.agentMap.has(key)) row.agentMap.set(key, { key, label: who ? (names.get(who) ?? 'Agent') : 'Agent non renseigné', ...emptyAmounts() })
      return row.agentMap.get(key)!
    }
    // The courier code of each agent, read in the codes of his couriers (agency code + his digit)
    const agentCodes = new Map<string, Set<string>>()

    for (const p of parcels) {
      const st = p.origin_station
      const sid = p.origin_station_id || 'x'
      const row = ensure(sid, st?.name || 'Inconnue')
      const who = (p.registered_by as string | null) ?? null
      const ag = agentOf(row, who)
      row.operations++; ag.operations++
      const amount = parcelRevenue(p)
      row.revenue += amount; ag.revenue += amount
      const ac = String(st?.agency_code ?? '').trim()
      const code = String(p.parcel_code ?? '')
      if (who && ac && /^\d{7,12}$/.test(code) && code.startsWith(ac)) {
        const set = agentCodes.get(`${sid}|${who}`) ?? new Set<string>()
        set.add(postPrefixOfCode(code, ac)); agentCodes.set(`${sid}|${who}`, set)
      }
    }

    for (const e of expRes.data || []) {
      const st = (e as any).station
      const row = ensure(e.station_id || 'x', st?.name || 'Inconnue')
      const ag = agentOf(row, (e as any).agent_id ?? null)
      const amount = e.amount || 0
      if (e.expense_type === 'depense') { row.depenses += amount; ag.depenses += amount }
      else { row.ratios += amount; ag.ratios += amount }
    }

    const finish = (a: Amounts) => {
      a.smsFees = a.operations * SMS_UNIT_COST
      a.deductions = a.depenses + a.ratios
      a.soldeNet = a.revenue - a.deductions
    }
    for (const row of map.values()) {
      finish(row)
      for (const ag of row.agentMap.values()) {
        finish(ag)
        const codes = [...(agentCodes.get(`${row.stationId}|${ag.key}`) ?? [])].sort()
        if (codes.length) ag.label = `${codes.join(' / ')} — ${ag.label}`
      }
      row.agents = [...row.agentMap.values()].sort((a, b) => b.soldeNet - a.soldeNet)
    }

    setDetails(Array.from(map.values()).map(({ agentMap: _m, ...r }) => { void _m; return r }).sort((a, b) => b.revenue - a.revenue))
    if (isCurrent()) setLoading(false)
  }, [range, stationFilter, agentFilter, beginRequest])

  // Stations opened to show their agents
  const [open, setOpen] = useState<Set<string>>(new Set())
  const toggle = (id: string) => setOpen(prev => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next })

  useEffect(() => { fetchData() }, [fetchData])

  const totals = details.reduce((acc, r) => ({
    stations: acc.stations + 1,
    operations: acc.operations + r.operations,
    revenue: acc.revenue + r.revenue,
    smsFees: acc.smsFees + r.smsFees,
    depenses: acc.depenses + r.depenses,
    ratios: acc.ratios + r.ratios,
    deductions: acc.deductions + r.deductions,
    soldeNet: acc.soldeNet + r.soldeNet,
  }), { stations: 0, operations: 0, revenue: 0, smsFees: 0, depenses: 0, ratios: 0, deductions: 0, soldeNet: 0 })

  const fmt = (n: number) => n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ')

  const periodLabel = PERIOD_OPTIONS.find(o => o.value === period)?.label ?? ''
  const rangeLabel = `du ${frDate(range.start)} au ${frDate(range.end)}`
  const agentLabel = selectedAgent?.full_name || (agentFilter ? 'Agent choisi' : 'Tous les agents courrier')
  const fileDate = format(new Date(), 'dd-MM-yyyy')

  const exportPdf = () => {
    const doc = new jsPDF('landscape')
    doc.setFontSize(14)
    doc.text('Rapport Global Consolidé - Service Courrier', 14, 16)
    doc.setFontSize(9)
    doc.text(`Période : ${periodLabel} — ${rangeLabel}`, 14, 23)
    doc.text(`Gare : ${selectedStation?.name ?? 'Toutes les gares'} | Agent : ${agentLabel}`, 14, 28)
    doc.text(`Édité le ${format(new Date(), "dd/MM/yyyy 'à' HH:mm")}`, 14, 33)

    let y = 42
    doc.setFont('helvetica', 'bold')
    doc.text(`Gares : ${totals.stations} | Opérations : ${totals.operations} | Recettes : ${fmt(totals.revenue)} FCFA`, 14, y)
    doc.text(`SMS : ${fmt(totals.smsFees)} | Dépenses : ${fmt(totals.depenses)} | Ratios : ${fmt(totals.ratios)} | Solde : ${fmt(totals.soldeNet)} FCFA`, 14, y + 6)
    y += 16

    const cols = [14, 22, 68, 88, 113, 138, 158, 183, 208, 243]
    doc.setFontSize(8)
    doc.text('N°', cols[0], y)
    doc.text('Gare', cols[1], y)
    doc.text('Ops', cols[2], y)
    doc.text('Recettes', cols[3], y)
    doc.text('SMS', cols[4], y)
    doc.text('Dépenses', cols[5], y)
    doc.text('Ratios', cols[6], y)
    doc.text('Déductions', cols[7], y)
    doc.text('Solde net', cols[8], y)
    y += 6
    doc.setFont('helvetica', 'normal')

    details.forEach((r, i) => {
      if (y > 190) { doc.addPage(); y = 20 }
      doc.text(String(i + 1), cols[0], y)
      doc.text(r.stationName.substring(0, 22), cols[1], y)
      doc.text(String(r.operations), cols[2], y)
      doc.text(fmt(r.revenue), cols[3], y)
      doc.text(fmt(r.smsFees), cols[4], y)
      doc.text(fmt(r.depenses), cols[5], y)
      doc.text(fmt(r.ratios), cols[6], y)
      doc.text(fmt(r.deductions), cols[7], y)
      doc.text(fmt(r.soldeNet), cols[8], y)
      y += 5.5
      // The station's agents, under it
      doc.setFontSize(7)
      for (const a of r.agents) {
        if (y > 190) { doc.addPage(); y = 20 }
        doc.text(`· ${a.label}`.substring(0, 30), cols[1] + 3, y)
        doc.text(String(a.operations), cols[2], y)
        doc.text(fmt(a.revenue), cols[3], y)
        doc.text(fmt(a.smsFees), cols[4], y)
        doc.text(fmt(a.depenses), cols[5], y)
        doc.text(fmt(a.ratios), cols[6], y)
        doc.text(fmt(a.deductions), cols[7], y)
        doc.text(fmt(a.soldeNet), cols[8], y)
        y += 4.5
      }
      doc.setFontSize(8)
    })

    doc.save(`rapport_consolide_courrier_${fileDate}.pdf`)
    toast.success('PDF exporté')
  }

  const exportExcel = async () => {
    const XLSX = await import('xlsx')
    const data = details.map((r, i) => ({
      'N°': i + 1,
      'Gare': r.stationName,
      'Operations': r.operations,
      'Recettes (FCFA)': r.revenue,
      'Frais SMS (FCFA)': r.smsFees,
      'Depenses (FCFA)': r.depenses,
      'Ratios (FCFA)': r.ratios,
      'Deductions (FCFA)': r.deductions,
      'Solde Net (FCFA)': r.soldeNet,
    }))
    data.push({
      'N°': '' as any, 'Gare': 'TOTAL',
      'Operations': totals.operations,
      'Recettes (FCFA)': totals.revenue,
      'Frais SMS (FCFA)': totals.smsFees,
      'Depenses (FCFA)': totals.depenses,
      'Ratios (FCFA)': totals.ratios,
      'Deductions (FCFA)': totals.deductions,
      'Solde Net (FCFA)': totals.soldeNet,
    })
    const ws = XLSX.utils.json_to_sheet(data)
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, 'Consolide')
    // Each station split by agent (their sum is the station's line)
    const perAgent = details.flatMap(r => r.agents.map(a => ({
      'Gare': r.stationName,
      'Code — agent': a.label,
      'Operations': a.operations,
      'Recettes (FCFA)': a.revenue,
      'Frais SMS (FCFA)': a.smsFees,
      'Depenses (FCFA)': a.depenses,
      'Ratios (FCFA)': a.ratios,
      'Deductions (FCFA)': a.deductions,
      'Solde Net (FCFA)': a.soldeNet,
    })))
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(perAgent), 'Par agent')
    XLSX.writeFile(wb, `rapport_consolide_courrier_${fileDate}.xlsx`)
    toast.success('Excel exporté')
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="p-2 bg-indigo-100 rounded-lg"><BarChart3 className="w-6 h-6 text-indigo-600" /></div>
          <div>
            <h1 className="text-2xl font-bold text-gray-900">Rapport Global Consolidé</h1>
            <p className="text-sm text-gray-500">Synthèse de toutes les gares — Service courrier</p>
          </div>
        </div>
        <div className="flex gap-2">
          <button onClick={exportPdf} className="flex items-center gap-1 px-3 py-2 text-sm bg-red-50 text-red-700 rounded-lg hover:bg-red-100 transition"><FileText className="w-4 h-4" />PDF</button>
          <button onClick={exportExcel} className="flex items-center gap-1 px-3 py-2 text-sm bg-green-50 text-green-700 rounded-lg hover:bg-green-100 transition"><FileSpreadsheet className="w-4 h-4" />Excel</button>
        </div>
      </div>

      {/* Filters */}
      <div className="rounded-xl p-4 flex flex-wrap items-center gap-4" style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--border)' }}>
        <div className="flex items-center gap-2">
          <Filter className="w-5 h-5" style={{ color: 'var(--text-muted)' }} />
          <span className="text-sm font-bold" style={{ color: 'var(--text-secondary)' }}>Filtres :</span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {PERIOD_OPTIONS.map(opt => (
            <button
              key={opt.value}
              onClick={() => setPeriod(opt.value)}
              className="px-3 py-1.5 rounded-lg text-sm font-bold transition-colors"
              style={{
                backgroundColor: period === opt.value ? 'var(--primary)' : 'var(--surface-2, #f5f5f5)',
                color: period === opt.value ? 'white' : 'var(--text-secondary)',
              }}
            >
              {opt.label}
            </button>
          ))}
        </div>

        {period === 'custom' && (
          <div className="flex items-center gap-2">
            <input type="date" value={customFrom} onChange={e => setCustomFrom(e.target.value)}
              className="px-3 py-1.5 rounded-lg border-2 text-sm outline-none"
              style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' }} />
            <span style={{ color: 'var(--text-muted)' }}>→</span>
            <input type="date" value={customTo} onChange={e => setCustomTo(e.target.value)}
              className="px-3 py-1.5 rounded-lg border-2 text-sm outline-none"
              style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' }} />
          </div>
        )}

        <select
          value={stationFilter}
          onChange={e => { setStationFilter(e.target.value); setAgentFilter(''); setAgentInfo(null) }}
          className="px-3 py-1.5 rounded-lg border-2 text-sm outline-none"
          style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' }}
        >
          <option value="">Toutes les gares</option>
          {stations.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>

        <select
          value={agentFilter}
          onChange={e => {
            const id = e.target.value
            setAgentFilter(id)
            setAgentInfo(agents.find(a => a.user_id === id) ?? null)
          }}
          className="px-3 py-1.5 rounded-lg border-2 text-sm outline-none max-w-xs"
          style={{ borderColor: agentFilter ? 'var(--primary)' : 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' }}
        >
          <option value="">Tous les agents courrier</option>
          {agents.map(a => (
            <option key={a.user_id} value={a.user_id}>
              {a.full_name || 'Agent sans nom'}{a.station_name ? ` · ${a.station_name}` : ''}{a.role ? ` · ${ROLE_LABELS[a.role] ?? a.role}` : ''} ({a.parcel_count})
            </option>
          ))}
          {agentFilter && !agents.some(a => a.user_id === agentFilter) && (
            <option value={agentFilter}>{selectedAgent?.full_name || 'Agent choisi'} (0)</option>
          )}
        </select>

        <p className="w-full text-xs" style={{ color: 'var(--text-muted)' }}>
          Période affichée : <span className="font-bold" style={{ color: 'var(--primary)' }}>{rangeLabel}</span>
        </p>
      </div>

      {loading ? (
        <div className="flex justify-center py-16"><Loader2 className="w-8 h-8 animate-spin text-indigo-500" /></div>
      ) : (
        <>
          {/* KPI cards */}
          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-3">
            <KpiMini icon={<Building2 className="w-4 h-4 text-gray-600" />} label="Gares" value={String(totals.stations)} />
            <KpiMini icon={<Hash className="w-4 h-4 text-blue-600" />} label="Opérations" value={fmt(totals.operations)} />
            <KpiMini icon={<Banknote className="w-4 h-4 text-green-600" />} label="Recettes" value={`${fmt(totals.revenue)}`} />
            <KpiMini icon={<MessageSquare className="w-4 h-4 text-sky-600" />} label="Frais SMS" value={`${fmt(totals.smsFees)}`} />
            <KpiMini icon={<Wallet className="w-4 h-4 text-red-600" />} label="Dépenses" value={`${fmt(totals.depenses)}`} />
            <KpiMini icon={<TrendingDown className="w-4 h-4 text-orange-600" />} label="Ratios" value={`${fmt(totals.ratios)}`} />
            <KpiMini icon={<Calculator className="w-4 h-4 text-red-700" />} label="Déductions" value={`${fmt(totals.deductions)}`} />
            <KpiMini icon={<Banknote className="w-4 h-4 text-emerald-600" />} label="Solde" value={`${fmt(totals.soldeNet)}`} highlight={totals.soldeNet >= 0} />
          </div>

          {/* Detail table */}
          <div className="bg-white rounded-xl border shadow-sm overflow-hidden">
            <div className="px-5 py-3 border-b bg-gray-50">
              <h2 className="font-semibold text-gray-800">Détail par gare</h2>
              <p className="text-xs text-gray-500">Cliquez sur une gare pour voir chaque agent courrier : la somme des agents donne la ligne de la gare.</p>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="bg-gray-50 border-b">
                    <th className="px-3 py-3 text-left font-semibold text-gray-600 w-10">N°</th>
                    <th className="px-3 py-3 text-left font-semibold text-gray-600">Gare</th>
                    <th className="px-3 py-3 text-right font-semibold text-gray-600">Ops</th>
                    <th className="px-3 py-3 text-right font-semibold text-gray-600">Recettes</th>
                    <th className="px-3 py-3 text-right font-semibold text-gray-600">SMS</th>
                    <th className="px-3 py-3 text-right font-semibold text-gray-600">Dépenses</th>
                    <th className="px-3 py-3 text-right font-semibold text-gray-600">Ratios</th>
                    <th className="px-3 py-3 text-right font-semibold text-gray-600">Déductions</th>
                    <th className="px-3 py-3 text-right font-semibold text-gray-600">Solde net</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {details.map((r, i) => {
                    const isOpen = open.has(r.stationId)
                    return [
                      <tr key={r.stationId} onClick={() => toggle(r.stationId)} className="hover:bg-gray-50 transition-colors cursor-pointer" title="Voir le détail par agent">
                        <td className="px-3 py-2.5 text-gray-500">{i + 1}</td>
                        <td className="px-3 py-2.5 font-medium text-gray-900">
                          <span className="inline-flex items-center gap-1">
                            {isOpen ? <ChevronDown className="w-4 h-4 text-green-600" /> : <ChevronRight className="w-4 h-4 text-gray-400" />}
                            {r.stationName}
                            <span className="text-xs font-normal text-gray-400">({r.agents.filter(a => a.key !== 'inconnu').length} agent{r.agents.filter(a => a.key !== 'inconnu').length > 1 ? 's' : ''})</span>
                          </span>
                        </td>
                        <td className="px-3 py-2.5 text-right">{r.operations}</td>
                        <td className="px-3 py-2.5 text-right text-green-700 font-medium">{fmt(r.revenue)}</td>
                        <td className="px-3 py-2.5 text-right text-sky-600">{fmt(r.smsFees)}</td>
                        <td className="px-3 py-2.5 text-right text-red-600">{fmt(r.depenses)}</td>
                        <td className="px-3 py-2.5 text-right text-orange-600">{fmt(r.ratios)}</td>
                        <td className="px-3 py-2.5 text-right text-red-700 font-medium">{fmt(r.deductions)}</td>
                        <td className={`px-3 py-2.5 text-right font-semibold ${r.soldeNet >= 0 ? 'text-green-700' : 'text-red-700'}`}>{fmt(r.soldeNet)}</td>
                      </tr>,
                      isOpen && r.agents.map(a => (
                        <tr key={`${r.stationId}-${a.key}`} className="bg-green-50/50 text-[13px]">
                          <td />
                          <td className="px-3 py-2 pl-9 font-semibold text-gray-800 whitespace-nowrap">{a.label}</td>
                          <td className="px-3 py-2 text-right">{a.operations}</td>
                          <td className="px-3 py-2 text-right text-green-700">{fmt(a.revenue)}</td>
                          <td className="px-3 py-2 text-right text-sky-600">{fmt(a.smsFees)}</td>
                          <td className="px-3 py-2 text-right text-red-600">{fmt(a.depenses)}</td>
                          <td className="px-3 py-2 text-right text-orange-600">{fmt(a.ratios)}</td>
                          <td className="px-3 py-2 text-right text-red-700">{fmt(a.deductions)}</td>
                          <td className={`px-3 py-2 text-right font-semibold ${a.soldeNet >= 0 ? 'text-green-700' : 'text-red-700'}`}>{fmt(a.soldeNet)}</td>
                        </tr>
                      )),
                    ]
                  })}
                  {details.length === 0 && (
                    <tr><td colSpan={9} className="px-4 py-8 text-center text-gray-400">Aucune donnée pour cette période</td></tr>
                  )}
                </tbody>
                {details.length > 0 && (
                  <tfoot>
                    <tr className="bg-indigo-50 border-t-2 border-indigo-200">
                      <td className="px-3 py-3" />
                      <td className="px-3 py-3 font-bold text-indigo-800">TOTAL GÉNÉRAL</td>
                      <td className="px-3 py-3 text-right font-bold text-indigo-800">{fmt(totals.operations)}</td>
                      <td className="px-3 py-3 text-right font-bold text-green-700">{fmt(totals.revenue)}</td>
                      <td className="px-3 py-3 text-right font-bold text-sky-700">{fmt(totals.smsFees)}</td>
                      <td className="px-3 py-3 text-right font-bold text-red-700">{fmt(totals.depenses)}</td>
                      <td className="px-3 py-3 text-right font-bold text-orange-700">{fmt(totals.ratios)}</td>
                      <td className="px-3 py-3 text-right font-bold text-red-800">{fmt(totals.deductions)}</td>
                      <td className={`px-3 py-3 text-right font-bold ${totals.soldeNet >= 0 ? 'text-green-800' : 'text-red-800'}`}>{fmt(totals.soldeNet)}</td>
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  )
}

function KpiMini({ icon, label, value, highlight }: { icon: React.ReactNode; label: string; value: string; highlight?: boolean }) {
  return (
    <div className={`bg-white rounded-lg border p-3 shadow-sm ${highlight === false ? 'border-red-200' : ''}`}>
      <div className="flex items-center gap-1.5 mb-1">{icon}<span className="text-[10px] text-gray-500 uppercase tracking-wide">{label}</span></div>
      <p className="text-sm font-bold text-gray-900 truncate">{value}</p>
    </div>
  )
}
