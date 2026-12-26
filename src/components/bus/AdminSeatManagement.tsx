import { useState, useEffect, useCallback } from 'react'
import { X, Ban, XCircle, AlertTriangle, CheckCircle, Loader2, Printer } from 'lucide-react'
import { supabase } from '../../services/supabase'
import { fetchScheduleSeatMap, getSiblingScheduleIds } from '../../services/seatMap.service'
import { fetchPendingReprintsForSchedules, authorizeReprint, revokeReprint, type TicketReprintAuthorization } from '../../services/ticketReprint.service'
import type { EnrichedSeat, EnrichedRow, ScheduleSeatMap } from '../../types/seatMap.types'
import toast from 'react-hot-toast'

interface AdminSeatManagementProps {
  busId: string
  busRegistration: string
  /** A given departure (from Planification); without it, the bus's departures of today */
  scheduleId?: string
  onClose: () => void
}

/** A departure of the bus on the day shown (26/12/2026: one bus on two stations' departures) */
interface BusDeparture { id: string; label: string }

type ActionType = 'cancel' | 'deactivate' | 'reprint'

/**
 * One ticket on a seat. On a shared bus (same bus, same departure time) each station sells on its
 * own departure, so a seat can hold several tickets: one per station (ADJAME-BOUAKE and DAOUKRO
 * both sold seat 5 of 1136WWCI01). The admin chooses which one to cancel.
 */
interface SeatTicket {
  id: string
  schedule_id: string
  seat: string
  reference: string
  passenger_name: string
  price: number
  station_name: string
  route_name: string
}

const SEAT_TICKET_STATUSES = ['confirme', 'confirmee', 'en_attente', 'embarque']

const ticketKey = (t: SeatTicket) => `${t.id}|${t.seat}`

/** The tickets of each seat, on the departure shown and on the other departures of the shared bus */
async function fetchSeatTickets(scheduleId: string): Promise<Record<string, SeatTicket[]>> {
  const ids = await getSiblingScheduleIds(scheduleId)
  const [{ data: reservations, error }, { data: schedules }] = await Promise.all([
    supabase.from('reservations')
      .select('id, schedule_id, seat_numbers, total_price, total_seats, passenger_name, booking_reference, created_at')
      .in('schedule_id', ids)
      .in('status', SEAT_TICKET_STATUSES)
      .order('created_at', { ascending: true }),
    supabase.from('schedules').select('id, route_name, departure_station_id').in('id', ids),
  ])
  if (error) throw error
  const stationIds = [...new Set((schedules ?? []).map(s => s.departure_station_id).filter(Boolean))]
  const { data: stations } = stationIds.length > 0
    ? await supabase.from('stations').select('id, name').in('id', stationIds)
    : { data: [] as { id: string; name: string }[] }
  const stationName = new Map((stations ?? []).map(st => [st.id, st.name as string]))
  const scheduleById = new Map((schedules ?? []).map(sc => [sc.id, sc]))

  const bySeat: Record<string, SeatTicket[]> = {}
  for (const r of reservations ?? []) {
    const seats: string[] = Array.isArray(r.seat_numbers) ? r.seat_numbers : []
    const sch = scheduleById.get(r.schedule_id)
    const price = Number(r.total_price ?? 0) / Math.max(1, Number(r.total_seats ?? seats.length) || 1)
    for (const seat of seats) {
      (bySeat[seat] ??= []).push({
        id: r.id,
        schedule_id: r.schedule_id,
        seat,
        reference: r.booking_reference ?? '',
        passenger_name: r.passenger_name ?? '',
        price,
        station_name: sch?.departure_station_id ? stationName.get(sch.departure_station_id) ?? '' : '',
        route_name: sch?.route_name ?? '',
      })
    }
  }
  return bySeat
}

export default function AdminSeatManagement({ busId, busRegistration, scheduleId: givenScheduleId, onClose }: AdminSeatManagementProps) {
  const [scheduleId, setScheduleId] = useState<string | null>(null)
  const [scheduleInfo, setScheduleInfo] = useState<string>('')
  const [departures, setDepartures] = useState<BusDeparture[]>([])
  const [seatMap, setSeatMap] = useState<ScheduleSeatMap | null>(null)
  const [loading, setLoading] = useState(true)
  const [selectedSeats, setSelectedSeats] = useState<EnrichedSeat[]>([])
  const [showActionDialog, setShowActionDialog] = useState(false)
  const [actionType, setActionType] = useState<ActionType>('cancel')
  const [reason, setReason] = useState('')
  const [processing, setProcessing] = useState(false)
  const [noSchedule, setNoSchedule] = useState(false)
  const [pendingReprints, setPendingReprints] = useState<TicketReprintAuthorization[]>([])
  const [revokingId, setRevokingId] = useState<string | null>(null)
  const [seatTickets, setSeatTickets] = useState<Record<string, SeatTicket[]>>({})
  // Tickets ticked for cancellation in the confirm dialog (key: ticket id | seat)
  const [chosenTickets, setChosenTickets] = useState<Set<string>>(new Set())

  useEffect(() => {
    loadActiveSchedule()
  }, [busId, givenScheduleId])

  /**
   * Every departure of the bus on the day (26/12/2026): Soubré and Méagui had put the same bus
   * 259LL05 on their departures; only the first one of the day (Méagui 07:00) could be opened, and
   * Soubré's tickets could not be reprinted. They are now all listed, to choose from.
   */
  const loadActiveSchedule = async () => {
    setLoading(true)
    type Row = { id: string; route_name: string | null; departure_datetime: string | null; status: string | null; departure_station_id: string | null }
    let day = new Date().toISOString().split('T')[0]
    let given: Row | null = null
    if (givenScheduleId) {
      const { data } = await supabase.from('schedules')
        .select('id, route_name, departure_datetime, status, departure_station_id').eq('id', givenScheduleId).maybeSingle()
      given = (data as Row | null) ?? null
      if (given?.departure_datetime) day = given.departure_datetime.slice(0, 10)
    }
    const { data, error } = await supabase
      .from('schedules')
      .select('id, route_name, departure_datetime, status, departure_station_id')
      .eq('bus_id', busId)
      .gte('departure_datetime', `${day}T00:00:00`)
      .lte('departure_datetime', `${day}T23:59:59`)
      .in('status', ['planifie', 'en_cours', 'convoi', 'panne'])
      .order('departure_datetime', { ascending: true })
    const rows = ((data ?? []) as Row[])
    // The departure asked is shown even when it is no longer « planned » (closed, finished)
    if (given && !rows.some(r => r.id === given!.id)) rows.unshift(given)

    if ((error && !given) || rows.length === 0) {
      setNoSchedule(true)
      setLoading(false)
      return
    }

    const stationIds = [...new Set(rows.map(r => r.departure_station_id).filter(Boolean) as string[])]
    const { data: sts } = stationIds.length
      ? await supabase.from('stations').select('id, name').in('id', stationIds)
      : { data: [] as { id: string; name: string }[] }
    const stationName = new Map(((sts ?? []) as { id: string; name: string }[]).map(s => [s.id, s.name]))
    const labelOf = (r: Row) => {
      const time = r.departure_datetime ? new Date(r.departure_datetime).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) : ''
      const station = r.departure_station_id ? stationName.get(r.departure_station_id) : null
      return `${r.route_name ?? 'Trajet'} (${time})${station ? ` — gare ${station}` : ''}`
    }
    setDepartures(rows.map(r => ({ id: r.id, label: labelOf(r) })))
    const first = given ?? rows[0]
    setScheduleId(first.id)
    setScheduleInfo(labelOf(first))
    await loadSeatMap(first.id)
  }

  const chooseDeparture = async (d: BusDeparture) => {
    if (d.id === scheduleId) return
    setSelectedSeats([])
    setScheduleId(d.id)
    setScheduleInfo(d.label)
    await loadSeatMap(d.id)
  }

  const loadSeatMap = async (schId: string) => {
    setLoading(true)
    // The authorizations of every departure of the shared bus: one given on the ticket of another
    // station (Abengourou's seats 7 and 8 while Daoukro's departure was shown, 02/12/2026) was not
    // listed, and the admin thought nothing had been done
    const [map, reprints, tickets] = await Promise.all([
      fetchScheduleSeatMap(schId),
      getSiblingScheduleIds(schId).then(ids => fetchPendingReprintsForSchedules(ids)).catch(() => [] as TicketReprintAuthorization[]),
      fetchSeatTickets(schId).catch(err => {
        console.warn('[AdminSeatManagement] tickets', err)
        return {} as Record<string, SeatTicket[]>
      }),
    ])
    setSeatMap(map)
    setPendingReprints(reprints)
    setSeatTickets(tickets)
    setLoading(false)
  }

  /** The seat's tickets; a seat whose tickets could not be listed keeps the one of the seat map */
  const ticketsForSeat = (seat: EnrichedSeat): SeatTicket[] => {
    const list = seatTickets[seat.id] ?? []
    if (list.length > 0) return list
    if (!seat.reservation_id || !scheduleId) return []
    return [{
      id: seat.reservation_id, schedule_id: scheduleId, seat: seat.label, reference: '',
      passenger_name: seat.passenger_name ?? '', price: seat.price, station_name: '', route_name: '',
    }]
  }

  const toggleTicket = (key: string) => {
    setChosenTickets(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  // A seat sold by several stations: authorized when one of its tickets is
  const hasPendingReprint = (seat: EnrichedSeat) => {
    const ids = new Set(ticketsForSeat(seat).map(t => t.id))
    return pendingReprints.some(r => r.seat_label === seat.label && (ids.has(r.reservation_id) || r.reservation_id === seat.reservation_id))
  }
  /** The station of an authorization's ticket, for the list of pending reprints */
  const reprintStation = (r: TicketReprintAuthorization) =>
    (seatTickets[r.seat_label] ?? []).find(t => t.id === r.reservation_id)?.station_name ?? ''

  const handleRevokeReprint = async (authorizationId: string) => {
    setRevokingId(authorizationId)
    const result = await revokeReprint(authorizationId)
    setRevokingId(null)
    if (result.success) {
      setPendingReprints(prev => prev.filter(r => r.id !== authorizationId))
      toast.success('Autorisation de réimpression retirée')
    } else {
      toast.error(result.error ?? 'Impossible de retirer l\'autorisation')
    }
  }

  const handleSeatClick = useCallback((seat: EnrichedSeat) => {
    if (seat.status !== 'occupied' && seat.status !== 'online_reserved' && seat.status !== 'available' && seat.status !== 'out_of_service') return
    setSelectedSeats(prev => {
      const exists = prev.find(s => s.id === seat.id)
      if (exists) return prev.filter(s => s.id !== seat.id)
      return [...prev, seat]
    })
  }, [])

  const openAction = (type: ActionType) => {
    setActionType(type)
    setReason('')
    if (type === 'cancel' || type === 'reprint') {
      // A seat with one ticket: ticked. A seat sold by several stations: the admin chooses, for a
      // reprint too (02/12/2026: the reprint went to the first ticket, of another station)
      const chosen = new Set<string>()
      for (const seat of selectedSeats) {
        if (type === 'reprint' ? seat.status !== 'occupied' : (seat.status !== 'occupied' && seat.status !== 'online_reserved')) continue
        const tickets = ticketsForSeat(seat)
        if (tickets.length === 1) chosen.add(ticketKey(tickets[0]))
      }
      setChosenTickets(chosen)
    }
    setShowActionDialog(true)
  }

  const executeAction = async () => {
    if (!scheduleId || selectedSeats.length === 0) return
    setProcessing(true)

    let successCount = 0
    let totalDeducted = 0
    const errors: string[] = []

    if (actionType === 'cancel') {
      // Each ticket on its own departure: a ticket sold by another station of the shared bus is
      // not on the departure shown, and the server refused it
      for (const seat of occupiedSelected) {
        for (const t of ticketsForSeat(seat)) {
          if (!chosenTickets.has(ticketKey(t))) continue
          const { data, error } = await supabase.rpc('admin_cancel_seat', {
            p_reservation_id: t.id,
            p_schedule_id: t.schedule_id,
            p_seat_label: t.seat,
            p_reason: reason,
          })
          if (data?.success) {
            successCount++
            totalDeducted += Number(data.amount_deducted) || 0
          } else {
            errors.push(`Siège ${t.seat}${t.station_name ? ` (${t.station_name})` : ''} : ${error?.message ?? data?.error ?? 'refusé'}`)
          }
        }
      }
    }

    if (actionType === 'reprint') {
      // The tickets ticked, each on its own departure
      for (const seat of reprintableSelected) {
        for (const t of ticketsForSeat(seat)) {
          if (!chosenTickets.has(ticketKey(t))) continue
          const result = await authorizeReprint(t.schedule_id, t.id, t.seat, reason)
          if (result.success) successCount++
          else errors.push(`Siège ${t.seat}${t.station_name ? ` (${t.station_name})` : ''} : ${result.error ?? 'refusé'}`)
        }
      }
    }

    for (const seat of actionType === 'deactivate' ? selectedSeats : []) {
      {
        const { data, error } = await supabase.rpc('admin_deactivate_seat', {
          p_schedule_id: scheduleId,
          p_bus_id: busId,
          p_seat_label: seat.label,
          p_reason: reason,
        })
        if (data?.success) {
          successCount++
          totalDeducted += Number(data.amount_deducted) || 0
        } else {
          errors.push(`Siège ${seat.label} : ${error?.message ?? data?.error ?? 'refusé'}`)
        }
      }
    }

    setProcessing(false)
    setShowActionDialog(false)
    setSelectedSeats([])

    if (successCount > 0) {
      const msg = actionType === 'reprint'
        ? `Réimpression autorisée au guichet pour ${successCount} ticket(s)`
        : actionType === 'cancel'
          ? `${successCount} ticket(s) annulé(s) — ${totalDeducted.toLocaleString('fr-CI')} F déduits. Les guichets le verront à leur prochaine synchronisation.`
          : `${successCount} siège(s) désactivé(s)`
      toast.success(msg)
      if (scheduleId) await loadSeatMap(scheduleId)
    }
    if (errors.length > 0) {
      toast.error(errors.join('\n'), { duration: 8000 })
    } else if (successCount === 0) {
      toast.error('Aucune action effectuée')
    }
  }

  const getSeatStyle = (seat: EnrichedSeat) => {
    const isSelected = selectedSeats.some(s => s.id === seat.id)
    if (isSelected) return 'bg-red-500 border-red-600 text-white ring-2 ring-red-400 ring-offset-1 scale-105'
    switch (seat.status) {
      case 'occupied':
        if (hasPendingReprint(seat)) return 'bg-blue-100 border-blue-500 text-blue-800 hover:bg-red-100 hover:border-red-300 cursor-pointer'
        return 'bg-slate-200 border-slate-400 text-slate-700 hover:bg-red-100 hover:border-red-300 cursor-pointer'
      case 'online_reserved':
        return 'bg-amber-100 border-amber-400 text-amber-800 hover:bg-red-100 hover:border-red-300 cursor-pointer'
      case 'out_of_service':
        return 'bg-gray-100 border-gray-300 text-gray-400 hover:bg-red-100 hover:border-red-300 cursor-pointer'
      case 'available':
        return 'bg-green-50 border-green-300 text-green-700 hover:bg-red-100 hover:border-red-300 cursor-pointer'
      default:
        return 'bg-white border-slate-200 text-slate-400 cursor-not-allowed'
    }
  }

  const occupiedSelected = selectedSeats.filter(s => s.status === 'occupied' || s.status === 'online_reserved')
  const chosenForCancel = occupiedSelected.flatMap(seat => ticketsForSeat(seat).filter(t => chosenTickets.has(ticketKey(t))))
  const chosenAmount = chosenForCancel.reduce((sum, t) => sum + t.price, 0)
  const reprintableSelected = selectedSeats.filter(s => s.status === 'occupied' && (s.reservation_id || ticketsForSeat(s).length > 0))
  const chosenForReprint = reprintableSelected.flatMap(seat => ticketsForSeat(seat).filter(t => chosenTickets.has(ticketKey(t))))

  const renderSeat = (seat: EnrichedSeat) => {
    const tickets = seatTickets[seat.id] ?? []
    const ticketsTitle = tickets.map(t => `${t.station_name || 'Gare ?'}${t.passenger_name ? ` — ${t.passenger_name}` : ''}`).join(' / ')
    const title = `${seat.label}${ticketsTitle ? ` — ${ticketsTitle}` : seat.passenger_name ? ` — ${seat.passenger_name}` : ''}${seat.status === 'out_of_service' ? ' (HS)' : ''}`
    return (
      <button
        key={seat.id}
        onClick={() => handleSeatClick(seat)}
        title={title}
        className={`relative w-10 h-10 rounded-md border-2 flex items-center justify-center text-[10px] font-bold transition-all ${getSeatStyle(seat)}`}
      >
        {seat.status === 'out_of_service' ? '×' : seat.label}
        {tickets.length > 1 && (
          <span className="absolute -top-1.5 -right-1.5 min-w-4 h-4 px-0.5 rounded-full bg-orange-500 text-white text-[9px] leading-4 text-center">
            {tickets.length}
          </span>
        )}
      </button>
    )
  }
  const canCancel = occupiedSelected.length > 0
  const canReprint = reprintableSelected.length > 0
  const canDeactivate = selectedSeats.length > 0

  if (noSchedule) {
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
        <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md p-6" onClick={e => e.stopPropagation()}>
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-lg font-bold">Gestion des sièges</h2>
            <button onClick={onClose} className="p-1 rounded-lg hover:bg-gray-100"><X className="w-5 h-5" /></button>
          </div>
          <div className="text-center py-8">
            <AlertTriangle className="w-12 h-12 text-amber-500 mx-auto mb-3" />
            <p className="text-gray-600">Aucun trajet actif aujourd'hui pour le bus <strong>{busRegistration}</strong>.</p>
            <p className="text-sm text-gray-500 mt-2">La gestion des sièges n'est possible que lorsqu'un trajet est programmé.</p>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-4xl max-h-[90vh] flex flex-col" onClick={e => e.stopPropagation()}>
        {/* Header */}
        <div className="flex items-center justify-between p-5 border-b">
          <div>
            <h2 className="text-lg font-bold text-gray-900">Gestion des sièges — {busRegistration}</h2>
            {scheduleInfo && <p className="text-sm text-gray-500 mt-0.5">{scheduleInfo}</p>}
            {departures.length > 1 && (
              <div className="mt-2">
                <p className="text-xs font-semibold text-[#B45309] mb-1">Ce car a {departures.length} départs ce jour-là : choisissez le départ</p>
                <div className="flex flex-wrap gap-1.5">
                  {departures.map(d => (
                    <button
                      key={d.id}
                      onClick={() => chooseDeparture(d)}
                      className="px-2.5 py-1 rounded-lg border text-xs font-semibold"
                      style={d.id === scheduleId
                        ? { backgroundColor: '#0B7439', borderColor: '#0B7439', color: '#fff' }
                        : { backgroundColor: '#fff', borderColor: '#D1DDD5', color: '#1A2E22' }}
                    >
                      {d.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
          <button onClick={onClose} className="p-2 rounded-lg hover:bg-gray-100 transition-colors"><X className="w-5 h-5" /></button>
        </div>

        {/* Content */}
        <div className="flex-1 overflow-auto p-5">
          {loading ? (
            <div className="flex items-center justify-center py-16">
              <Loader2 className="w-8 h-8 animate-spin text-[#0B7439]" />
            </div>
          ) : seatMap ? (
            <div className="space-y-4">
              {/* Stats */}
              <div className="grid grid-cols-4 gap-3">
                <div className="bg-green-50 rounded-xl p-3 text-center">
                  <div className="text-xl font-bold text-green-700">{seatMap.available_count}</div>
                  <div className="text-xs text-green-600">Disponibles</div>
                </div>
                <div className="bg-slate-100 rounded-xl p-3 text-center">
                  <div className="text-xl font-bold text-slate-700">{seatMap.occupied_count}</div>
                  <div className="text-xs text-slate-500">Vendus</div>
                </div>
                <div className="bg-gray-100 rounded-xl p-3 text-center">
                  <div className="text-xl font-bold text-gray-500">{seatMap.out_of_service_count}</div>
                  <div className="text-xs text-gray-400">HS</div>
                </div>
                <div className="bg-amber-50 rounded-xl p-3 text-center">
                  <div className="text-xl font-bold text-amber-700">
                    {seatMap.total_seats > 0 ? Math.round((seatMap.occupied_count / seatMap.total_seats) * 100) : 0}%
                  </div>
                  <div className="text-xs text-amber-600">Remplissage</div>
                </div>
              </div>

              {/* Legend */}
              <div className="flex flex-wrap gap-3 text-xs px-1">
                <span className="flex items-center gap-1"><span className="w-3 h-3 rounded bg-green-50 border border-green-300" /> Disponible</span>
                <span className="flex items-center gap-1"><span className="w-3 h-3 rounded bg-slate-200 border border-slate-400" /> Vendu</span>
                <span className="flex items-center gap-1"><span className="w-3 h-3 rounded bg-amber-100 border border-amber-400" /> Reserv. en ligne</span>
                <span className="flex items-center gap-1"><span className="w-3 h-3 rounded bg-gray-100 border border-gray-300" /> Hors service</span>
                <span className="flex items-center gap-1"><span className="w-3 h-3 rounded bg-blue-100 border border-blue-500" /> Réimpression autorisée</span>
                <span className="flex items-center gap-1"><span className="w-3 h-3 rounded bg-red-500 border border-red-600" /> Selection</span>
                <span className="flex items-center gap-1"><span className="w-3 h-3 rounded-full bg-orange-500" /> Vendu par plusieurs gares (bus partagé)</span>
              </div>

              {/* Seat Grid */}
              <div className="border rounded-xl p-4 overflow-x-auto bg-slate-50">
                <div className="flex flex-col items-center gap-1.5 min-w-fit">
                  {/* Driver */}
                  <div className="flex items-center justify-center bg-slate-800 rounded-lg py-1.5 px-4 mb-2">
                    <span className="text-white text-xs font-semibold">CONDUCTEUR</span>
                  </div>

                  {seatMap.enriched_layout.filter(r => r.seats.some(s => s.side !== 'back')).map((row: EnrichedRow) => {
                    const leftSeats = row.seats.filter(s => s.side === 'left')
                    const rightSeats = row.seats.filter(s => s.side === 'right')
                    return (
                      <div key={row.row} className="flex items-center gap-1">
                        <span className="text-[10px] text-slate-400 w-4 text-right">{row.row}</span>
                        <div className="flex gap-1">
                          {leftSeats.map(renderSeat)}
                        </div>
                        <div className="w-5" />
                        <div className="flex gap-1">
                          {rightSeats.map(renderSeat)}
                        </div>
                      </div>
                    )
                  })}

                  {/* Back row */}
                  {seatMap.enriched_layout.filter(r => r.seats.every(s => s.side === 'back')).map((row: EnrichedRow) => (
                    <div key={`back-${row.row}`} className="flex gap-1 mt-2 border-t pt-2 border-dashed border-slate-300">
                      {row.seats.map(renderSeat)}
                    </div>
                  ))}
                </div>
              </div>

              {/* Pending reprint authorizations */}
              {pendingReprints.length > 0 && (
                <div className="border border-blue-200 bg-blue-50 rounded-xl p-3">
                  <div className="text-sm font-medium text-blue-900 mb-2 flex items-center gap-2">
                    <Printer className="w-4 h-4" />
                    Réimpressions autorisées, en attente au guichet ({pendingReprints.length})
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {pendingReprints.map(r => (
                      <span key={r.id} className="inline-flex items-center gap-1.5 pl-2 pr-1 py-0.5 bg-white border border-blue-300 text-blue-900 rounded-md text-xs" title={r.reason ?? undefined}>
                        Siège {r.seat_label}{reprintStation(r) ? ` — ${reprintStation(r)}` : ''}
                        <button
                          onClick={() => handleRevokeReprint(r.id)}
                          disabled={revokingId === r.id}
                          className="p-0.5 rounded hover:bg-blue-100 disabled:opacity-50"
                          title="Retirer l'autorisation"
                        >
                          {revokingId === r.id ? <Loader2 className="w-3 h-3 animate-spin" /> : <X className="w-3 h-3" />}
                        </button>
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="text-center py-12 text-gray-500">Impossible de charger le plan des sièges.</div>
          )}
        </div>

        {/* Footer actions */}
        {selectedSeats.length > 0 && (
          <div className="border-t p-4 bg-gray-50 rounded-b-2xl">
            <div className="flex items-center justify-between">
              <div className="text-sm">
                <span className="font-medium text-gray-700">{selectedSeats.length} siège(s) sélectionné(s)</span>
                {occupiedSelected.length > 0 && (
                  <span className="text-gray-500 ml-2">
                    ({occupiedSelected.reduce((s, seat) => s + seat.price, 0).toLocaleString('fr-CI')} F)
                  </span>
                )}
              </div>
              <div className="flex gap-2">
                <button
                  onClick={() => setSelectedSeats([])}
                  className="px-3 py-2 text-sm rounded-lg border border-gray-300 hover:bg-gray-100 transition-colors"
                >
                  Tout desélectionner
                </button>
                {canReprint && (
                  <button
                    onClick={() => openAction('reprint')}
                    className="px-4 py-2 text-sm rounded-lg bg-blue-600 text-white hover:bg-blue-700 transition-colors flex items-center gap-2"
                  >
                    <Printer className="w-4 h-4" />
                    Autoriser réimpression ({reprintableSelected.length})
                  </button>
                )}
                {canCancel && (
                  <button
                    onClick={() => openAction('cancel')}
                    className="px-4 py-2 text-sm rounded-lg bg-amber-500 text-white hover:bg-amber-600 transition-colors flex items-center gap-2"
                  >
                    <XCircle className="w-4 h-4" />
                    Annuler ({occupiedSelected.length})
                  </button>
                )}
                {canDeactivate && (
                  <button
                    onClick={() => openAction('deactivate')}
                    className="px-4 py-2 text-sm rounded-lg bg-red-600 text-white hover:bg-red-700 transition-colors flex items-center gap-2"
                  >
                    <Ban className="w-4 h-4" />
                    Désactiver ({selectedSeats.length})
                  </button>
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Confirm dialog */}
      {showActionDialog && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4" onClick={() => setShowActionDialog(false)}>
          <div className="bg-white rounded-xl shadow-2xl w-full max-w-md p-6" onClick={e => e.stopPropagation()}>
            <div className="flex items-center gap-3 mb-4">
              {actionType === 'reprint' ? (
                <div className="w-10 h-10 rounded-full bg-blue-100 flex items-center justify-center">
                  <Printer className="w-5 h-5 text-blue-600" />
                </div>
              ) : actionType === 'cancel' ? (
                <div className="w-10 h-10 rounded-full bg-amber-100 flex items-center justify-center">
                  <XCircle className="w-5 h-5 text-amber-600" />
                </div>
              ) : (
                <div className="w-10 h-10 rounded-full bg-red-100 flex items-center justify-center">
                  <Ban className="w-5 h-5 text-red-600" />
                </div>
              )}
              <div>
                <h3 className="font-bold text-gray-900">
                  {actionType === 'reprint'
                    ? 'Autoriser la réimpression'
                    : actionType === 'cancel' ? 'Confirmer l\'annulation' : 'Confirmer la désactivation'}
                </h3>
                <p className="text-sm text-gray-500">
                  {actionType === 'reprint'
                    ? 'Le guichet de la gare de chaque ticket coché pourra le réimprimer une fois, marqué DUPLICATA.'
                    : actionType === 'cancel'
                      ? 'Les tickets cochés seront annulés et leur montant déduit des recettes de leur gare (guichet, admin, DAF).'
                      : `${selectedSeats.length} siège(s) seront marqués hors service et ne pourront plus être vendus.`
                  }
                </p>
              </div>
            </div>

            {actionType === 'reprint' && reprintableSelected.length > 0 && (
              <div className="bg-blue-50 border border-blue-200 rounded-lg p-3 mb-4">
                <div className="text-sm font-medium text-blue-800 mb-2">Tickets à réimprimer :</div>
                <div className="space-y-3 max-h-64 overflow-y-auto">
                  {reprintableSelected.map(seat => {
                    const tickets = ticketsForSeat(seat)
                    return (
                      <div key={seat.id}>
                        <div className="text-xs font-semibold text-blue-900 mb-1">
                          Siège {seat.label}
                          {tickets.length > 1 && <span className="font-normal"> — vendu {tickets.length} fois (bus partagé), cochez le ticket à réimprimer</span>}
                        </div>
                        {tickets.length === 0 && <div className="text-xs text-gray-500">Aucun ticket trouvé pour ce siège.</div>}
                        <div className="space-y-1">
                          {tickets.map(t => {
                            const key = ticketKey(t)
                            return (
                              <label key={key} className="flex items-start gap-2 rounded-md bg-white border border-blue-200 px-2 py-1.5 cursor-pointer hover:border-blue-400">
                                <input
                                  type="checkbox"
                                  checked={chosenTickets.has(key)}
                                  onChange={() => toggleTicket(key)}
                                  className="mt-0.5 accent-blue-600"
                                />
                                <span className="text-xs text-gray-800 leading-snug">
                                  <span className="font-semibold">{t.station_name || 'Gare inconnue'}</span>
                                  {t.route_name && <span className="text-gray-500"> · {t.route_name}</span>}
                                  <br />
                                  {t.reference && <span className="font-mono">{t.reference} · </span>}
                                  {t.passenger_name && <span>{t.passenger_name} · </span>}
                                  <span className="font-medium">{t.price.toLocaleString('fr-CI')} F</span>
                                </span>
                              </label>
                            )
                          })}
                        </div>
                      </div>
                    )
                  })}
                </div>
                <div className="text-sm font-bold text-blue-900 mt-3">
                  {chosenForReprint.length} ticket(s) à réimprimer
                </div>
              </div>
            )}

            {actionType === 'cancel' && occupiedSelected.length > 0 && (
              <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 mb-4">
                <div className="text-sm font-medium text-amber-800 mb-2">Tickets à annuler :</div>
                <div className="space-y-3 max-h-64 overflow-y-auto">
                  {occupiedSelected.map(seat => {
                    const tickets = ticketsForSeat(seat)
                    return (
                      <div key={seat.id}>
                        <div className="text-xs font-semibold text-amber-900 mb-1">
                          Siège {seat.label}
                          {tickets.length > 1 && <span className="font-normal"> — vendu {tickets.length} fois (bus partagé), cochez le ticket à annuler</span>}
                        </div>
                        {tickets.length === 0 && <div className="text-xs text-gray-500">Aucun ticket trouvé pour ce siège.</div>}
                        <div className="space-y-1">
                          {tickets.map(t => {
                            const key = ticketKey(t)
                            return (
                              <label key={key} className="flex items-start gap-2 rounded-md bg-white border border-amber-200 px-2 py-1.5 cursor-pointer hover:border-amber-400">
                                <input
                                  type="checkbox"
                                  checked={chosenTickets.has(key)}
                                  onChange={() => toggleTicket(key)}
                                  className="mt-0.5 accent-amber-600"
                                />
                                <span className="text-xs text-gray-800 leading-snug">
                                  <span className="font-semibold">{t.station_name || 'Gare inconnue'}</span>
                                  {t.route_name && <span className="text-gray-500"> · {t.route_name}</span>}
                                  <br />
                                  {t.reference && <span className="font-mono">{t.reference} · </span>}
                                  {t.passenger_name && <span>{t.passenger_name} · </span>}
                                  <span className="font-medium">{t.price.toLocaleString('fr-CI')} F</span>
                                </span>
                              </label>
                            )
                          })}
                        </div>
                      </div>
                    )
                  })}
                </div>
                <div className="text-sm font-bold text-amber-900 mt-3">
                  {chosenForCancel.length} ticket(s) · Montant à déduire : {chosenAmount.toLocaleString('fr-CI')} F
                </div>
              </div>
            )}

            <div className="mb-4">
              <label className="block text-sm font-medium text-gray-700 mb-1">Motif *</label>
              <textarea
                value={reason}
                onChange={e => setReason(e.target.value)}
                rows={3}
                placeholder="Indiquez le motif de cette action..."
                className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:ring-2 focus:ring-[#0B7439] focus:border-transparent"
              />
            </div>

            <div className="flex gap-2">
              <button
                onClick={() => setShowActionDialog(false)}
                className="flex-1 px-4 py-2 text-sm rounded-lg border border-gray-300 hover:bg-gray-50"
              >
                Retour
              </button>
              <button
                onClick={executeAction}
                disabled={processing || !reason.trim()
                  || (actionType === 'cancel' && chosenForCancel.length === 0)
                  || (actionType === 'reprint' && chosenForReprint.length === 0)}
                className={`flex-1 px-4 py-2 text-sm rounded-lg text-white flex items-center justify-center gap-2 ${
                  actionType === 'reprint'
                    ? 'bg-blue-600 hover:bg-blue-700 disabled:bg-blue-300'
                    : actionType === 'cancel'
                      ? 'bg-amber-500 hover:bg-amber-600 disabled:bg-amber-300'
                      : 'bg-red-600 hover:bg-red-700 disabled:bg-red-300'
                }`}
              >
                {processing ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle className="w-4 h-4" />}
                {processing ? 'En cours...' : 'Confirmer'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
