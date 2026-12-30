import React, { useState, useEffect } from 'react';
import { supabase } from '../../services/supabase';
import toast from 'react-hot-toast';
import { Plus, Search, X, ArrowUpCircle, AlertTriangle, Droplets as DropletsIcon, Pencil } from 'lucide-react';
import { formatCurrency } from '../../utils/formatCurrency';
import { safeFormat } from '@/utils/safeFormat';
import { usePompisteTanks } from '../../hooks/usePompisteTanks';
import { fetchCorrections, correctionTitle, historyTitle, CORRECTED_STYLE, fetchLatestRequests, requestCorrection, cancelCorrection, previewTitle, type RecordCorrections, type CorrectionRequest } from '../../services/fuelCorrections';
import PendingCorrections from '../../components/pompiste/PendingCorrections';

interface Enlevement {
  id: string; enlevement_date: string; license_plate: string | null;
  quantity_liters: number; unit_price: number; total_amount: number;
  stock_before: number; stock_after: number; observation: string | null; created_at: string;
  bus_id: string | null; driver_id: string | null;
  companies?: { name: string };
  buses?: { registration_number: string; license_plate: string };
  tanks?: { name: string };
  fuel_products?: { designation: string };
  driver?: { full_name: string } | null;
}

const EMPTY = {
  enlevement_date: new Date().toISOString().split('T')[0],
  bus_search: '', bus_id: '', company_id: '', company_name: '', license_plate: '',
  driver_search: '', driver_id: '', driver_name: '',
  tank_id: '', product_id: '', quantity_liters: '', unit_price: '', observation: '',
};

export default function Enlevements() {
  const { tanks: myTanks, tankIds, loading: tanksLoading, isPompiste, isSupervisor } = usePompisteTanks();
  const [enlevements, setEnlevements] = useState<Enlevement[]>([]);
  const [tanks, setTanks] = useState<any[]>([]);
  const [products, setProducts] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({ ...EMPTY });
  const [saving, setSaving] = useState(false);
  const [search, setSearch] = useState('');
  // Corrections made by the pompiste (30/12/2026): shown in red, the supervisor is notified
  const [corrections, setCorrections] = useState<Map<string, RecordCorrections>>(new Map());
  const [correcting, setCorrecting] = useState<Enlevement | null>(null);
  const [requests, setRequests] = useState<Map<string, CorrectionRequest>>(new Map());

  // bus search
  const [busResults, setBusResults] = useState<any[]>([]);
  const [busSearchLoading, setBusSearchLoading] = useState(false);
  // driver search
  const [driverResults, setDriverResults] = useState<any[]>([]);
  const [driverSearchLoading, setDriverSearchLoading] = useState(false);

  const [selectedTankLevel, setSelectedTankLevel] = useState<number | null>(null);

  useEffect(() => { if (!tanksLoading) { load(); loadRefs(); } }, [tanksLoading, tankIds.join(',')]);

  const load = async () => {
    setLoading(true);
    let q = supabase.from('fuel_enlevements')
      .select('*, companies:company_id(name), tanks:tank_id(name), fuel_products:product_id(designation), driver:driver_id(full_name)')
      .order('created_at', { ascending: false });
    if (isPompiste && tankIds.length > 0) q = q.in('tank_id', tankIds);
    else if (isPompiste) q = q.eq('tank_id', '00000000-0000-0000-0000-000000000000');
    const { data, error } = await q;
    if (error) toast.error('Erreur de chargement');
    else {
      const rows = (data as Enlevement[]) || [];
      setEnlevements(rows);
      const lineIds = rows.map(r => r.id);
      const [corr, reqs] = await Promise.all([fetchCorrections('enlevement', lineIds), fetchLatestRequests('enlevement', lineIds)]);
      setCorrections(corr);
      setRequests(reqs);
    }
    setLoading(false);
  };

  const loadRefs = async () => {
    const [t, p] = await Promise.all([
      (async () => {
        let tq = supabase.from('fuel_tanks').select('id, name, current_level_liters, capacity_liters').eq('is_active', true).order('name');
        if (isPompiste && tankIds.length > 0) tq = tq.in('id', tankIds);
        else if (isPompiste) tq = tq.eq('id', '00000000-0000-0000-0000-000000000000');
        return tq;
      })(),
      supabase.from('fuel_products').select('id, designation, unit_price').eq('is_active', true).order('designation'),
    ]);
    setTanks(t.data || []);
    setProducts(p.data || []);
  };

  // dynamic bus search
  useEffect(() => {
    if (!form.bus_search || form.bus_id) return;
    const timer = setTimeout(async () => {
      setBusSearchLoading(true);
      const { data } = await supabase.from('buses')
        .select('id, registration_number, company_id, companies:company_id(id, name)')
        .ilike('registration_number', `%${form.bus_search}%`)
        .eq('is_active', true)
        .limit(8);
      setBusResults(data || []);
      setBusSearchLoading(false);
    }, 300);
    return () => clearTimeout(timer);
  }, [form.bus_search]);

  // dynamic driver search
  useEffect(() => {
    if (!form.driver_search || form.driver_id) return;
    const timer = setTimeout(async () => {
      setDriverSearchLoading(true);
      const { data } = await supabase.from('users')
        .select('id, full_name')
        .ilike('full_name', `%${form.driver_search}%`)
        .eq('role', 'chauffeur')
        .eq('is_active', true)
        .limit(8);
      setDriverResults(data || []);
      setDriverSearchLoading(false);
    }, 300);
    return () => clearTimeout(timer);
  }, [form.driver_search]);

  const selectBus = (bus: any) => {
    setForm(f => ({
      ...f,
      bus_id: bus.id,
      license_plate: bus.registration_number,
      bus_search: bus.registration_number,
      company_id: (bus.companies as any)?.id || bus.company_id || '',
      company_name: (bus.companies as any)?.name || '',
    }));
    setBusResults([]);
  };

  const selectDriver = (d: any) => {
    setForm(f => ({ ...f, driver_id: d.id, driver_name: d.full_name, driver_search: d.full_name }));
    setDriverResults([]);
  };

  const handleTankChange = (tankId: string) => {
    const tank = tanks.find(t => t.id === tankId);
    setSelectedTankLevel(tank ? Number(tank.current_level_liters) : null);
    setForm(f => ({ ...f, tank_id: tankId }));
  };

  const handleProductChange = (productId: string) => {
    const prod = products.find(p => p.id === productId);
    setForm(f => ({ ...f, product_id: productId, unit_price: prod ? String(prod.unit_price) : '' }));
  };

  const handleSave = async () => {
    if (!form.bus_id || !form.tank_id || !form.product_id || !form.quantity_liters) {
      toast.error('Bus, cuve, produit et quantité obligatoires'); return;
    }
    const qty = parseFloat(form.quantity_liters);
    if (isNaN(qty) || qty <= 0) { toast.error('Quantité invalide'); return; }
    const tank = tanks.find(t => t.id === form.tank_id);
    if (tank && qty > Number(tank.current_level_liters)) {
      toast.error(`Stock insuffisant ! Disponible : ${Number(tank.current_level_liters).toLocaleString()} L`); return;
    }

    setSaving(true);
    try {
      const { data: { user } } = await supabase.auth.getUser();
      const stockBefore = selectedTankLevel ?? 0;
      const { error } = await supabase.from('fuel_enlevements').insert({
        enlevement_date: form.enlevement_date,
        company_id: form.company_id || null,
        bus_id: form.bus_id,
        license_plate: form.license_plate,
        driver_id: form.driver_id || null,
        tank_id: form.tank_id,
        product_id: form.product_id,
        quantity_liters: qty,
        unit_price: parseFloat(form.unit_price) || 0,
        stock_before: stockBefore,
        pompiste_id: user?.id,
        observation: form.observation.trim() || null,
      });
      if (error) throw error;
      toast.success('Enlèvement enregistré — stock cuve mis à jour');
      setShowForm(false); load(); loadRefs();
    } catch (e: any) { toast.error(e.message || 'Erreur'); }
    finally { setSaving(false); }
  };

  const qty = parseFloat(form.quantity_liters) || 0;
  const up = parseFloat(form.unit_price) || 0;
  const totalCalc = qty * up;
  const stockAfterCalc = selectedTankLevel !== null ? selectedTankLevel - qty : null;
  const stockInsufficient = selectedTankLevel !== null && qty > selectedTankLevel;

  const filtered = enlevements.filter(e => {
    const q = search.toLowerCase();
    return !q || (e.license_plate || '').toLowerCase().includes(q) || ((e.companies as any)?.name || '').toLowerCase().includes(q);
  });

  return (
    <div className="p-8">
      <div className="flex items-center justify-between mb-8">
        <div>
          <h1 className="text-3xl font-bold mb-1 flex items-center gap-2" style={{ color: 'var(--text-primary)' }}>
            <ArrowUpCircle className="w-7 h-7" style={{ color: '#DC2626' }} /> Enlèvements
          </h1>
          <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>Sorties carburant pour les bus</p>
        </div>
        {/* The supervisor checks, the pompiste records (30/12/2026) */}
        {!isSupervisor && <button onClick={() => { setForm({ ...EMPTY }); setSelectedTankLevel(null); setBusResults([]); setDriverResults([]); setShowForm(true); }}
          disabled={isPompiste && myTanks.length === 0}
          className="flex items-center gap-2 px-5 py-2.5 rounded-xl text-white font-semibold text-sm disabled:opacity-50 disabled:cursor-not-allowed"
          style={{ backgroundColor: '#DC2626' }}>
          <Plus className="w-4 h-4" /> Nouvel enlèvement
        </button>}
      </div>

      {isSupervisor && (
        <PendingCorrections
          entity="enlevement"
          describe={id => { const x = enlevements.find(r => r.id === id); return x ? `Enlèvement du ${safeFormat(x.enlevement_date, 'dd/MM/yyyy')} — ${x.license_plate ?? '—'}, ${Number(x.quantity_liters).toLocaleString('fr-FR')} L, ${x.tanks?.name ?? 'Cuve'}` : 'Enlèvement'; }}
          onDecided={() => { load(); loadRefs(); }}
        />
      )}

      {isPompiste && !tanksLoading && myTanks.length === 0 && (
        <div className="rounded-xl border-2 p-6 mb-6 flex items-center gap-4" style={{ borderColor: '#F59E0B', backgroundColor: '#FFFBEB' }}>
          <DropletsIcon className="w-8 h-8 flex-shrink-0" style={{ color: '#F59E0B' }} />
          <div>
            <p className="font-bold text-sm" style={{ color: '#92400E' }}>Aucune cuve ne vous est affectée</p>
            <p className="text-xs mt-1" style={{ color: '#92400E' }}>
              Contactez votre administrateur pour qu'il vous assigne une cuve. Vous pourrez ensuite enregistrer vos enlèvements.
            </p>
          </div>
        </div>
      )}

      <div className="relative mb-6 max-w-sm">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 pointer-events-none" style={{ color: 'var(--text-muted)' }} />
        <input type="text" value={search} onChange={e => setSearch(e.target.value)} placeholder="Plaque, société…"
          className="w-full pl-9 py-2.5 border rounded-xl text-sm outline-none"
          style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' }} />
      </div>

      {loading ? (
        <div className="flex justify-center py-16"><div className="w-8 h-8 border-4 rounded-full animate-spin" style={{ borderColor: '#DC2626', borderTopColor: 'transparent' }} /></div>
      ) : (
        <div className="rounded-xl border overflow-x-auto" style={{ borderColor: 'var(--border)' }}>
          <table className="w-full text-sm">
            <thead>
              <tr style={{ backgroundColor: 'var(--bg-subtle, #F9FAFB)' }}>
                {['Date', 'Société', 'Plaque', 'Produit', 'Cuve', 'Qté (L)', 'Stock avant', 'Stock après', 'Montant', ''].map(h => (
                  <th key={h} className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {filtered.map(e => {
                const corr = corrections.get(e.id);
                const cf = (...keys: string[]) => keys.map(k => corr?.fields[k]).find(Boolean);
                const red = (...keys: string[]) => (cf(...keys) ? CORRECTED_STYLE : {});
                const req = requests.get(e.id);
                const waiting = req?.status === 'en_attente';
                const refused = req?.status === 'refusee' && (!corr?.history[0] || (req.decided_at ?? '') > corr.history[0].at);
                return (
                <tr key={e.id} className="border-t hover:bg-gray-50" style={{ borderColor: 'var(--border)' }}>
                  <td className="px-4 py-3" style={{ color: 'var(--text-secondary)', ...red('enlevement_date') }} title={correctionTitle(cf('enlevement_date'))}>
                    {safeFormat(e.enlevement_date, 'dd/MM/yyyy')}
                    {corr && corr.history.length > 0 && (
                      <span className="mt-1 block w-fit whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-bold" style={{ backgroundColor: '#FEE2E2', color: '#DC2626' }} title={historyTitle(corr)}>
                        Corrigé{corr.history.length > 1 ? ` ×${corr.history.length}` : ''}
                      </span>
                    )}
                    {waiting && req && (
                      <span className="mt-1 block w-fit whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-bold" style={{ backgroundColor: '#FEF3C7', color: '#B45309' }} title={previewTitle(req)}>Correction en attente</span>
                    )}
                    {refused && req && (
                      <span className="mt-1 block w-fit whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-bold" style={{ backgroundColor: '#F3F4F6', color: '#6B7280' }} title={`${previewTitle(req)}\nRefusée : ${req.decision_note ?? ''}`}>Correction refusée</span>
                    )}
                  </td>
                  <td className="px-4 py-3 font-semibold" style={{ color: 'var(--text-primary)', ...red('bus') }}>{(e.companies as any)?.name || '—'}</td>
                  <td className="px-4 py-3 font-mono text-xs font-bold" style={{ color: 'var(--text-primary)', ...red('bus') }} title={correctionTitle(cf('bus'))}>{e.license_plate || '—'}</td>
                  <td className="px-4 py-3" style={{ color: 'var(--text-secondary)' }}>{(e.fuel_products as any)?.designation || '—'}</td>
                  <td className="px-4 py-3" style={{ color: 'var(--text-secondary)' }}>{(e.tanks as any)?.name || '—'}</td>
                  <td className="px-4 py-3 font-bold" style={{ color: '#DC2626', ...red('quantity_liters') }} title={correctionTitle(cf('quantity_liters'))}>{Number(e.quantity_liters).toLocaleString()} L</td>
                  <td className="px-4 py-3" style={{ color: 'var(--text-muted)' }}>{Number(e.stock_before).toLocaleString()} L</td>
                  <td className="px-4 py-3 font-semibold" style={{ color: '#DC2626', ...red('quantity_liters') }}>{Number(e.stock_after).toLocaleString()} L</td>
                  <td className="px-4 py-3 font-bold" style={{ color: 'var(--primary)', ...red('unit_price', 'quantity_liters') }} title={correctionTitle(cf('unit_price', 'quantity_liters'))}>{formatCurrency(e.total_amount)}</td>
                  <td className="px-4 py-3 text-right whitespace-nowrap">
                    {!isSupervisor && !waiting && (
                      <button onClick={() => setCorrecting(e)} className="inline-flex items-center gap-1 text-xs font-bold" style={{ color: '#B45309' }} title="Demander une correction au superviseur">
                        <Pencil className="h-3.5 w-3.5" /> Corriger
                      </button>
                    )}
                    {!isSupervisor && waiting && req && (
                      <button onClick={() => cancelCorrection(req.id).then(() => { toast.success('Demande de correction annulée'); load(); }).catch(err => toast.error(err?.message || 'Annulation impossible'))}
                        className="inline-flex items-center gap-1 text-xs font-bold" style={{ color: 'var(--text-muted)' }} title="Retirer la demande envoyée au superviseur">
                        <X className="h-3.5 w-3.5" /> Annuler la demande
                      </button>
                    )}
                    {cf('driver', 'observation') && <span className="ml-2 text-xs font-bold" style={{ color: '#DC2626' }} title={correctionTitle(cf('driver', 'observation'))}>chauffeur / obs. corrigés</span>}
                  </td>
                </tr>
                );
              })}
              {filtered.length === 0 && (
                <tr><td colSpan={10} className="px-4 py-12 text-center" style={{ color: 'var(--text-muted)' }}>Aucun enlèvement enregistré</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {showForm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ backgroundColor: 'rgba(0,0,0,0.5)' }} onClick={() => setShowForm(false)}>
          <div className="rounded-2xl w-full max-w-lg mx-4 shadow-2xl overflow-hidden" style={{ backgroundColor: 'var(--surface)' }} onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between px-7 pt-7 pb-4 border-b" style={{ borderColor: 'var(--border)' }}>
              <h3 className="font-bold text-lg flex items-center gap-2" style={{ color: 'var(--text-primary)' }}>
                <ArrowUpCircle className="w-5 h-5" style={{ color: '#DC2626' }} /> Nouvel enlèvement
              </h3>
              <button onClick={() => setShowForm(false)} className="p-2 rounded-lg hover:bg-gray-100"><X className="w-5 h-5" style={{ color: 'var(--text-secondary)' }} /></button>
            </div>
            <div className="px-7 py-5 space-y-4 max-h-[70vh] overflow-y-auto">
              <div>
                <label className="block text-xs font-semibold mb-1.5" style={{ color: 'var(--text-secondary)' }}>Date</label>
                <input type="date" value={form.enlevement_date} onChange={e => setForm(f => ({ ...f, enlevement_date: e.target.value }))}
                  className="w-full px-3 py-2.5 border rounded-xl text-sm outline-none"
                  style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' }} />
              </div>

              {/* bus search */}
              <div>
                <label className="block text-xs font-semibold mb-1.5" style={{ color: 'var(--text-secondary)' }}>
                  Rechercher un bus (plaque) *
                </label>
                <div className="relative">
                  <input type="text" value={form.bus_search}
                    onChange={e => setForm(f => ({ ...f, bus_search: e.target.value, bus_id: '', company_id: '', company_name: '', license_plate: '' }))}
                    placeholder="AB-1234-CI…"
                    className="w-full px-3 py-2.5 border rounded-xl text-sm outline-none"
                    style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' }} />
                  {busSearchLoading && <div className="absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 border-2 rounded-full animate-spin" style={{ borderColor: 'var(--primary)', borderTopColor: 'transparent' }} />}
                </div>
                {busResults.length > 0 && !form.bus_id && (
                  <div className="mt-1 border rounded-xl overflow-hidden shadow-md" style={{ borderColor: 'var(--border)' }}>
                    {busResults.map(bus => (
                      <button key={bus.id} onClick={() => selectBus(bus)}
                        className="w-full text-left px-4 py-2.5 text-sm hover:bg-gray-50 border-b last:border-0 flex items-center justify-between"
                        style={{ borderColor: 'var(--border)' }}>
                        <span className="font-bold" style={{ color: 'var(--text-primary)' }}>{bus.registration_number}</span>
                        <span className="text-xs" style={{ color: 'var(--text-muted)' }}>{(bus.companies as any)?.name || '—'}</span>
                      </button>
                    ))}
                  </div>
                )}
                {form.company_name && (
                  <p className="text-xs mt-1 font-semibold" style={{ color: '#16A34A' }}>Société : {form.company_name}</p>
                )}
              </div>

              {/* driver search */}
              <div>
                <label className="block text-xs font-semibold mb-1.5" style={{ color: 'var(--text-secondary)' }}>Chauffeur (optionnel)</label>
                <div className="relative">
                  <input type="text" value={form.driver_search}
                    onChange={e => setForm(f => ({ ...f, driver_search: e.target.value, driver_id: '', driver_name: '' }))}
                    placeholder="Rechercher par nom…"
                    className="w-full px-3 py-2.5 border rounded-xl text-sm outline-none"
                    style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' }} />
                  {driverSearchLoading && <div className="absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 border-2 rounded-full animate-spin" style={{ borderColor: 'var(--primary)', borderTopColor: 'transparent' }} />}
                </div>
                {driverResults.length > 0 && !form.driver_id && (
                  <div className="mt-1 border rounded-xl overflow-hidden shadow-md" style={{ borderColor: 'var(--border)' }}>
                    {driverResults.map(d => (
                      <button key={d.id} onClick={() => selectDriver(d)}
                        className="w-full text-left px-4 py-2.5 text-sm hover:bg-gray-50 border-b last:border-0"
                        style={{ color: 'var(--text-primary)', borderColor: 'var(--border)' }}>
                        {d.full_name}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* tank */}
              <div>
                <label className="block text-xs font-semibold mb-1.5" style={{ color: 'var(--text-secondary)' }}>Cuve *</label>
                <select value={form.tank_id} onChange={e => handleTankChange(e.target.value)}
                  className="w-full px-3 py-2.5 border rounded-xl text-sm"
                  style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' }}>
                  <option value="">— Sélectionner —</option>
                  {tanks.map(t => <option key={t.id} value={t.id}>{t.name} (dispo : {Number(t.current_level_liters).toLocaleString()} L)</option>)}
                </select>
              </div>

              {/* product */}
              <div>
                <label className="block text-xs font-semibold mb-1.5" style={{ color: 'var(--text-secondary)' }}>Produit *</label>
                <select value={form.product_id} onChange={e => handleProductChange(e.target.value)}
                  className="w-full px-3 py-2.5 border rounded-xl text-sm"
                  style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' }}>
                  <option value="">— Sélectionner —</option>
                  {products.map(p => <option key={p.id} value={p.id}>{p.designation}</option>)}
                </select>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold mb-1.5" style={{ color: 'var(--text-secondary)' }}>Quantité (L) *</label>
                  <input type="number" min={0} value={form.quantity_liters} onChange={e => setForm(f => ({ ...f, quantity_liters: e.target.value }))}
                    className="w-full px-3 py-2.5 border rounded-xl text-sm outline-none"
                    style={{ borderColor: stockInsufficient ? '#EF4444' : 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' }} />
                </div>
                <div>
                  {/* Fixed in Produits by the supervisor, not typed by the pompiste (30/12/2026) */}
                  <label className="block text-xs font-semibold mb-1.5" style={{ color: 'var(--text-secondary)' }}>Prix de vente du litre (fixé dans Produits)</label>
                  <p className="px-3 py-2.5 rounded-xl text-sm font-bold" style={{ backgroundColor: 'var(--bg-subtle, #F3F4F6)', color: 'var(--text-primary)' }} title="Prix fixé par le superviseur dans Produits">
                    {form.product_id ? formatCurrency(parseFloat(form.unit_price) || 0) : 'Choisissez le produit'}
                  </p>
                </div>
              </div>

              {stockInsufficient && (
                <div className="flex items-center gap-2 px-3 py-2 rounded-xl text-sm" style={{ backgroundColor: '#FEF2F2', color: '#DC2626' }}>
                  <AlertTriangle className="w-4 h-4 flex-shrink-0" />
                  Stock insuffisant — disponible : {selectedTankLevel?.toLocaleString()} L
                </div>
              )}

              {selectedTankLevel !== null && qty > 0 && !stockInsufficient && (
                <div className="px-3 py-2 rounded-lg text-sm" style={{ backgroundColor: '#FEF2F2' }}>
                  <span style={{ color: '#DC2626' }}>Stock après enlèvement : <strong>{stockAfterCalc?.toLocaleString()} L</strong></span>
                </div>
              )}

              {totalCalc > 0 && (
                <div className="px-4 py-3 rounded-xl" style={{ backgroundColor: '#FEF2F2' }}>
                  <p className="text-xs font-semibold" style={{ color: '#DC2626' }}>Montant total</p>
                  <p className="text-xl font-black" style={{ color: '#DC2626' }}>{formatCurrency(totalCalc)}</p>
                </div>
              )}

              <div>
                <label className="block text-xs font-semibold mb-1.5" style={{ color: 'var(--text-secondary)' }}>Observation</label>
                <textarea value={form.observation} onChange={e => setForm(f => ({ ...f, observation: e.target.value }))}
                  rows={2} className="w-full px-3 py-2.5 border rounded-xl text-sm resize-none outline-none"
                  style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' }} />
              </div>
            </div>
            <div className="flex gap-3 px-7 pb-7">
              <button onClick={() => setShowForm(false)} className="flex-1 px-4 py-2.5 rounded-xl border font-semibold text-sm"
                style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}>Annuler</button>
              <button onClick={handleSave} disabled={saving || stockInsufficient}
                className="flex-1 px-4 py-2.5 rounded-xl text-white font-semibold text-sm disabled:opacity-50"
                style={{ backgroundColor: '#DC2626' }}>{saving ? 'Enregistrement…' : 'Valider l\'enlèvement'}</button>
            </div>
          </div>
        </div>
      )}

      {correcting && (
        <CorrectEnlevementModal enlevement={correcting} onClose={() => setCorrecting(null)} onDone={() => { setCorrecting(null); load(); loadRefs(); }} />
      )}
    </div>
  );
}

/**
 * Correction of a fill-up by its pompiste (30/12/2026): logged with its reason, the tank stock and
 * the bus's fuel expense follow, the superviseur pompiste is notified; the list shows it in red.
 */
function CorrectEnlevementModal({ enlevement: e, onClose, onDone }: { enlevement: Enlevement; onClose: () => void; onDone: () => void }) {
  const [date, setDate] = useState(e.enlevement_date);
  const [qty, setQty] = useState(String(e.quantity_liters));
  const price = String(e.unit_price);
  const [observation, setObservation] = useState(e.observation ?? '');
  const [bus, setBus] = useState<{ id: string | null; plate: string | null }>({ id: e.bus_id, plate: e.license_plate });
  const [busSearch, setBusSearch] = useState('');
  const [busResults, setBusResults] = useState<{ id: string; registration_number: string; companies?: { name: string } | null }[]>([]);
  const [driver, setDriver] = useState<{ id: string | null; name: string | null }>({ id: e.driver_id, name: e.driver?.full_name ?? null });
  const [driverSearch, setDriverSearch] = useState('');
  const [driverResults, setDriverResults] = useState<{ id: string; full_name: string }[]>([]);
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (busSearch.trim().length < 2) { setBusResults([]); return; }
    const t = setTimeout(async () => {
      const { data } = await supabase.from('buses').select('id, registration_number, companies:company_id(name)')
        .ilike('registration_number', `%${busSearch.trim()}%`).eq('is_active', true).limit(8);
      setBusResults((data ?? []) as unknown as { id: string; registration_number: string; companies?: { name: string } | null }[]);
    }, 300);
    return () => clearTimeout(t);
  }, [busSearch]);
  useEffect(() => {
    if (driverSearch.trim().length < 2) { setDriverResults([]); return; }
    const t = setTimeout(async () => {
      const { data } = await supabase.from('users').select('id, full_name')
        .ilike('full_name', `%${driverSearch.trim()}%`).eq('role', 'chauffeur').eq('is_active', true).limit(8);
      setDriverResults((data ?? []) as { id: string; full_name: string }[]);
    }, 300);
    return () => clearTimeout(t);
  }, [driverSearch]);

  const changes: Record<string, string | number | null> = {};
  if (date !== e.enlevement_date) changes.enlevement_date = date;
  if (qty !== String(e.quantity_liters)) changes.quantity_liters = Number(qty);
  if (observation !== (e.observation ?? '')) changes.observation = observation || null;
  if (bus.id !== e.bus_id) changes.bus_id = bus.id;
  if (driver.id !== e.driver_id) changes.driver_id = driver.id;
  const nothing = Object.keys(changes).length === 0;
  const newTotal = (Number(qty) || 0) * (Number(price) || 0);

  const save = async () => {
    if (nothing) { toast.error('Aucune modification'); return; }
    if (!reason.trim()) { toast.error('Indiquez le motif de la correction'); return; }
    setSaving(true);
    try {
      await requestCorrection('enlevement', e.id, changes, reason.trim());
      toast.success('Demande envoyée au superviseur — rien ne change avant son autorisation', { duration: 6000 });
      onDone();
    } catch (err) {
      toast.error((err as { message?: string })?.message || 'Demande impossible');
    } finally {
      setSaving(false);
    }
  };

  const lbl = 'block text-xs font-semibold mb-1.5';
  const inp = 'w-full px-3 py-2.5 border rounded-xl text-sm outline-none';
  const st = (changed: boolean) => ({ borderColor: changed ? '#DC2626' : 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ backgroundColor: 'rgba(0,0,0,0.5)' }} onClick={onClose}>
      <div className="rounded-2xl w-full max-w-lg mx-4 shadow-2xl overflow-hidden" style={{ backgroundColor: 'var(--surface)' }} onClick={ev => ev.stopPropagation()}>
        <div className="flex items-center justify-between px-6 pt-5 pb-4 border-b" style={{ borderColor: 'var(--border)' }}>
          <div>
            <h3 className="font-bold text-lg flex items-center gap-2" style={{ color: 'var(--text-primary)' }}>
              <Pencil className="w-5 h-5" style={{ color: '#B45309' }} /> Demander une correction
            </h3>
            <p className="text-xs mt-1" style={{ color: 'var(--text-muted)' }}>{e.license_plate ?? '—'} · {e.tanks?.name ?? 'Cuve'} — le superviseur doit l'autoriser avant que rien ne change.</p>
          </div>
          <button onClick={onClose} className="p-2 rounded-lg hover:bg-gray-100"><X className="w-5 h-5" style={{ color: 'var(--text-muted)' }} /></button>
        </div>
        <div className="px-6 py-5 space-y-4 max-h-[65vh] overflow-y-auto">
          <div>
            <label className={lbl} style={{ color: 'var(--text-secondary)' }}>Bus</label>
            <p className="mb-1.5 text-sm font-bold" style={{ color: bus.id !== e.bus_id ? '#DC2626' : 'var(--text-primary)' }}>{bus.plate ?? '—'}</p>
            <input value={busSearch} onChange={ev => setBusSearch(ev.target.value)} placeholder="Changer de bus : taper la plaque…" className={inp} style={st(false)} />
            {busResults.length > 0 && (
              <div className="mt-1 rounded-xl border overflow-hidden" style={{ borderColor: 'var(--border)' }}>
                {busResults.map(b => (
                  <button key={b.id} onClick={() => { setBus({ id: b.id, plate: b.registration_number }); setBusSearch(''); setBusResults([]); }}
                    className="flex w-full justify-between px-3 py-2 text-sm hover:bg-gray-50" style={{ color: 'var(--text-primary)' }}>
                    <span className="font-semibold">{b.registration_number}</span><span style={{ color: 'var(--text-muted)' }}>{b.companies?.name ?? ''}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <div>
            <label className={lbl} style={{ color: 'var(--text-secondary)' }}>Chauffeur</label>
            <p className="mb-1.5 text-sm font-bold" style={{ color: driver.id !== e.driver_id ? '#DC2626' : 'var(--text-primary)' }}>
              {driver.name ?? '—'}
              {driver.id && <button onClick={() => setDriver({ id: null, name: null })} className="ml-2 text-xs underline" style={{ color: 'var(--text-muted)' }}>retirer</button>}
            </p>
            <input value={driverSearch} onChange={ev => setDriverSearch(ev.target.value)} placeholder="Changer de chauffeur : taper le nom…" className={inp} style={st(false)} />
            {driverResults.length > 0 && (
              <div className="mt-1 rounded-xl border overflow-hidden" style={{ borderColor: 'var(--border)' }}>
                {driverResults.map(d => (
                  <button key={d.id} onClick={() => { setDriver({ id: d.id, name: d.full_name }); setDriverSearch(''); setDriverResults([]); }}
                    className="block w-full px-3 py-2 text-left text-sm hover:bg-gray-50" style={{ color: 'var(--text-primary)' }}>{d.full_name}</button>
                ))}
              </div>
            )}
          </div>
          <div className="grid grid-cols-3 gap-3">
            <div><label className={lbl} style={{ color: 'var(--text-secondary)' }}>Date</label>
              <input type="date" value={date} max={new Date().toISOString().slice(0, 10)} onChange={ev => setDate(ev.target.value)} className={inp} style={st(date !== e.enlevement_date)} /></div>
            <div><label className={lbl} style={{ color: 'var(--text-secondary)' }}>Quantité (L)</label>
              <input type="number" min={0} value={qty} onChange={ev => setQty(ev.target.value)} className={inp} style={st(qty !== String(e.quantity_liters))} /></div>
            <div><label className={lbl} style={{ color: 'var(--text-secondary)' }}>Prix du litre</label>
              <p className="px-3 py-2.5 rounded-xl text-sm font-bold" style={{ backgroundColor: 'var(--bg-subtle, #F3F4F6)', color: 'var(--text-primary)' }} title="Prix fixé dans Produits">{formatCurrency(e.unit_price)}</p></div>
          </div>
          <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
            Nouveau montant : <b>{formatCurrency(newTotal)}</b>
            {Number(qty) !== Number(e.quantity_liters) && <> · une fois autorisée, la cuve {Number(qty) < Number(e.quantity_liters) ? 'récupérera' : 'perdra'} <b>{Math.abs(Number(qty) - Number(e.quantity_liters)).toLocaleString('fr-FR')} L</b></>}
          </p>
          <div><label className={lbl} style={{ color: 'var(--text-secondary)' }}>Observation</label>
            <input value={observation} maxLength={300} onChange={ev => setObservation(ev.target.value)} className={inp} style={st(observation !== (e.observation ?? ''))} /></div>
          <div><label className={lbl} style={{ color: '#B45309' }}>Motif de la correction *</label>
            <input value={reason} maxLength={300} onChange={ev => setReason(ev.target.value)} placeholder="Ex. : mauvais bus choisi" className={inp} style={{ ...st(false), borderColor: '#F59E0B' }} /></div>
        </div>
        <div className="px-6 pb-5 pt-2 flex gap-3">
          <button onClick={onClose} className="flex-1 px-4 py-2.5 rounded-xl border font-semibold text-sm" style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}>Annuler</button>
          <button onClick={save} disabled={saving || nothing || !reason.trim()} className="flex-1 px-4 py-2.5 rounded-xl text-white font-semibold text-sm disabled:opacity-50" style={{ backgroundColor: '#B45309' }}>
            {saving ? 'Envoi…' : 'Envoyer la demande au superviseur'}
          </button>
        </div>
      </div>
    </div>
  );
}
