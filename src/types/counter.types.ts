export type ChargeType = 'ration' | 'carburant_complement' | 'peage' | 'autres'

export interface CounterCharge {
  id:               string
  schedule_id:      string
  counter_id:       string
  station_id:       string
  bus_id:           string
  charge_date:      string
  charge_type:      ChargeType
  description:      string | null
  amount:           number
  created_by:       string
  validated_by:     string | null
  validated_at:     string | null
  status:           'en_attente' | 'valide' | 'rejete'
  rejection_reason: string | null
  receipt_url:      string | null
  created_at:       string
}

export interface ScheduleReceiptSummary {
  schedule_id:         string
  departure_datetime:  string
  status:              string
  counter_id:          string | null
  departure_number:    number | null
  departure_date:      string | null
  counter_name:        string | null
  station_id:          string | null
  station_name:        string | null
  route_id:            string
  route_name:          string
  origin_city:         string
  destination_city:    string
  base_price:          number
  bus_id:              string
  registration_number: string
  capacity:            number
  driver_name:         string
  seats_sold:          number
  seats_remaining:     number
  total_ticket_amount: number
  total_baggage:       number
  total_charges:       number
  total_rations:       number
  total_carburant:     number
  total_peages:        number
  total_autres:        number
  convoy_amount:       number
  solde_ticket:        number
  sold_seat_numbers:   string[]
  is_ramassage:        boolean
  ramassage_amount:    number
}

export interface DailyCounterReport {
  counter_id:          string
  departure_date:      string
  counter_number:      number
  station_name:        string
  route_name:          string
  total_departures:    number
  total_seats_sold:    number
  total_ticket_amount: number
  total_charges:       number
  total_solde:         number
  total_baggage:       number
  total_ramassage:     number
  departures_detail: Array<{
    schedule_id:         string
    departure_number:    number
    registration_number: string
    driver_name:         string
    seats_sold:          number
    total_ticket:        number
    total_charges:       number
    solde_ticket:        number
    total_baggage:       number
  }>
}

export interface BordereauDestinationGroup {
  destination:   string
  seats_sold:    number
  unit_price:    number
  amount:        number
  seat_numbers:  string[]
}

export interface BordereauDepartData {
  station_name:        string
  departure_number:    number
  route_name:          string
  departure_date:      string
  departure_time:      string
  registration_number: string
  driver_name:         string
  total_seats:         number
  seats_sold:          number
  seats_remaining:     number
  destination:         string
  unit_price:          number
  total_ticket_amount: number
  total_charges:       number
  total_rations:       number
  total_carburant:     number
  total_peages:        number
  total_autres:        number
  convoy_amount:       number
  is_convoy:           boolean
  /** Passengers of the convoy, on a departure with tickets sold on its remaining seats */
  convoy_passengers?:  number
  solde_ticket:        number
  total_baggage:       number
  sold_seat_numbers:   string[]
  destination_groups:  BordereauDestinationGroup[]
  print_date:          string
  print_time:          string
}

export interface BordereauRecettesData {
  station_name:  string
  station_code:  string
  route_name:    string
  date_from:     string
  date_to:       string
  print_date:    string
  print_time:    string
  rows: Array<{
    station_name:        string
    route_name:          string
    departure_date:      string
    registration_number: string
    departure_number:    number
    seats_sold:          number
    total_ticket:        number
    total_rations:       number
    total_carburant:     number
    total_peages:        number
    total_autres:        number
    total_charges:       number
    solde_ticket:        number
    total_baggage:       number
    /**
     * Convoy of this departure (17/12/2026): its amount is part of total_ticket, its expenses of
     * total_charges; seats_sold counts the tickets only. `counted_on_outward`: return leg of a round
     * trip, whose amount and expenses are counted on the outward leg.
     */
    convoy?: {
      passengers: number
      amount:     number
      charges:    number
      ticket_amount: number
      seat_numbers:  string[]
      counted_on_outward?: boolean
    }
  }>
  totals: {
    departures:      number
    seats_sold:      number
    total_ticket:    number
    total_rations:   number
    total_carburant: number
    total_peages:    number
    total_autres:    number
    total_charges:   number
    solde_ticket:    number
    total_baggage:   number
    /** Absent or 0: no convoy on the bordereau, printed as before */
    convoys?:           number
    convoy_amount?:     number
    convoy_passengers?: number
  }
  /**
   * Ramassages validated at the station on the days of the bordereau (13/12/2026), the same list
   * as the guichet's ramassage report: the bordereau's solde did not count them, the platform's
   * did. Absent: not printed.
   */
  ramassage?: { count: number; amount: number } | null
  /**
   * Operations of this guichet not yet on the server when printing (14/12/2026): the bordereau
   * counts them, the platform does not yet. Printed as a warning when above 0.
   */
  unsent?: number
  /**
   * Departures of the same days (and line, when filtered) left unticked (29/12/2026): the
   * bordereau of DIVO for 21/12 had 50 departures out of 59 and nothing on the paper said so.
   * Printed as « BORDEREAU INCOMPLET » when count is above 0.
   */
  missing?: { count: number; expected: number; solde: number; baggage: number } | null
}

export interface BordereauRamassageData {
  station_name:        string
  departure_number:    number
  route_name:          string
  departure_date:      string
  departure_time:      string
  registration_number: string
  driver_name:         string
  total_seats:         number
  seats_sold:          number
  seats_remaining:     number
  destination:         string
  unit_price:          number
  total_ticket_amount: number
  total_charges:       number
  solde_ticket:        number
  total_baggage:       number
  ramassage_amount:    number
  sold_seat_numbers:   string[]
  print_date:          string
  print_time:          string
}

/** « Bordereau de la journée »: the whole station, one block per agent (30/12/2026) */
export interface DayBordereauAgent {
  id:           string
  name:         string
  /** First sale of the agent (ISO), to list the agents in the order they started */
  start:        string
  /** Hours of the first and last sale, HH:MM */
  from:         string
  to:           string
  /** Numbers of the departures not closed yet */
  open_numbers: number[]
  rows:         BordereauRecettesData['rows']
  totals:       BordereauRecettesData['totals']
}

export interface DayBordereauData {
  station_name: string
  /** DD/MM/YYYY */
  day:          string
  agents:       DayBordereauAgent[]
  totals:       BordereauRecettesData['totals']
  /** Departures not closed yet: their figures may still change */
  open:         number
  ramassage:    { count: number; amount: number }
  /** Operations of this device not sent yet: they are NOT in the figures, read on the server */
  unsent:       number
  printed_by:   string
  print_date:   string
  print_time:   string
}
