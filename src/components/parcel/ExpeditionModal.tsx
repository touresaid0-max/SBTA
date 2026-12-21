import { useState, useEffect, useRef, useMemo } from 'react'
import { Bus, User, X, Search, Send, Loader2, CheckSquare, Square } from 'lucide-react'
import { supabase } from '@/services/supabase'
import { getReferentiel } from '@/services/courrier/referentiels'
import { isOnline as courrierIsOnline } from '@/services/courrier/syncEngine'
import { displayParcelCode } from '@/utils/parcelCodeDisplay'

export interface ExpeditionBus { id: string; registration_number: string; brand: string | null }
export interface ExpeditionDriver { id: string; full_name: string }
/** A parcel offered in the window: ticked by default, the agent unticks those that do not leave */
export interface ExpeditionParcel { id: string; code: string; date: string; recipient?: string; amount?: number }

/**
 * « Validation d'expédition »: the bus and the driver a parcel leaves with. Taken out of the
 * courier dashboard (« Tout expédier », Par destination) so that every way of shipping asks them:
 * the « Marquer Expédié » button of one parcel, in the list and on its detail page, shipped it
 * without them (11/12/2026). Lists from the device first (works without network), then the server.
 * The caller records the expedition (onConfirm) and closes the window when it succeeded.
 * With `parcels`, the window lists them (code, date) to tick the ones leaving in this bus
 * (11/12/2026): « Tout expédier » put every packed parcel of a destination in the same bus.
 */
export default function ExpeditionModal({ dest, count, parcels, onClose, onConfirm }: {
  dest: string
  count: number
  parcels?: ExpeditionParcel[]
  onClose: () => void
  onConfirm: (bus: ExpeditionBus, driver: ExpeditionDriver, parcelIds: string[]) => Promise<void>
}) {
  const [picked, setPicked] = useState<Set<string>>(() => new Set((parcels ?? []).map(p => p.id)))
  const allPicked = !!parcels && parcels.length > 0 && picked.size === parcels.length
  const togglePick = (id: string) => setPicked(prev => {
    const next = new Set(prev)
    if (next.has(id)) next.delete(id); else next.add(id)
    return next
  })
  const pickedCount = parcels ? picked.size : count
  const [expBusSearch, setExpBusSearch] = useState('')
  const [expAllBuses, setExpAllBuses] = useState<ExpeditionBus[]>([])
  const [expBusLoading, setExpBusLoading] = useState(false)
  const [expSelectedBus, setExpSelectedBus] = useState<ExpeditionBus | null>(null)
  const [expBusOpen, setExpBusOpen] = useState(false)
  const [expDriverSearch, setExpDriverSearch] = useState('')
  const [expDriverResults, setExpDriverResults] = useState<ExpeditionDriver[]>([])
  const [expDriverLoading, setExpDriverLoading] = useState(false)
  const [expSelectedDriver, setExpSelectedDriver] = useState<ExpeditionDriver | null>(null)
  const [expDriverOpen, setExpDriverOpen] = useState(false)
  const [expSubmitting, setExpSubmitting] = useState(false)
  const expBusRef = useRef<HTMLDivElement>(null)
  const expDriverRef = useRef<HTMLDivElement>(null)

  // ── Expedition modal: load all buses once when modal opens ────────────────
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      setExpBusLoading(true)
      // List kept on the device first (works without network), then the server's when it answers
      const cached = await getReferentiel<{ id: string; registration_number: string; brand?: string | null }>('buses_all')
      if (!cancelled && cached?.length) {
        setExpAllBuses(cached.map(b => ({ id: b.id, registration_number: b.registration_number, brand: b.brand ?? null })))
        setExpBusLoading(false)
      }
      if (courrierIsOnline()) {
        try {
          const { data } = await supabase
            .from('buses')
            .select('id, registration_number, brand')
            .order('registration_number')
          // An empty answer never replaces a known list
          if (!cancelled && data && data.length > 0) setExpAllBuses(data)
        } catch { /* keep the device's list */ }
      }
      if (!cancelled) setExpBusLoading(false)
    })()
    return () => { cancelled = true }
  }, [])

  const expFilteredBuses = useMemo(() => {
    const q = expBusSearch.trim().toLowerCase()
    const list = q ? expAllBuses.filter(b => b.registration_number.toLowerCase().includes(q)) : expAllBuses
    return list.slice(0, 50)
  }, [expAllBuses, expBusSearch])

  // ── Expedition modal: driver search ───────────────────────────────────────
  // Whole list loaded once (device first, then server) and searched here: the search also works
  // without network
  const [expAllDrivers, setExpAllDrivers] = useState<{ id: string; full_name: string }[]>([])
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      setExpDriverLoading(true)
      const cached = await getReferentiel<{ id: string; full_name: string }>('drivers_all')
      if (!cancelled && cached?.length) setExpAllDrivers(cached.map(d => ({ id: d.id, full_name: d.full_name ?? '' })))
      if (courrierIsOnline()) {
        try {
          const { data } = await supabase
            .from('users')
            .select('id, full_name')
            .eq('role', 'chauffeur')
            .eq('is_active', true)
            .order('full_name')
          if (!cancelled && data && data.length > 0) setExpAllDrivers(data.map(d => ({ id: d.id, full_name: d.full_name ?? '' })))
        } catch { /* keep the device's list */ }
      }
      if (!cancelled) setExpDriverLoading(false)
    })()
    return () => { cancelled = true }
  }, [])

  useEffect(() => {
    const q = expDriverSearch.trim().toLowerCase()
    if (q.length < 2) { setExpDriverResults([]); return }
    setExpDriverResults(expAllDrivers.filter(d => d.full_name.toLowerCase().includes(q)).slice(0, 10))
  }, [expDriverSearch, expAllDrivers])

  // Close expedition dropdowns on outside click
  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (expBusRef.current && !expBusRef.current.contains(e.target as Node)) setExpBusOpen(false)
      if (expDriverRef.current && !expDriverRef.current.contains(e.target as Node)) setExpDriverOpen(false)
    }
    document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [])

  async function handleExpeditionSubmit() {
    if (!expSelectedBus || !expSelectedDriver || pickedCount === 0) return
    setExpSubmitting(true)
    try {
      await onConfirm(expSelectedBus, expSelectedDriver, parcels ? (parcels.filter(p => picked.has(p.id)).map(p => p.id)) : [])
    } finally {
      setExpSubmitting(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ backgroundColor: 'rgba(0,0,0,0.55)' }}>
      <div className={`w-full ${parcels ? 'max-w-3xl' : 'max-w-md'} rounded-2xl shadow-2xl p-5 space-y-5 max-h-[calc(100vh-2rem)] overflow-y-auto`} style={{ backgroundColor: 'var(--surface)' }}>
        {/* Header */}
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl flex items-center justify-center flex-shrink-0" style={{ backgroundColor: '#d4edda', color: '#0B7439' }}>
            <Send className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <h3 className="text-sm font-bold" style={{ color: 'var(--text-primary)' }}>Validation d'expédition</h3>
            <p className="text-xs truncate" style={{ color: 'var(--text-muted)' }}>
              {parcels ? `${pickedCount} courrier${pickedCount > 1 ? 's' : ''} coché${pickedCount > 1 ? 's' : ''} sur ${parcels.length}` : `${count} courrier${count > 1 ? 's' : ''}`} — {dest}
            </p>
          </div>
          <button onClick={onClose} className="ml-auto p-1.5 rounded-lg hover:bg-gray-100 flex-shrink-0">
            <X className="w-4 h-4" style={{ color: 'var(--text-muted)' }} />
          </button>
        </div>

        {/* Parcels: the ones leaving in this bus */}
        {parcels && (
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="block text-xs font-semibold" style={{ color: 'var(--text-secondary)' }}>
                Courriers qui partent dans ce car *
              </label>
              <button type="button" onClick={() => setPicked(allPicked ? new Set() : new Set(parcels.map(p => p.id)))}
                className="text-xs font-semibold underline" style={{ color: '#0B7439' }}>
                {allPicked ? 'Tout décocher' : 'Tout cocher'}
              </button>
            </div>
            <div className="rounded-lg border overflow-hidden" style={{ borderColor: 'var(--border)' }}>
              <div className="max-h-64 overflow-y-auto">
                <table className="w-full text-sm">
                  <thead style={{ backgroundColor: 'var(--surface-raised, #F8FAF8)' }}>
                    <tr className="text-left text-xs" style={{ color: 'var(--text-muted)' }}>
                      <th className="px-3 py-2 w-8"></th>
                      <th className="px-3 py-2">Code</th>
                      <th className="px-3 py-2">Date</th>
                      <th className="px-3 py-2">Destinataire</th>
                      <th className="px-3 py-2 text-right">Montant</th>
                    </tr>
                  </thead>
                  <tbody>
                    {parcels.map(p => {
                      const on = picked.has(p.id)
                      return (
                        <tr key={p.id} onClick={() => togglePick(p.id)} className="cursor-pointer border-t"
                          style={{ borderColor: 'var(--border)', backgroundColor: on ? '#f0faf4' : undefined }}>
                          <td className="px-3 py-2">
                            {on ? <CheckSquare className="w-4 h-4" style={{ color: '#0B7439' }} /> : <Square className="w-4 h-4" style={{ color: 'var(--text-muted)' }} />}
                          </td>
                          <td className="px-3 py-2 font-mono font-bold" style={{ color: '#0B7439' }}>{displayParcelCode(p.code)}</td>
                          <td className="px-3 py-2 whitespace-nowrap" style={{ color: 'var(--text-secondary)' }}>{p.date}</td>
                          <td className="px-3 py-2" style={{ color: 'var(--text-primary)' }}>{p.recipient ?? ''}</td>
                          <td className="px-3 py-2 text-right whitespace-nowrap" style={{ color: 'var(--text-primary)' }}>
                            {p.amount != null ? `${p.amount.toLocaleString('fr-FR').replace(/\u202f|\u00a0/g, ' ')} F` : ''}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </div>
            {pickedCount === 0 && <p className="text-xs mt-1" style={{ color: '#B42318' }}>Cochez au moins un courrier.</p>}
          </div>
        )}

        {/* Bus autocomplete */}
        <div ref={expBusRef} className="relative">
          <label className="block text-xs font-semibold mb-1.5" style={{ color: 'var(--text-secondary)' }}>
            Plaque d'immatriculation du bus *
          </label>
          {expSelectedBus ? (
            <div className="flex items-center gap-2 px-3 py-2.5 rounded-lg border" style={{ borderColor: '#0B7439', backgroundColor: '#f0faf4' }}>
              <Bus className="w-4 h-4 flex-shrink-0" style={{ color: '#0B7439' }} />
              <span className="flex-1 text-sm font-bold font-mono" style={{ color: '#0B7439' }}>
                {expSelectedBus.registration_number}
              </span>
              <button type="button" onClick={() => { setExpSelectedBus(null); setExpBusSearch('') }} className="p-0.5 rounded hover:bg-green-100">
                <X className="w-3.5 h-3.5" style={{ color: '#0B7439' }} />
              </button>
            </div>
          ) : (
            <div className="relative">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5" style={{ color: 'var(--text-muted)' }} />
              <input
                className="w-full pl-9 pr-3 py-2.5 rounded-lg border text-sm outline-none focus:ring-2 focus:ring-green-500"
                style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' }}
                placeholder="Rechercher par plaque..."
                value={expBusSearch}
                onChange={e => { setExpBusSearch(e.target.value); setExpBusOpen(true) }}
                onFocus={() => setExpBusOpen(true)}
              />
            </div>
          )}
          {expBusOpen && !expSelectedBus && (
            <div className="absolute z-20 left-0 right-0 mt-1 rounded-lg border overflow-hidden shadow-lg" style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)', maxHeight: 180, overflowY: 'auto' }}>
              {expBusLoading && <div className="px-3 py-2 text-xs" style={{ color: 'var(--text-muted)' }}>Chargement des bus...</div>}
              {!expBusLoading && expFilteredBuses.length === 0 && (
                <div className="px-3 py-2 text-xs" style={{ color: 'var(--text-muted)' }}>Aucun bus trouvé</div>
              )}
              {expFilteredBuses.map(b => (
                <button
                  key={b.id}
                  type="button"
                  className="w-full text-left px-3 py-2 hover:bg-gray-50 border-b last:border-0 text-sm"
                  style={{ borderColor: 'var(--border)' }}
                  onClick={() => { setExpSelectedBus(b); setExpBusOpen(false); setExpBusSearch('') }}
                >
                  <span className="font-mono font-bold" style={{ color: '#0B7439' }}>{b.registration_number}</span>
                  {b.brand && <span className="ml-2 text-xs" style={{ color: 'var(--text-secondary)' }}>{b.brand}</span>}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Driver autocomplete */}
        <div ref={expDriverRef} className="relative">
          <label className="block text-xs font-semibold mb-1.5" style={{ color: 'var(--text-secondary)' }}>
            Nom du chauffeur *
          </label>
          {expSelectedDriver ? (
            <div className="flex items-center gap-2 px-3 py-2.5 rounded-lg border" style={{ borderColor: '#1D6FA4', backgroundColor: '#EFF6FF' }}>
              <User className="w-4 h-4 flex-shrink-0" style={{ color: '#1D6FA4' }} />
              <span className="flex-1 text-sm font-bold" style={{ color: '#1D6FA4' }}>
                {expSelectedDriver.full_name}
              </span>
              <button type="button" onClick={() => { setExpSelectedDriver(null); setExpDriverSearch('') }} className="p-0.5 rounded hover:bg-blue-100">
                <X className="w-3.5 h-3.5" style={{ color: '#1D6FA4' }} />
              </button>
            </div>
          ) : (
            <div className="relative">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5" style={{ color: 'var(--text-muted)' }} />
              <input
                className="w-full pl-9 pr-3 py-2.5 rounded-lg border text-sm outline-none focus:ring-2 focus:ring-blue-500"
                style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' }}
                placeholder="Rechercher par nom..."
                value={expDriverSearch}
                onChange={e => { setExpDriverSearch(e.target.value); setExpDriverOpen(true) }}
                onFocus={() => expDriverSearch.length >= 2 && setExpDriverOpen(true)}
              />
            </div>
          )}
          {expDriverOpen && !expSelectedDriver && (
            <div className="absolute z-20 left-0 right-0 mt-1 rounded-lg border overflow-hidden shadow-lg" style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)', maxHeight: 180, overflowY: 'auto' }}>
              {expDriverLoading && <div className="px-3 py-2 text-xs" style={{ color: 'var(--text-muted)' }}>Recherche...</div>}
              {!expDriverLoading && expDriverSearch.length >= 2 && expDriverResults.length === 0 && (
                <div className="px-3 py-2 text-xs" style={{ color: 'var(--text-muted)' }}>Aucun chauffeur trouvé</div>
              )}
              {expDriverResults.map(d => (
                <button
                  key={d.id}
                  type="button"
                  className="w-full text-left px-3 py-2 hover:bg-gray-50 border-b last:border-0 text-sm"
                  style={{ borderColor: 'var(--border)' }}
                  onClick={() => { setExpSelectedDriver(d); setExpDriverOpen(false); setExpDriverSearch('') }}
                >
                  <span className="font-medium" style={{ color: 'var(--text-primary)' }}>{d.full_name}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Actions */}
        <div className="flex items-center gap-2 pt-2">
          <button
            onClick={onClose}
            className="flex-1 px-4 py-2.5 rounded-lg text-sm font-medium border"
            style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
          >
            Annuler
          </button>
          <button
            onClick={handleExpeditionSubmit}
            disabled={!expSelectedBus || !expSelectedDriver || pickedCount === 0 || expSubmitting}
            className="flex-1 px-4 py-2.5 rounded-lg text-sm font-bold disabled:opacity-50 flex items-center justify-center gap-2"
            style={{ backgroundColor: '#0B7439', color: '#fff' }}
          >
            {expSubmitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
            {expSubmitting ? 'Expédition...' : parcels ? `Expédier ${pickedCount} courrier${pickedCount > 1 ? 's' : ''}` : 'Valider l\'expédition'}
          </button>
        </div>
      </div>
    </div>
  )
}
