import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { Link } from 'react-router-dom';
import { supabase } from '../../services/supabase';
import { fetchStationRouteIds } from '../../services/stationRoutes.service';
import { useAuthStore } from '../../store/authStore';
import toast from 'react-hot-toast';
import { Truck, Plus, Search, X, AlertTriangle, User, Banknote, CreditCard as Edit3, ChevronRight, RotateCcw, Receipt, FileText, Loader2 } from 'lucide-react';
import { uuidV4 } from '@/utils/uuid';
import { cleanMultiline, TEXT_LIMITS } from '@/utils/textInput';
import { checkAmounts, AMOUNT_RULES } from '@/utils/amountLimits';
import { format, startOfMonth, endOfMonth, startOfWeek, endOfWeek } from 'date-fns';
import { safeFormatISO } from '@/utils/safeFormat';
import { formatCurrency, formatNumber } from '../../utils/formatCurrency';
import ExportButton from '../../components/shared/ExportButton';
import { useLatestRequest } from '@/hooks/useLatestRequest';
import { confirmDialog } from '@/components/ui/ConfirmDialog';

// ─── Types ────────────────────────────────────────────────────────────────────
interface RouteOption {
  id: string; name: string; base_price: number; estimated_duration_minutes?: number | null;
  origin_city: { id: string; name: string } | null;
  destination_city: { id: string; name: string } | null;
  origin_city_id: string; destination_city_id: string;
  destination_station_id?: string | null;
}
/** A destination city of the form, on the line that goes there (as at the guichet) */
interface CityOption { id: string; name: string; route_id: string; origin_name: string; city_id: string }
interface BusOption {
  id: string; registration_number: string; model: string | null; capacity: number;
  company: { id: string; name: string } | null; company_id: string | null;
}
interface DriverOption { id: string; full_name: string; phone: string | null }

interface ConvoyRow {
  id: string;
  schedule_id: string;
  amount: number;
  trip_type: 'aller_simple' | 'aller_retour';
  passengers_count: number;
  ratio_amount: number;
  carburant_amount: number;
  peage_amount: number;
  autres_amount: number;
  observation: string | null;
  created_at: string;
  return_convoy_id: string | null;
  departure_datetime: string;
  route_id: string;
  route_name: string;
  origin_city: string;
  destination_city: string;
  bus_id: string;
  bus_registration: string;
  bus_capacity: number;
  company_name: string;
  driver_id: string;
  driver_name: string;
  station_name: string;
}

interface ConvoyForm {
  trip_type: 'aller_simple' | 'aller_retour';
  route_id: string;
  departure_station_id: string;
  arrival_station_id: string;
  departure_datetime: string;
  arrival_datetime: string;
  bus_id: string;
  driver_id: string;
  passengers_count: string;
  amount: string;
  ratio_amount: string;
  carburant_amount: string;
  peage_amount: string;
  autres_amount: string;
  observation: string;
  // Retour
  retour_route_id: string;
  retour_departure_datetime: string;
  retour_arrival_datetime: string;
}

/** Expense typed at the guichet (counter_charges) → field of the convoy */
const CHARGE_FIELDS: Record<string, string> = {
  ration: 'ratio_amount', carburant_complement: 'carburant_amount', peage: 'peage_amount', autres: 'autres_amount',
};

const EMPTY_FORM: ConvoyForm = {
  trip_type: 'aller_simple',
  route_id: '', departure_station_id: '', arrival_station_id: '',
  departure_datetime: '', arrival_datetime: '',
  bus_id: '', driver_id: '', passengers_count: '', amount: '',
  ratio_amount: '', carburant_amount: '', peage_amount: '', autres_amount: '',
  observation: '',
  retour_route_id: '', retour_departure_datetime: '', retour_arrival_datetime: '',
};

type PeriodPreset = 'today' | 'week' | 'month' | 'custom';

// ─── Autocomplete component ───────────────────────────────────────────────────
interface AutocompleteProps<T> {
  items: T[];
  value: string;
  onChange: (id: string) => void;
  getLabel: (item: T) => string;
  getSub?: (item: T) => string;
  placeholder: string;
  renderExtra?: (item: T) => React.ReactNode;
  /** Shown when nothing matches what was typed: adds it (« Ajouter la ville … ») */
  onCreate?: (text: string) => Promise<void>;
  createLabel?: (text: string) => string;
}
function Autocomplete<T extends { id: string }>({
  items, value, onChange, getLabel, getSub, placeholder, renderExtra, onCreate, createLabel,
}: AutocompleteProps<T>) {
  const [creating, setCreating] = useState(false);
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const selected = items.find(i => i.id === value);

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
        setQuery('');
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  const q = query.trim().toLowerCase();
  const filtered = q
    ? items.filter(i => getLabel(i).toLowerCase().includes(q) || (getSub?.(i)?.toLowerCase().includes(q) ?? false))
    : items;

  return (
    <div className="relative" ref={ref}>
      <div className="relative">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 pointer-events-none" style={{ color: 'var(--text-muted)' }} />
        <input
          type="text"
          value={selected ? getLabel(selected) : query}
          onChange={e => { setQuery(e.target.value); onChange(''); setOpen(true); }}
          onFocus={() => setOpen(true)}
          placeholder={placeholder}
          className="w-full pl-9 pr-8 py-2.5 border rounded-lg text-sm outline-none focus:ring-2"
          style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' }}
        />
        {selected && (
          <button
            type="button"
            onClick={() => { onChange(''); setQuery(''); setOpen(true); }}
            className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 rounded hover:bg-gray-100"
          >
            <X className="w-3.5 h-3.5" style={{ color: 'var(--text-muted)' }} />
          </button>
        )}
      </div>
      {open && filtered.length > 0 && (
        <div
          className="absolute z-30 left-0 right-0 mt-1 max-h-60 overflow-y-auto rounded-lg shadow-lg border"
          style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)' }}
        >
          {filtered.slice(0, 30).map(item => (
            <button
              key={item.id}
              type="button"
              onClick={() => { onChange(item.id); setOpen(false); setQuery(''); }}
              className="w-full flex items-center justify-between px-3 py-2 text-left text-sm hover:bg-gray-50 transition-colors"
              style={{ color: 'var(--text-primary)' }}
            >
              <span className="min-w-0">
                <span className="block truncate font-medium">{getLabel(item)}</span>
                {getSub && <span className="block truncate text-xs" style={{ color: 'var(--text-muted)' }}>{getSub(item)}</span>}
              </span>
              {renderExtra?.(item)}
            </button>
          ))}
        </div>
      )}
      {open && filtered.length === 0 && (
        <div
          className="absolute z-30 left-0 right-0 mt-1 rounded-lg shadow-lg border px-3 py-2 text-sm"
          style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)', color: 'var(--text-muted)' }}
        >
          Aucun résultat
          {onCreate && query.trim().length >= 2 && (
            <button
              type="button"
              disabled={creating}
              onClick={async () => {
                setCreating(true);
                try {
                  await onCreate(query.trim());
                  setOpen(false);
                  setQuery('');
                } finally {
                  setCreating(false);
                }
              }}
              className="mt-2 w-full flex items-center gap-2 px-3 py-2 rounded-lg text-sm font-bold text-white disabled:opacity-60"
              style={{ backgroundColor: 'var(--primary)' }}
            >
              {creating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
              {createLabel ? createLabel(query.trim()) : `Ajouter « ${query.trim()} »`}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// ─── Main component ───────────────────────────────────────────────────────────
export default function Convoys() {
  const { user } = useAuthStore();

  // Master data
  const [station, setStation] = useState<any>(null);
  const [routes, setRoutes] = useState<RouteOption[]>([]);
  // Every active line: the destination cities of the form, as at the guichet (01/12/2026)
  const [systemRoutes, setSystemRoutes] = useState<RouteOption[]>([]);
  const [buses, setBuses] = useState<BusOption[]>([]);
  const [drivers, setDrivers] = useState<DriverOption[]>([]);
  const [loading, setLoading] = useState(true);

  // Convoys list
  const [convoys, setConvoys] = useState<ConvoyRow[]>([]);
  const [listLoading, setListLoading] = useState(true);

  // Filters
  const [preset, setPreset] = useState<PeriodPreset>('today');
  const [dateFrom, setDateFrom] = useState(format(new Date(), 'yyyy-MM-dd'));
  const [dateTo, setDateTo] = useState(format(new Date(), 'yyyy-MM-dd'));
  const [filterRoute, setFilterRoute] = useState('');
  const [filterBus, setFilterBus] = useState('');
  const [filterDriver, setFilterDriver] = useState('');
  const [filterCompany, setFilterCompany] = useState('');
  const [companies, setCompanies] = useState<{ id: string; name: string }[]>([]);

  // Modal
  const [showModal, setShowModal] = useState(false);
  const [editConvoy, setEditConvoy] = useState<ConvoyRow | null>(null);
  /** Expenses already typed at the guichet for the convoy being modified */
  const [guichetCharges, setGuichetCharges] = useState<Record<string, number>>({});
  const [form, setForm] = useState<ConvoyForm>(EMPTY_FORM);
  const [submitting, setSubmitting] = useState(false);

  const formRef = useRef(form);
  formRef.current = form;

  // ─── Load master data ───────────────────────────────────────────────────────
  useEffect(() => {
    (async () => {
      try {
        const { data: sid } = await supabase.rpc('get_my_station_id');
        if (!sid) { toast.error('Impossible de récupérer votre gare'); setLoading(false); return; }

        const { data: stData } = await supabase
          .from('stations').select('id, name, city_id').eq('id', sid).maybeSingle();
        if (!stData) { toast.error('Gare introuvable'); setLoading(false); return; }
        setStation(stData);

        // Lines of the station: those of its guichets and those starting from it (audit B3). A
        // station without any: the former filter (origin station, otherwise the city).
        const stationRouteIds = await fetchStationRouteIds(stData.id);
        const routesQuery = supabase
          .from('routes')
          .select('id, name, base_price, estimated_duration_minutes, origin_city_id, destination_city_id, origin_city:origin_city_id(id,name), destination_city:destination_city_id(id,name)')
          .eq('is_active', true);
        const [routesRes, systemRoutesRes, busesRes, driversRes, companiesRes] = await Promise.all([
          (stationRouteIds.length > 0
            ? routesQuery.in('id', stationRouteIds)
            : routesQuery.or(`origin_station_id.eq.${stData.id},and(origin_station_id.is.null,origin_city_id.eq.${stData.city_id})`))
            .order('name'),
          supabase
            .from('routes')
            .select('id, name, base_price, estimated_duration_minutes, origin_city_id, destination_city_id, destination_station_id, origin_city:origin_city_id(id,name), destination_city:destination_city_id(id,name)')
            .eq('is_active', true)
            .order('name'),
          supabase
            .from('buses')
            .select('id, registration_number, model, capacity, company_id, company:company_id(id, name)')
            .is('archived_at', null)
            .order('registration_number'),
          supabase
            .from('users').select('id, full_name, phone')
            .eq('role', 'chauffeur').eq('is_active', true).order('full_name'),
          supabase.from('companies').select('id, name').order('name'),
        ]);

        setRoutes((routesRes.data || []) as unknown as RouteOption[]);
        setSystemRoutes((systemRoutesRes.data || []) as unknown as RouteOption[]);
        setBuses((busesRes.data || []) as unknown as BusOption[]);
        setDrivers((driversRes.data || []) as unknown as DriverOption[]);
        setCompanies((companiesRes.data || []) as unknown as { id: string; name: string }[]);
      } catch (err: any) {
        toast.error(err.message || 'Erreur de chargement');
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  // ─── Load convoys list ──────────────────────────────────────────────────────
  const applyPreset = useCallback((p: PeriodPreset) => {
    setPreset(p);
    const now = new Date();
    if (p === 'today') {
      const d = format(now, 'yyyy-MM-dd'); setDateFrom(d); setDateTo(d);
    } else if (p === 'week') {
      setDateFrom(format(startOfWeek(now, { weekStartsOn: 1 }), 'yyyy-MM-dd'));
      setDateTo(format(endOfWeek(now, { weekStartsOn: 1 }), 'yyyy-MM-dd'));
    } else if (p === 'month') {
      setDateFrom(format(startOfMonth(now), 'yyyy-MM-dd'));
      setDateTo(format(endOfMonth(now), 'yyyy-MM-dd'));
    }
  }, []);

  // Only the answer to the last request is shown (a slower, older period no longer replaces it)
  const beginRequest = useLatestRequest();
  const loadConvoys = useCallback(async () => {
    const isCurrent = beginRequest();
    if (!station) return;
    setListLoading(true);
    try {
      const { data, error } = await supabase
        .from('convoys')
        .select(`
          id, schedule_id, amount, trip_type, passengers_count,
          ratio_amount, carburant_amount, peage_amount, autres_amount,
          observation, created_at, return_convoy_id,
          schedule:schedule_id (
            id, departure_datetime, departure_station_id, route_id, bus_id, driver_id,
            route:route_id ( id, name, origin_city:origin_city_id(name), destination_city:destination_city_id(name) ),
            bus:bus_id ( id, registration_number, capacity, company:company_id(id, name) ),
            driver:driver_id ( id, full_name ),
            station:departure_station_id ( id, name )
          )
        `)
        .gte('created_at', `${dateFrom}T00:00:00`)
        .lte('created_at', `${dateTo}T23:59:59`)
        .order('created_at', { ascending: false });
      if (!isCurrent()) return;

      if (error) throw error;

      const rows: ConvoyRow[] = (data || [])
        .filter((c: any) => c.schedule?.station?.id === station.id)
        .map((c: any) => {
          const s = c.schedule;
          const r = s?.route;
          const b = s?.bus;
          const d = s?.driver;
          return {
            id: c.id,
            schedule_id: s?.id,
            amount: Number(c.amount),
            trip_type: c.trip_type,
            passengers_count: c.passengers_count ?? 0,
            ratio_amount: Number(c.ratio_amount ?? 0),
            carburant_amount: Number(c.carburant_amount ?? 0),
            peage_amount: Number(c.peage_amount ?? 0),
            autres_amount: Number(c.autres_amount ?? 0),
            observation: c.observation,
            created_at: c.created_at,
            return_convoy_id: c.return_convoy_id,
            departure_datetime: s?.departure_datetime,
            route_id: s?.route_id,
            route_name: r?.name || '—',
            origin_city: r?.origin_city?.name || '—',
            destination_city: r?.destination_city?.name || '—',
            bus_id: s?.bus_id,
            bus_registration: b?.registration_number || '—',
            bus_capacity: b?.capacity ?? 0,
            company_name: b?.company?.name || '—',
            driver_id: s?.driver_id,
            driver_name: d?.full_name || '—',
            station_name: s?.station?.name || '—',
          };
        });

      setConvoys(rows);
    } catch (err: any) {
      if (!isCurrent()) return;
      toast.error(err.message || 'Erreur de chargement des convois');
    } finally {
      if (isCurrent()) setListLoading(false);
    }
  }, [station, dateFrom, dateTo, beginRequest]);

  useEffect(() => { loadConvoys(); }, [loadConvoys]);

  // ─── Derived ────────────────────────────────────────────────────────────────
  const selectedRoute = systemRoutes.find(r => r.id === form.route_id) || routes.find(r => r.id === form.route_id) || null;

  // The same choice as at the guichet (01/12/2026): a destination city, on the line that starts
  // from the given city (the station's for the outward trip, the city reached for the return),
  // preferably the line arriving at this station itself. The chef de gare chose a « Ligne » among
  // those of his guichets.
  const stationId: string = station?.id ?? '';
  const stationCityId: string = station?.city_id ?? '';
  const citiesFrom = (originCityId: string): CityOption[] => {
    const rank = (route: RouteOption) => (route.origin_city_id === originCityId ? 2 : 0)
      + (stationId && route.destination_station_id === stationId ? 1 : 0);
    const byCity = new Map<string, RouteOption>();
    for (const route of systemRoutes) {
      const city = route.destination_city;
      if (!city) continue;
      const kept = byCity.get(city.id);
      if (!kept || rank(route) > rank(kept)) byCity.set(city.id, route);
    }
    return [...byCity.values()].map(route => ({
      id: route.id, name: route.destination_city!.name, route_id: route.id, origin_name: route.origin_city?.name || '—',
      city_id: route.destination_city!.id,
    }));
  };
  const cityOptions = useMemo<CityOption[]>(() => {
    const list = citiesFrom(stationCityId);
    // A convoy being changed keeps its line even when another one now stands for its city
    const current = form.route_id && !list.some(c => c.route_id === form.route_id)
      ? (systemRoutes.find(r => r.id === form.route_id) ?? routes.find(r => r.id === form.route_id))
      : undefined;
    return current?.destination_city
      ? [...list, { id: current.id, name: current.destination_city.name, route_id: current.id, origin_name: current.origin_city?.name || '—', city_id: current.destination_city.id }]
      : list;
  }, [systemRoutes, routes, stationCityId, form.route_id]); // eslint-disable-line react-hooks/exhaustive-deps
  // The return starts from the city the convoy went to
  const allerDestinationCityId = (systemRoutes.find(r => r.id === form.route_id) ?? routes.find(r => r.id === form.route_id))?.destination_city_id ?? '';
  const returnCityOptions = useMemo<CityOption[]>(() => citiesFrom(allerDestinationCityId), [systemRoutes, allerDestinationCityId]); // eslint-disable-line react-hooks/exhaustive-deps
  // The return proposed comes back to this station's city, from the city the convoy went to
  const getMatchingReturnRouteId = (routeId: string) => {
    const wentTo = systemRoutes.find(r => r.id === routeId)?.destination_city_id;
    if (!wentTo || !stationCityId || wentTo === stationCityId) return '';
    return citiesFrom(wentTo).find(city => city.city_id === stationCityId)?.route_id || '';
  };
  // A destination city not in the list: added by the database (city, and the line from this
  // station's city to it), then chosen at once, as at the guichet
  const addConvoyCity = async (cityName: string) => {
    if (!stationId) return;
    const { data, error } = await supabase.rpc('pos_add_convoy_city', { p_city_name: cityName, p_station_id: stationId });
    if (error || !data) {
      toast.error(error?.message || "La ville n'a pas pu être ajoutée");
      return;
    }
    const route = data as RouteOption;
    setSystemRoutes(prev => (prev.some(r => r.id === route.id) ? prev : [...prev, route]));
    setForm(p => ({
      ...p,
      route_id: route.id,
      ...(p.trip_type === 'aller_retour' ? { retour_route_id: '' } : {}),
    }));
    toast.success(`Ville « ${route.destination_city?.name ?? cityName} » ajoutée`);
  };
  const selectedBus = buses.find(b => b.id === form.bus_id) || null;
  const busCapacity = selectedBus?.capacity ?? 0;
  const passengers = parseInt(form.passengers_count) || 0;
  const isOverload = busCapacity > 0 && passengers > busCapacity;

  const totalCharges = (Number(form.ratio_amount) || 0) + (Number(form.carburant_amount) || 0)
    + (Number(form.peage_amount) || 0) + (Number(form.autres_amount) || 0);
  const solde = (Number(form.amount) || 0) - totalCharges;

  // Filtered list
  const filteredConvoys = useMemo(() => convoys.filter(c => {
    if (filterRoute && c.route_id !== filterRoute) return false;
    if (filterBus && c.bus_id !== filterBus) return false;
    if (filterDriver && c.driver_id !== filterDriver) return false;
    if (filterCompany && c.company_name === '—') return false;
    return true;
  }), [convoys, filterRoute, filterBus, filterDriver, filterCompany]);

  const kpis = useMemo(() => {
    // A round trip has one amount for both legs: its return leg is not counted again (17/12/2026)
    const returns = new Set(convoys.map(c => c.return_convoy_id).filter(Boolean));
    const counted = filteredConvoys.filter(c => !returns.has(c.id));
    const totalAmount = counted.reduce((s, c) => s + c.amount, 0);
    const totalChargesAll = counted.reduce((s, c) => s + c.ratio_amount + c.carburant_amount + c.peage_amount + c.autres_amount, 0);
    const totalRatio = counted.reduce((s, c) => s + c.ratio_amount, 0);
    const totalCarburant = counted.reduce((s, c) => s + c.carburant_amount, 0);
    const totalPeage = counted.reduce((s, c) => s + c.peage_amount, 0);
    const totalAutres = counted.reduce((s, c) => s + c.autres_amount, 0);
    const totalSolde = totalAmount - totalChargesAll;
    const totalPassengers = filteredConvoys.reduce((s, c) => s + c.passengers_count, 0);
    return {
      totalAmount, totalChargesAll, totalSolde,
      totalRatio, totalCarburant, totalPeage, totalAutres,
      count: filteredConvoys.length, totalPassengers,
    };
  }, [filteredConvoys, convoys]);

  // ─── Modal handlers ─────────────────────────────────────────────────────────
  const openCreate = () => {
    setEditConvoy(null);
    setGuichetCharges({});
    setForm({
      ...EMPTY_FORM,
      departure_station_id: station?.id || '',
      departure_datetime: `${format(new Date(), 'yyyy-MM-dd')}T08:00`,
      arrival_datetime: `${format(new Date(), 'yyyy-MM-dd')}T12:00`,
      retour_departure_datetime: `${format(new Date(), 'yyyy-MM-dd')}T14:00`,
      retour_arrival_datetime: `${format(new Date(), 'yyyy-MM-dd')}T20:00`,
    });
    setShowModal(true);
  };

  const openEdit = (c: ConvoyRow) => {
    setEditConvoy(c);
    // Expenses typed at the guichet on this departure (or its return): not typed in the convoy too
    setGuichetCharges({});
    const legs = [c.schedule_id, convoys.find(r => r.id === c.return_convoy_id)?.schedule_id].filter(Boolean) as string[];
    supabase.from('counter_charges').select('charge_type, amount').in('schedule_id', legs).neq('status', 'rejete')
      .then(({ data }) => {
        const found: Record<string, number> = {};
        for (const row of data ?? []) {
          const key = CHARGE_FIELDS[row.charge_type as string];
          if (key) found[key] = (found[key] ?? 0) + Number(row.amount ?? 0);
        }
        setGuichetCharges(found);
      });
    setForm({
      trip_type: c.trip_type,
      route_id: c.route_id,
      departure_station_id: station?.id || '',
      arrival_station_id: '',
      departure_datetime: c.departure_datetime ? c.departure_datetime.slice(0, 16) : '',
      arrival_datetime: '',
      bus_id: c.bus_id,
      driver_id: c.driver_id,
      passengers_count: String(c.passengers_count),
      amount: String(c.amount),
      ratio_amount: String(c.ratio_amount),
      carburant_amount: String(c.carburant_amount),
      peage_amount: String(c.peage_amount),
      autres_amount: String(c.autres_amount),
      observation: c.observation || '',
      retour_route_id: '', retour_departure_datetime: '', retour_arrival_datetime: '',
    });
    setShowModal(true);
  };

  const closeModal = () => { setShowModal(false); setEditConvoy(null); setGuichetCharges({}); setForm(EMPTY_FORM); };

  // When route changes, default amount from base_price. No arrival station (30/11/2026): a convoy
  // belongs to the station that records it only; the first station of the destination city was
  // taken (ABOBO for Abidjan), and it received the return trips of the other stations' convoys.
  useEffect(() => {
    if (!selectedRoute || !showModal) return;
    setForm(prev => ({
      ...prev,
      amount: prev.amount || String(selectedRoute.base_price || ''),
    }));
  }, [form.route_id]); // eslint-disable-line

  // As at the guichet: a round trip needs its return city and date (a new one only)
  const canSubmit = form.route_id && form.bus_id && form.driver_id
    && form.departure_datetime && Number(form.amount) > 0
    && (!!editConvoy || form.trip_type === 'aller_simple' || (form.retour_route_id && form.retour_departure_datetime));

  const handleSubmit = async () => {
    if (!canSubmit) { toast.error('Veuillez renseigner les champs obligatoires'); return; }
    // The same limits as at the guichet
    const amountCheck = checkAmounts([
      { value: Number(form.amount) || 0, rule: AMOUNT_RULES.convoyAmount },
      { value: Number(form.ratio_amount) || 0, rule: AMOUNT_RULES.convoyCharge, detail: 'ratio' },
      { value: Number(form.carburant_amount) || 0, rule: AMOUNT_RULES.convoyCharge, detail: 'carburant' },
      { value: Number(form.peage_amount) || 0, rule: AMOUNT_RULES.convoyCharge, detail: 'péage' },
      { value: Number(form.autres_amount) || 0, rule: AMOUNT_RULES.convoyCharge, detail: 'autres' },
    ]);
    if (!amountCheck.ok) { if (amountCheck.error) toast.error(amountCheck.error); return; }
    if (isOverload && !await confirmDialog(`Risque de surcharge : ${passengers} passagers pour ${busCapacity} places. Continuer ?`)) return;
    const observation = cleanMultiline(form.observation, TEXT_LIMITS.note) || null;

    setSubmitting(true);
    try {
      const amount = Number(form.amount);
      const passengersCount = parseInt(form.passengers_count) || 0;
      const charges = {
        ratio_amount: Number(form.ratio_amount) || 0,
        carburant_amount: Number(form.carburant_amount) || 0,
        peage_amount: Number(form.peage_amount) || 0,
        autres_amount: Number(form.autres_amount) || 0,
      };

      if (editConvoy) {
        // Update existing convoy
        const { error: cErr } = await supabase.from('convoys').update({
          amount,
          passengers_count: passengersCount,
          observation,
          ...charges,
        }).eq('id', editConvoy.id);
        if (cErr) throw cErr;

        const depDate = form.departure_datetime.includes('T') ? form.departure_datetime : `${form.departure_datetime}:00`;
        const durationMin = selectedRoute?.estimated_duration_minutes || 60;
        const arrDate = new Date(new Date(depDate).getTime() + durationMin * 60 * 1000).toISOString();

        const { error: sErr } = await supabase.from('schedules').update({
          bus_id: form.bus_id,
          driver_id: form.driver_id,
          departure_datetime: depDate,
          arrival_datetime: arrDate,
          route_id: form.route_id,
          updated_at: new Date().toISOString(),
        }).eq('id', editConvoy.schedule_id);
        if (sErr) throw sErr;

        toast.success('Convoi modifié avec succès');
      } else {
        // Create new schedule(s) + convoy(s)
        const depDate = form.departure_datetime.includes('T') ? form.departure_datetime : `${form.departure_datetime}:00`;
        // arrival must be strictly after departure — use route duration if available, else +1h
        const durationMin = selectedRoute?.estimated_duration_minutes || 60;
        const arrDate = new Date(new Date(depDate).getTime() + durationMin * 60 * 1000).toISOString();
        // Ids made here, as at the guichet: the outward convoy points to its return from the start
        const hasRetour = form.trip_type === 'aller_retour' && !!form.retour_route_id;
        const allerScheduleId = uuidV4();
        const allerConvoyId = uuidV4();
        const retourScheduleId = hasRetour ? uuidV4() : null;
        const retourConvoyId = hasRetour ? uuidV4() : null;
        const baseSchedule: Record<string, any> = {
          id: allerScheduleId,
          route_id: form.route_id,
          departure_station_id: station.id,
          // The destination stations receive nothing of the convoys
          arrival_station_id: null,
          bus_id: form.bus_id,
          driver_id: form.driver_id,
          departure_datetime: depDate,
          arrival_datetime: arrDate,
          status: 'convoi',
          seats_available: 0,
          seats_reserved: passengersCount || busCapacity,
          fill_rate: 100,
          is_anticipated: false,
          is_ramassage: false,
        };

        const schedulesToInsert: Record<string, any>[] = [baseSchedule];
        if (hasRetour) {
          const retDep = form.retour_departure_datetime.includes('T')
            ? form.retour_departure_datetime : `${form.retour_departure_datetime}:00`;
          const retArr = new Date(new Date(retDep).getTime() + durationMin * 60 * 1000).toISOString();
          // The return trip belongs to this station too (its convoy), not to a station of the city
          schedulesToInsert.push({
            ...baseSchedule,
            id: retourScheduleId,
            route_id: form.retour_route_id,
            departure_station_id: station.id,
            arrival_station_id: null,
            departure_datetime: retDep,
            arrival_datetime: retArr,
          });
        }
        const { error: sErr } = await supabase.from('schedules').insert(schedulesToInsert);
        if (sErr) throw sErr;

        // The outward convoy points to its return. The link was looked up with the departure's id
        // instead of the convoy's: it was never written, a round trip showed as two convoys.
        const convoyBase = { amount, passengers_count: passengersCount, observation, created_by: user?.id, ...charges };
        const convoysToInsert: Record<string, any>[] = [{
          ...convoyBase,
          id: allerConvoyId,
          schedule_id: allerScheduleId,
          trip_type: form.trip_type,
          return_convoy_id: retourConvoyId,
        }];
        if (hasRetour) {
          convoysToInsert.push({ ...convoyBase, id: retourConvoyId, schedule_id: retourScheduleId, trip_type: 'aller_retour' });
        }
        // The return first: the outward convoy points to it
        const { error: cErr } = await supabase.from('convoys').insert(convoysToInsert.slice().reverse());
        if (cErr) throw cErr;

        toast.success('Convoi créé avec succès');
      }

      setShowModal(false);
      setEditConvoy(null);
      setForm(EMPTY_FORM);
      await loadConvoys();
    } catch (err: any) {
      toast.error(err.message || 'Erreur lors de l\'enregistrement');
    } finally {
      setSubmitting(false);
    }
  };

  // ─── Exports ────────────────────────────────────────────────────────────────
  const exportPDF = () => window.print();

  const exportExcel = async () => {
    const { utils, writeFile } = await import('xlsx');
    const rows = filteredConvoys.map(c => ({
      'Date': safeFormatISO(c.departure_datetime || c.created_at, 'dd/MM/yyyy'),
      'Heure': safeFormatISO(c.departure_datetime || c.created_at, 'HH:mm'),
      'Ligne': `${c.origin_city} → ${c.destination_city}`,
      'Bus': c.bus_registration,
      'Société': c.company_name,
      'Chauffeur': c.driver_name,
      'Gare': c.station_name,
      'Type': c.trip_type === 'aller_retour' ? 'Aller-Retour' : 'Aller simple',
      'Passagers': c.passengers_count,
      'Montant': c.amount,
      'Ratio': c.ratio_amount,
      'Carburant': c.carburant_amount,
      'Péage': c.peage_amount,
      'Autres': c.autres_amount,
      'Total charges': c.ratio_amount + c.carburant_amount + c.peage_amount + c.autres_amount,
      'Solde': c.amount - (c.ratio_amount + c.carburant_amount + c.peage_amount + c.autres_amount),
      'Observation': c.observation || '',
    }));
    const ws = utils.json_to_sheet(rows);
    const wb = utils.book_new();
    utils.book_append_sheet(wb, ws, 'Convois');
    writeFile(wb, `convois_${dateFrom}_${dateTo}.xlsx`);
  };

  // ─── Render ─────────────────────────────────────────────────────────────────
  if (loading) return (
    <div className="p-8 flex items-center justify-center min-h-64">
      <div className="w-8 h-8 border-4 rounded-full animate-spin"
        style={{ borderColor: 'var(--primary)', borderTopColor: 'transparent' }} />
    </div>
  );

  return (
    <div className="p-6 lg:p-8 max-w-7xl mx-auto space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between flex-wrap gap-4">
        <div>
          <h1 className="text-2xl font-bold flex items-center gap-2" style={{ color: 'var(--text-primary)' }}>
            <Truck className="w-6 h-6" style={{ color: 'var(--primary)' }} />
            Convois
          </h1>
          <p className="text-sm mt-1" style={{ color: 'var(--text-secondary)' }}>
            {station?.name} — Création et gestion des convois
          </p>
        </div>
        <div className="flex items-center gap-2">
          <ExportButton onExportPDF={exportPDF} onExportExcel={exportExcel} />
          <button
            onClick={openCreate}
            className="flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-semibold text-white transition-colors"
            style={{ backgroundColor: 'var(--primary)' }}
          >
            <Plus className="w-4 h-4" /> Nouveau convoi
          </button>
        </div>
      </div>

      {/* Period filter */}
      <div className="flex items-center gap-2 flex-wrap">
        {(['today', 'week', 'month', 'custom'] as PeriodPreset[]).map(p => (
          <button key={p} onClick={() => applyPreset(p)}
            className="px-3 py-1.5 text-xs font-semibold rounded-lg transition-all"
            style={{
              backgroundColor: preset === p ? 'var(--primary)' : 'var(--surface)',
              color: preset === p ? '#fff' : 'var(--text-secondary)',
              border: `1px solid ${preset === p ? 'var(--primary)' : 'var(--border)'}`,
            }}>
            {p === 'today' ? "Aujourd'hui" : p === 'week' ? 'Semaine' : p === 'month' ? 'Mois' : 'Personnalisé'}
          </button>
        ))}
        <div className="flex items-center gap-2 ml-2">
          <input type="date" value={dateFrom}
            onChange={e => { setDateFrom(e.target.value); setPreset('custom'); }}
            className="px-3 py-1.5 border rounded-lg text-sm"
            style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' }} />
          <span style={{ color: 'var(--text-muted)' }}>→</span>
          <input type="date" value={dateTo}
            onChange={e => { setDateTo(e.target.value); setPreset('custom'); }}
            className="px-3 py-1.5 border rounded-lg text-sm"
            style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' }} />
        </div>
      </div>

      {/* KPIs */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
        {[
          { label: 'Convois', value: formatNumber(kpis.count), icon: <Truck className="w-4 h-4" />, color: '#0369A1' },
          { label: 'Montant', value: formatCurrency(kpis.totalAmount), icon: <Banknote className="w-4 h-4" />, color: '#16A34A' },
          { label: 'Charges', value: formatCurrency(kpis.totalChargesAll), icon: <Receipt className="w-4 h-4" />, color: '#D97706' },
          { label: 'Solde', value: formatCurrency(kpis.totalSolde), icon: <Banknote className="w-4 h-4" />, color: kpis.totalSolde >= 0 ? '#16A34A' : '#DC2626' },
          { label: 'Passagers', value: formatNumber(kpis.totalPassengers), icon: <User className="w-4 h-4" />, color: '#7C3AED' },
        ].map((kpi, i) => (
          <div key={i} className="rounded-xl border p-4 flex items-center gap-3"
            style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)' }}>
            <div className="w-9 h-9 rounded-lg flex items-center justify-center flex-shrink-0"
              style={{ backgroundColor: `${kpi.color}15`, color: kpi.color }}>
              {kpi.icon}
            </div>
            <div className="min-w-0">
              <p className="text-xs font-medium truncate" style={{ color: 'var(--text-muted)' }}>{kpi.label}</p>
              <p className="text-sm font-bold truncate" style={{ color: kpi.color }}>{kpi.value}</p>
            </div>
          </div>
        ))}
      </div>

      {/* Charge breakdown */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {[
          { label: 'Ratio', value: kpis.totalRatio, color: '#0369A1' },
          { label: 'Carburant', value: kpis.totalCarburant, color: '#EA580C' },
          { label: 'Péage', value: kpis.totalPeage, color: '#9333EA' },
          { label: 'Autres', value: kpis.totalAutres, color: '#64748B' },
        ].map((c, i) => (
          <div key={i} className="rounded-lg border px-4 py-2.5"
            style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)' }}>
            <p className="text-xs font-medium" style={{ color: 'var(--text-muted)' }}>{c.label}</p>
            <p className="text-sm font-bold" style={{ color: c.color }}>{formatCurrency(c.value)}</p>
          </div>
        ))}
      </div>

      {/* Filters row */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <Autocomplete<RouteOption>
          items={routes} value={filterRoute} onChange={setFilterRoute}
          getLabel={r => r.name}
          getSub={r => `${r.origin_city?.name || '—'} → ${r.destination_city?.name || '—'}`}
          placeholder="Filtrer par ligne…"
        />
        <Autocomplete<BusOption>
          items={buses} value={filterBus} onChange={setFilterBus}
          getLabel={b => b.registration_number}
          getSub={b => `${b.capacity} places`}
          placeholder="Filtrer par bus…"
        />
        <Autocomplete<DriverOption>
          items={drivers} value={filterDriver} onChange={setFilterDriver}
          getLabel={d => d.full_name}
          placeholder="Filtrer par chauffeur…"
        />
        <Autocomplete<{ id: string; name: string }>
          items={companies} value={filterCompany} onChange={setFilterCompany}
          getLabel={c => c.name}
          placeholder="Filtrer par société…"
        />
      </div>

      {/* Convoys table */}
      {listLoading ? (
        <div className="p-8 flex items-center justify-center">
          <div className="w-8 h-8 border-4 rounded-full animate-spin"
            style={{ borderColor: 'var(--primary)', borderTopColor: 'transparent' }} />
        </div>
      ) : filteredConvoys.length === 0 ? (
        <div className="text-center py-16 rounded-2xl border-2 border-dashed" style={{ borderColor: 'var(--border)' }}>
          <Truck className="w-12 h-12 mx-auto mb-3" style={{ color: '#D1D5DB' }} />
          <p className="font-medium" style={{ color: 'var(--text-secondary)' }}>Aucun convoi sur cette période</p>
          <button onClick={openCreate}
            className="mt-4 inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-semibold text-white"
            style={{ backgroundColor: 'var(--primary)' }}>
            <Plus className="w-4 h-4" /> Créer un convoi
          </button>
        </div>
      ) : (
        <div className="rounded-xl border overflow-hidden" style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)' }}>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr style={{ backgroundColor: 'var(--bg-subtle)' }}>
                  {['Date', 'Ligne', 'Bus', 'Société', 'Chauffeur', 'Type', 'Pass.', 'Montant', 'Charges', 'Solde', ''].map((h, i) => (
                    <th key={i} className="px-3 py-3 text-left text-xs font-semibold uppercase tracking-wider"
                      style={{ color: 'var(--text-muted)' }}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y" style={{ borderColor: 'var(--border)' }}>
                {filteredConvoys.map(c => {
                  const charges = c.ratio_amount + c.carburant_amount + c.peage_amount + c.autres_amount;
                  const solde = c.amount - charges;
                  const overload = c.passengers_count > c.bus_capacity && c.bus_capacity > 0;
                  return (
                    <tr key={c.id} className="hover:opacity-80 transition-opacity">
                      <td className="px-3 py-2.5 whitespace-nowrap font-medium" style={{ color: 'var(--text-primary)' }}>
                        {safeFormatISO(c.departure_datetime || c.created_at, 'dd/MM HH:mm')}
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap" style={{ color: 'var(--text-primary)' }}>
                        {c.origin_city} → {c.destination_city}
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap font-medium" style={{ color: 'var(--text-primary)' }}>{c.bus_registration}</td>
                      <td className="px-3 py-2.5 whitespace-nowrap" style={{ color: 'var(--text-secondary)' }}>{c.company_name}</td>
                      <td className="px-3 py-2.5 whitespace-nowrap" style={{ color: 'var(--text-secondary)' }}>{c.driver_name}</td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <span className="text-xs px-1.5 py-0.5 rounded-full"
                          style={{ backgroundColor: c.trip_type === 'aller_retour' ? '#EEF2FF' : 'var(--bg-subtle)', color: c.trip_type === 'aller_retour' ? '#4338CA' : 'var(--text-secondary)' }}>
                          {c.trip_type === 'aller_retour' ? 'A-R' : 'Aller'}
                        </span>
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <span className="flex items-center gap-1" style={{ color: overload ? '#DC2626' : 'var(--text-primary)' }}>
                          {overload && <AlertTriangle className="w-3 h-3" />}
                          {c.passengers_count}/{c.bus_capacity || '—'}
                        </span>
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap font-bold" style={{ color: '#16A34A' }}>{formatCurrency(c.amount)}</td>
                      <td className="px-3 py-2.5 whitespace-nowrap" style={{ color: '#D97706' }}>{formatCurrency(charges)}</td>
                      <td className="px-3 py-2.5 whitespace-nowrap font-bold" style={{ color: solde >= 0 ? '#16A34A' : '#DC2626' }}>{formatCurrency(solde)}</td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <button onClick={() => openEdit(c)}
                          className="p-1.5 rounded-lg hover:bg-gray-100 transition-colors" title="Modifier">
                          <Edit3 className="w-4 h-4" style={{ color: 'var(--text-secondary)' }} />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr style={{ backgroundColor: 'var(--primary-light)' }}>
                  <td colSpan={6} className="px-3 py-3 text-sm font-bold" style={{ color: 'var(--primary)' }}>
                    TOTAL ({kpis.count} convoi{kpis.count > 1 ? 's' : ''})
                  </td>
                  <td className="px-3 py-3 text-sm font-bold" style={{ color: 'var(--primary)' }}>{kpis.totalPassengers}</td>
                  <td className="px-3 py-3 text-sm font-bold" style={{ color: '#16A34A' }}>{formatCurrency(kpis.totalAmount)}</td>
                  <td className="px-3 py-3 text-sm font-bold" style={{ color: '#D97706' }}>{formatCurrency(kpis.totalChargesAll)}</td>
                  <td className="px-3 py-3 text-sm font-bold" style={{ color: kpis.totalSolde >= 0 ? '#16A34A' : '#DC2626' }}>{formatCurrency(kpis.totalSolde)}</td>
                  <td></td>
                </tr>
              </tfoot>
            </table>
          </div>
        </div>
      )}

      {/* Link to report */}
      <div className="flex justify-end">
        <Link to="/chef-gare/convoys"
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium border"
          style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}>
          <FileText className="w-4 h-4" /> Voir le rapport détaillé
        </Link>
      </div>

      {/* ─── Create/Edit modal ─────────────────────────────────────────────── */}
      {showModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ backgroundColor: 'rgba(0,0,0,0.5)' }}>
          <div className="w-full max-w-3xl max-h-[90vh] overflow-y-auto rounded-2xl shadow-2xl"
            style={{ backgroundColor: 'var(--surface)' }}>
            {/* Modal header */}
            <div className="sticky top-0 flex items-center justify-between px-6 py-4 border-b z-10"
              style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)' }}>
              <h2 className="text-lg font-bold flex items-center gap-2" style={{ color: 'var(--text-primary)' }}>
                <Truck className="w-5 h-5" style={{ color: 'var(--primary)' }} />
                {editConvoy ? 'Modifier le convoi' : 'Nouveau convoi'}
              </h2>
              <button onClick={closeModal} className="p-1.5 rounded-lg hover:bg-gray-100">
                <X className="w-5 h-5" style={{ color: 'var(--text-muted)' }} />
              </button>
            </div>

            <div className="p-6 space-y-5">
              {/* Trip type */}
              <div>
                <label className="block mb-2 text-sm font-medium" style={{ color: 'var(--text-secondary)' }}>Type de trajet</label>
                <div className="grid grid-cols-2 gap-3">
                  {([['aller_simple', 'Aller simple'], ['aller_retour', 'Aller – Retour']] as const).map(([val, label]) => (
                    <button key={val} type="button" onClick={() => setForm(p => ({
                      ...p,
                      trip_type: val,
                      ...(val === 'aller_retour' && p.route_id && !p.retour_route_id
                        ? { retour_route_id: getMatchingReturnRouteId(p.route_id) }
                        : {}),
                    }))}
                      className="flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl border-2 text-sm font-semibold transition-all"
                      style={{
                        borderColor: form.trip_type === val ? 'var(--primary)' : 'var(--border)',
                        backgroundColor: form.trip_type === val ? 'var(--primary-light)' : 'transparent',
                        color: form.trip_type === val ? 'var(--primary)' : 'var(--text-secondary)',
                      }}>
                      {val === 'aller_simple' ? <ChevronRight className="w-4 h-4" /> : <RotateCcw className="w-4 h-4" />}
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Route + datetime */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block mb-1.5 text-sm font-medium" style={{ color: 'var(--text-secondary)' }}>Ville d'arrivée *</label>
                  <Autocomplete<CityOption>
                    items={cityOptions} value={form.route_id}
                    onChange={id => setForm(p => ({
                      ...p,
                      route_id: id,
                      ...(p.trip_type === 'aller_retour' ? { retour_route_id: getMatchingReturnRouteId(id) } : {}),
                    }))}
                    getLabel={city => city.name}
                    placeholder="Rechercher une ville…"
                    onCreate={editConvoy ? undefined : addConvoyCity}
                    createLabel={text => `Ajouter la ville « ${text} »`}
                  />
                </div>
                <div>
                  <label className="block mb-1.5 text-sm font-medium" style={{ color: 'var(--text-secondary)' }}>Date d’aller *</label>
                  <input type="datetime-local" value={form.departure_datetime}
                    onChange={e => setForm(p => ({ ...p, departure_datetime: e.target.value }))}
                    className="w-full px-3 py-2.5 border rounded-lg text-sm"
                    style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' }} />
                </div>
              </div>

              {/* Retour (aller_retour only, a new convoy), right after the outward trip as at the guichet */}
              {form.trip_type === 'aller_retour' && !editConvoy && (
                <div className="rounded-xl border-2 border-dashed p-4" style={{ borderColor: '#4338CA', backgroundColor: '#EEF2FF' }}>
                  <div className="flex items-center gap-2 mb-3">
                    <RotateCcw className="w-4 h-4" style={{ color: '#4338CA' }} />
                    <h3 className="text-sm font-bold" style={{ color: '#4338CA' }}>Trajet retour</h3>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label className="block mb-1.5 text-sm font-medium" style={{ color: 'var(--text-secondary)' }}>Ville de retour *</label>
                      <Autocomplete<CityOption>
                        items={returnCityOptions} value={form.retour_route_id}
                        onChange={id => setForm(p => ({ ...p, retour_route_id: id }))}
                        getLabel={city => city.name}
                        placeholder="Rechercher une ville…"
                      />
                    </div>
                    <div>
                      <label className="block mb-1.5 text-sm font-medium" style={{ color: 'var(--text-secondary)' }}>Date de retour *</label>
                      <input type="datetime-local" value={form.retour_departure_datetime}
                        onChange={e => setForm(p => ({ ...p, retour_departure_datetime: e.target.value }))}
                        className="w-full px-3 py-2.5 border rounded-lg text-sm"
                        style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' }} />
                    </div>
                  </div>
                  <p className="mt-2 text-xs" style={{ color: 'var(--text-muted)' }}>
                    Le retour utilise le même bus, chauffeur, passagers et charges que l'aller.
                  </p>
                </div>
              )}

              {/* Bus + Driver */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block mb-1.5 text-sm font-medium" style={{ color: 'var(--text-secondary)' }}>
                    Bus *
                    {selectedBus && (
                      <span className="ml-2 text-xs font-normal" style={{ color: 'var(--primary)' }}>
                        {selectedBus.capacity} places · {selectedBus.company?.name || '—'}
                      </span>
                    )}
                  </label>
                  <Autocomplete<BusOption>
                    items={buses} value={form.bus_id}
                    onChange={id => setForm(p => ({ ...p, bus_id: id }))}
                    getLabel={b => b.registration_number}
                    getSub={b => `${b.model || '—'} · ${b.capacity} places`}
                    placeholder="Rechercher un bus…"
                  />
                </div>
                <div>
                  <label className="block mb-1.5 text-sm font-medium" style={{ color: 'var(--text-secondary)' }}>Chauffeur *</label>
                  <Autocomplete<DriverOption>
                    items={drivers} value={form.driver_id}
                    onChange={id => setForm(p => ({ ...p, driver_id: id }))}
                    getLabel={d => d.full_name}
                    getSub={d => d.phone || ''}
                    placeholder="Rechercher un chauffeur…"
                  />
                </div>
              </div>

              {/* Passengers + Amount */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block mb-1.5 text-sm font-medium" style={{ color: 'var(--text-secondary)' }}>
                    Nombre de passagers
                    {busCapacity > 0 && (
                      <span className="ml-2 text-xs font-normal" style={{ color: 'var(--text-muted)' }}>
                        (capacité : {busCapacity})
                      </span>
                    )}
                  </label>
                  <input type="number" min={0} value={form.passengers_count}
                    onChange={e => setForm(p => ({ ...p, passengers_count: e.target.value }))}
                    className="w-full px-3 py-2.5 border rounded-lg text-sm"
                    style={{
                      borderColor: isOverload ? '#DC2626' : 'var(--border)',
                      backgroundColor: isOverload ? '#FEF2F2' : 'var(--surface)',
                      color: 'var(--text-primary)',
                    }} />
                  {isOverload && (
                    <p className="mt-1.5 text-xs flex items-center gap-1" style={{ color: '#DC2626' }}>
                      <AlertTriangle className="w-3.5 h-3.5" />
                      Risque de surcharge : {passengers} passagers pour {busCapacity} places
                    </p>
                  )}
                </div>
                <div>
                  <label className="block mb-1.5 text-sm font-medium" style={{ color: 'var(--text-secondary)' }}>Montant (FCFA) *</label>
                  <input type="number" min={0} value={form.amount}
                    onChange={e => setForm(p => ({ ...p, amount: e.target.value }))}
                    className="w-full px-3 py-2.5 border rounded-lg text-sm"
                    style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' }} />
                </div>
              </div>

              {/* ── Charges ── */}
              <div className="rounded-xl border p-4" style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg-subtle)' }}>
                <div className="flex items-center gap-2 mb-3">
                  <Receipt className="w-4 h-4" style={{ color: 'var(--primary)' }} />
                  <h3 className="text-sm font-bold" style={{ color: 'var(--text-primary)' }}>Charges du convoi</h3>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  {([['ratio_amount', 'Ratio'], ['carburant_amount', 'Carburant'], ['peage_amount', 'Péage'], ['autres_amount', 'Autres']] as const).map(([key, label]) => (
                    <div key={key}>
                      <label className="block mb-1 text-xs font-medium" style={{ color: 'var(--text-muted)' }}>{label}</label>
                      <input type="number" min={0} value={(form as any)[key]}
                        onChange={e => setForm(p => ({ ...p, [key]: e.target.value }))}
                        disabled={!!guichetCharges[key] && !(Number((form as any)[key]) > 0)}
                        className="w-full px-2.5 py-2 border rounded-lg text-sm disabled:opacity-60 disabled:cursor-not-allowed"
                        style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' }} />
                      {!!guichetCharges[key] && (
                        <p className="mt-1 text-xs" style={{ color: '#C2410C' }}>Déjà saisi au guichet : {formatCurrency(guichetCharges[key])}</p>
                      )}
                    </div>
                  ))}
                </div>
                <div className="mt-3 flex items-center justify-between text-sm">
                  <span style={{ color: 'var(--text-muted)' }}>Total charges : </span>
                  <span className="font-bold" style={{ color: '#D97706' }}>{formatCurrency(totalCharges)}</span>
                </div>
                <div className="flex items-center justify-between text-sm border-t mt-2 pt-2" style={{ borderColor: 'var(--border)' }}>
                  <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>Solde (Montant − Charges) : </span>
                  <span className="font-bold" style={{ color: solde >= 0 ? '#16A34A' : '#DC2626' }}>{formatCurrency(solde)}</span>
                </div>
              </div>

              {/* Observation */}
              <div>
                <label className="block mb-1.5 text-sm font-medium" style={{ color: 'var(--text-secondary)' }}>Observations</label>
                <textarea value={form.observation} rows={2}
                  onChange={e => setForm(p => ({ ...p, observation: e.target.value }))}
                  placeholder="Notes optionnelles…"
                  className="w-full px-3 py-2.5 border rounded-lg text-sm resize-none"
                  style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' }} />
              </div>
            </div>

            {/* Modal footer */}
            <div className="sticky bottom-0 flex items-center justify-end gap-3 px-6 py-4 border-t"
              style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)' }}>
              <button onClick={closeModal}
                className="px-4 py-2 rounded-lg border text-sm font-medium"
                style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}>
                Annuler
              </button>
              <button onClick={handleSubmit} disabled={!canSubmit || submitting}
                className="px-5 py-2 rounded-lg text-sm font-semibold text-white disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
                style={{ backgroundColor: 'var(--primary)' }}>
                {submitting && <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />}
                {editConvoy ? 'Enregistrer' : 'Créer le convoi'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
