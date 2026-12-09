import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Search, Bus, ShieldCheck, ShieldAlert, ShieldX, Clock, Plus, Eye, Download } from 'lucide-react'
import * as XLSX from 'xlsx'
import toast from 'react-hot-toast'
import {
  fetchBuses, fetchInsurances, fetchCompanies, effectiveStatus, daysUntil,
  type InsuranceBus, type InsuranceCompany,
} from '@/services/insurance.service'
import type { VehicleInsurance } from '@/types/insurance.types'

/**
 * « Bus » du responsable assurance (09/12/2026) : chaque car de la flotte, assuré ou non.
 * L'assurance d'un car est la plus récente qui le concerne (par car, ou à défaut par immatriculation).
 * Un car non assuré (jamais assuré, ou assurance expirée) s'assure d'un clic : le formulaire
 * « Nouvelle assurance » s'ouvre avec le car déjà choisi.
 */
type BusState = 'assure' | 'echeance' | 'expire' | 'jamais'
const STATE: Record<BusState, { label: string; bg: string; text: string; dot: string }> = {
  assure:   { label: 'Assuré',            bg: '#DCFCE7', text: '#166534', dot: '#16A34A' },
  echeance: { label: 'Échéance proche',   bg: '#FEF3C7', text: '#B45309', dot: '#F59E0B' },
  expire:   { label: 'Assurance expirée', bg: '#FEE2E2', text: '#B91C1C', dot: '#DC2626' },
  jamais:   { label: 'Jamais assuré',     bg: '#F3F4F6', text: '#4B5563', dot: '#9CA3AF' },
}
type Filter = 'all' | 'assures' | 'non_assures' | BusState
// Échéance (09/12/2026) : déjà passée, ou dans les N jours qui viennent
type DueFilter = 'all' | 'passee' | '7' | '15' | '30' | '60' | '90'
const DUE_LABELS: Record<DueFilter, string> = {
  all: 'Toutes les échéances', passee: 'Déjà expirée', '7': 'Dans 7 jours', '15': 'Dans 15 jours',
  '30': 'Dans 30 jours', '60': 'Dans 60 jours', '90': 'Dans 90 jours',
}
// Ordre d'affichage fixé : les clés « 7 », « 15 »… seraient sinon rangées avant « all »
const DUE_ORDER: DueFilter[] = ['all', 'passee', '7', '15', '30', '60', '90']
type SortKey = 'etat' | 'echeance_proche' | 'echeance_loin' | 'immat' | 'societe'
const SORT_LABELS: Record<SortKey, string> = {
  etat: 'À assurer d\'abord', echeance_proche: 'Échéance la plus proche', echeance_loin: 'Échéance la plus lointaine',
  immat: 'Immatriculation', societe: 'Société',
}
const inputCls = 'px-3 py-2 rounded-xl border border-[#D1DDD5] text-sm bg-white focus:outline-none focus:ring-2 focus:ring-[#0B7439]/30'
const plate = (v: string | null | undefined) => (v ?? '').replace(/[\s-]/g, '').toUpperCase()

interface Row { bus: InsuranceBus; company: string; insurance: VehicleInsurance | null; state: BusState }

export default function BusesList() {
  const navigate = useNavigate()
  const [rows, setRows] = useState<Row[]>([])
  const [companies, setCompanies] = useState<InsuranceCompany[]>([])
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [companyId, setCompanyId] = useState('all')
  const [due, setDue] = useState<DueFilter>('all')
  const [sortKey, setSortKey] = useState<SortKey>('etat')

  useEffect(() => {
    (async () => {
      try {
        const [buses, insurances, cs] = await Promise.all([fetchBuses(), fetchInsurances(), fetchCompanies()])
        setCompanies(cs)
        const companyName = new Map(cs.map(c => [c.id, c.name]))
        // Assurances valables (ni désactivées ni remplacées par un renouvellement), par car
        const usable = insurances.filter(i => i.status !== 'inactif' && i.status !== 'renouvele')
        const byBus = new Map<string, VehicleInsurance[]>()
        for (const i of usable) {
          const key = i.bus_id ?? `plaque:${plate(i.registration_number)}`
          byBus.set(key, [...(byBus.get(key) ?? []), i])
        }
        const latest = (list: VehicleInsurance[] | undefined) =>
          (list ?? []).slice().sort((a, b) => b.expiry_date.localeCompare(a.expiry_date))[0] ?? null
        setRows(buses.filter(b => b.is_active !== false).map(b => {
          const insurance = latest([...(byBus.get(b.id) ?? []), ...(byBus.get(`plaque:${plate(b.registration_number)}`) ?? [])])
          const st = insurance ? effectiveStatus(insurance) : null
          const state: BusState = !insurance ? 'jamais' : st === 'expire' ? 'expire' : st === 'proche_echeance' ? 'echeance' : 'assure'
          return { bus: b, company: (b.company_id && companyName.get(b.company_id)) || '—', insurance, state }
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
    assure: rows.filter(r => r.state === 'assure').length,
    echeance: rows.filter(r => r.state === 'echeance').length,
    non: rows.filter(r => r.state === 'expire' || r.state === 'jamais').length,
  }), [rows])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return rows.filter(r => {
      if (companyId !== 'all' && r.bus.company_id !== companyId) return false
      if (filter === 'assures' && !(r.state === 'assure' || r.state === 'echeance')) return false
      if (filter === 'non_assures' && !(r.state === 'expire' || r.state === 'jamais')) return false
      if (filter !== 'all' && filter !== 'assures' && filter !== 'non_assures' && r.state !== filter) return false
      if (due !== 'all') {
        // Un car jamais assuré n'a pas d'échéance : il ne sort que sur « Toutes les échéances »
        if (!r.insurance) return false
        const left = daysUntil(r.insurance.expiry_date)
        if (due === 'passee' ? left >= 0 : left < 0 || left > Number(due)) return false
      }
      if (q && !`${r.bus.registration_number} ${r.bus.brand ?? ''} ${r.bus.model ?? ''} ${r.company} ${r.insurance?.assureur ?? ''}`.toLowerCase().includes(q)) return false
      return true
    }).sort((a, b) => {
      const byPlate = a.bus.registration_number.localeCompare(b.bus.registration_number)
      // Sans assurance : toujours en fin de liste quand on trie par échéance
      const exp = (r: Row, none: string) => r.insurance?.expiry_date ?? none
      switch (sortKey) {
        case 'echeance_proche': return exp(a, '9999').localeCompare(exp(b, '9999')) || byPlate
        case 'echeance_loin': return exp(b, '0000').localeCompare(exp(a, '0000')) || byPlate
        case 'immat': return byPlate
        case 'societe': return a.company.localeCompare(b.company) || byPlate
        default: {
          // Les cars à assurer d'abord, puis les échéances proches
          const order: Record<BusState, number> = { jamais: 0, expire: 1, echeance: 2, assure: 3 }
          return order[a.state] - order[b.state] || exp(a, '9999').localeCompare(exp(b, '9999')) || byPlate
        }
      }
    })
  }, [rows, search, filter, companyId, due, sortKey])

  // Excel : exactement la liste affichée (filtres et tri compris)
  const exportExcel = () => {
    const today = new Date()
    const data = filtered.map(r => {
      const left = r.insurance ? daysUntil(r.insurance.expiry_date) : null
      return {
        'Immatriculation': r.bus.registration_number,
        'Marque / modèle': [r.bus.brand, r.bus.model].filter(Boolean).join(' '),
        'Société': r.company,
        'Assureur': r.insurance?.assureur ?? '',
        'N° de police': r.insurance?.policy_number ?? '',
        "Date d'effet": r.insurance ? new Date(r.insurance.effect_date).toLocaleDateString('fr-FR') : '',
        "Date d'échéance": r.insurance ? new Date(r.insurance.expiry_date).toLocaleDateString('fr-FR') : '',
        'Jours restants': left ?? '',
        'Montant (FCFA)': r.insurance ? Number(r.insurance.amount ?? 0) : '',
        'Assurance': STATE[r.state].label,
      }
    })
    const ws = XLSX.utils.json_to_sheet(data)
    ws['!cols'] = [{ wch: 16 }, { wch: 22 }, { wch: 18 }, { wch: 20 }, { wch: 16 }, { wch: 13 }, { wch: 14 }, { wch: 13 }, { wch: 15 }, { wch: 18 }]
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, 'Bus et assurances')
    XLSX.writeFile(wb, `bus_assurances_${today.toISOString().slice(0, 10)}.xlsx`)
  }

  const kpi = (label: string, value: number, icon: JSX.Element, color: string, f: Filter) => (
    <button onClick={() => setFilter(filter === f ? 'all' : f)}
      className={'bg-white rounded-2xl border p-4 text-left transition-colors ' + (filter === f ? 'border-[#0B7439] ring-2 ring-[#0B7439]/20' : 'border-[#E2EAE5] hover:border-[#9CDAB6]')}>
      <div className="flex items-center justify-between">
        <p className="text-xs font-semibold text-[#6B7280]">{label}</p>
        <span style={{ color }}>{icon}</span>
      </div>
      <p className="text-2xl font-bold mt-1" style={{ color }}>{value}</p>
    </button>
  )

  return (
    <div className="space-y-6 p-6">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-2xl font-bold text-[#1A2E22]">Bus</h1>
          <p className="text-sm text-[#6B7280] mt-1">Tous les cars de la flotte, assurés ou non — cliquez sur « Assurer » pour un car non assuré</p>
        </div>
        <button onClick={exportExcel} disabled={loading || filtered.length === 0}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-xl border border-[#0B7439] text-[#0B7439] bg-white text-sm font-semibold hover:bg-[#F0F7F2] disabled:opacity-50">
          <Download className="w-4 h-4" /> Excel ({filtered.length} car{filtered.length > 1 ? 's' : ''})
        </button>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {kpi('Cars de la flotte', counts.total, <Bus className="w-5 h-5" />, '#1A2E22', 'all')}
        {kpi('Assurés', counts.assure, <ShieldCheck className="w-5 h-5" />, '#16A34A', 'assure')}
        {kpi('Échéance dans 30 jours', counts.echeance, <Clock className="w-5 h-5" />, '#D97706', 'echeance')}
        {kpi('Non assurés', counts.non, <ShieldX className="w-5 h-5" />, '#DC2626', 'non_assures')}
      </div>

      <div className="bg-white rounded-2xl border border-[#E2EAE5] p-4 flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-[#9CA3AF]" />
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Immatriculation, marque, société, assureur..." className={inputCls + ' w-full pl-9'} />
        </div>
        <select value={filter} onChange={e => setFilter(e.target.value as Filter)} className={inputCls}>
          <option value="all">Tous les cars</option>
          <option value="assures">Assurés (dont échéance proche)</option>
          <option value="non_assures">Non assurés</option>
          <option value="echeance">Échéance proche</option>
          <option value="expire">Assurance expirée</option>
          <option value="jamais">Jamais assurés</option>
        </select>
        <select value={due} onChange={e => setDue(e.target.value as DueFilter)} className={inputCls} aria-label="Échéance">
          {DUE_ORDER.map(k => <option key={k} value={k}>{DUE_LABELS[k]}</option>)}
        </select>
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
            <ShieldAlert className="w-10 h-10 text-[#9CDAB6] mb-2" />
            <p className="text-sm">Aucun car trouvé.</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-[#F8FAF8] text-left text-xs font-semibold text-[#6B7280] uppercase tracking-wide">
                  <th className="px-4 py-3">Immatriculation</th>
                  <th className="px-4 py-3">Marque / modèle</th>
                  <th className="px-4 py-3">Société</th>
                  <th className="px-4 py-3">Assureur</th>
                  <th className="px-4 py-3">Échéance</th>
                  <th className="px-4 py-3">Assurance</th>
                  <th className="px-4 py-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#F0F4F1]">
                {filtered.map(r => {
                  const s = STATE[r.state]
                  const d = r.insurance ? daysUntil(r.insurance.expiry_date) : null
                  const toInsure = r.state === 'jamais' || r.state === 'expire'
                  return (
                    <tr key={r.bus.id} className="hover:bg-[#F8FAF8] transition-colors">
                      <td className="px-4 py-3 font-mono font-bold text-[#0B7439]">{r.bus.registration_number}</td>
                      <td className="px-4 py-3 text-[#4A6B55]">{[r.bus.brand, r.bus.model].filter(Boolean).join(' ') || '—'}</td>
                      <td className="px-4 py-3 text-[#4A6B55]">{r.company}</td>
                      <td className="px-4 py-3 text-[#1A2E22]">{r.insurance?.assureur ?? '—'}</td>
                      <td className="px-4 py-3 text-[#6B7280]">
                        {r.insurance ? new Date(r.insurance.expiry_date).toLocaleDateString('fr-FR') : '—'}
                        {d !== null && d >= 0 && d <= 30 && <span className="ml-1 text-xs text-[#B45309]">({d} j)</span>}
                        {d !== null && d < 0 && <span className="ml-1 text-xs text-[#B91C1C]">(depuis {-d} j)</span>}
                      </td>
                      <td className="px-4 py-3">
                        <span className="inline-flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1 rounded-lg" style={{ backgroundColor: s.bg, color: s.text }}>
                          <span className="w-2 h-2 rounded-full" style={{ backgroundColor: s.dot }} />
                          {s.label}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-right">
                        {toInsure ? (
                          <button onClick={() => navigate(`/assurance/insurances/new?bus=${r.bus.id}&from=bus`)}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0B7439] text-white text-xs font-semibold hover:bg-[#095e2f]">
                            <Plus className="w-3.5 h-3.5" /> Assurer
                          </button>
                        ) : r.insurance && (
                          <button onClick={() => navigate(`/assurance/insurances/${r.insurance!.id}/edit?from=bus`)}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#D1DDD5] text-[#4A6B55] text-xs font-semibold hover:bg-[#F0F4F1]">
                            <Eye className="w-3.5 h-3.5" /> Voir l'assurance
                          </button>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}
