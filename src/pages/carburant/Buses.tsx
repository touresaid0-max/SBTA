import { useEffect, useMemo, useState } from 'react'
import { Search, Bus, Building2, Layers, Download, CheckCircle } from 'lucide-react'
import * as XLSX from 'xlsx'
import toast from 'react-hot-toast'
import { supabase } from '../../services/supabase'

/**
 * « Bus » du responsable carburant (23/12/2026) : tous les cars de la flotte et leur appartenance
 * (société, et groupe de la société), en lecture seule. Même présentation que « Bus » de
 * l'assurance. Les cars archivés ne sont pas montrés.
 */
interface BusRow {
  id: string
  registration_number: string
  brand: string | null
  model: string | null
  status: string | null
  is_active: boolean | null
  company_id: string | null
}
interface Company { id: string; name: string; parent_id: string | null }
interface Row { bus: BusRow; company: string; group: string }

const STATUS_LABELS: Record<string, string> = {
  disponible: 'Disponible', en_service: 'En service', panne_route: 'En panne',
  reception_garage: 'Au garage', diagnostic: 'Au garage', attente_ot: 'Au garage',
  maintenance: 'Au garage', controle_qualite: 'Au garage', hors_service: 'Hors service',
}
type SortKey = 'societe' | 'immat' | 'groupe'
const SORT_LABELS: Record<SortKey, string> = { societe: 'Société', immat: 'Immatriculation', groupe: 'Groupe' }
const inputCls = 'px-3 py-2 rounded-xl border border-[#D1DDD5] text-sm bg-white focus:outline-none focus:ring-2 focus:ring-[#0B7439]/30'
const PAGE_ROWS = 1000
const statusOf = (b: BusRow) => (b.is_active === false ? 'Inactif' : STATUS_LABELS[b.status ?? ''] ?? b.status ?? '—')

export default function CarburantBuses() {
  const [rows, setRows] = useState<Row[]>([])
  const [companies, setCompanies] = useState<Company[]>([])
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [companyId, setCompanyId] = useState('all')
  const [sortKey, setSortKey] = useState<SortKey>('societe')

  useEffect(() => {
    (async () => {
      try {
        // Every page of buses (the server answers 1 000 rows at most per request)
        const buses: BusRow[] = []
        for (let from = 0; ; from += PAGE_ROWS) {
          const { data, error } = await supabase
            .from('buses')
            .select('id, registration_number, brand, model, status, is_active, company_id')
            .is('archived_at', null)
            .order('registration_number')
            .order('id')
            .range(from, from + PAGE_ROWS - 1)
          if (error) throw error
          buses.push(...((data ?? []) as BusRow[]))
          if ((data ?? []).length < PAGE_ROWS) break
        }
        const { data: cs, error: csErr } = await supabase.from('companies').select('id, name, parent_id').order('name')
        if (csErr) throw csErr
        const list = (cs ?? []) as Company[]
        const byId = new Map(list.map(c => [c.id, c]))
        setCompanies(list.filter(c => buses.some(b => b.company_id === c.id)))
        setRows(buses.map(b => {
          const c = b.company_id ? byId.get(b.company_id) : undefined
          return { bus: b, company: c?.name ?? '—', group: (c?.parent_id && byId.get(c.parent_id)?.name) || '—' }
        }))
      } catch (err) {
        console.error(err)
        toast.error('Erreur lors du chargement')
      } finally {
        setLoading(false)
      }
    })()
  }, [])

  const counts = useMemo(() => ({
    total: rows.length,
    companies: new Set(rows.map(r => r.bus.company_id ?? '')).size,
    groups: new Set(rows.filter(r => r.group !== '—').map(r => r.group)).size,
    available: rows.filter(r => r.bus.is_active !== false && (r.bus.status === 'disponible' || r.bus.status === 'en_service')).length,
  }), [rows])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return rows.filter(r => {
      if (companyId !== 'all' && r.bus.company_id !== companyId) return false
      if (q && !`${r.bus.registration_number} ${r.bus.brand ?? ''} ${r.bus.model ?? ''} ${r.company} ${r.group}`.toLowerCase().includes(q)) return false
      return true
    }).sort((a, b) => {
      const byPlate = (a.bus.registration_number ?? '').localeCompare(b.bus.registration_number ?? '')
      switch (sortKey) {
        case 'immat': return byPlate
        case 'groupe': return a.group.localeCompare(b.group) || a.company.localeCompare(b.company) || byPlate
        default: return a.company.localeCompare(b.company) || byPlate
      }
    })
  }, [rows, search, companyId, sortKey])

  // Excel : exactement la liste affichée (filtres et tri compris)
  const exportExcel = () => {
    const data = filtered.map(r => ({
      'Immatriculation': r.bus.registration_number,
      'Marque / modèle': [r.bus.brand, r.bus.model].filter(Boolean).join(' '),
      'Société (appartenance)': r.company,
      'Groupe': r.group === '—' ? '' : r.group,
      'Statut': statusOf(r.bus),
    }))
    const ws = XLSX.utils.json_to_sheet(data)
    ws['!cols'] = [{ wch: 16 }, { wch: 22 }, { wch: 26 }, { wch: 20 }, { wch: 14 }]
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, 'Bus et appartenance')
    XLSX.writeFile(wb, `bus_appartenance_${new Date().toISOString().slice(0, 10)}.xlsx`)
  }

  const kpi = (label: string, value: number, icon: JSX.Element, color: string) => (
    <div className="bg-white rounded-2xl border border-[#E2EAE5] p-4">
      <div className="flex items-center justify-between">
        <p className="text-xs font-semibold text-[#6B7280]">{label}</p>
        <span style={{ color }}>{icon}</span>
      </div>
      <p className="text-2xl font-bold mt-1" style={{ color }}>{value}</p>
    </div>
  )

  return (
    <div className="space-y-6 p-6">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-2xl font-bold text-[#1A2E22]">Bus</h1>
          <p className="text-sm text-[#6B7280] mt-1">Tous les cars de la flotte et leur appartenance</p>
        </div>
        <button onClick={exportExcel} disabled={loading || filtered.length === 0}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-xl border border-[#0B7439] text-[#0B7439] bg-white text-sm font-semibold hover:bg-[#F0F7F2] disabled:opacity-50">
          <Download className="w-4 h-4" /> Excel ({filtered.length} car{filtered.length > 1 ? 's' : ''})
        </button>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {kpi('Cars de la flotte', counts.total, <Bus className="w-5 h-5" />, '#1A2E22')}
        {kpi('Sociétés', counts.companies, <Building2 className="w-5 h-5" />, '#1D6FA4')}
        {kpi('Groupes', counts.groups, <Layers className="w-5 h-5" />, '#7C3AED')}
        {kpi('Disponibles ou en service', counts.available, <CheckCircle className="w-5 h-5" />, '#16A34A')}
      </div>

      <div className="bg-white rounded-2xl border border-[#E2EAE5] p-4 flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-[#9CA3AF]" />
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Immatriculation, marque, société, groupe..." className={inputCls + ' w-full pl-9'} />
        </div>
        <select value={companyId} onChange={e => setCompanyId(e.target.value)} className={inputCls}>
          <option value="all">Toutes les sociétés</option>
          {companies.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <select value={sortKey} onChange={e => setSortKey(e.target.value as SortKey)} className={inputCls} aria-label="Trier par">
          {(Object.keys(SORT_LABELS) as SortKey[]).map(k => <option key={k} value={k}>Trier : {SORT_LABELS[k]}</option>)}
        </select>
      </div>

      <div className="bg-white rounded-2xl border border-[#E2EAE5] overflow-hidden">
        {loading ? (
          <div className="flex items-center justify-center py-20">
            <div className="w-10 h-10 border-4 border-[#0B7439] border-t-transparent rounded-full animate-spin" />
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-16 text-[#6B7280]">
            <Bus className="w-10 h-10 text-[#9CDAB6] mb-2" />
            <p className="text-sm">Aucun car trouvé.</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-[#F8FAF8] text-left text-xs font-semibold text-[#6B7280] uppercase tracking-wide">
                  <th className="px-4 py-3">Immatriculation</th>
                  <th className="px-4 py-3">Marque / modèle</th>
                  <th className="px-4 py-3">Société (appartenance)</th>
                  <th className="px-4 py-3">Groupe</th>
                  <th className="px-4 py-3">Statut</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#F0F4F1]">
                {filtered.map(r => (
                  <tr key={r.bus.id} className="hover:bg-[#F8FAF8] transition-colors">
                    <td className="px-4 py-3 font-mono font-bold text-[#0B7439]">{r.bus.registration_number}</td>
                    <td className="px-4 py-3 text-[#4A6B55]">{[r.bus.brand, r.bus.model].filter(Boolean).join(' ') || '—'}</td>
                    <td className="px-4 py-3 font-semibold text-[#1A2E22]">{r.company}</td>
                    <td className="px-4 py-3 text-[#4A6B55]">{r.group}</td>
                    <td className="px-4 py-3 text-[#6B7280]">{statusOf(r.bus)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}
