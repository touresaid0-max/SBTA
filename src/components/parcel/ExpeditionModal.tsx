import { useState, useEffect, useRef, useMemo } from 'react'
import { Bus, User, X, Search, Send, Loader2 } from 'lucide-react'
import { supabase } from '@/services/supabase'
import { getReferentiel } from '@/services/courrier/referentiels'
import { isOnline as courrierIsOnline } from '@/services/courrier/syncEngine'

export interface ExpeditionBus { id: string; registration_number: string; brand: string | null }
export interface ExpeditionDriver { id: string; full_name: string }

/**
 * « Validation d'expédition »: the bus and the driver a parcel leaves with. Taken out of the
 * courier dashboard (« Tout expédier », Par destination) so that every way of shipping asks them:
 * the « Marquer Expédié » button of one parcel, in the list and on its detail page, shipped it
 * without them (11/12/2026). Lists from the device first (works without network), then the server.
 * The caller records the expedition (onConfirm) and closes the window when it succeeded.
 */
export default function ExpeditionModal({ dest, count, onClose, onConfirm }: {
  dest: string
  count: number
  onClose: () => void
  onConfirm: (bus: ExpeditionBus, driver: ExpeditionDriver) => Promise<void>
}) {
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
    if (!expSelectedBus || !expSelectedDriver) return
    setExpSubmitting(true)
    try {
      await onConfirm(expSelectedBus, expSelectedDriver)
    } finally {
      setExpSubmitting(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ backgroundColor: 'rgba(0,0,0,0.55)' }}>
      <div className="w-full max-w-md rounded-2xl shadow-2xl p-5 space-y-5" style={{ backgroundColor: 'var(--surface)' }}>
        {/* Header */}
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl flex items-center justify-center flex-shrink-0" style={{ backgroundColor: '#d4edda', color: '#0B7439' }}>
            <Send className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <h3 className="text-sm font-bold" style={{ color: 'var(--text-primary)' }}>Validation d'expédition</h3>
            <p className="text-xs truncate" style={{ color: 'var(--text-muted)' }}>
              {count} courrier{count > 1 ? 's' : ''} — {dest}
            </p>
          </div>
          <button onClick={onClose} className="ml-auto p-1.5 rounded-lg hover:bg-gray-100 flex-shrink-0">
            <X className="w-4 h-4" style={{ color: 'var(--text-muted)' }} />
          </button>
        </div>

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
            disabled={!expSelectedBus || !expSelectedDriver || expSubmitting}
            className="flex-1 px-4 py-2.5 rounded-lg text-sm font-bold disabled:opacity-50 flex items-center justify-center gap-2"
            style={{ backgroundColor: '#0B7439', color: '#fff' }}
          >
            {expSubmitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
            {expSubmitting ? 'Expédition...' : 'Valider l\'expédition'}
          </button>
        </div>
      </div>
    </div>
  )
}
