import React, { useState, useEffect, useMemo } from 'react';
import { supabase } from '../../services/supabase';
import { createRefreshScheduler } from '../../utils/realtimeRefresh';
import { useAuthStore } from '../../store/authStore';
import toast from 'react-hot-toast';
import Pagination from '../../components/pos/Pagination';
import { usePagination } from '../../hooks/usePagination';
import { Monitor, TrendingUp, TicketCheck, Banknote, RefreshCw, ChevronDown, ChevronUp, MapPin, Calendar, AlertTriangle } from 'lucide-react';
import { format, startOfWeek, endOfWeek, startOfMonth, endOfMonth, startOfYear, endOfYear, parseISO } from 'date-fns';
import { safeFormat, safeFormatISO } from '@/utils/safeFormat';
import { useLatestRequest } from '@/hooks/useLatestRequest';

type Period = 'day' | 'week' | 'month' | 'year';

interface SaleRow {
  schedule_id: string;
  departure_datetime: string;
  arrival_datetime: string;
  status: string;
  counter_id: string | null;
  counter_number: number | null;
  departure_number: number | null;
  departure_date: string;
  route_name: string;
  origin_city: string;
  destination_city: string;
  driver_name: string;
  capacity: number;
  seats_sold: number;
  seats_remaining: number;
  total_ticket_amount: number;
  total_charges: number;
  solde_ticket: number;
  total_baggage?: number | null;
  /** Shared departure: this station's share only (seats, tickets, baggage, its part of the bus
   *  expenses). share_with: the other station(s) of the bus. */
  share_role?: 'principale' | 'partenaire' | null;
  seat_from?: number | null;
  seat_to?: number | null;
  share_with?: string | null;
}

const STATUS_LABELS: Record<string, { label: string; color: string; bg: string }> = {
  planifie:   { label: 'Planifié',    color: '#0369A1', bg: '#E0F2FE' },
  en_cours:   { label: 'En cours',    color: '#D97706', bg: '#FEF3C7' },
  termine:    { label: 'Terminé',     color: '#16A34A', bg: '#DCFCE7' },
  annule:     { label: 'Annulé',      color: '#DC2626', bg: '#FEE2E2' },
  retard:     { label: 'Retard',      color: '#9A3412', bg: '#FFEDD5' },
};

const PERIODS: { key: Period; label: string }[] = [
  { key: 'day', label: 'Jour' },
  { key: 'week', label: 'Semaine' },
  { key: 'month', label: 'Mois' },
  { key: 'year', label: 'Année' },
];

/** Net balance of a departure: tickets + baggage − expenses, as at the guichet closing (audit G9). */
function soldeOf(r: SaleRow): number {
  return (r.solde_ticket || 0) + (r.total_baggage || 0);
}

export default function ChefGareSalesTracking() {
  const { user } = useAuthStore();
  const [rows, setRows] = useState<SaleRow[]>([]);
  const [loading, setLoading] = useState(true);
  // Sales not read (audit B2): « — » and a message, never 0 nor « Aucun départ »
  const [loadError, setLoadError] = useState(false);
  const [dateFilter, setDateFilter] = useState(format(new Date(), 'yyyy-MM-dd'));
  const [period, setPeriod] = useState<Period>('day');
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const range = useMemo(() => {
    const ref = parseISO(dateFilter);
    switch (period) {
      case 'day':
        return { start: dateFilter, end: dateFilter, label: format(ref, 'EEEE d MMMM yyyy') };
      case 'week': {
        const s = startOfWeek(ref, { weekStartsOn: 1 });
        const e = endOfWeek(ref, { weekStartsOn: 1 });
        return { start: format(s, 'yyyy-MM-dd'), end: format(e, 'yyyy-MM-dd'), label: `${format(s, 'd MMM')} – ${format(e, 'd MMM yyyy')}` };
      }
      case 'month': {
        const s = startOfMonth(ref);
        const e = endOfMonth(ref);
        return { start: format(s, 'yyyy-MM-dd'), end: format(e, 'yyyy-MM-dd'), label: format(ref, 'MMMM yyyy') };
      }
      case 'year': {
        const s = startOfYear(ref);
        const e = endOfYear(ref);
        return { start: format(s, 'yyyy-MM-dd'), end: format(e, 'yyyy-MM-dd'), label: format(ref, 'yyyy') };
      }
    }
  }, [dateFilter, period]);

  useEffect(() => { load(); }, [range?.start, range?.end]);

  // Realtime: auto-refresh when a guichet makes a sale or modifies charges
  useEffect(() => {
    // Every sale of every guichet triggers an event: one reload every 10 s at most
    // Silent: the figures stay on screen during the reload (they were hidden every 10 s)
    const refresh = createRefreshScheduler(() => load(true));
    const channel = supabase
      .channel('chef-gare-sales-tracking-rt')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'reservations' }, refresh.schedule)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'counter_charges' }, refresh.schedule)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'schedules' }, refresh.schedule)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'baggage_tickets' }, refresh.schedule)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'mobile_bookings' }, refresh.schedule)
      .subscribe();

    return () => {
      refresh.cancel();
      supabase.removeChannel(channel);
    };
  }, [range?.start, range?.end]);

  /** `silent`: automatic refresh, the figures shown stay until the new ones arrive. */
  // Only the answer to the last request is shown (a slower, older period no longer replaces it)
  const beginRequest = useLatestRequest();
  const load = async (silent = false) => {
    const isCurrent = beginRequest();
    if (!range) return;
    if (!silent) {
      setLoading(true);
      setLoadError(false);
    }
    try {
      // The sales are asked at once, with the station (each call is a trip to the server, far away)
      const [{ data: stationId }, split] = await Promise.all([
        supabase.rpc('get_my_station_id'),
        supabase.rpc('get_station_sales_split', { p_from: range.start, p_to: range.end }),
      ]);
      if (!isCurrent()) return;
      if (!stationId) { toast.error('Impossible de récupérer votre gare'); return; }

      const { count: chefCount } = await supabase
        .from('station_managers')
        .select('id', { count: 'exact', head: true })
        .eq('station_id', stationId);
      if (!isCurrent()) return;
      const restrictManagerId = (chefCount ?? 0) > 1 ? user?.id ?? null : null;

      // Shared departures: the station's own share, on the departures it created and on those of
      // another station it loads (server function). A database not updated yet: the former view.
      let visibleCounterIds: string[] | null = null;
      if (restrictManagerId) {
        const { data: ownCounters } = await supabase
          .from('counters')
          .select('id')
          .eq('station_id', stationId)
          .eq('manager_id', restrictManagerId);
        if (!isCurrent()) return;
        visibleCounterIds = (ownCounters || []).map((c: any) => c.id);
        if (visibleCounterIds.length === 0) { setRows([]); return; }
      }
      // The former view only when the database has no such function yet; any other error (time
      // limit…) is shown: the view does not split the shared departures and is slower
      const missingFunction = split.error && (split.error.code === 'PGRST202' || split.error.code === '42883');
      if (split.error && !missingFunction) throw split.error;
      if (!split.error) {
        const all = ((split.data || []) as SaleRow[])
          .sort((a, b) => String(a.departure_datetime).localeCompare(String(b.departure_datetime)));
        setRows(visibleCounterIds ? all.filter(r => r.counter_id && visibleCounterIds!.includes(r.counter_id)) : all);
        setLoadError(false);
        return;
      }

      let summaryQuery = supabase
        .from('schedule_receipt_summary')
        .select('*')
        .eq('station_id', stationId)
        .gte('departure_date', range.start)
        .lte('departure_date', range.end)
        .order('departure_datetime', { ascending: true });

      if (visibleCounterIds) {
        summaryQuery = summaryQuery.in('counter_id', visibleCounterIds);
      }

      const { data, error } = await summaryQuery;
      if (!isCurrent()) return;

      if (error) throw error;
      setRows(data || []);
      setLoadError(false);
    } catch (err: any) {
      if (!isCurrent()) return;
      console.error('Ventes non chargées :', err);
      // An automatic refresh that fails keeps the figures shown
      if (silent) return;
      setRows([]);
      setLoadError(true);
      toast.error('Erreur de chargement des ventes');
    } finally {
      if (isCurrent()) setLoading(false);
    }
  };

  const totals = rows.reduce((acc, r) => ({
    departures: acc.departures + 1,
    tickets: acc.tickets + (r.seats_sold || 0),
    revenue: acc.revenue + (r.total_ticket_amount || 0),
    charges: acc.charges + (r.total_charges || 0),
    solde: acc.solde + soldeOf(r),
  }), { departures: 0, tickets: 0, revenue: 0, charges: 0, solde: 0 });

  const byCounter: Record<string, SaleRow[]> = {};
  rows.forEach(r => {
    const key = r.counter_number != null ? String(r.counter_number) : 'non_assigne';
    if (!byCounter[key]) byCounter[key] = [];
    byCounter[key].push(r);
  });

  const counterKeys = Object.keys(byCounter).sort((a, b) => {
    if (a === 'non_assigne') return 1;
    if (b === 'non_assigne') return -1;
    return Number(a) - Number(b);
  });

  return (
    <div className="p-8">
      {/* Header */}
      <div className="flex items-center justify-between mb-8 flex-wrap gap-4">
        <div>
          <h1 className="text-3xl font-bold" style={{ color: 'var(--text-primary)' }}>
            Suivi des ventes par guichet
          </h1>
          <p className="text-sm mt-1" style={{ color: 'var(--text-secondary)' }}>
            Détail des départs, billets vendus et recettes par guichet
          </p>
        </div>
        <div className="flex items-center gap-3 flex-wrap">
          {/* Period selector */}
          <div className="flex rounded-xl border overflow-hidden"
            style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)' }}>
            {PERIODS.map(p => (
              <button key={p.key} onClick={() => setPeriod(p.key)}
                className="px-3 py-2 text-sm font-medium transition-colors"
                style={{
                  color: period === p.key ? '#fff' : 'var(--text-secondary)',
                  backgroundColor: period === p.key ? 'var(--primary)' : 'transparent',
                }}>
                {p.label}
              </button>
            ))}
          </div>
          <input type="date" value={dateFilter}
            onChange={(e) => setDateFilter(e.target.value)}
            className="px-3 py-2 border rounded-xl text-sm"
            style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' }} />
          <button onClick={() => load()}
            className="flex items-center gap-2 px-4 py-2 rounded-xl border text-sm font-medium"
            style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}>
            <RefreshCw className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Active range badge */}
      <div className="flex items-center gap-2 mb-6">
        <Calendar className="w-4 h-4" style={{ color: 'var(--text-muted)' }} />
        <span className="text-sm font-medium capitalize" style={{ color: 'var(--text-secondary)' }}>
          {range?.label}
        </span>
      </div>

      {/* KPI summary */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-4 mb-8">
        {[
          { label: 'Départs', value: totals.departures, icon: <Monitor className="w-4 h-4" />, color: 'var(--primary)', fmt: (v: number) => v },
          { label: 'Billets vendus', value: totals.tickets, icon: <TicketCheck className="w-4 h-4" />, color: '#0369A1', fmt: (v: number) => v },
          { label: 'Recettes billets', value: totals.revenue, icon: <Banknote className="w-4 h-4" />, color: '#16A34A', fmt: (v: number) => `${(v / 1000).toFixed(0)}k` },
          { label: 'Charges', value: totals.charges, icon: <TrendingUp className="w-4 h-4" />, color: '#D97706', fmt: (v: number) => `${(v / 1000).toFixed(0)}k` },
          { label: 'Solde net', value: totals.solde, icon: <TrendingUp className="w-4 h-4" />, color: totals.solde >= 0 ? '#16A34A' : '#DC2626', fmt: (v: number) => `${(v / 1000).toFixed(0)}k` },
        ].map((kpi, i) => (
          <div key={i} className="rounded-2xl p-4 border shadow-sm" style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)' }}>
            <div className="flex items-center gap-2 mb-2">
              <span style={{ color: kpi.color }}>{kpi.icon}</span>
              <span className="text-xs font-medium" style={{ color: 'var(--text-muted)' }}>{kpi.label}</span>
            </div>
            <p className="text-2xl font-bold" style={{ color: kpi.color }}>
              {loadError ? '—' : kpi.fmt(kpi.value)}
            </p>
            {!loadError && kpi.value > 999 && <p className="text-xs" style={{ color: 'var(--text-muted)' }}>{kpi.value.toLocaleString()} FCFA</p>}
          </div>
        ))}
      </div>

      {loading ? (
        <div className="flex items-center justify-center py-16">
          <div className="w-8 h-8 border-4 rounded-full animate-spin"
            style={{ borderColor: 'var(--primary)', borderTopColor: 'transparent' }} />
        </div>
      ) : loadError ? (
        <div className="text-center py-16 rounded-2xl border-2" style={{ borderColor: '#FECACA', backgroundColor: '#FEF2F2' }}>
          <AlertTriangle className="w-12 h-12 mx-auto mb-3" style={{ color: '#DC2626' }} />
          <p className="font-medium" style={{ color: '#B91C1C' }}>Ventes indisponibles : le serveur n'a pas répondu.</p>
          <p className="text-sm mt-1" style={{ color: '#B91C1C' }}>Les chiffres ne sont pas à zéro, ils n'ont pas pu être chargés.</p>
          <button onClick={() => load()}
            className="mt-4 inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold text-white"
            style={{ backgroundColor: '#DC2626' }}>
            <RefreshCw className="w-4 h-4" /> Réessayer
          </button>
        </div>
      ) : rows.length === 0 ? (
        <div className="text-center py-16 rounded-2xl border-2 border-dashed" style={{ borderColor: 'var(--border)' }}>
          <Monitor className="w-12 h-12 mx-auto mb-3" style={{ color: '#D1D5DB' }} />
          <p className="font-medium" style={{ color: 'var(--text-secondary)' }}>Aucun départ pour cette période</p>
        </div>
      ) : (
        <div className="space-y-6">
          {counterKeys.map(key => {
            const counterRows = byCounter[key];
            const counterLabel = key === 'non_assigne' ? 'Non assigné' : `Guichet ${key}`;
            const counterTotals = counterRows.reduce((acc, r) => ({
              departures: acc.departures + 1,
              tickets: acc.tickets + (r.seats_sold || 0),
              revenue: acc.revenue + (r.total_ticket_amount || 0),
              charges: acc.charges + (r.total_charges || 0),
              solde: acc.solde + soldeOf(r),
            }), { departures: 0, tickets: 0, revenue: 0, charges: 0, solde: 0 });

            return (
              <div key={key} className="rounded-2xl border overflow-hidden shadow-sm"
                style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)' }}>
                {/* Counter header */}
                <div className="flex items-center gap-4 px-6 py-4 border-b"
                  style={{ backgroundColor: 'var(--primary-light)', borderColor: 'var(--border)' }}>
                  <div className="w-10 h-10 rounded-xl flex items-center justify-center font-black text-lg text-white flex-shrink-0"
                    style={{ backgroundColor: key === 'non_assigne' ? '#9CA3AF' : 'var(--primary)' }}>
                    {key === 'non_assigne' ? '?' : key}
                  </div>
                  <div className="flex-1">
                    <p className="font-bold" style={{ color: 'var(--text-primary)' }}>{counterLabel}</p>
                    <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                      {counterTotals.departures} départ{counterTotals.departures > 1 ? 's' : ''} • {counterTotals.tickets} billets
                    </p>
                  </div>
                  <div className="flex items-center gap-6 text-sm">
                    <div className="text-right">
                      <p className="font-bold text-green-700">{counterTotals.revenue.toLocaleString()}</p>
                      <p className="text-xs" style={{ color: 'var(--text-muted)' }}>Recettes</p>
                    </div>
                    <div className="text-right">
                      <p className="font-bold" style={{ color: counterTotals.solde >= 0 ? '#16A34A' : '#DC2626' }}>
                        {counterTotals.solde.toLocaleString()}
                      </p>
                      <p className="text-xs" style={{ color: 'var(--text-muted)' }}>Solde</p>
                    </div>
                  </div>
                </div>

                {/* Rows table, by pages like the bus list */}
                <PaginatedRows rows={counterRows} resetKey={`${range?.start}|${range?.end}`}>
                {pageRows => (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr style={{ backgroundColor: 'var(--bg-subtle)' }}>
                        {['Date', 'Départ', 'Itinéraire', 'Statut', 'Sièges vendus', 'Sièges restants', 'Recettes', 'Charges', 'Solde', ''].map(h => (
                          <th key={h} className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wide"
                            style={{ color: 'var(--text-muted)' }}>{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {pageRows.map(row => {
                        const statusCfg = STATUS_LABELS[row.status] || { label: row.status, color: '#6B7280', bg: '#F3F4F6' };
                        const isExpanded = expandedId === row.schedule_id;
                        return (
                          <React.Fragment key={row.schedule_id}>
                            <tr className="border-t hover:bg-gray-50 transition-colors"
                              style={{ borderColor: 'var(--border)' }}>
                              <td className="px-4 py-3 text-xs" style={{ color: 'var(--text-muted)' }}>
                                {row.departure_date ? safeFormatISO(row.departure_date, 'dd/MM') : '—'}
                              </td>
                              <td className="px-4 py-3 font-medium" style={{ color: 'var(--text-primary)' }}>
                                {safeFormat(row.departure_datetime, 'HH:mm')}
                              </td>
                              <td className="px-4 py-3">
                                <div className="flex items-center gap-1 text-xs" style={{ color: 'var(--text-secondary)' }}>
                                  <MapPin className="w-3 h-3 flex-shrink-0" />
                                  {row.origin_city} → {row.destination_city}
                                </div>
                                {row.share_role && (
                                  <span className="inline-block mt-1 px-2 py-0.5 rounded-full text-xs font-semibold"
                                    style={{ color: '#1D6FA4', backgroundColor: '#DBEAFE' }}
                                    title="Car partagé : seule la part de votre gare est comptée ici">
                                    {row.share_role === 'partenaire' ? 'Partagé · créé par ' : 'Partagé avec '}{row.share_with || 'une autre gare'}
                                    {row.seat_from && row.seat_to ? ` · vos sièges ${row.seat_from}-${row.seat_to}` : ''}
                                  </span>
                                )}
                              </td>
                              <td className="px-4 py-3">
                                <span className="px-2 py-1 rounded-full text-xs font-semibold"
                                  style={{ color: statusCfg.color, backgroundColor: statusCfg.bg }}>
                                  {statusCfg.label}
                                </span>
                              </td>
                              <td className="px-4 py-3 font-semibold text-center" style={{ color: 'var(--text-primary)' }}>
                                {row.seats_sold} / {row.capacity}
                              </td>
                              <td className="px-4 py-3 text-center"
                                style={{ color: row.seats_remaining === 0 ? '#DC2626' : '#16A34A', fontWeight: 600 }}>
                                {row.seats_remaining}
                              </td>
                              <td className="px-4 py-3 font-semibold" style={{ color: '#16A34A' }}>
                                {(row.total_ticket_amount || 0).toLocaleString()}
                              </td>
                              <td className="px-4 py-3" style={{ color: '#D97706' }}>
                                {(row.total_charges || 0).toLocaleString()}
                              </td>
                              <td className="px-4 py-3 font-bold"
                                style={{ color: soldeOf(row) >= 0 ? '#16A34A' : '#DC2626' }}>
                                {soldeOf(row).toLocaleString()}
                              </td>
                              <td className="px-4 py-3">
                                <button onClick={() => setExpandedId(isExpanded ? null : row.schedule_id)}
                                  className="p-1 rounded" style={{ color: 'var(--text-muted)' }}>
                                  {isExpanded ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                                </button>
                              </td>
                            </tr>
                            {isExpanded && (
                              <tr style={{ borderColor: 'var(--border)' }}>
                                <td colSpan={10} className="px-6 py-4 border-t"
                                  style={{ backgroundColor: 'var(--bg-subtle)', borderColor: 'var(--border)' }}>
                                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-sm">
                                    <div>
                                      <p className="text-xs font-medium mb-0.5" style={{ color: 'var(--text-muted)' }}>Chauffeur</p>
                                      <p style={{ color: 'var(--text-primary)' }}>{row.driver_name || '—'}</p>
                                    </div>
                                    <div>
                                      <p className="text-xs font-medium mb-0.5" style={{ color: 'var(--text-muted)' }}>Bus</p>
                                      <p style={{ color: 'var(--text-primary)' }}>{(row as any).registration_number || '—'}</p>
                                    </div>
                                    <div>
                                      <p className="text-xs font-medium mb-0.5" style={{ color: 'var(--text-muted)' }}>Arrivée prévue</p>
                                      <p style={{ color: 'var(--text-primary)' }}>
                                        {row.arrival_datetime ? safeFormat(row.arrival_datetime, 'HH:mm') : '—'}
                                      </p>
                                    </div>
                                    <div>
                                      <p className="text-xs font-medium mb-0.5" style={{ color: 'var(--text-muted)' }}>N° Départ</p>
                                      <p style={{ color: 'var(--text-primary)' }}>{row.departure_number ?? '—'}</p>
                                    </div>
                                  </div>
                                </td>
                              </tr>
                            )}
                          </React.Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                )}
                </PaginatedRows>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Departures of a guichet shown by pages, with the same pagination as the bus list. */
function PaginatedRows({ rows, resetKey, children }: {
  rows: SaleRow[];
  resetKey: string;
  children: (pageRows: SaleRow[]) => React.ReactNode;
}) {
  const pagination = usePagination(rows, 'sbta_chef_gare_sales_page_size', resetKey);
  return (
    <>
      {children(pagination.pageItems)}
      {rows.length > 0 && (
        <div className="border-t px-4 py-2" style={{ borderColor: 'var(--border)' }}>
          <Pagination
            page={pagination.page}
            pageCount={pagination.pageCount}
            pageSize={pagination.pageSize}
            total={pagination.total}
            onPageChange={pagination.setPage}
            onPageSizeChange={pagination.setPageSize}
            itemLabel="départs"
          />
        </div>
      )}
    </>
  );
}
