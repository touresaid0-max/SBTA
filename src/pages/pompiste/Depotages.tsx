import React, { useState, useEffect, useMemo } from 'react';
import { supabase } from '../../services/supabase';
import toast from 'react-hot-toast';
import { Plus, Search, X, ArrowDownCircle, Droplets as DropletsIcon, Timer, Printer, Ruler, AlertTriangle, Camera, Pencil, Image as ImageIcon } from 'lucide-react';
import { formatCurrency } from '../../utils/formatCurrency';
import { format } from 'date-fns';
import { safeFormat } from '@/utils/safeFormat';
import { usePompisteTanks } from '../../hooks/usePompisteTanks';
import { printDepotageBordereau, type DepotageBordereauData } from '../../utils/printDepotageBordereau';
import { fetchCorrections, correctionTitle, historyTitle, CORRECTED_STYLE, uploadDepotagePhoto, storeDepotagePhoto, openDepotagePhoto, fetchLatestRequests, requestCorrection, cancelCorrection, previewTitle, type RecordCorrections, type CorrectionRequest } from '../../services/fuelCorrections';
import PendingCorrections from '../../components/pompiste/PendingCorrections';

/*
 * Fiche de dépotage (demande du responsable carburant et du DG, 17/11/2026 ; retours du pompiste
 * le 18/11) :
 *  1. livraison : bon du fournisseur, quantité annoncée ;
 *  2. avant de dépoter : stock de départ jaugé, contrôle « contre-plein » de la citerne, et la
 *     fin du dépotage (la citerne peut arriver la nuit et être dépotée un autre jour : seule
 *     compte l'heure de fin du dépotage, d'où part l'heure de repos) ;
 *  3. au moins une heure après la fin du dépotage, la mesure à la règle, sur la même fiche ou plus
 *     tard (« Saisir la mesure ») : la base calcule le dépotage réel et les écarts, et met la cuve
 *     au niveau mesuré (record_depotage_measure).
 * L'écart, en plus ou en moins, figure sur le bordereau.
 */

// Rest of the fuel in the tank before measuring
const REST_MINUTES = 60;
// Above this share of the announced quantity, an observation is required with the measurement
const NOTE_THRESHOLD_PCT = 0.5;

interface Depotage {
  id: string; depot_date: string; tank_id: string; quantity_liters: number; stock_before: number;
  stock_after: number; unit_price: number; total_amount: number;
  observation: string | null; created_at: string;
  delivery_note_number: string | null; arrival_at: string | null;
  announced_quantity: number | null; citerne_variance: number | null;
  measured_level_after: number | null; withdrawn_during_rest: number | null;
  measured_at: string | null; measured_by: string | null; measure_observation: string | null;
  measure_status: 'en_attente_mesure' | 'mesure' | 'sans_mesure' | null;
  variance_total: number | null; variance_unloading: number | null;
  pompiste_id: string | null;
  supplier_id: string; product_id: string; purchase_order_id: string | null;
  /** Photo of the delivery note (storage fuel-bons), 30/12/2026 */
  delivery_note_photo?: string | null;
  tanks?: { name: string; capacity_liters: number } | null;
  fuel_suppliers?: { name: string } | null;
  fuel_products?: { designation: string } | null;
  fuel_purchase_orders?: { order_number: string } | null;
}

type CiterneState = 'conforme' | 'manque' | 'surplus';

const pad = (x: number) => String(x).padStart(2, '0');
const todayStr = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const nowTime = () => { const d = new Date(); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const localDateTime = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;

const EMPTY = {
  depot_date: todayStr(), arrival_time: nowTime(),
  // Measurement at the ruler, on the same sheet (optional: otherwise later)
  measured_level: '', measured_date: todayStr(), measured_time: nowTime(), measure_note: '',
  tank_id: '', supplier_id: '', purchase_order_id: '', product_id: '',
  delivery_note_number: '', announced_quantity: '', stock_before: '',
  citerne_state: 'conforme' as CiterneState, citerne_liters: '',
  unit_price: '', observation: '',
};

const L = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${Math.round(Number(v)).toLocaleString('fr-FR')} L`);
const signedL = (v: number | null | undefined) => {
  if (v === null || v === undefined) return '—';
  const x = Math.round(Number(v));
  return `${x > 0 ? '+ ' : x < 0 ? '− ' : ''}${Math.abs(x).toLocaleString('fr-FR')} L`;
};
const varianceColor = (v: number | null | undefined) =>
  v === null || v === undefined ? 'var(--text-muted)' : v < 0 ? '#AF3029' : v > 0 ? '#1D6FA4' : 'var(--text-secondary)';
const field = 'w-full px-3 py-2.5 border rounded-xl text-sm outline-none';
const fieldStyle = { borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' } as const;
const lbl = 'block text-xs font-semibold mb-1.5';

export default function Depotages() {
  const { tanks: myTanks, tankIds, loading: tanksLoading, isPompiste, isSupervisor } = usePompisteTanks();
  const [depotages, setDepotages] = useState<Depotage[]>([]);
  const [tanks, setTanks] = useState<any[]>([]);
  const [suppliers, setSuppliers] = useState<any[]>([]);
  const [products, setProducts] = useState<any[]>([]);
  const [purchaseOrders, setPurchaseOrders] = useState<any[]>([]);
  const [names, setNames] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({ ...EMPTY });
  const [saving, setSaving] = useState(false);
  const [search, setSearch] = useState('');
  const [measuring, setMeasuring] = useState<Depotage | null>(null);
  // Photo of the delivery note taken at the end of the dépotage, and the corrections shown in red
  const [photoFile, setPhotoFile] = useState<File | null>(null);
  const [corrections, setCorrections] = useState<Map<string, RecordCorrections>>(new Map());
  const [correcting, setCorrecting] = useState<Depotage | null>(null);
  // Latest correction request of each line: waiting for the supervisor, or refused
  const [requests, setRequests] = useState<Map<string, CorrectionRequest>>(new Map());

  useEffect(() => { if (!tanksLoading) { load(); loadRefs(); } }, [tanksLoading, tankIds.join(',')]);

  const load = async () => {
    setLoading(true);
    let q = supabase.from('fuel_depotages')
      .select('*, tanks:tank_id(name, capacity_liters), fuel_suppliers:supplier_id(name), fuel_products:product_id(designation), fuel_purchase_orders:purchase_order_id(order_number)')
      .order('created_at', { ascending: false });
    if (isPompiste && tankIds.length > 0) q = q.in('tank_id', tankIds);
    else if (isPompiste) q = q.eq('tank_id', '00000000-0000-0000-0000-000000000000');
    const { data, error } = await q;
    if (error) { toast.error('Erreur de chargement'); setLoading(false); return; }
    const rows = (data as Depotage[]) || [];
    setDepotages(rows);
    const lineIds = rows.map(r => r.id);
    const [corr, reqs] = await Promise.all([fetchCorrections('depotage', lineIds), fetchLatestRequests('depotage', lineIds)]);
    setCorrections(corr);
    setRequests(reqs);
    // Names of the pompistes who recorded or measured, for the bordereau
    const ids = Array.from(new Set(rows.flatMap(r => [r.pompiste_id, r.measured_by]).filter(Boolean))) as string[];
    if (ids.length > 0) {
      const { data: users } = await supabase.from('users').select('id, full_name').in('id', ids);
      setNames(Object.fromEntries(((users ?? []) as { id: string; full_name: string | null }[]).map(u => [u.id, u.full_name ?? ''])));
    }
    setLoading(false);
  };

  const loadRefs = async () => {
    const [t, s, p, po] = await Promise.all([
      (async () => {
        let tq = supabase.from('fuel_tanks').select('id, name, current_level_liters, capacity_liters').eq('is_active', true).order('name');
        if (isPompiste && tankIds.length > 0) tq = tq.in('id', tankIds);
        else if (isPompiste) tq = tq.eq('id', '00000000-0000-0000-0000-000000000000');
        return tq;
      })(),
      supabase.from('fuel_suppliers').select('id, name').eq('is_active', true).order('name'),
      supabase.from('fuel_products').select('id, designation, unit_price').eq('is_active', true).order('designation'),
      supabase.from('fuel_purchase_orders').select('id, order_number').in('status', ['valide', 'livre_partiel']).order('order_number'),
    ]);
    setTanks(t.data || []);
    setSuppliers(s.data || []);
    setProducts(p.data || []);
    setPurchaseOrders(po.data || []);
  };

  const pending = useMemo(() => depotages.filter(d => d.measure_status === 'en_attente_mesure'), [depotages]);
  const pendingTankIds = useMemo(() => new Set(pending.map(d => d.tank_id)), [pending]);

  // Totals of the month, for the measured deliveries
  const monthTotals = useMemo(() => {
    const now = new Date();
    const inMonth = depotages.filter(d => {
      const at = new Date(d.arrival_at || d.created_at);
      return d.measure_status === 'mesure' && at.getFullYear() === now.getFullYear() && at.getMonth() === now.getMonth();
    });
    return inMonth.reduce((acc, d) => ({
      announced: acc.announced + Number(d.announced_quantity ?? 0),
      received: acc.received + Number(d.quantity_liters ?? 0),
      variance: acc.variance + Number(d.variance_total ?? 0),
      value: acc.value + Number(d.variance_total ?? 0) * Number(d.unit_price ?? 0),
    }), { announced: 0, received: 0, variance: 0, value: 0 });
  }, [depotages]);

  const handleTankChange = (tankId: string) => {
    const tank = tanks.find(t => t.id === tankId);
    setForm(f => ({ ...f, tank_id: tankId, stock_before: tank ? String(Number(tank.current_level_liters)) : '' }));
  };

  const handleProductChange = (productId: string) => {
    const prod = products.find(p => p.id === productId);
    setForm(f => ({ ...f, product_id: productId, unit_price: prod ? String(prod.unit_price) : '' }));
  };

  const announced = parseFloat(form.announced_quantity) || 0;
  const stockBefore = parseFloat(form.stock_before);
  const citerneLiters = Math.abs(parseFloat(form.citerne_liters) || 0);
  const citerneVariance = form.citerne_state === 'manque' ? -citerneLiters : form.citerne_state === 'surplus' ? citerneLiters : 0;
  const selectedTank = tanks.find(t => t.id === form.tank_id);
  const expected = (isNaN(stockBefore) ? 0 : stockBefore) + announced;
  // End of the unloading: the rest before measuring starts there
  const endAt = new Date(`${form.depot_date}T${form.arrival_time || '00:00'}:00`);
  const measureFrom = new Date(endAt.getTime() + REST_MINUTES * 60_000);
  // Measurement entered on the sheet
  const measuredLevel = parseFloat(form.measured_level);
  const hasMeasure = form.measured_level !== '' && !isNaN(measuredLevel);
  const measuredAt = new Date(`${form.measured_date}T${form.measured_time || '00:00'}:00`);
  const received = hasMeasure && !isNaN(stockBefore) ? measuredLevel - stockBefore : null;
  const totalVariance = received !== null ? received - announced : null;
  const unloadingVariance = totalVariance !== null ? totalVariance - citerneVariance : null;
  const price = parseFloat(form.unit_price) || 0;
  const measureTooEarly = hasMeasure && !isNaN(measuredAt.getTime()) && !isNaN(endAt.getTime())
    && measuredAt.getTime() - endAt.getTime() < REST_MINUTES * 60_000;
  const minutesAfterEnd = Math.max(0, Math.floor((measuredAt.getTime() - endAt.getTime()) / 60_000));
  // A level below the starting stock is impossible after a delivery: usually the starting stock is
  // the theoretical level, not the one gauged, or the reading is incomplete
  const measureBelowStock = received !== null && received < 0;
  const measureNoteRequired = totalVariance !== null && announced > 0 && Math.abs(totalVariance) > (announced * NOTE_THRESHOLD_PCT) / 100;
  const [confirmEarlySheet, setConfirmEarlySheet] = useState(false);

  const handleSave = async (earlyConfirmed = false) => {
    if (!form.tank_id || !form.supplier_id || !form.product_id || !form.announced_quantity) {
      toast.error('Cuve, fournisseur, produit et quantité annoncée obligatoires'); return;
    }
    if (announced <= 0) { toast.error('Quantité annoncée invalide'); return; }
    if (isNaN(stockBefore) || stockBefore < 0) { toast.error('Stock de départ invalide'); return; }
    if (form.citerne_state !== 'conforme' && citerneLiters <= 0) { toast.error('Indiquez l\'écart constaté sur la citerne, ou choisissez « Conforme »'); return; }
    if (citerneLiters >= announced) { toast.error('Écart citerne supérieur à la quantité annoncée'); return; }
    if (selectedTank && Number(selectedTank.capacity_liters) > 0 && expected > Number(selectedTank.capacity_liters)) {
      toast.error(`Dépassement de capacité : ${expected.toLocaleString('fr-FR')} L attendus pour ${Number(selectedTank.capacity_liters).toLocaleString('fr-FR')} L`); return;
    }
    if (pendingTankIds.has(form.tank_id)) { toast.error('Un dépotage de cette cuve attend encore sa mesure : saisissez-la d\'abord'); return; }
    const arrival = endAt;
    if (isNaN(arrival.getTime()) || arrival.getTime() > Date.now() + 5 * 60_000) { toast.error('Heure de fin du dépotage invalide (dans le futur)'); return; }
    if (hasMeasure) {
      if (measuredLevel < 0) { toast.error('Niveau mesuré invalide'); return; }
      if (selectedTank && Number(selectedTank.capacity_liters) > 0 && measuredLevel > Number(selectedTank.capacity_liters)) {
        toast.error(`Le niveau mesuré dépasse la capacité de la cuve (${Number(selectedTank.capacity_liters).toLocaleString('fr-FR')} L)`); return;
      }
      if (measureBelowStock) { toast.error('Niveau lu inférieur au stock de départ : vérifiez le stock jaugé avant de dépoter ou le niveau lu'); return; }
      if (isNaN(measuredAt.getTime()) || measuredAt.getTime() < arrival.getTime() || measuredAt.getTime() > Date.now() + 5 * 60_000) {
        toast.error('Heure de la mesure invalide : après la fin du dépotage et pas dans le futur'); return;
      }
      if (measureNoteRequired && !form.measure_note.trim()) { toast.error(`Écart de plus de ${NOTE_THRESHOLD_PCT} % : indiquez une observation sur la mesure`); return; }
      if (measureTooEarly && !earlyConfirmed) { setConfirmEarlySheet(true); return; }
    }
    setConfirmEarlySheet(false);

    setSaving(true);
    try {
      const { data: created, error } = await supabase.from('fuel_depotages').insert({
        depot_date: form.depot_date,
        arrival_at: arrival.toISOString(),
        tank_id: form.tank_id,
        supplier_id: form.supplier_id,
        purchase_order_id: form.purchase_order_id || null,
        product_id: form.product_id,
        delivery_note_number: form.delivery_note_number.trim() || null,
        announced_quantity: announced,
        // Until the measurement the tank holds the announced quantity (set again by the database)
        quantity_liters: announced,
        stock_before: stockBefore,
        citerne_variance: citerneVariance,
        unit_price: parseFloat(form.unit_price) || 0,
        observation: form.observation.trim() || null,
      }).select('id').single();
      if (error) throw error;
      if (hasMeasure && created?.id) {
        const { error: mError } = await supabase.rpc('record_depotage_measure', {
          p_depotage_id: created.id, p_measured_level: measuredLevel, p_measured_at: measuredAt.toISOString(),
          p_observation: form.measure_note.trim() || null,
        });
        if (mError) {
          toast.error(`Dépotage enregistré, mais la mesure a été refusée : ${mError.message}. Saisissez-la avec « Saisir la mesure ».`);
        } else {
          toast.success('Dépotage et mesure enregistrés — la cuve est au niveau mesuré');
        }
      } else {
        toast.success(`Dépotage enregistré — mesure à la règle à faire à partir de ${format(measureFrom, 'dd/MM HH:mm')}`);
      }
      if (photoFile && created?.id) {
        try { await uploadDepotagePhoto(created.id, photoFile); }
        catch { toast('Photo du bon non envoyée : ajoutez-la avec « Corriger »', { icon: '⚠️', duration: 8000 }); }
      }
      setPhotoFile(null);
      setShowForm(false); load(); loadRefs();
    } catch (e: any) { toast.error(e.message || 'Erreur'); }
    finally { setSaving(false); }
  };

  const bordereauData = (d: Depotage): DepotageBordereauData => ({
    tankName: d.tanks?.name ?? '—',
    supplierName: d.fuel_suppliers?.name ?? '—',
    productName: d.fuel_products?.designation ?? '—',
    deliveryNote: d.delivery_note_number,
    arrivalAt: d.arrival_at || d.created_at,
    measuredAt: d.measured_at,
    stockBefore: Number(d.stock_before),
    announced: Number(d.announced_quantity ?? d.quantity_liters),
    measuredLevel: d.measure_status === 'mesure' ? Number(d.measured_level_after) : null,
    received: d.measure_status === 'mesure' ? Number(d.quantity_liters) : null,
    withdrawnDuringRest: Number(d.withdrawn_during_rest ?? 0),
    varianceTotal: d.measure_status === 'mesure' ? Number(d.variance_total) : null,
    varianceLoading: Number(d.citerne_variance ?? 0),
    varianceUnloading: d.measure_status === 'mesure' ? Number(d.variance_unloading) : null,
    unitPrice: Number(d.unit_price ?? 0),
    observation: [d.observation, d.measure_observation].filter(Boolean).join(' — ') || null,
    pompisteName: (d.measured_by && names[d.measured_by]) || (d.pompiste_id && names[d.pompiste_id]) || null,
  });

  const filtered = depotages.filter(d => {
    const q = search.toLowerCase();
    return !q || (d.tanks?.name || '').toLowerCase().includes(q) || (d.fuel_suppliers?.name || '').toLowerCase().includes(q)
      || (d.delivery_note_number || '').toLowerCase().includes(q);
  });

  const statusBadge = (d: Depotage) => {
    if (d.measure_status === 'en_attente_mesure') return { label: 'En attente de mesure', bg: '#FEF3C7', color: '#92400E' };
    if (d.measure_status === 'sans_mesure') return { label: 'Sans mesure', bg: 'var(--surface-raised)', color: 'var(--text-muted)' };
    const v = Number(d.variance_total ?? 0);
    if (v < 0) return { label: 'Mesuré · manque', bg: '#f8d7d5', color: '#AF3029' };
    if (v > 0) return { label: 'Mesuré · surplus', bg: '#DBEAFE', color: '#1D6FA4' };
    return { label: 'Mesuré', bg: '#d4edda', color: '#0B7439' };
  };

  return (
    <div className="p-8">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-3xl font-bold mb-1 flex items-center gap-2" style={{ color: 'var(--text-primary)' }}>
            <ArrowDownCircle className="w-7 h-7" style={{ color: '#16A34A' }} /> Dépotages
          </h1>
          <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>Entrées carburant dans les cuves — quantité annoncée, puis mesure à la règle une heure après</p>
        </div>
        {/* The supervisor checks, the pompiste records (30/12/2026) */}
        {!isSupervisor && <button onClick={() => { setForm({ ...EMPTY, depot_date: todayStr(), arrival_time: nowTime(), measured_date: todayStr(), measured_time: nowTime() }); setConfirmEarlySheet(false); setPhotoFile(null); setShowForm(true); }}
          disabled={isPompiste && myTanks.length === 0}
          className="flex items-center gap-2 px-5 py-2.5 rounded-xl text-white font-semibold text-sm disabled:opacity-50 disabled:cursor-not-allowed"
          style={{ backgroundColor: '#16A34A' }}>
          <Plus className="w-4 h-4" /> Nouveau dépotage
        </button>}
      </div>

      {isPompiste && !tanksLoading && myTanks.length === 0 && (
        <div className="rounded-xl border-2 p-6 mb-6 flex items-center gap-4" style={{ borderColor: '#F59E0B', backgroundColor: '#FFFBEB' }}>
          <DropletsIcon className="w-8 h-8 flex-shrink-0" style={{ color: '#F59E0B' }} />
          <div>
            <p className="font-bold text-sm" style={{ color: '#92400E' }}>Aucune cuve ne vous est affectée</p>
            <p className="text-xs mt-1" style={{ color: '#92400E' }}>
              Contactez votre administrateur pour qu'il vous assigne une cuve. Vous pourrez ensuite enregistrer vos dépotages.
            </p>
          </div>
        </div>
      )}

      {/* Measurements to make */}
      {pending.map(d => {
        const due = new Date(new Date(d.arrival_at || d.created_at).getTime() + REST_MINUTES * 60_000);
        return (
          <div key={d.id} className="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3" style={{ borderColor: '#FCD34D', backgroundColor: '#FEF3C7' }}>
            <p className="text-sm" style={{ color: '#92400E' }}>
              <Timer className="mr-1.5 inline h-4 w-4" />
              <b>Mesure en attente</b> — {d.tanks?.name ?? 'Cuve'}, {d.fuel_suppliers?.name ?? ''} : {L(d.announced_quantity)} annoncés, dépotage fini à {safeFormat(d.arrival_at || d.created_at, 'HH:mm')}.
              {' '}{due.getTime() > Date.now() ? `Mesure possible à partir de ${format(due, 'HH:mm')}.` : 'Mesure à faire maintenant.'}
            </p>
            {!isSupervisor && <button onClick={() => setMeasuring(d)} className="flex items-center gap-1.5 rounded-xl border-2 bg-white px-4 py-2 text-sm font-bold" style={{ borderColor: '#FCD34D', color: '#92400E' }}>
              <Ruler className="h-4 w-4" /> Saisir la mesure
            </button>}
          </div>
        );
      })}

      {isSupervisor && (
        <div className="mt-4">
          <PendingCorrections
            entity="depotage"
            describe={id => { const x = depotages.find(r => r.id === id); return x ? `Dépotage du ${safeFormat(x.arrival_at || x.created_at, 'dd/MM/yyyy HH:mm')} — ${x.tanks?.name ?? 'Cuve'}, ${x.fuel_suppliers?.name ?? ''}${x.delivery_note_number ? `, BL ${x.delivery_note_number}` : ''}` : 'Dépotage'; }}
            onDecided={() => { load(); loadRefs(); }}
          />
        </div>
      )}

      <div className="my-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[
          { label: 'Annoncé ce mois (mesurés)', value: L(monthTotals.announced), color: 'var(--text-primary)' },
          { label: 'Réellement reçu', value: L(monthTotals.received), color: 'var(--text-primary)' },
          { label: 'Écart du mois', value: signedL(monthTotals.variance), color: varianceColor(monthTotals.variance) },
          { label: 'Valeur de l\'écart', value: `${monthTotals.value > 0 ? '+ ' : monthTotals.value < 0 ? '− ' : ''}${formatCurrency(Math.abs(monthTotals.value))}`, color: varianceColor(monthTotals.value) },
        ].map(k => (
          <div key={k.label} className="rounded-xl border px-4 py-3" style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)' }}>
            <p className="text-xs" style={{ color: 'var(--text-muted)' }}>{k.label}</p>
            <p className="text-xl font-bold" style={{ color: k.color }}>{k.value}</p>
          </div>
        ))}
      </div>

      <div className="relative mb-4 max-w-sm">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 pointer-events-none" style={{ color: 'var(--text-muted)' }} />
        <input type="text" value={search} onChange={e => setSearch(e.target.value)} placeholder="Cuve, fournisseur, bon de livraison…"
          className="w-full pl-9 py-2.5 border rounded-xl text-sm outline-none" style={fieldStyle} />
      </div>

      {loading ? (
        <div className="flex justify-center py-16"><div className="w-8 h-8 border-4 rounded-full animate-spin" style={{ borderColor: '#16A34A', borderTopColor: 'transparent' }} /></div>
      ) : (
        <div className="rounded-xl border overflow-x-auto" style={{ borderColor: 'var(--border)' }}>
          <table className="w-full text-sm">
            <thead>
              <tr style={{ backgroundColor: 'var(--bg-subtle, #F9FAFB)' }}>
                {['Dépotage', 'Cuve', 'Fournisseur', 'Annoncé', 'Réel', 'Écart chargement', 'Écart dépotage', 'Écart total', 'Montant', 'Statut', ''].map((h, i) => (
                  <th key={h || i} className={`px-3 py-3 text-xs font-semibold uppercase tracking-wide ${i >= 3 && i <= 8 ? 'text-right' : 'text-left'}`} style={{ color: 'var(--text-muted)' }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {filtered.map(d => {
                const b = statusBadge(d);
                const measured = d.measure_status === 'mesure';
                // Corrected by the pompiste: the value in red, the former one in the tooltip
                const corr = corrections.get(d.id);
                const cf = (...keys: string[]) => keys.map(k => corr?.fields[k]).find(Boolean);
                const red = (...keys: string[]) => (cf(...keys) ? CORRECTED_STYLE : {});
                const req = requests.get(d.id);
                const waiting = req?.status === 'en_attente';
                const refused = req?.status === 'refusee' && (!corr?.history[0] || (req.decided_at ?? '') > corr.history[0].at);
                return (
                  <tr key={d.id} className="border-t hover:bg-gray-50" style={{ borderColor: 'var(--border)' }}>
                    <td className="px-3 py-3 whitespace-nowrap" style={{ color: 'var(--text-secondary)' }}>{safeFormat(d.arrival_at || d.created_at, 'dd/MM/yyyy HH:mm')}</td>
                    <td className="px-3 py-3 font-semibold" style={{ color: 'var(--text-primary)' }}>{d.tanks?.name || '—'}</td>
                    <td className="px-3 py-3" style={{ color: 'var(--text-secondary)' }}>
                      <span style={red('supplier')} title={correctionTitle(cf('supplier'))}>{d.fuel_suppliers?.name || '—'}</span>
                      {d.delivery_note_number && <span className="block text-xs" style={{ color: 'var(--text-muted)', ...red('delivery_note_number') }} title={correctionTitle(cf('delivery_note_number'))}>BL {d.delivery_note_number}</span>}
                    </td>
                    <td className="px-3 py-3 text-right whitespace-nowrap" style={{ color: 'var(--text-primary)', ...red('announced_quantity') }} title={correctionTitle(cf('announced_quantity'))}>{L(d.announced_quantity ?? d.quantity_liters)}</td>
                    <td className="px-3 py-3 text-right whitespace-nowrap font-bold" style={{ color: '#16A34A', ...red('quantity_liters', 'measured_level_after', 'stock_before') }} title={correctionTitle(cf('quantity_liters', 'measured_level_after', 'stock_before'))}>{measured || d.measure_status === 'sans_mesure' ? L(d.quantity_liters) : '—'}</td>
                    <td className="px-3 py-3 text-right whitespace-nowrap" style={{ color: varianceColor(d.measure_status === 'sans_mesure' ? null : d.citerne_variance), ...red('citerne_variance') }} title={correctionTitle(cf('citerne_variance'))}>{d.measure_status === 'sans_mesure' ? '—' : signedL(d.citerne_variance)}</td>
                    <td className="px-3 py-3 text-right whitespace-nowrap" style={{ color: varianceColor(d.variance_unloading) }}>{signedL(d.variance_unloading)}</td>
                    <td className="px-3 py-3 text-right whitespace-nowrap font-bold" style={{ color: varianceColor(d.variance_total) }}>{signedL(d.variance_total)}</td>
                    <td className="px-3 py-3 text-right whitespace-nowrap font-bold" style={{ color: 'var(--primary)', ...red('unit_price', 'quantity_liters', 'measured_level_after', 'stock_before', 'announced_quantity') }} title={correctionTitle(cf('unit_price'))}>{formatCurrency(d.total_amount)}</td>
                    <td className="px-3 py-3">
                      <span className="inline-block whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-bold" style={{ backgroundColor: b.bg, color: b.color }}>{b.label}</span>
                      {corr && corr.history.length > 0 && (
                        <span className="mt-1 block w-fit whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-bold" style={{ backgroundColor: '#FEE2E2', color: '#DC2626' }} title={historyTitle(corr)}>
                          Corrigé{corr.history.length > 1 ? ` ×${corr.history.length}` : ''}
                        </span>
                      )}
                      {waiting && req && (
                        <span className="mt-1 block w-fit whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-bold" style={{ backgroundColor: '#FEF3C7', color: '#B45309' }} title={previewTitle(req)}>
                          Correction en attente
                        </span>
                      )}
                      {refused && req && (
                        <span className="mt-1 block w-fit whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-bold" style={{ backgroundColor: '#F3F4F6', color: '#6B7280' }} title={`${previewTitle(req)}\nRefusée : ${req.decision_note ?? ''}`}>
                          Correction refusée
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-3 whitespace-nowrap text-right">
                      {d.measure_status === 'en_attente_mesure' && !isSupervisor && (
                        <button onClick={() => setMeasuring(d)} className="mr-3 inline-flex items-center gap-1 text-xs font-bold" style={{ color: 'var(--primary)' }}>
                          <Ruler className="h-3.5 w-3.5" /> Mesurer
                        </button>
                      )}
                      {d.delivery_note_photo && (
                        <button onClick={() => openDepotagePhoto(d.delivery_note_photo!).catch(() => toast.error('Photo du bon introuvable'))}
                          className="mr-3 inline-flex items-center gap-1 text-xs font-bold" style={{ color: '#1D6FA4', ...red('photo') }} title="Voir la photo du bon de livraison">
                          <ImageIcon className="h-3.5 w-3.5" /> Photo
                        </button>
                      )}
                      {!isSupervisor && !waiting && (
                        <button onClick={() => setCorrecting(d)} className="mr-3 inline-flex items-center gap-1 text-xs font-bold" style={{ color: '#B45309' }} title="Demander une correction au superviseur">
                          <Pencil className="h-3.5 w-3.5" /> Corriger
                        </button>
                      )}
                      {!isSupervisor && waiting && req && (
                        <button onClick={() => cancelCorrection(req.id).then(() => { toast.success('Demande de correction annulée'); load(); }).catch(err => toast.error(err?.message || 'Annulation impossible'))}
                          className="mr-3 inline-flex items-center gap-1 text-xs font-bold" style={{ color: 'var(--text-muted)' }} title="Retirer la demande envoyée au superviseur">
                          <X className="h-3.5 w-3.5" /> Annuler la demande
                        </button>
                      )}
                      <button onClick={() => printDepotageBordereau(bordereauData(d))} className="inline-flex items-center gap-1 text-xs font-semibold" style={{ color: 'var(--text-secondary)' }} title="Imprimer le bordereau de dépotage">
                        <Printer className="h-3.5 w-3.5" /> Bordereau
                      </button>
                    </td>
                  </tr>
                );
              })}
              {filtered.length === 0 && (
                <tr><td colSpan={11} className="px-4 py-12 text-center" style={{ color: 'var(--text-muted)' }}>Aucun dépotage enregistré</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}
      <p className="mt-2 text-xs" style={{ color: 'var(--text-muted)' }}>Rouge : manque · Bleu : surplus · Après la mesure, la cuve prend le niveau mesuré, pas la quantité annoncée.</p>

      {showForm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ backgroundColor: 'rgba(0,0,0,0.5)' }} onClick={() => setShowForm(false)}>
          <div className="rounded-2xl w-full max-w-2xl mx-4 shadow-2xl overflow-hidden" style={{ backgroundColor: 'var(--surface)' }} onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between px-7 pt-6 pb-4 border-b" style={{ borderColor: 'var(--border)' }}>
              <div>
                <h3 className="font-bold text-lg flex items-center gap-2" style={{ color: 'var(--text-primary)' }}>
                  <ArrowDownCircle className="w-5 h-5" style={{ color: '#16A34A' }} /> Fiche de dépotage
                </h3>
                <p className="text-xs mt-1" style={{ color: 'var(--text-muted)' }}>① Livraison · ② Avant de dépoter · ③ Mesure à la règle, au moins {REST_MINUTES} min après la fin du dépotage</p>
              </div>
              <button onClick={() => setShowForm(false)} className="p-2 rounded-lg hover:bg-gray-100"><X className="w-5 h-5" style={{ color: 'var(--text-secondary)' }} /></button>
            </div>
            <div className="px-7 py-5 space-y-5 max-h-[68vh] overflow-y-auto">
              {/* ① Livraison */}
              <section>
                <p className="text-sm font-bold mb-3" style={{ color: 'var(--text-primary)' }}>① Livraison (bon du fournisseur)</p>
                <div className="grid grid-cols-2 gap-4">
                  <div className="col-span-2">
                    <label className={lbl} style={{ color: 'var(--text-secondary)' }}>Cuve *</label>
                    <select value={form.tank_id} onChange={e => handleTankChange(e.target.value)} className={field} style={fieldStyle}>
                      <option value="">— Sélectionner —</option>
                      {tanks.map(t => (
                        <option key={t.id} value={t.id} disabled={pendingTankIds.has(t.id)}>
                          {t.name} (niveau : {Number(t.current_level_liters).toLocaleString('fr-FR')} L / {Number(t.capacity_liters).toLocaleString('fr-FR')} L){pendingTankIds.has(t.id) ? ' — mesure en attente' : ''}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className={lbl} style={{ color: 'var(--text-secondary)' }}>Fournisseur *</label>
                    <select value={form.supplier_id} onChange={e => setForm(f => ({ ...f, supplier_id: e.target.value }))} className={field} style={fieldStyle}>
                      <option value="">— Sélectionner —</option>
                      {suppliers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
                    </select>
                  </div>
                  <div>
                    <label className={lbl} style={{ color: 'var(--text-secondary)' }}>Produit *</label>
                    <select value={form.product_id} onChange={e => handleProductChange(e.target.value)} className={field} style={fieldStyle}>
                      <option value="">— Sélectionner —</option>
                      {products.map(p => <option key={p.id} value={p.id}>{p.designation}</option>)}
                    </select>
                  </div>
                  <div>
                    <label className={lbl} style={{ color: 'var(--text-secondary)' }}>N° du bon de livraison</label>
                    <input value={form.delivery_note_number} maxLength={60} onChange={e => setForm(f => ({ ...f, delivery_note_number: e.target.value }))} className={field} style={fieldStyle} />
                  </div>
                  <div>
                    <label className={lbl} style={{ color: 'var(--text-secondary)' }}>Quantité annoncée sur le bon (L) *</label>
                    <input type="number" min={0} value={form.announced_quantity} onChange={e => setForm(f => ({ ...f, announced_quantity: e.target.value }))} className={field} style={{ ...fieldStyle, borderColor: 'var(--primary)' }} />
                  </div>
                  <div>
                    <label className={lbl} style={{ color: 'var(--text-secondary)' }}>Bon de commande lié (facultatif)</label>
                    <select value={form.purchase_order_id} onChange={e => setForm(f => ({ ...f, purchase_order_id: e.target.value }))} className={field} style={fieldStyle}>
                      <option value="">Aucun</option>
                      {purchaseOrders.map(po => <option key={po.id} value={po.id}>{po.order_number}</option>)}
                    </select>
                  </div>
                  <div>
                    {/* Fixed in Produits by the supervisor, not typed by the pompiste (30/12/2026) */}
                    <label className={lbl} style={{ color: 'var(--text-secondary)' }}>Prix du litre (fixé dans Produits)</label>
                    <p className="px-3 py-2.5 rounded-xl text-sm font-bold" style={{ backgroundColor: 'var(--bg-subtle, #F3F4F6)', color: 'var(--text-primary)' }} title="Prix fixé par le superviseur dans Produits">
                      {form.product_id ? formatCurrency(parseFloat(form.unit_price) || 0) : 'Choisissez le produit'}
                    </p>
                  </div>
                </div>
              </section>

              {/* ② Avant de dépoter */}
              <section className="border-t pt-4" style={{ borderColor: 'var(--border)' }}>
                <p className="text-sm font-bold mb-3" style={{ color: 'var(--text-primary)' }}>② Avant de dépoter</p>
                <div className="grid grid-cols-2 gap-4">
                  <div className="col-span-2">
                    <label className={lbl} style={{ color: 'var(--text-secondary)' }}>Stock de départ de la cuve, jaugé avant de dépoter (L) *</label>
                    <input type="number" min={0} value={form.stock_before} onChange={e => setForm(f => ({ ...f, stock_before: e.target.value }))} className={field} style={{ ...fieldStyle, borderColor: measureBelowStock ? '#AF3029' : 'var(--primary)', borderWidth: measureBelowStock ? 2 : undefined }} />
                    {selectedTank && <p className="mt-1 text-xs" style={{ color: 'var(--text-muted)' }}>Proposé : niveau théorique {Number(selectedTank.current_level_liters).toLocaleString('fr-FR')} L — remplacez-le par la valeur jaugée</p>}
                  </div>
                  <div className="col-span-2">
                    <label className={lbl} style={{ color: 'var(--text-secondary)' }}>Contrôle contre-plein de la citerne</label>
                    <div className="flex flex-wrap gap-2">
                      {([['conforme', 'Conforme'], ['manque', 'Manque (−)'], ['surplus', 'Surplus (+)']] as [CiterneState, string][]).map(([k, label]) => (
                        <button key={k} type="button" onClick={() => setForm(f => ({ ...f, citerne_state: k, citerne_liters: k === 'conforme' ? '' : f.citerne_liters }))}
                          className="rounded-xl border-2 px-4 py-2 text-sm font-semibold"
                          style={form.citerne_state === k ? { borderColor: 'var(--primary)', backgroundColor: 'var(--primary-light)', color: 'var(--primary)' } : { borderColor: 'var(--border)', color: 'var(--text-secondary)', backgroundColor: '#fff' }}>
                          {label}
                        </button>
                      ))}
                    </div>
                    {form.citerne_state !== 'conforme' && (
                      <div className="mt-3 rounded-xl border-2 p-3" style={{ borderColor: form.citerne_state === 'manque' ? '#AF3029' : '#1D6FA4', backgroundColor: '#fff' }}>
                        <label className={lbl} style={{ color: form.citerne_state === 'manque' ? '#AF3029' : '#1D6FA4' }}>
                          {form.citerne_state === 'manque' ? 'Litres qui manquent dans la citerne *' : 'Litres en trop dans la citerne *'}
                        </label>
                        <input type="number" min={0} inputMode="numeric" autoFocus placeholder="Ex. : 50" value={form.citerne_liters}
                          onChange={e => setForm(f => ({ ...f, citerne_liters: e.target.value }))}
                          className="w-full px-3 py-2.5 border-2 rounded-xl text-base font-semibold outline-none bg-white"
                          style={{ borderColor: form.citerne_state === 'manque' ? '#AF3029' : '#1D6FA4', color: 'var(--text-primary)' }} />
                        <p className="mt-1.5 text-xs" style={{ color: 'var(--text-secondary)' }}>
                          {citerneLiters > 0
                            ? <>La citerne contient <b>{form.citerne_state === 'manque' ? `${citerneLiters.toLocaleString('fr-FR')} L de moins` : `${citerneLiters.toLocaleString('fr-FR')} L de plus`}</b> que le bon : cet écart est mis sur le <b>chargement</b> (fournisseur ou transport). Après la mesure à la règle, le reste de l'écart sera l'écart au dépotage.</>
                            : 'Saisissez les litres constatés au contre-plein.'}
                        </p>
                      </div>
                    )}
                  </div>
                  <div>
                    <label className={lbl} style={{ color: 'var(--text-secondary)' }}>Date de fin du dépotage</label>
                    <input type="date" value={form.depot_date} max={todayStr()} onChange={e => setForm(f => ({ ...f, depot_date: e.target.value }))} className={field} style={fieldStyle} />
                  </div>
                  <div>
                    <label className={lbl} style={{ color: 'var(--text-secondary)' }}>Heure de fin du dépotage</label>
                    <input type="time" value={form.arrival_time} onChange={e => setForm(f => ({ ...f, arrival_time: e.target.value }))} className={field} style={fieldStyle} />
                  </div>
                  <p className="col-span-2 -mt-2 text-xs" style={{ color: 'var(--text-muted)' }}>
                    Pas besoin de l'heure d'arrivée de la citerne : le temps de repos de {REST_MINUTES} min se compte à partir de la fin du dépotage.
                  </p>
                </div>
                {announced > 0 && !isNaN(stockBefore) && (
                  <div className="mt-3 rounded-xl px-4 py-3 text-sm" style={{ backgroundColor: 'var(--surface-raised)' }}>
                    <div className="flex justify-between"><span>Stock de départ</span><b>{L(stockBefore)}</b></div>
                    <div className="flex justify-between"><span>+ Quantité annoncée</span><b>{L(announced)}</b></div>
                    <div className="mt-1 flex justify-between border-t pt-1.5" style={{ borderColor: 'var(--border)' }}><b>Total attendu en cuve</b><b>{L(expected)}</b></div>
                    {citerneVariance !== 0 && <div className="flex justify-between" style={{ color: varianceColor(citerneVariance) }}><span>Écart citerne (contre-plein)</span><b>{signedL(citerneVariance)}</b></div>}
                  </div>
                )}
              </section>

              {/* ③ Mesure à la règle */}
              <section className="border-t pt-4" style={{ borderColor: 'var(--border)' }}>
                <p className="text-sm font-bold flex items-center gap-2" style={{ color: 'var(--text-primary)' }}><Ruler className="w-4 h-4" style={{ color: '#16A34A' }} /> ③ Mesure à la règle après dépotage</p>
                <p className="mt-1 mb-3 text-xs rounded-lg px-3 py-2" style={{ backgroundColor: '#FEF3C7', color: '#92400E' }}>
                  À jauger à partir de <b>{isNaN(measureFrom.getTime()) ? '—' : format(measureFrom, "dd/MM 'à' HH:mm")}</b> ({REST_MINUTES} min après la fin du dépotage).
                  Si la mesure n'est pas encore faite, laissez vide : le dépotage restera « En attente de mesure » et vous la saisirez plus tard avec le bouton « Saisir la mesure ».
                </p>
                <div className="grid grid-cols-2 gap-4">
                  <div className="col-span-2">
                    <label className={lbl} style={{ color: 'var(--text-secondary)' }}>Niveau lu à la règle dans la cuve (L)</label>
                    <input type="number" min={0} value={form.measured_level} onChange={e => setForm(f => ({ ...f, measured_level: e.target.value }))}
                      placeholder="À remplir après le temps de repos" className={field} style={{ ...fieldStyle, borderColor: measureBelowStock ? '#AF3029' : '#16A34A', borderWidth: measureBelowStock ? 2 : undefined }} />
                  </div>
                  {hasMeasure && (
                    <>
                      <div>
                        <label className={lbl} style={{ color: 'var(--text-secondary)' }}>Date de la mesure</label>
                        <input type="date" value={form.measured_date} max={todayStr()} onChange={e => setForm(f => ({ ...f, measured_date: e.target.value }))} className={field} style={fieldStyle} />
                      </div>
                      <div>
                        <label className={lbl} style={{ color: 'var(--text-secondary)' }}>Heure de la mesure</label>
                        <input type="time" value={form.measured_time} onChange={e => setForm(f => ({ ...f, measured_time: e.target.value }))} className={field} style={fieldStyle} />
                      </div>
                    </>
                  )}
                </div>
                {measureBelowStock && (
                  <div className="mt-3 rounded-xl border-2 px-4 py-3 text-sm" style={{ borderColor: '#AF3029', backgroundColor: '#FEF2F2', color: '#7F1D1D' }}>
                    <p className="flex items-center gap-2 font-bold"><AlertTriangle className="h-4 w-4 flex-shrink-0" /> Niveau lu inférieur au stock de départ</p>
                    <p className="mt-1">
                      Vous avez lu <b>{L(measuredLevel)}</b> après dépotage, mais le stock de départ indiqué est <b>{L(stockBefore)}</b> :
                      la cuve ne peut pas avoir moins de carburant après une livraison qu'avant.
                    </p>
                    <ul className="mt-1 list-disc pl-5 text-xs">
                      <li>Le <b>stock de départ</b> (partie ②) est-il bien celui <b>jaugé avant de dépoter</b> ? Le niveau proposé est un niveau théorique, qui peut être faux.</li>
                      <li>Le <b>niveau lu à la règle</b> est-il complet (pas de chiffre oublié) ?</li>
                    </ul>
                    <p className="mt-1 text-xs">Corrigez l'une des deux valeurs, ou laissez la mesure vide pour la saisir plus tard.</p>
                  </div>
                )}
                {hasMeasure && received !== null && !measureBelowStock && (
                  <>
                    <div className="mt-3 rounded-xl px-4 py-3 text-sm" style={{ backgroundColor: 'var(--surface-raised)' }}>
                      <div className="flex justify-between"><span>Total attendu</span><b>{L(expected)}</b></div>
                      <div className="flex justify-between"><span>Mesuré en cuve</span><b>{L(measuredLevel)}</b></div>
                      <div className="flex justify-between"><span><b>Dépotage réel</b> ({Math.round(measuredLevel).toLocaleString('fr-FR')} − {Math.round(stockBefore).toLocaleString('fr-FR')})</span><b>{L(received)}</b></div>
                    </div>
                    <div className="mt-2 rounded-xl px-4 py-3 text-sm" style={{ backgroundColor: totalVariance! < 0 ? '#f8d7d5' : totalVariance! > 0 ? '#DBEAFE' : '#d4edda', color: varianceColor(totalVariance) }}>
                      <div className="flex justify-between"><b>Écart total</b><b>{signedL(totalVariance)} · {totalVariance! < 0 ? '− ' : totalVariance! > 0 ? '+ ' : ''}{formatCurrency(Math.abs(totalVariance! * price))}</b></div>
                      <div className="flex justify-between"><span>dont écart au chargement (contre-plein)</span><b>{signedL(citerneVariance)}</b></div>
                      <div className="flex justify-between"><span>dont écart réel au dépotage</span><b>{signedL(unloadingVariance)}</b></div>
                    </div>
                    <div className="mt-3">
                      <label className={lbl} style={{ color: 'var(--text-secondary)' }}>Observation sur la mesure{measureNoteRequired ? ` * (écart de plus de ${NOTE_THRESHOLD_PCT} %)` : ''}</label>
                      <input value={form.measure_note} maxLength={300} onChange={e => setForm(f => ({ ...f, measure_note: e.target.value }))}
                        placeholder="Ex. : manque au contre-plein, compartiment 2" className={field}
                        style={{ ...fieldStyle, borderColor: measureNoteRequired && !form.measure_note.trim() ? '#AF3029' : 'var(--border)' }} />
                    </div>
                  </>
                )}
              </section>

              <div>
                <label className={lbl} style={{ color: 'var(--text-secondary)' }}>Observation générale</label>
                <input value={form.observation} maxLength={300} onChange={e => setForm(f => ({ ...f, observation: e.target.value }))} className={field} style={fieldStyle} />
              </div>

              <div>
                <label className={lbl} style={{ color: 'var(--text-secondary)' }}>Photo du bon de livraison (conseillée)</label>
                <label className="flex cursor-pointer items-center gap-3 rounded-xl border-2 border-dashed px-4 py-3 text-sm font-semibold" style={{ borderColor: photoFile ? '#16A34A' : 'var(--border)', color: photoFile ? '#16A34A' : 'var(--text-secondary)' }}>
                  <Camera className="h-5 w-5 flex-shrink-0" />
                  {photoFile ? `Photo prise : ${photoFile.name}` : 'Prendre ou choisir la photo du bon'}
                  <input type="file" accept="image/*" capture="environment" className="hidden" onChange={e => setPhotoFile(e.target.files?.[0] ?? null)} />
                </label>
              </div>
            </div>
            <div className="px-7 pb-6 pt-2">
              {confirmEarlySheet ? (
                <div className="w-full rounded-xl border-2 p-4" style={{ borderColor: '#F59E0B', backgroundColor: '#FFFBEB' }}>
                  <p className="flex items-center gap-2 text-sm font-bold" style={{ color: '#92400E' }}>
                    <AlertTriangle className="h-5 w-5 flex-shrink-0" /> Mesure prise {minutesAfterEnd} min après la fin du dépotage (repos conseillé : {REST_MINUTES} min)
                  </p>
                  <p className="mt-1 text-xs" style={{ color: '#92400E' }}>Le carburant n'est peut-être pas encore stabilisé : la mesure et l'écart peuvent être faussés.</p>
                  <div className="mt-3 flex gap-3">
                    <button onClick={() => setConfirmEarlySheet(false)} className="flex-1 px-4 py-2.5 rounded-xl border font-semibold text-sm bg-white" style={{ borderColor: '#F59E0B', color: '#92400E' }}>Attendre</button>
                    <button onClick={() => handleSave(true)} disabled={saving} className="flex-1 px-4 py-2.5 rounded-xl text-white font-semibold text-sm disabled:opacity-50" style={{ backgroundColor: '#D97706' }}>
                      {saving ? 'Enregistrement…' : 'Confirmer quand même'}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex gap-3">
                  <button onClick={() => setShowForm(false)} className="flex-1 px-4 py-2.5 rounded-xl border font-semibold text-sm" style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}>Annuler</button>
                  <button onClick={() => handleSave()} disabled={saving || measureBelowStock} className="flex-1 px-4 py-2.5 rounded-xl text-white font-semibold text-sm disabled:opacity-50" style={{ backgroundColor: '#16A34A' }}>
                    {saving ? 'Enregistrement…' : hasMeasure ? 'Enregistrer le dépotage et la mesure' : 'Enregistrer — mesure plus tard'}
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {correcting && (
        <CorrectDepotageModal
          depotage={correcting}
          suppliers={suppliers}
          products={products}
          purchaseOrders={purchaseOrders}
          onClose={() => setCorrecting(null)}
          onDone={() => { setCorrecting(null); load(); loadRefs(); }}
        />
      )}

      {measuring && (
        <MeasureModal
          depotage={measuring}
          onClose={() => setMeasuring(null)}
          onDone={() => { load(); loadRefs(); }}
          onPrint={async () => {
            const { data } = await supabase.from('fuel_depotages')
              .select('*, tanks:tank_id(name, capacity_liters), fuel_suppliers:supplier_id(name), fuel_products:product_id(designation), fuel_purchase_orders:purchase_order_id(order_number)')
              .eq('id', measuring.id).maybeSingle();
            if (data) printDepotageBordereau(bordereauData(data as Depotage));
          }}
        />
      )}
    </div>
  );
}

function MeasureModal({ depotage: d, onClose, onDone, onPrint }: { depotage: Depotage; onClose: () => void; onDone: () => void; onPrint: () => void }) {
  const [measuredAt, setMeasuredAt] = useState(localDateTime(new Date()));
  const [level, setLevel] = useState('');
  const [note, setNote] = useState('');
  const [withdrawn, setWithdrawn] = useState(0);
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState(false);
  // Measurement taken before the rest time: confirmed in the screen, not in a browser dialog
  const [confirmEarly, setConfirmEarly] = useState(false);

  // Fills made from this tank since the delivery was recorded (the fuel was settling)
  useEffect(() => {
    let cancelled = false;
    supabase.from('fuel_enlevements').select('quantity_liters').eq('tank_id', d.tank_id).gt('created_at', d.created_at)
      .then(({ data }) => {
        if (!cancelled) setWithdrawn(((data ?? []) as { quantity_liters: number }[]).reduce((s, e) => s + Number(e.quantity_liters), 0));
      });
    return () => { cancelled = true; };
  }, [d.tank_id, d.created_at]);

  const announced = Number(d.announced_quantity ?? d.quantity_liters);
  const stockBefore = Number(d.stock_before);
  const loading = Number(d.citerne_variance ?? 0);
  const measured = parseFloat(level);
  const hasLevel = !isNaN(measured) && level !== '';
  const received = hasLevel ? measured - stockBefore + withdrawn : null;
  const total = received !== null ? received - announced : null;
  const unloading = total !== null ? total - loading : null;
  const price = Number(d.unit_price ?? 0);
  const arrival = new Date(d.arrival_at || d.created_at);
  const at = new Date(measuredAt);
  const minutesSinceArrival = isNaN(at.getTime()) ? 0 : Math.max(0, Math.floor((at.getTime() - arrival.getTime()) / 60_000));
  const tooEarly = !isNaN(at.getTime()) && at.getTime() - arrival.getTime() < REST_MINUTES * 60_000;
  const belowStock = received !== null && received < 0;
  const noteRequired = total !== null && !belowStock && Math.abs(total) > (announced * NOTE_THRESHOLD_PCT) / 100;
  const capacity = Number(d.tanks?.capacity_liters ?? 0);

  const save = async (earlyConfirmed = false) => {
    if (!hasLevel || measured < 0) { toast.error('Saisissez le niveau mesuré à la règle'); return; }
    if (capacity > 0 && measured > capacity) { toast.error(`Le niveau mesuré dépasse la capacité de la cuve (${capacity.toLocaleString('fr-FR')} L)`); return; }
    if (belowStock) { toast.error('Niveau lu inférieur au stock de départ : vérifiez le niveau lu à la règle'); return; }
    if (isNaN(at.getTime()) || at.getTime() < arrival.getTime() || at.getTime() > Date.now() + 5 * 60_000) { toast.error('Heure de mesure invalide'); return; }
    if (noteRequired && !note.trim()) { toast.error(`Écart de plus de ${NOTE_THRESHOLD_PCT} % : indiquez une observation`); return; }
    if (tooEarly && !earlyConfirmed) { setConfirmEarly(true); return; }
    setConfirmEarly(false);
    setSaving(true);
    try {
      const { error } = await supabase.rpc('record_depotage_measure', {
        p_depotage_id: d.id, p_measured_level: measured, p_measured_at: at.toISOString(), p_observation: note.trim() || null,
      });
      if (error) throw error;
      toast.success('Mesure enregistrée — la cuve est au niveau mesuré');
      setDone(true);
      onDone();
    } catch (e: any) { toast.error(e.message || 'Erreur'); }
    finally { setSaving(false); }
  };

  const line = (label: React.ReactNode, value: string, color?: string, strong = false) => (
    <div className="flex justify-between py-0.5" style={color ? { color } : undefined}><span>{strong ? <b>{label}</b> : label}</span><b>{value}</b></div>
  );
  const totalBg = total === null ? 'var(--surface-raised)' : total < 0 ? '#f8d7d5' : total > 0 ? '#DBEAFE' : '#d4edda';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ backgroundColor: 'rgba(0,0,0,0.5)' }} onClick={onClose}>
      <div className="rounded-2xl w-full max-w-2xl mx-4 shadow-2xl overflow-hidden" style={{ backgroundColor: 'var(--surface)' }} onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between px-7 pt-6 pb-4 border-b" style={{ borderColor: 'var(--border)' }}>
          <div>
            <h3 className="font-bold text-lg flex items-center gap-2" style={{ color: 'var(--text-primary)' }}>
              <Ruler className="w-5 h-5" style={{ color: '#16A34A' }} /> Saisir la mesure — {d.tanks?.name ?? 'Cuve'}{d.delivery_note_number ? ` · BL ${d.delivery_note_number}` : ''}
            </h3>
            <p className="text-xs mt-1" style={{ color: 'var(--text-muted)' }}>{d.fuel_suppliers?.name ?? ''} · fin du dépotage le {format(arrival, 'dd/MM/yyyy à HH:mm')}</p>
          </div>
          <button onClick={onClose} className="p-2 rounded-lg hover:bg-gray-100"><X className="w-5 h-5" style={{ color: 'var(--text-secondary)' }} /></button>
        </div>
        <div className="px-7 py-5 space-y-4 max-h-[65vh] overflow-y-auto">
          {!done && (
            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className={lbl} style={{ color: 'var(--text-secondary)' }}>Heure de la mesure</label>
                <input type="datetime-local" value={measuredAt} onChange={e => setMeasuredAt(e.target.value)} className={field} style={fieldStyle} />
              </div>
              <div>
                <label className={lbl} style={{ color: 'var(--text-secondary)' }}>Niveau mesuré à la règle après dépotage (L) *</label>
                <input type="number" min={0} autoFocus value={level} onChange={e => setLevel(e.target.value)} className={field} style={{ ...fieldStyle, borderColor: 'var(--primary)' }} />
              </div>
            </div>
          )}
          {tooEarly && !done && !confirmEarly && (
            <p className="flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold" style={{ backgroundColor: '#FEF3C7', color: '#92400E' }}>
              <AlertTriangle className="h-4 w-4" /> Moins de {REST_MINUTES} minutes depuis la fin du dépotage : attendez que le carburant se stabilise avant de mesurer.
            </p>
          )}
          {belowStock && (
            <div className="rounded-xl border-2 px-4 py-3 text-sm" style={{ borderColor: '#AF3029', backgroundColor: '#FEF2F2', color: '#7F1D1D' }}>
              <p className="flex items-center gap-2 font-bold"><AlertTriangle className="h-4 w-4 flex-shrink-0" /> Niveau lu inférieur au stock de départ</p>
              <p className="mt-1">Vous avez lu <b>{L(measured)}</b>, mais le stock de départ enregistré est <b>{L(stockBefore)}</b>{withdrawn > 0 ? <> (et {L(withdrawn)} de pleins faits pendant l'attente)</> : null} : vérifiez le niveau lu à la règle (chiffre oublié ?).</p>
              <p className="mt-1 text-xs">Si c'est le stock de départ enregistré qui est faux, ne validez pas : signalez-le à l'administrateur.</p>
            </div>
          )}
          {!belowStock && (
          <div className="rounded-xl px-4 py-3 text-sm" style={{ backgroundColor: 'var(--surface-raised)' }}>
            {line(`Total attendu (${Math.round(stockBefore).toLocaleString('fr-FR')} + ${Math.round(announced).toLocaleString('fr-FR')})`, L(stockBefore + announced))}
            {line('Mesuré en cuve', hasLevel ? L(measured) : '—')}
            {withdrawn > 0 && line('+ Pleins faits sur cette cuve pendant l\'attente', L(withdrawn))}
            {line(<><b>Dépotage réel</b>{hasLevel ? ` (${Math.round(measured).toLocaleString('fr-FR')} − ${Math.round(stockBefore).toLocaleString('fr-FR')}${withdrawn > 0 ? ` + ${Math.round(withdrawn).toLocaleString('fr-FR')}` : ''})` : ''}</>, L(received))}
          </div>
          )}
          {!belowStock && (
          <div className="rounded-xl px-4 py-3 text-sm" style={{ backgroundColor: totalBg, color: total === null ? 'var(--text-secondary)' : varianceColor(total) }}>
            {line('Écart total', total === null ? '—' : `${signedL(total)} · ${total < 0 ? '− ' : total > 0 ? '+ ' : ''}${formatCurrency(Math.abs(total * price))}`, undefined, true)}
            {line('dont écart au chargement (citerne, contre-plein)', `${signedL(loading)} · ${loading < 0 ? '− ' : loading > 0 ? '+ ' : ''}${formatCurrency(Math.abs(loading * price))}`)}
            {line('dont écart réel au dépotage', unloading === null ? '—' : `${signedL(unloading)} · ${unloading < 0 ? '− ' : unloading > 0 ? '+ ' : ''}${formatCurrency(Math.abs(unloading * price))}`)}
          </div>
          )}
          {!done && (
            <div>
              <label className={lbl} style={{ color: 'var(--text-secondary)' }}>Observation{noteRequired ? ' * (écart de plus de ' + NOTE_THRESHOLD_PCT + ' %)' : ''}</label>
              <textarea value={note} maxLength={300} onChange={e => setNote(e.target.value)} rows={2} placeholder="Ex. : manque constaté au contre-plein sur le compartiment 2…"
                className="w-full px-3 py-2.5 border rounded-xl text-sm resize-none outline-none" style={{ ...fieldStyle, borderColor: noteRequired && !note.trim() ? '#AF3029' : 'var(--border)' }} />
            </div>
          )}
        </div>
        <div className="flex gap-3 px-7 pb-6">
          {done ? (
            <>
              <button onClick={onClose} className="flex-1 px-4 py-2.5 rounded-xl border font-semibold text-sm" style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}>Fermer</button>
              <button onClick={onPrint} className="flex-1 flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-white font-semibold text-sm" style={{ backgroundColor: '#16A34A' }}>
                <Printer className="h-4 w-4" /> Imprimer le bordereau
              </button>
            </>
          ) : confirmEarly ? (
            <div className="w-full rounded-xl border-2 p-4" style={{ borderColor: '#F59E0B', backgroundColor: '#FFFBEB' }}>
              <p className="flex items-center gap-2 text-sm font-bold" style={{ color: '#92400E' }}>
                <AlertTriangle className="h-5 w-5 flex-shrink-0" /> Mesure prise {minutesSinceArrival} min après la fin du dépotage (repos conseillé : {REST_MINUTES} min)
              </p>
              <p className="mt-1 text-xs" style={{ color: '#92400E' }}>
                Le carburant n'est peut-être pas encore stabilisé : la mesure et l'écart peuvent être faussés. Vous pouvez attendre et mesurer plus tard, ou confirmer cette mesure maintenant.
              </p>
              <div className="mt-3 flex gap-3">
                <button onClick={() => setConfirmEarly(false)} className="flex-1 px-4 py-2.5 rounded-xl border font-semibold text-sm bg-white" style={{ borderColor: '#F59E0B', color: '#92400E' }}>Attendre</button>
                <button onClick={() => save(true)} disabled={saving} className="flex-1 px-4 py-2.5 rounded-xl text-white font-semibold text-sm disabled:opacity-50" style={{ backgroundColor: '#D97706' }}>
                  {saving ? 'Enregistrement…' : 'Confirmer quand même'}
                </button>
              </div>
            </div>
          ) : (
            <>
              <button onClick={onClose} className="flex-1 px-4 py-2.5 rounded-xl border font-semibold text-sm" style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}>Plus tard</button>
              <button onClick={() => save()} disabled={saving || belowStock} className="flex-1 px-4 py-2.5 rounded-xl text-white font-semibold text-sm disabled:opacity-50" style={{ backgroundColor: '#16A34A' }}>
                {saving ? 'Enregistrement…' : 'Valider la mesure et mettre la cuve à jour'}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Correction of a dépotage by its pompiste (30/12/2026): every change is logged with its reason,
 * the tank stock follows and the superviseur pompiste is notified (bell); the list shows the
 * corrected values in red.
 */
function CorrectDepotageModal({ depotage: d, suppliers, products, purchaseOrders, onClose, onDone }: {
  depotage: Depotage; suppliers: { id: string; name: string }[]; products: { id: string; designation: string; unit_price?: number }[];
  purchaseOrders: { id: string; order_number: string }[]; onClose: () => void; onDone: () => void;
}) {
  const measured = d.measure_status === 'mesure';
  const initial = {
    supplier_id: d.supplier_id ?? '', product_id: d.product_id ?? '', purchase_order_id: d.purchase_order_id ?? '',
    delivery_note_number: d.delivery_note_number ?? '',
    announced_quantity: String(d.announced_quantity ?? d.quantity_liters ?? ''), citerne_variance: String(d.citerne_variance ?? 0),
    stock_before: String(d.stock_before ?? ''), measured_level_after: d.measured_level_after == null ? '' : String(d.measured_level_after),
    observation: d.observation ?? '',
  };
  const [f, setF] = useState(initial);
  const [reason, setReason] = useState('');
  const [photo, setPhoto] = useState<File | null>(null);
  const [saving, setSaving] = useState(false);
  // The order linked now stays in the list even when it is already fully delivered
  const poOptions = d.purchase_order_id && !purchaseOrders.some(p => p.id === d.purchase_order_id)
    ? [{ id: d.purchase_order_id, order_number: d.fuel_purchase_orders?.order_number ?? 'Bon actuel' }, ...purchaseOrders]
    : purchaseOrders;

  const numericKeys = ['announced_quantity', 'citerne_variance', 'stock_before', 'measured_level_after'] as const;
  const changes: Record<string, string | number | null> = {};
  (Object.keys(initial) as (keyof typeof initial)[]).forEach(k => {
    if (f[k] === initial[k]) return;
    if ((numericKeys as readonly string[]).includes(k)) changes[k] = f[k] === '' ? null : Number(f[k]);
    else changes[k] = f[k] === '' ? null : f[k];
  });
  const nothing = Object.keys(changes).length === 0 && !photo;
  // Adding the first photo is not a correction: done at once, no reason asked. Any change, and
  // replacing the photo, is a request that the supervisor authorises before anything changes.
  const needsReason = Object.keys(changes).length > 0 || (!!photo && !!d.delivery_note_photo);

  const save = async () => {
    if (nothing) { toast.error('Aucune modification'); return; }
    if (needsReason && !reason.trim()) { toast.error('Indiquez le motif de la correction'); return; }
    setSaving(true);
    try {
      const asked: Record<string, unknown> = { ...changes };
      if (photo && !d.delivery_note_photo) await uploadDepotagePhoto(d.id, photo);
      else if (photo) asked.delivery_note_photo = await storeDepotagePhoto(d.id, photo);
      if (Object.keys(asked).length > 0) {
        await requestCorrection('depotage', d.id, asked, reason.trim());
        toast.success('Demande envoyée au superviseur — rien ne change avant son autorisation', { duration: 6000 });
      } else {
        toast.success('Photo du bon ajoutée');
      }
      onDone();
    } catch (e) { toast.error((e as { message?: string })?.message || 'Correction refusée'); }
    finally { setSaving(false); }
  };

  const num = (k: keyof typeof initial, label: string, hint?: string) => (
    <div>
      <label className={lbl} style={{ color: 'var(--text-secondary)' }}>{label}</label>
      <input type="number" inputMode="decimal" value={f[k]} onChange={e => setF(x => ({ ...x, [k]: e.target.value }))}
        className={field} style={{ ...fieldStyle, ...(f[k] !== initial[k] ? { borderColor: '#DC2626' } : {}) }} />
      {hint && <p className="mt-1 text-xs" style={{ color: 'var(--text-muted)' }}>{hint}</p>}
    </div>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ backgroundColor: 'rgba(0,0,0,0.5)' }} onClick={onClose}>
      <div className="rounded-2xl w-full max-w-2xl mx-4 shadow-2xl overflow-hidden" style={{ backgroundColor: 'var(--surface)' }} onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between px-7 pt-6 pb-4 border-b" style={{ borderColor: 'var(--border)' }}>
          <div>
            <h3 className="font-bold text-lg flex items-center gap-2" style={{ color: 'var(--text-primary)' }}>
              <Pencil className="w-5 h-5" style={{ color: '#B45309' }} /> Demander une correction — {d.tanks?.name ?? 'Cuve'}
            </h3>
            <p className="text-xs mt-1" style={{ color: 'var(--text-muted)' }}>
              {safeFormat(d.arrival_at || d.created_at, 'dd/MM/yyyy HH:mm')}{d.delivery_note_number ? ` · BL ${d.delivery_note_number}` : ''} — le superviseur doit l'autoriser avant que rien ne change.
            </p>
          </div>
          <button onClick={onClose} className="p-2 rounded-lg hover:bg-gray-100"><X className="w-5 h-5" style={{ color: 'var(--text-muted)' }} /></button>
        </div>
        <div className="px-7 py-5 grid grid-cols-2 gap-4 max-h-[65vh] overflow-y-auto">
          <div>
            <label className={lbl} style={{ color: 'var(--text-secondary)' }}>Fournisseur</label>
            <select value={f.supplier_id} onChange={e => setF(x => ({ ...x, supplier_id: e.target.value }))} className={field} style={fieldStyle}>
              {!suppliers.some(s => s.id === f.supplier_id) && <option value={f.supplier_id}>{d.fuel_suppliers?.name ?? 'Fournisseur actuel'}</option>}
              {suppliers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </div>
          <div>
            <label className={lbl} style={{ color: 'var(--text-secondary)' }}>Produit</label>
            <select value={f.product_id} onChange={e => setF(x => ({ ...x, product_id: e.target.value }))} className={field} style={fieldStyle}>
              {!products.some(p => p.id === f.product_id) && <option value={f.product_id}>{d.fuel_products?.designation ?? 'Produit actuel'}</option>}
              {products.map(p => <option key={p.id} value={p.id}>{p.designation}</option>)}
            </select>
          </div>
          <div>
            <label className={lbl} style={{ color: 'var(--text-secondary)' }}>N° du bon de livraison</label>
            <input value={f.delivery_note_number} onChange={e => setF(x => ({ ...x, delivery_note_number: e.target.value }))} className={field} style={fieldStyle} />
          </div>
          <div>
            <label className={lbl} style={{ color: 'var(--text-secondary)' }}>Bon de commande lié</label>
            <select value={f.purchase_order_id} onChange={e => setF(x => ({ ...x, purchase_order_id: e.target.value }))} className={field} style={fieldStyle}>
              <option value="">Aucun</option>
              {poOptions.map(p => <option key={p.id} value={p.id}>{p.order_number}</option>)}
            </select>
          </div>
          {num('announced_quantity', 'Quantité annoncée sur le bon (L)')}
          <div>
            <label className={lbl} style={{ color: 'var(--text-secondary)' }}>Prix du litre (fixé dans Produits)</label>
            <p className="px-3 py-2.5 rounded-xl text-sm font-bold" style={{ backgroundColor: 'var(--bg-subtle, #F3F4F6)', color: 'var(--text-primary)' }}>
              {formatCurrency(Number(products.find(p => p.id === f.product_id)?.unit_price ?? d.unit_price ?? 0))}
            </p>
          </div>
          {num('stock_before', 'Stock de départ jaugé (L)')}
          {num('citerne_variance', 'Écart au contre-plein (L)', 'Négatif = manque, positif = surplus, 0 = conforme')}
          {measured && num('measured_level_after', 'Niveau mesuré à la règle (L)')}
          <div className={measured ? '' : 'col-span-2'}>
            <label className={lbl} style={{ color: 'var(--text-secondary)' }}>Observation</label>
            <input value={f.observation} maxLength={300} onChange={e => setF(x => ({ ...x, observation: e.target.value }))} className={field} style={fieldStyle} />
          </div>
          <div className="col-span-2">
            <label className={lbl} style={{ color: 'var(--text-secondary)' }}>{d.delivery_note_photo ? 'Remplacer la photo du bon' : 'Ajouter la photo du bon de livraison'}</label>
            <label className="flex cursor-pointer items-center gap-3 rounded-xl border-2 border-dashed px-4 py-3 text-sm font-semibold" style={{ borderColor: photo ? '#16A34A' : 'var(--border)', color: photo ? '#16A34A' : 'var(--text-secondary)' }}>
              <Camera className="h-5 w-5 flex-shrink-0" /> {photo ? `Photo prise : ${photo.name}` : 'Prendre ou choisir la photo'}
              <input type="file" accept="image/*" capture="environment" className="hidden" onChange={e => setPhoto(e.target.files?.[0] ?? null)} />
            </label>
          </div>
          <div className="col-span-2">
            <label className={lbl} style={{ color: '#B45309' }}>Motif de la correction{needsReason ? ' *' : ''}</label>
            <input value={reason} maxLength={300} onChange={e => setReason(e.target.value)} placeholder="Ex. : erreur de lecture de la règle"
              className={field} style={{ ...fieldStyle, borderColor: '#F59E0B' }} />
          </div>
        </div>
        <div className="px-7 pb-6 pt-2 flex gap-3">
          <button onClick={onClose} className="flex-1 px-4 py-2.5 rounded-xl border font-semibold text-sm" style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}>Annuler</button>
          <button onClick={save} disabled={saving || nothing || (needsReason && !reason.trim())} className="flex-1 px-4 py-2.5 rounded-xl text-white font-semibold text-sm disabled:opacity-50" style={{ backgroundColor: '#B45309' }}>
            {saving ? 'Envoi…' : needsReason ? 'Envoyer la demande au superviseur' : 'Ajouter la photo'}
          </button>
        </div>
      </div>
    </div>
  );
}
