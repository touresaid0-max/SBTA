import Dexie, { type Table } from 'dexie';
import type { QueueStatus } from '@/services/offline/queueRules';

export type SyncOp = 'insert' | 'update' | 'delete';
export type SyncStatus = QueueStatus;

export interface SeatAllocation {
  station_id: string;
  station_name: string;
  seat_from: number;
  seat_to: number;
}

export interface SeatTransfer {
  from_station_id: string;
  to_station_id: string;
  seat_from: number;
  seat_to: number;
  seats?: number[];
  transferred_at: string;
  transferred_by?: string;
}

/**
 * Convoy of a departure (17/12/2026): the amount and the expenses typed in the Convoi screen.
 * The convoy takes the first seats of the bus; seats_from / seats_capacity of the departure are
 * those of the seats LEFT, the ones the guichet may sell.
 */
export interface DepartConvoy {
  passengers: number;
  amount: number;
  ratio: number;
  carburant: number;
  peage: number;
  autres: number;
  /** Return leg of a round trip: its amount and expenses are counted once, on the outward leg */
  is_return?: boolean;
}

export interface DepartRecord {
  id: string;
  departure_number: number;
  route_id: string;
  route_name?: string;
  route_number: number;
  bus_id: string;
  bus_plate?: string;
  bus_name?: string;
  driver_id: string;
  driver_name?: string;
  /** Change of bus made offline: the server puts the passengers back once it is sent (01/01/2027) */
  reseat_after_bus_change?: boolean;
  convoyeur_id?: string;
  convoyeur_name?: string;
  apprenti_id?: string;
  apprenti_name?: string;
  departure_datetime: string;
  departure_date: string;
  departure_time: string;
  is_ac: boolean;
  /** « Non climatisé » ticked at the creation (or changed at the sale): the tarif non climatisé
   *  applies; unset or false: climatisé, the tarif standard applies */
  is_no_ac?: boolean;
  is_ramassage?: boolean;
  ramassage_notified?: boolean;
  /** Re-opened by the admin after it was closed (server: schedules.admin_reactivated_at) */
  reopened_at?: string | null;
  company_id?: string;
  status: string;
  /** LAST seat number (not the number of seats): seats are sold from seats_from to seats_total */
  seats_total: number;
  /** First seat number (bus setting « vendu à partir de ») */
  seats_from: number;
  /** Number of seats (the server's schedules.seats_total). Set by the code that writes seats_total */
  seats_capacity?: number;
  seats_sold: number;
  seat_allocations?: SeatAllocation[];
  seat_transfers?: SeatTransfer[];
  station_id: string;
  station_name?: string;
  arrival_station_id?: string;
  counter_id?: string;
  source?: string;
  other_station_id?: string;
  other_station_name?: string;
  cloture: boolean;
  cloture_at?: string;
  cloture_by?: string;
  mt_ticket: number;
  mt_bagage: number;
  tot_depense: number;
  solde: number;
  caisse: number;
  breakdown_transfer: number;
  confirmed: boolean;
  cancelled: boolean;
  /** Set on the departure of a convoy */
  convoy?: DepartConvoy;
  created_at: string;
  updated_at: string;
  synced?: boolean;
}

export interface TicketRecord {
  id: string;
  depart_id: string;
  ticket_number: string;
  bus_plate?: string;
  seat_number: number;
  seat_numbers: string[];
  destination: string;
  destination_id?: string;
  passenger_name: string;
  passenger_phone: string;
  price: number;
  original_price: number;
  is_reduced: boolean;
  is_reported: boolean;
  is_ac: boolean;
  print_ticket: boolean;
  payment_method: string;
  status: string;
  printed?: boolean;
  printed_at?: string;
  /** Sent to the printer at least once (kept on the device only, never cleared): printed again
   *  by « Reprendre l'impression », the ticket carries DUPLICATA. A ticket unmarked after a printer
   *  that did not answer in time may still have come out (16/12/2026, Adjamé, guichet HUGUES:
   *  seats 25 and 49 of departure 15 printed twice without DUPLICATA). */
  print_sent?: boolean;
  /** Sold on this device (kept on the device only): with print_ticket and not printed yet, the
   *  guichetier can still print it, without the admin's authorization (see neverPrinted) */
  sold_here?: boolean;
  loyalty_card_number?: string;
  loyalty_name?: string;
  /** Station of the counter that sold the ticket: on a shared departure the ticket counts for it
   *  (bordereaux, clôture), as in the reports. Set at the sale, or read from the server. */
  sold_station_id?: string | null;
  /** Moved to a free seat offline after a change of bus: told if the server gives another one */
  reseat_note?: boolean;
  created_at: string;
  updated_at: string;
  synced?: boolean;
}

export interface BagageRecord {
  id: string;
  depart_id: string;
  bagage_number: string;
  ticket_id?: string;
  ticket_number?: string;
  linked_seat_number?: number | string;
  with_ticket: boolean;
  with_ticket_report: boolean;
  price: number;
  destination: string;
  description: string;
  car_plate: string;
  owner_name: string;
  owner_phone: string;
  print_bagage: boolean;
  declared_value: number;
  station_id?: string;
  counter_id?: string;
  payment_status: 'paye' | 'en_attente';
  paid_at?: string;
  paid_by?: string;
  /** Guichetier who sold it (user id): the Recette bagage screen counts his own baggage */
  sold_by?: string;
  created_at: string;
  updated_at: string;
  synced?: boolean;
}

export interface DepenseRecord {
  id: string;
  depart_id: string;
  type: string;
  label: string;
  amount: number;
  description: string;
  station_id: string;
  bus_id?: string;
  counter_id?: string;
  expense_date: string;
  created_at: string;
  updated_at: string;
  synced?: boolean;
}

export interface ReferentielRecord {
  key: string;
  /** convois_master / convois_list: lists of the convoy screen, kept for working offline */
  type: 'lignes' | 'vehicules' | 'chauffeurs' | 'tarifs' | 'gares' | 'route_city_stops' | 'route_secondary_stations' | 'convois_master' | 'convois_list' | 'ramassage_list' | 'ramassage_report' | 'counter_courier_destinations';
  data: unknown;
  updated_at: string;
}

export interface SyncQueueItem {
  id?: number;
  entity: string;
  op: SyncOp;
  payload: Record<string, unknown>;
  created_at: string;
  tries: number;
  status: SyncStatus;
  last_error?: string;
  /** When the operation was last marked 'syncing' (being sent) */
  sending_since?: string;
  /** Guichetier logged in on the device when the operation was made: only his server session sends it */
  user_id?: string;
  /** Kept on the device only, never sent (e.g. the convoy row shown until it reaches the server) */
  meta?: Record<string, unknown>;
  /** Abandoned operation: why, when and by whom (kept as a trace, never sent) */
  abandon_reason?: string;
  abandoned_at?: string;
  abandoned_by?: string;
}

export interface TransferLogRecord {
  id: string;
  source_depart_id: string;
  target_depart_id?: string;
  route_id?: string;
  old_bus_id?: string;
  new_bus_id?: string;
  old_bus_plate?: string;
  new_bus_plate?: string;
  old_capacity: number;
  new_capacity: number;
  transferred_count: number;
  retained_count: number;
  transfer_reason: string;
  ticket_ids: string[];
  transferred_by?: string;
  transferred_at: string;
  status: 'completed' | 'pending';
}

export interface PendingTransferRecord {
  id: string;
  source_depart_id: string;
  route_id?: string;
  station_id?: string;
  counter_id?: string;
  old_bus_id?: string;
  new_bus_id?: string;
  old_bus_plate?: string;
  new_bus_plate?: string;
  old_capacity: number;
  new_capacity: number;
  surplus_count: number;
  ticket_ids: string[];
  ticket_data: TicketRecord[];
  created_by?: string;
  created_at: string;
  applied_to_depart_id?: string;
  applied_at?: string;
  status: 'pending' | 'applied' | 'cancelled';
}

export interface SessionRecord {
  id: string;
  user_id: string;
  email: string;
  full_name: string;
  role: string;
  station_id: string;
  station_name: string;
  counter_id?: string;
  counter_number?: string;
  courrier_enabled?: boolean;
  assigned_route_ids?: string[];
  login_at: string;
  offline: boolean;
  /** @deprecated Unsalted SHA-256 of earlier versions: never read, erased when found (audit M8). */
  password_hash?: string;
  tpe_pos_enabled?: boolean;
  tpe_mode?: 'sans_guichet' | 'avec_guichet';
}

export type PrintBackend = 'webserial' | 'webusb' | 'qztray' | 'browser';

export interface PrintSettings {
  id: string;
  backend: PrintBackend;
  printer_name?: string;
  width_mm: 58 | 80;
  header_lines: string[];
  footer_lines: string[];
  auto_cut: boolean;
  qz_host: string;
  qz_port: number;
}

class POSDatabase extends Dexie {
  departs!: Table<DepartRecord, string>;
  tickets!: Table<TicketRecord, string>;
  bagages!: Table<BagageRecord, string>;
  depenses!: Table<DepenseRecord, string>;
  referentiels!: Table<ReferentielRecord, string>;
  sync_queue!: Table<SyncQueueItem, number>;
  session!: Table<SessionRecord, string>;
  print_settings!: Table<PrintSettings, string>;
  transfer_logs!: Table<TransferLogRecord, string>;
  pending_transfers!: Table<PendingTransferRecord, string>;

  constructor() {
    super('pos_guichet_db');
    this.version(1).stores({
      departs: 'id, route_id, bus_id, driver_id, station_id, departure_datetime, status, synced',
      tickets: 'id, depart_id, status, created_at, synced',
      bagages: 'id, depart_id, ticket_id, created_at, synced',
      depenses: 'id, station_id, depart_id, type, created_at, synced',
      referentiels: 'key, type, updated_at',
      sync_queue: '++id, entity, status, created_at, tries',
      session: 'id, user_id, station_id',
      print_settings: 'id',
    });
    this.version(2).stores({
      departs: 'id, route_id, bus_id, driver_id, station_id, counter_id, departure_datetime, status, synced',
      tickets: 'id, depart_id, status, created_at, synced',
      bagages: 'id, depart_id, ticket_id, created_at, synced',
      depenses: 'id, station_id, depart_id, type, created_at, synced',
      referentiels: 'key, type, updated_at',
      sync_queue: '++id, entity, status, created_at, tries',
      session: 'id, user_id, station_id',
      print_settings: 'id',
    });
    this.version(3).stores({
      departs: 'id, route_id, bus_id, driver_id, station_id, counter_id, departure_datetime, status, synced',
      tickets: 'id, depart_id, status, created_at, synced',
      bagages: 'id, depart_id, ticket_id, created_at, synced',
      depenses: 'id, station_id, depart_id, type, created_at, synced',
      referentiels: 'key, type, updated_at',
      sync_queue: '++id, entity, status, created_at, tries',
      session: 'id, user_id, station_id',
      print_settings: 'id',
      transfer_logs: 'id, source_depart_id, target_depart_id, transferred_at, status',
      pending_transfers: 'id, source_depart_id, route_id, station_id, status',
    });
  }
}

export const db = new POSDatabase();
