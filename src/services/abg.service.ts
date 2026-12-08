import { supabase } from './supabase'

// The server answers at most 1 000 rows per request, without any error: a month of Agboville
// tickets (17 555 in November 2026) came back cut, and most departures showed 0 F of revenue.
// Rows are read page by page, in a stable order, until a page comes back empty: the server may
// cut a page below PAGE_SIZE, so a short page does not prove the end.
const PAGE_SIZE = 1000

async function readAllPages<T>(
  page: (from: number, to: number) => PromiseLike<{ data: unknown[] | null; error: unknown }>,
): Promise<T[]> {
  const all: T[] = []
  for (;;) {
    const { data, error } = await page(all.length, all.length + PAGE_SIZE - 1)
    if (error) throw error
    const rows = (data ?? []) as T[]
    if (rows.length === 0) return all
    all.push(...rows)
  }
}

export interface Bordereau {
  id: string
  bordereau_date: string
  guichet_src_id: string | null
  gare_label: string
  segment_code: string | null
  societe_code: string
  source: 'auto' | 'import'
  schedule_id: string | null
  total_tickets: number
  total_seats: number
  total_mt_ticket: number
  total_depense_pr: number
  total_solde: number
  total_baggage: number
  status: 'recu' | 'verifie' | 'ecart'
  ecart_comment: string | null
  verified_by: string | null
  verified_at: string | null
  created_at: string
  updated_at: string
}

export interface BordereauLigne {
  id: string
  bordereau_id: string
  car_matricule: string
  departure_number: number | null
  seats: number
  mt_ticket: number
  depense_pr: number
  solde_ticket: number
  bagage: number
}

export interface AbgSociete {
  id: string
  code: string
  name: string
  sub_group: string | null
  is_active: boolean
}

export interface AbgSegment {
  id: string
  code: string
  label: string
  origin_city: string
  destination_city: string
  is_active: boolean
}

export interface AbgGuichetSrc {
  id: string
  station_id: string
  societe_id: string
  gare_label: string
  is_active: boolean
}

export interface DailyConsolidation {
  date: string
  gare_label: string
  societe_code: string
  segment_code: string | null
  nb_bordereaux: number
  total_seats: number
  recettes_totales: number
  depense_pr: number
  rations: number
  gasoil: number
  peages: number
  autres_depenses: number
  resultats: number
  bagage_total: number
  cars_liste: string | null
}

export interface WeeklyConsolidation {
  semaine: string
  societe_code: string
  libelle: string
  total_seats: number
  recettes: number
  depense_pr: number
  rations: number
  gasoil: number
  peages: number
  autres_depenses: number
  resultats: number
  bagage_total: number
}

export interface MonthlyConsolidation {
  mois: string
  societe_code: string
  segment_code: string | null
  semaine_mois: string
  recettes: number
  depenses: number
  resultats: number
  bagage_total: number
  total_seats: number
}

export interface AnnualConsolidation {
  annee: string
  mois_num: string
  mois_label: string
  societe_code: string
  segment_code: string | null
  recettes: number
  depenses: number
  resultats: number
  bagage_total: number
  total_seats: number
}

export async function fetchBordereaux(filters?: {
  gare?: string
  societe?: string
  segment?: string
  status?: string
  dateFrom?: string
  dateTo?: string
}): Promise<Bordereau[]> {
  let q = supabase
    .from('abg_bordereaux')
    .select('*')
    .order('bordereau_date', { ascending: false })
    .order('created_at', { ascending: false })

  if (filters?.gare) q = q.eq('gare_label', filters.gare)
  if (filters?.societe) q = q.eq('societe_code', filters.societe)
  if (filters?.segment) q = q.eq('segment_code', filters.segment)
  if (filters?.status) q = q.eq('status', filters.status)
  if (filters?.dateFrom) q = q.gte('bordereau_date', filters.dateFrom)
  if (filters?.dateTo) q = q.lte('bordereau_date', filters.dateTo)

  const { data, error } = await q
  if (error) throw error
  return data ?? []
}

export async function fetchBordereauLignes(bordereauId: string): Promise<BordereauLigne[]> {
  const { data, error } = await supabase
    .from('abg_bordereau_lignes')
    .select('*')
    .eq('bordereau_id', bordereauId)
    .order('car_matricule')
  if (error) throw error
  return data ?? []
}

export async function fetchSocietes(): Promise<AbgSociete[]> {
  // 1. Fetch companies (has hierarchy via parent_id / is_group)
  const { data: companies, error: err1 } = await supabase
    .from('companies')
    .select('id, code, name, parent_id, is_group, is_active')
    .order('code')
  if (err1) throw err1

  // Build parent-id → parent-code map
  const parentCodeMap = new Map<string, string>()
  for (const c of companies ?? []) parentCodeMap.set(c.id, c.code)

  // Map companies to AbgSociete with sub_group derived from hierarchy:
  //  - a group row gets sub_group = its own code (acts as the group key)
  //  - a child row gets sub_group = its parent's code
  //  - standalone rows get sub_group = null
  const fromCompanies: AbgSociete[] = (companies ?? []).map(c => ({
    id: c.id,
    code: c.code,
    name: c.name,
    sub_group: c.is_group ? c.code : (c.parent_id ? parentCodeMap.get(c.parent_id) ?? null : null),
    is_active: c.is_active,
  }))

  // 2. Fetch abg_societes for entries that exist only there (e.g. AUTRES)
  const { data: abgOnly, error: err2 } = await supabase
    .from('abg_societes')
    .select('*')
    .eq('is_active', true)
    .order('code')
  if (err2) throw err2

  const existingCodes = new Set(fromCompanies.map(s => s.code))
  const extra = (abgOnly ?? []).filter(s => !existingCodes.has(s.code))

  return [...fromCompanies, ...extra]
}

export async function fetchSegments(): Promise<AbgSegment[]> {
  const { data, error } = await supabase
    .from('abg_segments')
    .select('*')
    .eq('is_active', true)
    .order('code')
  if (error) throw error
  return data ?? []
}

export async function fetchGuichetSrcs(): Promise<AbgGuichetSrc[]> {
  const { data, error } = await supabase
    .from('abg_guichet_srcs')
    .select('*')
    .eq('is_active', true)
    .order('gare_label')
  if (error) throw error
  return data ?? []
}

export async function importBordereau(data: {
  bordereau_date: string
  guichet_src_id?: string | null
  gare_label: string
  segment_code?: string
  societe_code: string
  total_tickets?: number
  total_seats?: number
  total_mt_ticket?: number
  total_depense_pr?: number
  total_baggage?: number
  lignes: Array<{
    car_matricule: string
    departure_number?: string
    seats?: number
    mt_ticket?: number
    depense_pr?: number
    bagage?: number
  }>
}): Promise<string> {
  const { data: result, error } = await supabase.rpc('abg_import_bordereau', {
    p_data: data as unknown as Record<string, unknown>,
  })
  if (error) throw error
  return result as string
}

export async function verifyBordereau(
  bordereauId: string,
  action: 'verify' | 'dispute',
  comment?: string
): Promise<{ success?: boolean; error?: string; ecarts?: string[]; status?: string }> {
  const { data, error } = await supabase.rpc('abg_verify_bordereau', {
    p_bordereau_id: bordereauId,
    p_action: action,
    p_comment: comment ?? null,
  })
  if (error) throw error
  return data as { success?: boolean; error?: string; ecarts?: string[]; status?: string }
}

export async function fetchDailyConsolidation(dateFrom?: string, dateTo?: string): Promise<DailyConsolidation[]> {
  let q = supabase.from('abg_daily_consolidation').select('*')
  if (dateFrom) q = q.gte('date', dateFrom)
  if (dateTo) q = q.lte('date', dateTo)
  const { data, error } = await q
  if (error) throw error
  return data ?? []
}

export async function fetchWeeklyConsolidation(): Promise<WeeklyConsolidation[]> {
  const { data, error } = await supabase.from('abg_weekly_consolidation').select('*')
  if (error) throw error
  return data ?? []
}

export async function fetchMonthlyConsolidation(): Promise<MonthlyConsolidation[]> {
  const { data, error } = await supabase.from('abg_monthly_consolidation').select('*')
  if (error) throw error
  return data ?? []
}

export async function fetchAnnualConsolidation(): Promise<AnnualConsolidation[]> {
  const { data, error } = await supabase.from('abg_annual_consolidation').select('*')
  if (error) throw error
  return data ?? []
}

// ============================================================
// Dépenses AO / HAO
// ============================================================

export interface AbgDepense {
  id: string
  date_depense: string
  source_libelle: string
  nature: string
  montant: number
  type_depense: 'AO' | 'HAO'
  categorie: string | null
  societe_code: string | null
  car_matricule: string | null
  gare_label: string | null
  description: string | null
  created_by: string | null
  created_at: string
}

export interface AbgDepenseCategory {
  id: string
  code: string
  label: string
  type_depense: 'AO' | 'HAO'
  is_active: boolean
  sort_order: number
}

export async function fetchDepenses(filters?: {
  type?: string
  categorie?: string
  source?: string
  dateFrom?: string
  dateTo?: string
}): Promise<AbgDepense[]> {
  // Read page by page: past 1 000 expenses the list and its totals were cut without warning.
  return readAllPages<AbgDepense>((rangeFrom, rangeTo) => {
    let q = supabase
      .from('abg_depenses')
      .select('*')
      .order('date_depense', { ascending: false })
      .order('created_at', { ascending: false })
      .order('id')

    if (filters?.type) q = q.eq('type_depense', filters.type)
    if (filters?.categorie) q = q.eq('categorie', filters.categorie)
    if (filters?.source) q = q.eq('source_libelle', filters.source)
    if (filters?.dateFrom) q = q.gte('date_depense', filters.dateFrom)
    if (filters?.dateTo) q = q.lte('date_depense', filters.dateTo)
    return q.range(rangeFrom, rangeTo)
  })
}

export async function fetchDepenseCategories(): Promise<AbgDepenseCategory[]> {
  const { data, error } = await supabase
    .from('abg_depense_categories')
    .select('*')
    .eq('is_active', true)
    .order('type_depense')
    .order('sort_order')
  if (error) throw error
  return data ?? []
}

export async function createDepense(depense: Omit<AbgDepense, 'id' | 'created_by' | 'created_at'>): Promise<AbgDepense> {
  const { data, error } = await supabase
    .from('abg_depenses')
    .insert(depense)
    .select('*')
    .single()
  if (error) throw error
  return data
}

export async function deleteDepense(id: string): Promise<void> {
  const { error } = await supabase.from('abg_depenses').delete().eq('id', id)
  if (error) throw error
}

export async function createDepenseCategory(cat: {
  code: string
  label: string
  type_depense: 'AO' | 'HAO'
}): Promise<AbgDepenseCategory> {
  const { data, error } = await supabase
    .from('abg_depense_categories')
    .insert({ code: cat.code, label: cat.label, type_depense: cat.type_depense, is_active: true, sort_order: 999 })
    .select('*')
    .single()
  if (error) throw error
  return data
}

export async function updateDepenseCategory(id: string, patch: { label?: string; is_active?: boolean; sort_order?: number }): Promise<AbgDepenseCategory> {
  const { data, error } = await supabase
    .from('abg_depense_categories')
    .update(patch)
    .eq('id', id)
    .select('*')
    .single()
  if (error) throw error
  return data
}

export async function deleteDepenseCategory(id: string): Promise<void> {
  const { error } = await supabase.from('abg_depense_categories').delete().eq('id', id)
  if (error) throw error
}

export async function fetchBusesForAbg(): Promise<{ id: string; registration_number: string; model: string | null; manufacturer: string | null; company_id: string | null }[]> {
  const { data, error } = await supabase
    .from('buses')
    .select('id, registration_number, model, manufacturer, company_id')
    .order('registration_number')
  if (error) throw error
  return (data ?? []) as { id: string; registration_number: string; model: string | null; manufacturer: string | null; company_id: string | null }[]
}

// ============================================================
// POS Revenue Tracking (Suivi des recettes)
// ============================================================

export interface PosScheduleRow {
  id: string
  route_id: string | null
  route_name: string | null
  bus_id: string | null
  bus_registration: string | null
  company_id: string | null
  company_code: string | null
  company_parent_id: string | null
  departure_station_id: string | null
  departure_station_name: string | null
  arrival_station_id: string | null
  arrival_station_name: string | null
  departure_number: number | null
  departure_datetime: string
  status: string
  seats_reserved: number
  seats_available: number
  price: number
  segment_code: string | null
  counter_id: string | null
}

export interface AbgSegmentPair {
  code: string
  label: string
  departureStationIds: string[]
  arrivalStationIds: string[]
}

const STATION_ABOBO = '6b93c7fa-06e2-4d90-8b83-aab9c73f5b98'
const STATION_ADJAME = '51000001-0000-0000-0000-000000000001'
const STATION_AGBOVILLE = '61c66685-897b-45a6-bd87-99d2810fb75b'
const STATION_MIRADOR = '5b5a48ba-06a8-4cda-8be1-0f80e9a6d54e'
const STATION_YOPOUGON = '232639e7-86ef-4506-a46f-b0a36868859a'
const STATION_GAGNOA = '6e4fbaa3-836a-4a94-883e-42e6330cd4f0'

// Les 8 trajets de Gestion Agboville (08/12/2026) : seuls ceux-ci sont comptés, partout.
export const ABG_SEGMENTS: AbgSegmentPair[] = [
  { code: 'AGBOVILLE_ADJAME', label: 'Agboville → Adjamé', departureStationIds: [], arrivalStationIds: [] },
  { code: 'ADJAME_MIRADOR_AGBOVILLE', label: 'Adjamé → Agboville', departureStationIds: [], arrivalStationIds: [] },
  { code: 'AGBOVILLE_YOPOUGON', label: 'Agboville → Yopougon', departureStationIds: [], arrivalStationIds: [] },
  { code: 'YOPOUGON_AGBOVILLE', label: 'Yopougon → Agboville', departureStationIds: [], arrivalStationIds: [] },
  { code: 'AGBOVILLE_GAGNOA', label: 'Agboville → Gagnoa', departureStationIds: [], arrivalStationIds: [] },
  { code: 'GAGNOA_AGBOVILLE', label: 'Gagnoa → Agboville', departureStationIds: [], arrivalStationIds: [] },
  { code: 'AGBOVILLE_DIVO', label: 'Agboville → Divo', departureStationIds: [], arrivalStationIds: [] },
  { code: 'DIVO_AGBOVILLE', label: 'Divo → Agboville', departureStationIds: [], arrivalStationIds: [] },
]

// Les gares d'Agboville : nom qui commence par AGBOVILLE (AGBOVILLE-ADJAME, AGBOVILLE-YOPOUGON…)
type StationInfo = { id: string; name: string }
let stationInfoCache: Promise<StationInfo[]> | null = null
function loadStations(): Promise<StationInfo[]> {
  stationInfoCache ??= (async () => {
    const { data, error } = await supabase.from('stations').select('id, name')
    if (error) { stationInfoCache = null; throw error }
    return ((data ?? []) as { id: string; name: string | null }[]).map(st => ({ id: st.id, name: st.name ?? '' }))
  })()
  return stationInfoCache
}
const norm = (v: string) => v.normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase()
async function agbovilleStationIds(): Promise<Set<string>> {
  const ids = new Set<string>([STATION_AGBOVILLE])
  for (const st of await loadStations()) if (norm(st.name).startsWith('AGBOVILLE')) ids.add(st.id)
  return ids
}

/** Le trajet d'un départ, ou null s'il ne fait pas partie des 8 trajets. */
function classifyAgboville(
  s: { departure_station_id: string | null; arrival_station_id: string | null; route_name: string | null },
  agbo: Set<string>, names: Map<string, string>,
): AbgSegmentPair | null {
  const dep = s.departure_station_id, arr = s.arrival_station_id
  const fromAgbo = !!dep && agbo.has(dep), toAgbo = !!arr && agbo.has(arr)
  if (fromAgbo === toAgbo) return null
  const seg = (code: string) => ABG_SEGMENTS.find(x => x.code === code) ?? null
  const depName = norm(dep ? names.get(dep) ?? '' : ''), arrName = norm(arr ? names.get(arr) ?? '' : '')
  const route = norm(s.route_name ?? '')
  const yop = (id: string | null, n: string) => id === STATION_YOPOUGON || /^(GARE )?YOP/.test(n)
  const gagnoa = (id: string | null, n: string) => id === STATION_GAGNOA || n.includes('GAGNOA')
  const divo = (n: string) => n.includes('DIVO')
  const abidjan = (id: string | null, n: string) => id === STATION_ADJAME || id === STATION_ABOBO || id === STATION_MIRADOR
    || n.includes('ADJAME') || n.includes('ABOBO') || n.includes('MIRADOR')
  if (fromAgbo) {
    if (gagnoa(arr, arrName)) return seg('AGBOVILLE_GAGNOA')
    if (divo(arrName)) return seg('AGBOVILLE_DIVO')
    if (depName.includes('YOP') || yop(arr, arrName)) return seg('AGBOVILLE_YOPOUGON')
    if (abidjan(arr, arrName) || (!arr && (route.includes('ABIDJAN') || route.includes('ADJAME')))) return seg('AGBOVILLE_ADJAME')
    return null
  }
  if (gagnoa(dep, depName)) return seg('GAGNOA_AGBOVILLE')
  if (divo(depName)) return seg('DIVO_AGBOVILLE')
  if (yop(dep, depName)) return seg('YOPOUGON_AGBOVILLE')
  if (abidjan(dep, depName)) return seg('ADJAME_MIRADOR_AGBOVILLE')
  return null
}

export async function fetchPosSchedules(filters?: {
  dateFrom?: string
  dateTo?: string
  stationIds?: string[]
  counterIds?: string[]
  segmentCodes?: string[]
}): Promise<PosScheduleRow[]> {
  const activeCodes = filters?.segmentCodes && filters.segmentCodes.length > 0 ? new Set(filters.segmentCodes) : null
  const [agbo, allStations] = await Promise.all([agbovilleStationIds(), loadStations()])
  const allStationNames = new Map(allStations.map(st => [st.id, st.name]))
  const agboList = [...agbo].join(',')
  function matchSegment(s: { departure_station_id: string | null; arrival_station_id: string | null; route_name: string | null }): AbgSegmentPair | null {
    const seg = classifyAgboville(s, agbo, allStationNames)
    return !seg || (activeCodes && !activeCodes.has(seg.code)) ? null : seg
  }

  type ScheduleSelect = {
    id: string; route_id: string | null; route_name: string | null; bus_id: string | null
    departure_station_id: string | null; arrival_station_id: string | null; counter_id: string | null
    departure_number: number | null; departure_datetime: string; status: string
    seats_reserved: number | null; seats_available: number | null; price: number | null
  }
  const schedules = await readAllPages<ScheduleSelect>((rangeFrom, rangeTo) => {
    let q = supabase
      .from('schedules')
      .select(`
        id, route_id, route_name, bus_id, departure_station_id, arrival_station_id, counter_id, departure_number,
        departure_datetime, status, seats_reserved, seats_available, price
      `)
      .order('departure_datetime', { ascending: false })
      .order('id')

    if (filters?.dateFrom) q = q.gte('departure_datetime', filters.dateFrom)
    if (filters?.dateTo) q = q.lte('departure_datetime', filters.dateTo + 'T23:59:59')
    // Seulement les départs qui partent d'une gare d'Agboville ou y arrivent (le serveur trie)
    q = q.or(`departure_station_id.in.(${agboList}),arrival_station_id.in.(${agboList})`)
    if (filters?.stationIds && filters.stationIds.length > 0) q = q.in('departure_station_id', filters.stationIds)
    if (filters?.counterIds && filters.counterIds.length > 0) q = q.in('counter_id', filters.counterIds)
    return q.range(rangeFrom, rangeTo)
  })
  if (schedules.length === 0) return []

  const filteredSchedules = schedules.filter(s => matchSegment(s) !== null)
  if (filteredSchedules.length === 0) return []

  const busIds = [...new Set(filteredSchedules.map(s => s.bus_id).filter(Boolean))] as string[]
  const stationIds = [...new Set([
    ...filteredSchedules.map(s => s.departure_station_id).filter(Boolean),
    ...filteredSchedules.map(s => s.arrival_station_id).filter(Boolean),
  ])] as string[]

  const [busesRes, stationsRes, companiesRes] = await Promise.all([
    busIds.length > 0
      ? supabase.from('buses').select('id, registration_number, company_id').in('id', busIds)
      : Promise.resolve({ data: [], error: null }),
    stationIds.length > 0
      ? supabase.from('stations').select('id, name').in('id', stationIds)
      : Promise.resolve({ data: [], error: null }),
    supabase.from('companies').select('id, code, parent_id'),
  ])

  if (busesRes.error) throw busesRes.error
  if (stationsRes.error) throw stationsRes.error
  if (companiesRes.error) throw companiesRes.error

  const busMap = new Map<string, { registration_number: string; company_id: string | null }>()
  for (const b of (busesRes.data ?? []) as { id: string; registration_number: string; company_id: string | null }[]) {
    busMap.set(b.id, { registration_number: b.registration_number, company_id: b.company_id })
  }

  const stationMap = new Map<string, string>()
  for (const s of (stationsRes.data ?? []) as { id: string; name: string }[]) {
    stationMap.set(s.id, s.name)
  }

  const companyMap = new Map<string, { code: string; parent_id: string | null }>()
  for (const c of (companiesRes.data ?? []) as { id: string; code: string; parent_id: string | null }[]) {
    companyMap.set(c.id, { code: c.code, parent_id: c.parent_id })
  }

  return filteredSchedules.map(s => {
    const bus = s.bus_id ? busMap.get(s.bus_id) : null
    const company = bus?.company_id ? companyMap.get(bus.company_id) : null
    const seg = matchSegment(s)
    return {
      id: s.id,
      route_id: s.route_id,
      route_name: seg?.label ?? s.route_name,
      bus_id: s.bus_id,
      bus_registration: bus?.registration_number ?? null,
      company_id: bus?.company_id ?? null,
      company_code: company?.code ?? null,
      company_parent_id: company?.parent_id ?? null,
      departure_station_id: s.departure_station_id,
      departure_station_name: s.departure_station_id ? stationMap.get(s.departure_station_id) ?? null : null,
      arrival_station_id: s.arrival_station_id ?? null,
      arrival_station_name: s.arrival_station_id ? stationMap.get(s.arrival_station_id) ?? null : null,
      departure_number: s.departure_number,
      departure_datetime: s.departure_datetime,
      status: s.status,
      seats_reserved: s.seats_reserved ?? 0,
      seats_available: s.seats_available ?? 0,
      price: s.price ?? 0,
      segment_code: seg?.code ?? null,
      counter_id: s.counter_id ?? null,
    }
  })
}

// Splits the ids into batches and runs `read` on a few batches at a time, keeping the batch order.
async function inBatches<T>(ids: string[], size: number, read: (batch: string[]) => Promise<T[]>): Promise<T[]> {
  const batches: string[][] = []
  for (let i = 0; i < ids.length; i += size) batches.push(ids.slice(i, i + size))
  const results: T[][] = new Array(batches.length)
  let next = 0
  const worker = async () => {
    while (next < batches.length) {
      const i = next++
      results[i] = await read(batches[i])
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, batches.length) }, worker))
  return results.flat()
}

/** Ticket totals of one departure: confirmed or paid tickets only. */
export interface PosScheduleRevenue {
  schedule_id: string
  /** Number of tickets (reservations). */
  tickets: number
  /** Sum of the seats of these tickets. */
  seats: number
  amount: number
  baggage: number
}

const num = (v: unknown): number => { const n = Number(v ?? 0); return Number.isFinite(n) ? n : 0 }

// Until migration 20261110160000 is run on a database, the totals are made on the device from
// the tickets themselves, as before (slow over long periods, but right).
let revenueFunctionMissing = false

async function revenueFromTickets(batch: string[]): Promise<PosScheduleRevenue[]> {
  type Ticket = { schedule_id: string; total_seats: number | null; total_price: number | null; baggage_fee: number | null; status: string | null; payment_status: string | null }
  const tickets = await readAllPages<Ticket>((rangeFrom, rangeTo) => supabase
    .from('reservations')
    .select('schedule_id, total_seats, total_price, baggage_fee, status, payment_status')
    .in('schedule_id', batch)
    .order('id')
    .range(rangeFrom, rangeTo))
  const bySchedule = new Map<string, PosScheduleRevenue>()
  for (const t of tickets) {
    const counted = t.status === 'confirmed' || t.status === 'paid' || t.status === 'confirmee'
      || t.payment_status === 'paid' || t.payment_status === 'payee'
    if (!counted) continue
    const r = bySchedule.get(t.schedule_id) ?? { schedule_id: t.schedule_id, tickets: 0, seats: 0, amount: 0, baggage: 0 }
    r.tickets += 1
    r.seats += num(t.total_seats)
    r.amount += num(t.total_price)
    r.baggage += num(t.baggage_fee)
    bySchedule.set(t.schedule_id, r)
  }
  return [...bySchedule.values()]
}

// One row per departure, added up by the database: a year of tickets is tens of thousands of
// rows, and downloading them kept the pages loading for minutes.
export async function fetchPosRevenue(scheduleIds: string[]): Promise<PosScheduleRevenue[]> {
  if (scheduleIds.length === 0) return []
  // 500 departures give at most 500 rows: under the server's 1 000-row limit.
  return inBatches(scheduleIds, 500, async batch => {
    if (!revenueFunctionMissing) {
      const { data, error } = await supabase.rpc('abg_schedule_revenue', { p_schedule_ids: batch })
      if (!error) {
        return ((data ?? []) as Record<string, unknown>[]).map(r => ({
          schedule_id: String(r.schedule_id),
          tickets: num(r.tickets),
          seats: num(r.seats),
          amount: num(r.amount),
          baggage: num(r.baggage),
        }))
      }
      const code = (error as { code?: string }).code
      if (code !== 'PGRST202' && code !== '42883') throw error
      revenueFunctionMissing = true
    }
    return revenueFromTickets(batch)
  })
}

export interface PosChargeRow {
  id: string
  schedule_id: string
  charge_type: string
  description: string | null
  amount: number
  status: string
}

export async function fetchPosCharges(scheduleIds: string[]): Promise<PosChargeRow[]> {
  if (scheduleIds.length === 0) return []
  return inBatches(scheduleIds, 200, batch => readAllPages<PosChargeRow>((rangeFrom, rangeTo) => supabase
    .from('counter_charges')
    .select('id, schedule_id, charge_type, description, amount, status')
    .in('schedule_id', batch)
    .order('id')
    .range(rangeFrom, rangeTo)))
}

export function classifyCharge(chargeType: string, description: string | null): 'rations' | 'carburant' | 'peages' | 'autres' {
  const ct = chargeType.toLowerCase()
  if (ct === 'ration') return 'rations'
  if (ct === 'carburant_complement' || ct === 'carburant') return 'carburant'
  if (ct === 'peage') return 'peages'
  const desc = (description ?? '').toLowerCase().trim()
  if (desc.includes('ration') || desc === 'ratios' || desc === 'ratio') return 'rations'
  if (desc.includes('carburant') || desc.includes('essence')) return 'carburant'
  if (desc.includes('peage') || desc.includes('péage') || desc.includes('toll')) return 'peages'
  return 'autres'
}

/** Les gares des 8 trajets : celles d'où part au moins un départ de ces trajets (90 derniers jours). */
export async function fetchAgbovilleStations(): Promise<{ id: string; name: string }[]> {
  const since = new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10)
  const rows = await fetchPosSchedules({ dateFrom: since })
  const m = new Map<string, string>()
  for (const r of rows) if (r.departure_station_id) m.set(r.departure_station_id, r.departure_station_name ?? 'Gare')
  return [...m].map(([id, name]) => ({ id, name })).sort((x, y) => x.name.localeCompare(y.name))
}

export async function fetchCountersByStations(stationIds?: string[]): Promise<{ id: string; counter_number: string; station_id: string }[]> {
  let q = supabase.from('counters').select('id, counter_number, station_id').order('counter_number')
  if (stationIds && stationIds.length > 0) q = q.in('station_id', stationIds)
  const { data, error } = await q
  if (error) throw error
  return (data ?? []) as { id: string; counter_number: string; station_id: string }[]
}

export async function fetchCompaniesHierarchy(): Promise<{
  companies: { id: string; code: string; name: string; parent_id: string | null; is_group: boolean }[]
  groups: { code: string; name: string }[]
  subGroups: { code: string; name: string; parent_code: string }[]
}> {
  const { data, error } = await supabase
    .from('companies')
    .select('id, code, name, parent_id, is_group')
    .order('code')
  if (error) throw error

  const companies = (data ?? []) as { id: string; code: string; name: string; parent_id: string | null; is_group: boolean }[]
  const idToCode = new Map<string, string>()
  for (const c of companies) idToCode.set(c.id, c.code)

  const groups = companies.filter(c => c.is_group).map(c => ({ code: c.code, name: c.name }))
  const subGroups = companies
    .filter(c => !c.is_group && c.parent_id)
    .map(c => ({ code: c.code, name: c.name, parent_code: idToCode.get(c.parent_id!) ?? '' }))

  return { companies, groups, subGroups }
}

// ============================================================
// Dispatches
// ============================================================

export interface AbgDispatch {
  id: string
  periode_type: 'hebdo' | 'mensuel' | 'annuel'
  periode_value: string
  societe_code: string
  sous_groupe: string | null
  responsable_nom: string | null
  comptable_nom: string | null
  recettes: number
  depense_pr: number
  total_ao: number
  total_hao: number
  resultat_net: number
  statut: 'genere' | 'envoye' | 'recu'
  envoye_at: string | null
  envoye_par: string | null
  note: string | null
  created_at: string
  updated_at: string
}

export async function fetchDispatches(periodeType?: string, periodeValue?: string): Promise<AbgDispatch[]> {
  let q = supabase.from('abg_dispatches').select('*').order('periode_value', { ascending: false }).order('societe_code')
  if (periodeType) q = q.eq('periode_type', periodeType)
  if (periodeValue) q = q.eq('periode_value', periodeValue)
  const { data, error } = await q
  if (error) throw error
  return data ?? []
}

export async function upsertDispatch(dispatch: {
  periode_type: 'hebdo' | 'mensuel' | 'annuel'
  periode_value: string
  societe_code: string
  sous_groupe?: string | null
  responsable_nom?: string | null
  comptable_nom?: string | null
  recettes: number
  depense_pr: number
  total_ao: number
  total_hao: number
  resultat_net: number
}): Promise<AbgDispatch> {
  const { data, error } = await supabase
    .from('abg_dispatches')
    .upsert(dispatch, { onConflict: 'periode_type,periode_value,societe_code' })
    .select('*')
    .single()
  if (error) throw error
  return data
}

export async function updateDispatchStatut(id: string, statut: 'genere' | 'envoye' | 'recu', note?: string): Promise<void> {
  const update: Record<string, unknown> = { statut, updated_at: new Date().toISOString() }
  if (statut === 'envoye') {
    update.envoye_at = new Date().toISOString()
    update.envoye_par = null
  }
  if (note !== undefined) update.note = note
  const { error } = await supabase.from('abg_dispatches').update(update).eq('id', id)
  if (error) throw error
}

export function formatCFA(n: number | null | undefined): string {
  if (n === null || n === undefined) return '0'
  return Math.round(Number(n)).toLocaleString('fr-FR')
}
