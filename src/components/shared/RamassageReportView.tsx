import { useState, useEffect, useCallback, useRef, type ReactNode } from 'react';
import { supabase } from '@/services/supabase';
import { fetchStationRouteIds } from '@/services/stationRoutes.service';
import { Download, Printer, Bus, RefreshCw, Filter, FileText, WifiOff } from 'lucide-react';
import { isOnline } from '@/services/pos/syncEngine';
import { getLignes } from '@/services/pos/departService';
import { cachedReportRows, keepReportRows, withDeviceChanges, type ReportRamassage } from '@/services/pos/ramassageReport';
import { format, subDays, startOfWeek, startOfYear } from 'date-fns';
import { safeFormat } from '@/utils/safeFormat';
import toast from 'react-hot-toast';
import { printRamassageReportThermal } from '@/services/pos/printService';
import ChangeRequestButton from '@/components/shared/ChangeRequestButton';
import { ramassageRouteLabel } from '@/utils/ramassageDirect';
import * as XLSX from 'xlsx';
import { jsPDF } from 'jspdf';

const fmtN = (n: number) => new Intl.NumberFormat('fr-CI', { maximumFractionDigits: 0 }).format(n);
const fmtFCFA = (n: number) => fmtN(n) + ' FCFA';

interface RamassageRow {
  id: string;
  created_at: string;
  collected_at: string | null;
  departure_datetime: string | null;
  departure_number: number | null;
  route_name: string | null;
  bus_registration: string | null;
  driver_name: string | null;
  origin_station_name: string | null;
  destination_station_name: string | null;
  collected_places: number | null;
  collected_amount: number | null;
  collected_by_name: string | null;
  counter_number: string | null;
  is_direct: boolean | null;
  status: string;
  route_id?: string | null;
  destination_station_id?: string | null;
  /** Recorded on this device and not yet sent (guichet offline) */
  not_sent?: boolean;
}

const PERIODS = [
  { label: 'Journalier', id: 'today' },
  { label: 'Hebdomadaire', id: 'week' },
  { label: 'Annuel', id: 'year' },
  { label: 'Personnalisé', id: 'custom' },
];

function getRange(id: string, cf: string, ct: string) {
  const today = new Date();
  if (id === 'custom') return { from: cf || format(today, 'yyyy-MM-dd'), to: ct || format(today, 'yyyy-MM-dd') };
  if (id === 'today') return { from: format(today, 'yyyy-MM-dd'), to: format(today, 'yyyy-MM-dd') };
  if (id === 'week') return { from: format(startOfWeek(today, { weekStartsOn: 1 }), 'yyyy-MM-dd'), to: format(today, 'yyyy-MM-dd') };
  if (id === 'year') return { from: format(startOfYear(today), 'yyyy-MM-dd'), to: format(today, 'yyyy-MM-dd') };
  return { from: format(subDays(today, 30), 'yyyy-MM-dd'), to: format(today, 'yyyy-MM-dd') };
}

interface Props {
  stationId: string | null;
  stationName?: string | null;
  title?: string;
  layout?: (children: ReactNode) => ReactNode;
  /**
   * Guichet: also the ramassages kept on this device and those recorded offline and not yet sent
   * (ramassage direct, collection validated). Without network, the report is made from them.
   */
  withDevice?: boolean;
  /**
   * Guichet: « Imprimer » prints the report on the thermal roll, one block per ramassage
   * (model rapport_ventes_ramassage_thermique.pdf). Elsewhere it stays the A4 table.
   */
  thermalPrint?: boolean;
  /**
   * Guichet: « Demander » (modification / suppression) on each validated ramassage, as for the
   * tickets and baggage (04/12/2026). Once collected, a ramassage left the « Collecte » list and no
   * request could be made on it any more. Not shown in the chef de gare's and admin's reports.
   */
  withChangeRequests?: boolean;
}

export default function RamassageReportView({ stationId, stationName, title = 'Rapport des ventes de ramassage', layout, withDevice = false, thermalPrint = false, withChangeRequests = false }: Props) {
  const [periodId, setPeriodId] = useState('today');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [filterRoute, setFilterRoute] = useState('all');
  const [filterPlate, setFilterPlate] = useState('');
  const [rows, setRows] = useState<RamassageRow[]>([]);
  const [routes, setRoutes] = useState<{ id: string; name: string }[]>([]);
  const [destinationCityNames, setDestinationCityNames] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  // Server not reachable: report made from the ramassages kept on this device
  const [deviceOnly, setDeviceOnly] = useState(false);
  const tableRef = useRef<HTMLDivElement>(null);

  const { from: dateFrom, to: dateTo } = getRange(periodId, customFrom, customTo);

  useEffect(() => {
    // « Ligne » filter: the lines of the station (its guichets' and those starting from it, audit
    // B3), every line when the station has none
    (async () => {
      const own = stationId ? await fetchStationRouteIds(stationId).catch(() => [] as string[]) : [];
      const q = supabase.from('routes').select('id, name');
      return (own.length > 0 ? q.in('id', own) : q).order('name');
    })().then(({ data }) => {
      if (data) setRoutes(data as { id: string; name: string }[]);
      // Without network on the guichet: the lines kept on the device
      else if (withDevice) getLignes().then(lines => setRoutes(lines.map(l => ({ id: l.id, name: l.name })))).catch(() => {});
    }, () => {
      if (withDevice) getLignes().then(lines => setRoutes(lines.map(l => ({ id: l.id, name: l.name })))).catch(() => {});
    });
    supabase.from('cities').select('id, name').then(({ data }) => {
      if (data) {
        setDestinationCityNames(Object.fromEntries(
          data.map(city => [String(city.id), String(city.name)]),
        ));
      }
    }, () => { /* offline: the city is already in the label of a ramassage direct */ });
  }, [withDevice, stationId]);

  const load = useCallback(async (silent = false) => {
    if (!stationId) return;
    if (!silent) setLoading(true); else setRefreshing(true);
    let serverRows: RamassageRow[] | null = null;
    if (!withDevice || isOnline()) {
      try {
        let q = supabase
          .from('ramassage_notifications')
          .select('*')
          .eq('status', 'done')
          .eq('destination_station_id', stationId)
          .gte('collected_at', `${dateFrom}T00:00:00`)
          .lte('collected_at', `${dateTo}T23:59:59`)
          .order('collected_at', { ascending: false });

        if (filterRoute !== 'all') q = q.eq('route_id', filterRoute);

        const { data, error } = await q;
        if (!error) serverRows = (data as RamassageRow[]) ?? [];
      } catch {
        // network cut: the device's copy below
      }
    }

    let result: RamassageRow[] = serverRows ?? [];
    if (withDevice) {
      if (serverRows) void keepReportRows(stationId, serverRows as unknown as ReportRamassage[]);
      // Server's list (or, without network, the copy kept on the device) + what was recorded
      // on this device and not yet sent
      const base = (serverRows ?? (await cachedReportRows(stationId))) as unknown as ReportRamassage[];
      const { rows: merged, notSent } = await withDeviceChanges(stationId, base);
      result = (merged as unknown as RamassageRow[])
        .filter(r => r.status === 'done' && (r.destination_station_id ?? stationId) === stationId)
        .filter(r => {
          const day = (r.collected_at ?? r.created_at ?? '').slice(0, 10);
          return day >= dateFrom && day <= dateTo;
        })
        .filter(r => filterRoute === 'all' || r.route_id === filterRoute)
        .map(r => (notSent.has(r.id) ? { ...r, not_sent: true } : r))
        .sort((a, b) => (b.collected_at ?? b.created_at ?? '').localeCompare(a.collected_at ?? a.created_at ?? ''));
      setDeviceOnly(!serverRows);
    }

    if (filterPlate.trim()) {
      const p = filterPlate.trim().toLowerCase();
      result = result.filter(r => (r.bus_registration ?? '').toLowerCase().includes(p));
    }

    setRows(result);
    setLoading(false);
    setRefreshing(false);
  }, [stationId, dateFrom, dateTo, filterRoute, filterPlate, withDevice]);

  useEffect(() => { load(); }, [load]);

  const getDestinationLabel = (row: RamassageRow) => {
    if (!row.is_direct) return row.destination_station_name ?? '—';
    const prefix = 'Ramassage direct — ';
    const storedValue = row.route_name?.startsWith(prefix)
      ? row.route_name.slice(prefix.length).trim()
      : row.route_name?.trim() ?? '';
    // The town the bus comes from (02/12/2026: the direct ramassage is entered at its destination)
    return `${prefix}de ${destinationCityNames[storedValue] ?? (storedValue || '—')}`;
  };

  const totals = rows.reduce((acc, r) => ({
    places: acc.places + (r.collected_places ?? 0),
    amount: acc.amount + Number(r.collected_amount ?? 0),
  }), { places: 0, amount: 0 });

  const exportExcel = () => {
    const wb = XLSX.utils.book_new();
    const sheetRows = rows.map(r => ({
      'Date': safeFormat(r.collected_at ?? r.created_at, 'dd/MM/yyyy'),
      'Heure': r.departure_datetime ? safeFormat(r.departure_datetime, 'HH:mm') : '—',
      'Type': r.is_direct ? 'Direct' : 'Ligne',
      'N° Départ': r.departure_number ?? '—',
      'Ligne': r.route_name ?? '—',
      'Immatriculation': r.bus_registration ?? '—',
      'Chauffeur': r.driver_name ?? '—',
      'Gare': r.origin_station_name ?? r.destination_station_name ?? '—',
      'Guichet': r.counter_number ?? '—',
      'Ville de destination': getDestinationLabel(r),
      'Sièges vendus': r.collected_places ?? 0,
      'Montant collecté': Number(r.collected_amount ?? 0),
      'Validé par': r.collected_by_name ?? '—',
    }));
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(sheetRows), 'Ventes ramassage');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet([{
      'Période': `${dateFrom} → ${dateTo}`,
      'Gare': stationName ?? '—',
      'Ligne': filterRoute === 'all' ? 'Toutes' : routes.find(r => r.id === filterRoute)?.name ?? filterRoute,
      'Immatriculation': filterPlate || 'Toutes',
      'Nombre de ramassages': rows.length,
      'Sièges vendus': totals.places,
      'Montant total': totals.amount,
      'Exporté le': format(new Date(), 'dd/MM/yyyy HH:mm'),
    }]), 'Résumé');
    XLSX.writeFile(wb, `rapport_ramassage_${dateFrom}_${dateTo}.xlsx`);
  };

  const exportPDF = async () => {
    if (!tableRef.current) return;
    const { default: html2canvas } = await import('html2canvas');
    const canvas = await html2canvas(tableRef.current, { scale: 1.5, useCORS: true });
    const imgData = canvas.toDataURL('image/png');
    const pdf = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
    const pageW = pdf.internal.pageSize.getWidth();
    const pageH = pdf.internal.pageSize.getHeight();
    const ratio = canvas.width / canvas.height;
    const imgH = Math.min(pageH - 25, (pageW - 20) / ratio);
    pdf.setFontSize(13);
    pdf.text(`${title} — ${stationName ?? ''}`, 10, 12);
    pdf.setFontSize(10);
    pdf.text(`Période: ${dateFrom} → ${dateTo}`, 10, 18);
    pdf.addImage(imgData, 'PNG', 10, 24, pageW - 20, imgH);
    pdf.save(`rapport_ramassage_${dateFrom}_${dateTo}.pdf`);
  };

  const [printingThermal, setPrintingThermal] = useState(false);
  const printThermal = async () => {
    const day = (iso: string) => safeFormat(`${iso}T00:00:00`, 'dd/MM/yyyy');
    setPrintingThermal(true);
    try {
      const ok = await printRamassageReportThermal({
        station_name: stationName ?? '—',
        period_from: day(dateFrom),
        period_to: day(dateTo),
        count: rows.length,
        total_seats: fmtN(totals.places),
        total_amount: fmtFCFA(totals.amount),
        rows: rows.map(r => ({
          date: safeFormat(r.collected_at ?? r.created_at, 'dd/MM/yyyy'),
          heure: r.departure_datetime ? safeFormat(r.departure_datetime, 'HH:mm') : '—',
          type: r.is_direct ? 'Direct' : 'Ligne',
          departure_number: r.departure_number != null ? String(r.departure_number) : '—',
          bus: r.bus_registration ?? '—',
          driver: r.driver_name ?? '—',
          gare: r.origin_station_name ?? r.destination_station_name ?? '—',
          guichet: r.counter_number ?? '—',
          destination: getDestinationLabel(r),
          seats: String(r.collected_places ?? 0),
          amount: fmtFCFA(Number(r.collected_amount ?? 0)),
          validated_by: r.collected_by_name ?? '—',
        })),
      });
      if (!ok) toast.error("L'impression du rapport n'a pas pu être lancée");
    } finally {
      setPrintingThermal(false);
    }
  };

  const printTable = () => {
    const win = window.open('', '_blank');
    if (!win) return;
    win.document.write(`<!DOCTYPE html><html><head><title>${title}</title>
    <style>body{font-family:Arial;font-size:11px}table{border-collapse:collapse;width:100%}th,td{border:1px solid #ccc;padding:4px 6px}th{background:#f0f0f0}.no-print{display:none}h1{font-size:16px}h2{font-size:13px}.summary{margin:10px 0}.summary span{margin-right:20px}</style>
    </head><body><h1>${title}</h1><h2>Gare: ${stationName ?? '—'} · Période: ${dateFrom} → ${dateTo}</h2>
    <div class="summary"><b>Ramassages:</b> ${rows.length} <b>Sièges:</b> ${totals.places} <b>Montant:</b> ${fmtFCFA(totals.amount)}</div>`);
    if (tableRef.current) win.document.write(tableRef.current.innerHTML);
    win.document.write('</body></html>');
    win.document.close();
    win.focus();
    setTimeout(() => win.print(), 400);
  };

  const content = (
    <div className="p-4 sm:p-6 space-y-5 max-w-[1400px] mx-auto">
      {/* Header */}
      <div className="flex items-start justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-2xl font-bold flex items-center gap-2" style={{ color: 'var(--text-primary)' }}>
            <FileText className="w-6 h-6" style={{ color: '#0EA5E9' }} />
            {title}
          </h1>
          <p className="text-sm mt-0.5" style={{ color: 'var(--text-secondary)' }}>
            {stationName ? `Gare: ${stationName} · ` : ''}{dateFrom} → {dateTo} · {rows.length} ramassage{rows.length > 1 ? 's' : ''} validé{rows.length > 1 ? 's' : ''}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={() => load(true)} disabled={refreshing}
            className="p-2 rounded-xl border" style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)' }}>
            <RefreshCw className={`w-4 h-4 ${refreshing ? 'animate-spin' : ''}`} style={{ color: 'var(--text-secondary)' }} />
          </button>
          <button onClick={thermalPrint ? printThermal : printTable} disabled={printingThermal}
            className="flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-medium border disabled:opacity-60"
            style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' }}>
            <Printer className="w-4 h-4" /> Imprimer
          </button>
          <button onClick={exportPDF}
            className="flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-medium"
            style={{ backgroundColor: '#EF4444', color: '#fff' }}>
            <Download className="w-4 h-4" /> PDF
          </button>
          <button onClick={exportExcel}
            className="flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-medium"
            style={{ backgroundColor: '#16A34A', color: '#fff' }}>
            <Download className="w-4 h-4" /> Excel
          </button>
        </div>
      </div>

      {deviceOnly && (
        <div className="rounded-xl px-3 py-2.5 flex items-start gap-2 text-sm"
          style={{ backgroundColor: 'var(--surface-raised)', border: '1px solid var(--border)', color: 'var(--text-secondary)' }}>
          <WifiOff className="w-4 h-4 mt-0.5 flex-shrink-0" />
          <span>Hors ligne : rapport fait avec les ramassages gardés sur ce poste et ceux enregistrés hors ligne. Il sera complété au retour du réseau.</span>
        </div>
      )}

      {/* Filters */}
      <div className="rounded-2xl border p-4 flex flex-wrap gap-3 items-center"
        style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)' }}>
        <Filter className="w-4 h-4" style={{ color: 'var(--text-muted)' }} />
        <div className="flex rounded-xl border overflow-hidden" style={{ borderColor: 'var(--border)' }}>
          {PERIODS.map(p => (
            <button key={p.id} onClick={() => setPeriodId(p.id)}
              className="px-3 py-1.5 text-sm font-medium transition-colors"
              style={{ backgroundColor: periodId === p.id ? '#0EA5E9' : 'var(--surface)', color: periodId === p.id ? '#fff' : 'var(--text-secondary)' }}>
              {p.label}
            </button>
          ))}
        </div>
        {periodId === 'custom' && (
          <>
            <input type="date" value={customFrom} onChange={e => setCustomFrom(e.target.value)}
              className="px-3 py-1.5 border rounded-lg text-sm"
              style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' }} />
            <span style={{ color: 'var(--text-muted)' }}>→</span>
            <input type="date" value={customTo} onChange={e => setCustomTo(e.target.value)}
              className="px-3 py-1.5 border rounded-lg text-sm"
              style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' }} />
          </>
        )}
        <select value={filterRoute} onChange={e => setFilterRoute(e.target.value)}
          className="px-3 py-1.5 border rounded-xl text-sm"
          style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' }}>
          <option value="all">Toutes les lignes</option>
          {routes.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
        </select>
        <input type="text" value={filterPlate} onChange={e => setFilterPlate(e.target.value)} placeholder="Immatriculation"
          className="px-3 py-1.5 border rounded-xl text-sm w-36"
          style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' }} />
      </div>

      {/* KPIs */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="rounded-xl border p-4" style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)' }}>
          <p className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>Nombre de ramassages</p>
          <p className="text-lg font-bold" style={{ color: '#0EA5E9' }}>{rows.length}</p>
        </div>
        <div className="rounded-xl border p-4" style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)' }}>
          <p className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>Sièges vendus</p>
          <p className="text-lg font-bold" style={{ color: 'var(--text-primary)' }}>{fmtN(totals.places)}</p>
        </div>
        <div className="rounded-xl border p-4" style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)' }}>
          <p className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>Montant total collecté</p>
          <p className="text-lg font-bold" style={{ color: '#15803D' }}>{fmtFCFA(totals.amount)}</p>
        </div>
      </div>

      {/* Table */}
      {loading ? (
        <div className="flex justify-center py-16">
          <div className="w-8 h-8 border-4 rounded-full animate-spin" style={{ borderColor: '#0EA5E9', borderTopColor: 'transparent' }} />
        </div>
      ) : (
        <div ref={tableRef} className="rounded-2xl border overflow-hidden" style={{ borderColor: 'var(--border)' }}>
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead style={{ backgroundColor: 'var(--surface-raised)' }}>
                <tr>
                  {['Date', 'Heure', 'Type', 'N° Départ', 'Immatriculation', 'Chauffeur', 'Gare', 'Guichet', 'Ville de destination', 'Sièges', 'Montant', 'Validé par'].map(h => (
                    <th key={h} className="px-3 py-3 text-left text-xs font-medium whitespace-nowrap"
                      style={{ color: 'var(--text-secondary)' }}>{h}</th>
                  ))}
                  {withChangeRequests && (
                    <th data-html2canvas-ignore className="no-print px-3 py-3 text-left text-xs font-medium whitespace-nowrap"
                      style={{ color: 'var(--text-secondary)' }}>Action</th>
                  )}
                </tr>
              </thead>
              <tbody style={{ backgroundColor: 'var(--surface)' }}>
                {rows.length === 0 ? (
                  <tr>
                    <td colSpan={withChangeRequests ? 13 : 12} className="px-4 py-8 text-center" style={{ color: 'var(--text-muted)' }}>
                      Aucun ramassage validé sur cette période.
                    </td>
                  </tr>
                ) : rows.map(r => (
                  <tr key={r.id} className="border-t" style={{ borderColor: 'var(--border)' }}>
                    <td className="px-3 py-2.5 text-sm whitespace-nowrap" style={{ color: 'var(--text-primary)' }}>
                      {safeFormat(r.collected_at ?? r.created_at, 'dd/MM/yyyy')}
                    </td>
                    <td className="px-3 py-2.5 text-sm" style={{ color: 'var(--text-primary)' }}>
                      {r.departure_datetime ? safeFormat(r.departure_datetime, 'HH:mm') : '—'}
                    </td>
                    <td className="px-3 py-2.5 text-sm" style={{ color: 'var(--text-primary)' }}>
                      <span className="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-bold"
                        style={{ backgroundColor: r.is_direct ? 'var(--primary-light, #E0F2FE)' : 'var(--surface-raised)', color: r.is_direct ? '#0EA5E9' : 'var(--text-secondary)' }}>
                        {r.is_direct ? 'Direct' : 'Ligne'}
                      </span>
                      {r.not_sent && (
                        <div className="mt-0.5 text-[10px] font-bold whitespace-nowrap" style={{ color: '#B45309' }}>Pas encore envoyé</div>
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-sm font-bold" style={{ color: 'var(--text-primary)' }}>
                      {r.departure_number ?? '—'}
                    </td>
                    <td className="px-3 py-2.5 text-sm font-bold" style={{ color: 'var(--text-primary)' }}>{r.bus_registration ?? '—'}</td>
                    <td className="px-3 py-2.5 text-sm" style={{ color: 'var(--text-primary)' }}>{r.driver_name ?? '—'}</td>
                    <td className="px-3 py-2.5 text-sm" style={{ color: 'var(--text-secondary)' }}>{r.origin_station_name ?? r.destination_station_name ?? '—'}</td>
                    <td className="px-3 py-2.5 text-sm" style={{ color: 'var(--text-secondary)' }}>{r.counter_number ?? '—'}</td>
                    <td className="px-3 py-2.5 text-sm" style={{ color: 'var(--text-secondary)' }}>
                      {getDestinationLabel(r)}
                    </td>
                    <td className="px-3 py-2.5 text-sm font-bold" style={{ color: 'var(--text-primary)' }}>{r.collected_places ?? 0}</td>
                    <td className="px-3 py-2.5 text-sm font-bold" style={{ color: '#15803D' }}>{fmtFCFA(Number(r.collected_amount ?? 0))}</td>
                    <td className="px-3 py-2.5 text-sm" style={{ color: 'var(--text-secondary)' }}>{r.collected_by_name ?? '—'}</td>
                    {withChangeRequests && (
                      <td data-html2canvas-ignore className="no-print px-3 py-2.5 text-sm whitespace-nowrap">
                        {r.not_sent ? (
                          <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>Après l&apos;envoi</span>
                        ) : (
                          <ChangeRequestButton
                            compact
                            operationType="paiement_recette"
                            operationId={r.id}
                            operationTable="ramassage_notifications"
                            operationReference={`Ramassage ${r.bus_registration ?? ''} — ${r.is_direct ? ramassageRouteLabel(r.route_name) : `Départ N°${r.departure_number ?? ''}`}`}
                            operationSnapshot={r as unknown as Record<string, unknown>}
                            stationId={stationId ?? undefined}
                            stationName={stationName ?? undefined}
                          />
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
              {rows.length > 0 && (
                <tfoot style={{ backgroundColor: 'var(--surface-raised)' }}>
                  <tr className="border-t-2" style={{ borderColor: 'var(--border)' }}>
                    <td colSpan={9} className="px-3 py-3 text-sm font-bold text-right" style={{ color: 'var(--text-secondary)' }}>Total</td>
                    <td className="px-3 py-3 text-sm font-bold" style={{ color: 'var(--text-primary)' }}>{fmtN(totals.places)}</td>
                    <td className="px-3 py-3 text-sm font-bold" style={{ color: '#15803D' }}>{fmtFCFA(totals.amount)}</td>
                    <td></td>
                    {withChangeRequests && <td data-html2canvas-ignore className="no-print"></td>}
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </div>
      )}
    </div>
  );

  if (layout) return layout(content);
  return content;
}
