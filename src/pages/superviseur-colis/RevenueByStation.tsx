import { useState, useEffect, useCallback } from 'react'
import { Banknote, Loader2, Download, FileSpreadsheet, FileText, ChevronRight, ChevronDown } from 'lucide-react'
import { format } from 'date-fns'
import { fr } from 'date-fns/locale'
import { supabase } from '@/services/supabase'
import jsPDF from 'jspdf'
import toast from 'react-hot-toast'
import { useLatestRequest } from '@/hooks/useLatestRequest';
import { parcelRevenue } from '@/utils/parcelRevenue'
import { postPrefixOfCode } from '@/services/courrier/parcelCodeGenerator'

function fmtNum(n: number): string {
  return n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ')
}

type PeriodType = 'daily' | 'monthly' | 'quarterly' | 'yearly' | 'custom'

const PERIOD_OPTIONS: { value: PeriodType; label: string }[] = [
  { value: 'daily', label: 'Journalier' },
  { value: 'monthly', label: 'Mensuel' },
  { value: 'quarterly', label: 'Trimestriel' },
  { value: 'yearly', label: 'Annuel' },
  { value: 'custom', label: 'Periode personnalisee' },
]

/** What one courier agent of a station did over the period (11/12/2026): the account that registered the parcels */
interface PostRow {
  key: string
  label: string
  post: number | null
  n: number
  amount: number
  sms: number
  enregistre: number
  paquet: number
  expedie: number
  arrive: number
  first: string | null
  last: string | null
}

interface StationRow {
  stationId: string
  stationName: string
  operationCount: number
  totalRevenue: number
  /** By agent (who registered the parcels) */
  posts: PostRow[]
}

const PAGE = 1000

function getDateRange(period: PeriodType, refDate: string, customFrom: string, customTo: string) {
  const d = new Date(refDate)
  if (period === 'custom') {
    return { from: new Date(customFrom).toISOString(), to: new Date(customTo + 'T23:59:59').toISOString() }
  }
  switch (period) {
    case 'daily': {
      const start = new Date(d.getFullYear(), d.getMonth(), d.getDate())
      const end = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999)
      return { from: start.toISOString(), to: end.toISOString() }
    }
    case 'monthly': {
      const start = new Date(d.getFullYear(), d.getMonth(), 1)
      const end = new Date(d.getFullYear(), d.getMonth() + 1, 0, 23, 59, 59, 999)
      return { from: start.toISOString(), to: end.toISOString() }
    }
    case 'quarterly': {
      const q = Math.floor(d.getMonth() / 3)
      const start = new Date(d.getFullYear(), q * 3, 1)
      const end = new Date(d.getFullYear(), q * 3 + 3, 0, 23, 59, 59, 999)
      return { from: start.toISOString(), to: end.toISOString() }
    }
    case 'yearly': {
      const start = new Date(d.getFullYear(), 0, 1)
      const end = new Date(d.getFullYear(), 11, 31, 23, 59, 59, 999)
      return { from: start.toISOString(), to: end.toISOString() }
    }
  }
}

export default function RevenueByStation() {
  const [period, setPeriod] = useState<PeriodType>('daily')
  const [refDate, setRefDate] = useState(format(new Date(), 'yyyy-MM-dd'))
  const [customFrom, setCustomFrom] = useState(format(new Date(), 'yyyy-MM-dd'))
  const [customTo, setCustomTo] = useState(format(new Date(), 'yyyy-MM-dd'))
  const [loading, setLoading] = useState(true)
  const [rows, setRows] = useState<StationRow[]>([])
  const [stationFilter, setStationFilter] = useState('')
  const [open, setOpen] = useState<Set<string>>(new Set())
  const toggle = (id: string) => setOpen(prev => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n })
  const [stations, setStations] = useState<{ id: string; name: string }[]>([])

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
    const range = getDateRange(period, refDate, customFrom, customTo)
    if (!range) { setLoading(false); return }

    // Page by page: a month of every station holds more than the 1 000 rows of one answer, and the
    // totals were then cut without warning
    const data: any[] = []
    for (let from = 0; ; from += PAGE) {
      let query = supabase
        .from('parcels')
        .select('id, parcel_code, status, registered_at, registered_by, created_at, origin_station_id, total_amount, delivery_fee, sms_tracking_fee, origin_station:stations!origin_station_id(id, name, agency_code)')
        .gte('created_at', range.from)
        .lte('created_at', range.to)
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .range(from, from + PAGE - 1)
      if (stationFilter) query = query.eq('origin_station_id', stationFilter)
      const { data: page, error } = await query
      if (!isCurrent()) return;
      if (error) { toast.error('Erreur chargement'); setLoading(false); return }
      data.push(...(page ?? []))
      if (!page || page.length < PAGE) break
    }

    // Names of the agents who registered parcels in the period (the same list as the consolidated report)
    const names = new Map<string, string>()
    const { data: agents } = await supabase.rpc('courier_report_agents', { p_from: range.from, p_to: range.to, p_station_id: stationFilter || null })
    if (!isCurrent()) return;
    for (const a of (agents ?? []) as { user_id: string; full_name: string | null }[]) names.set(a.user_id, a.full_name || 'Agent sans nom')

    // The courier code of each agent, read in the codes of his parcels (agency code + his digit)
    const agentCodes = new Map<string, Set<string>>()
    const map = new Map<string, StationRow & { postMap: Map<string, PostRow> }>()
    for (const p of data) {
      const st = (p as any).origin_station
      const sid = p.origin_station_id || 'unknown'
      const sname = st?.name || 'Inconnue'
      if (!map.has(sid)) map.set(sid, { stationId: sid, stationName: sname, operationCount: 0, totalRevenue: 0, posts: [], postMap: new Map() })
      const row = map.get(sid)!
      row.operationCount++
      row.totalRevenue += parcelRevenue(p)
      const who = (p.registered_by as string | null) ?? null
      const key = who ?? 'inconnu'
      const ac = (st?.agency_code ?? '').trim()
      if (who && ac && /^\d{7,12}$/.test(p.parcel_code ?? '') && p.parcel_code.startsWith(ac)) {
        const set = agentCodes.get(`${sid}|${who}`) ?? new Set<string>()
        set.add(postPrefixOfCode(p.parcel_code, ac)); agentCodes.set(`${sid}|${who}`, set)
      }
      const pr = row.postMap.get(key) ?? { key, label: who ? (names.get(who) ?? 'Agent') : 'Agent non renseigné', post: null, n: 0, amount: 0, sms: 0, enregistre: 0, paquet: 0, expedie: 0, arrive: 0, first: null, last: null }
      pr.n++; pr.amount += parcelRevenue(p); pr.sms += Number(p.sms_tracking_fee ?? 0)
      if (p.status === 'enregistre') pr.enregistre++
      else if (p.status === 'mis_en_paquet') pr.paquet++
      else if (p.status === 'expedie') pr.expedie++
      else if (p.status === 'arrive' || p.status === 'livre') pr.arrive++
      const t = p.registered_at ?? p.created_at ?? null
      if (t && (!pr.first || t < pr.first)) pr.first = t
      if (t && (!pr.last || t > pr.last)) pr.last = t
      row.postMap.set(key, pr)
    }
    for (const r of map.values()) {
      for (const pr of r.postMap.values()) {
        const codes = [...(agentCodes.get(`${r.stationId}|${pr.key}`) ?? [])].sort()
        if (codes.length) pr.label = `${codes.join(' / ')} — ${pr.label}`
      }
      r.posts = [...r.postMap.values()].sort((a, b) => b.amount - a.amount)
    }
    setRows(Array.from(map.values()).sort((a, b) => b.totalRevenue - a.totalRevenue))
    if (isCurrent()) setLoading(false)
  }, [period, refDate, customFrom, customTo, stationFilter, beginRequest])

  useEffect(() => { fetchData() }, [fetchData])

  const totalOps = rows.reduce((s, r) => s + r.operationCount, 0)
  const totalRevenue = rows.reduce((s, r) => s + r.totalRevenue, 0)

  const exportPdf = () => {
    const doc = new jsPDF()
    doc.setFontSize(16)
    doc.text('Rapport des Recettes par Gare', 14, 18)
    doc.setFontSize(10)
    doc.text(`Periode: ${period} | Date ref: ${refDate}`, 14, 26)

    let y = 36
    const cols = [14, 24, 80, 130, 170]
    doc.setFontSize(9)
    doc.setFont('helvetica', 'bold')
    doc.text('N', cols[0], y)
    doc.text('Gare', cols[1], y)
    doc.text('Operations', cols[2], y)
    doc.text('Recettes (FCFA)', cols[3], y)
    y += 8
    doc.setFont('helvetica', 'normal')

    rows.forEach((r, i) => {
      if (y > 275) { doc.addPage(); y = 20 }
      doc.text(String(i + 1), cols[0], y)
      doc.text(r.stationName.substring(0, 30), cols[1], y)
      doc.text(String(r.operationCount), cols[2], y)
      doc.text(fmtNum(r.totalRevenue), cols[3], y)
      y += 7
    })

    y += 4
    doc.setFont('helvetica', 'bold')
    doc.text('TOTAL', cols[1], y)
    doc.text(String(totalOps), cols[2], y)
    doc.text(fmtNum(totalRevenue), cols[3], y)

    doc.save(`recettes_par_gare_${refDate}.pdf`)
    toast.success('PDF exporte')
  }

  const exportExcel = async () => {
    const XLSX = await import('xlsx')
    const data = rows.map((r, i) => ({
      'N°': i + 1,
      'Gare': r.stationName,
      'Operations': r.operationCount,
      'Recettes (FCFA)': r.totalRevenue,
    }))
    data.push({ 'N°': '' as any, 'Gare': 'TOTAL', 'Operations': totalOps, 'Recettes (FCFA)': totalRevenue })
    const ws = XLSX.utils.json_to_sheet(data)
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, 'Recettes')
    // Second sheet: each agent of each station (who did what)
    const perPost = rows.flatMap(r => r.posts.map(pr => ({
      'Gare': r.stationName, 'Code — agent': pr.label, 'Courriers': pr.n, 'Recettes (FCFA)': pr.amount, 'Frais SMS (FCFA)': pr.sms,
      'Enregistrés': pr.enregistre, 'En paquet': pr.paquet, 'Expédiés': pr.expedie, 'Arrivés / retirés': pr.arrive,
      'Premier': pr.first ? format(new Date(pr.first), 'dd/MM/yyyy HH:mm') : '', 'Dernier': pr.last ? format(new Date(pr.last), 'dd/MM/yyyy HH:mm') : '',
    })))
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(perPost), 'Par agent')
    XLSX.writeFile(wb, `recettes_par_gare_${refDate}.xlsx`)
    toast.success('Excel exporte')
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="p-2 bg-green-100 rounded-lg"><Banknote className="w-6 h-6 text-green-600" /></div>
          <div>
            <h1 className="text-2xl font-bold text-gray-900">Recettes par Gare</h1>
            <p className="text-sm text-gray-500">Rapport consolide des recettes courrier — cliquez sur une gare pour le détail par agent</p>
          </div>
        </div>
        <div className="flex gap-2">
          <button onClick={exportPdf} className="flex items-center gap-1 px-3 py-2 text-sm bg-red-50 text-red-700 rounded-lg hover:bg-red-100 transition"><FileText className="w-4 h-4" />PDF</button>
          <button onClick={exportExcel} className="flex items-center gap-1 px-3 py-2 text-sm bg-green-50 text-green-700 rounded-lg hover:bg-green-100 transition"><FileSpreadsheet className="w-4 h-4" />Excel</button>
        </div>
      </div>

      {/* Filters */}
      <div className="bg-white rounded-xl border p-4 shadow-sm">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <div>
            <label className="block text-xs text-gray-500 mb-1">Periode</label>
            <select value={period} onChange={e => setPeriod(e.target.value as PeriodType)} className="w-full px-3 py-2 border rounded-lg text-sm focus:ring-2 focus:ring-green-500">
              {PERIOD_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </div>
          {period !== 'custom' && (
            <div>
              <label className="block text-xs text-gray-500 mb-1">Date de reference</label>
              <input type="date" value={refDate} onChange={e => setRefDate(e.target.value)} className="w-full px-3 py-2 border rounded-lg text-sm focus:ring-2 focus:ring-green-500" />
            </div>
          )}
          {period === 'custom' && (
            <>
              <div>
                <label className="block text-xs text-gray-500 mb-1">Du</label>
                <input type="date" value={customFrom} onChange={e => setCustomFrom(e.target.value)} className="w-full px-3 py-2 border rounded-lg text-sm focus:ring-2 focus:ring-green-500" />
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-1">Au</label>
                <input type="date" value={customTo} onChange={e => setCustomTo(e.target.value)} className="w-full px-3 py-2 border rounded-lg text-sm focus:ring-2 focus:ring-green-500" />
              </div>
            </>
          )}
          <div>
            <label className="block text-xs text-gray-500 mb-1">Gare</label>
            <select value={stationFilter} onChange={e => setStationFilter(e.target.value)} className="w-full px-3 py-2 border rounded-lg text-sm focus:ring-2 focus:ring-green-500">
              <option value="">Toutes les gares</option>
              {stations.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </div>
        </div>
      </div>

      {loading ? (
        <div className="flex justify-center py-16"><Loader2 className="w-8 h-8 animate-spin text-green-500" /></div>
      ) : (
        <div className="bg-white rounded-xl border shadow-sm overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-gray-50 border-b">
                  <th className="px-4 py-3 text-left font-semibold text-gray-600 w-12">N°</th>
                  <th className="px-4 py-3 text-left font-semibold text-gray-600">Nom de la gare</th>
                  <th className="px-4 py-3 text-right font-semibold text-gray-600">Agents</th>
                  <th className="px-4 py-3 text-right font-semibold text-gray-600">Nombre d'operations</th>
                  <th className="px-4 py-3 text-right font-semibold text-gray-600">Montant total recettes</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {rows.map((r, i) => {
                  const nPosts = r.posts.filter(p => p.key !== 'inconnu').length
                  const isOpen = open.has(r.stationId)
                  return [
                    <tr key={r.stationId} onClick={() => toggle(r.stationId)} className="hover:bg-gray-50 transition-colors cursor-pointer" title="Voir le détail par agent">
                      <td className="px-4 py-3 text-gray-500 font-medium">{i + 1}</td>
                      <td className="px-4 py-3 font-medium text-gray-900">
                        <span className="inline-flex items-center gap-1">
                          {isOpen ? <ChevronDown className="w-4 h-4 text-green-600" /> : <ChevronRight className="w-4 h-4 text-gray-400" />}
                          {r.stationName}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-right text-gray-700">{nPosts > 0 ? nPosts : '—'}</td>
                      <td className="px-4 py-3 text-right text-gray-700">{r.operationCount}</td>
                      <td className="px-4 py-3 text-right font-semibold text-gray-900">{r.totalRevenue.toLocaleString('fr-FR')} FCFA</td>
                    </tr>,
                    isOpen && (
                      <tr key={`${r.stationId}-posts`} className="bg-green-50/40">
                        <td />
                        <td colSpan={4} className="px-4 pb-4 pt-1">
                          <table className="w-full text-xs sm:text-sm bg-white rounded-lg border">
                            <thead>
                              <tr className="text-gray-500 border-b">
                                <th className="px-3 py-2 text-left">Code — agent</th>
                                <th className="px-3 py-2 text-right">Courriers</th>
                                <th className="px-3 py-2 text-right">Recettes</th>
                                <th className="px-3 py-2 text-right">Frais SMS</th>
                                <th className="px-3 py-2 text-right">Enregistrés</th>
                                <th className="px-3 py-2 text-right">En paquet</th>
                                <th className="px-3 py-2 text-right">Expédiés</th>
                                <th className="px-3 py-2 text-right">Arrivés / retirés</th>
                                <th className="px-3 py-2 text-left">Premier — dernier</th>
                              </tr>
                            </thead>
                            <tbody>
                              {r.posts.map(pr => (
                                <tr key={pr.key} className="border-b last:border-0">
                                  <td className="px-3 py-2 font-semibold text-gray-900 whitespace-nowrap">{pr.label}</td>
                                  <td className="px-3 py-2 text-right">{pr.n}</td>
                                  <td className="px-3 py-2 text-right whitespace-nowrap font-semibold">{pr.amount.toLocaleString('fr-FR')} FCFA</td>
                                  <td className="px-3 py-2 text-right whitespace-nowrap">{pr.sms.toLocaleString('fr-FR')} FCFA</td>
                                  <td className="px-3 py-2 text-right">{pr.enregistre}</td>
                                  <td className="px-3 py-2 text-right">{pr.paquet}</td>
                                  <td className="px-3 py-2 text-right">{pr.expedie}</td>
                                  <td className="px-3 py-2 text-right">{pr.arrive}</td>
                                  <td className="px-3 py-2 whitespace-nowrap text-gray-500">
                                    {pr.first ? format(new Date(pr.first), 'dd/MM HH:mm', { locale: fr }) : '—'} — {pr.last ? format(new Date(pr.last), 'dd/MM HH:mm', { locale: fr }) : '—'}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </td>
                      </tr>
                    ),
                  ]
                })}
                {rows.length === 0 && (
                  <tr><td colSpan={5} className="px-4 py-8 text-center text-gray-400">Aucune donnée pour cette période</td></tr>
                )}
              </tbody>
              {rows.length > 0 && (
                <tfoot>
                  <tr className="bg-green-50 border-t-2 border-green-200">
                    <td className="px-4 py-3" />
                    <td className="px-4 py-3 font-bold text-green-800">TOTAL GENERAL</td>
                    <td className="px-4 py-3" />
                    <td className="px-4 py-3 text-right font-bold text-green-800">{totalOps}</td>
                    <td className="px-4 py-3 text-right font-bold text-green-800">{totalRevenue.toLocaleString('fr-FR')} FCFA</td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </div>
      )}
    </div>
  )
}
