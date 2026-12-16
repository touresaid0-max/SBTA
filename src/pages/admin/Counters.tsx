import React, { useState, useEffect, useMemo } from 'react';
import { Users, Plus, CreditCard as Edit2, Trash2, Building2, Search, X, MapPin, ChevronDown } from 'lucide-react';
import { supabase } from '../../services/supabase';
import toast from 'react-hot-toast';
import Pagination from '../../components/pos/Pagination';
import { usePagination } from '../../hooks/usePagination';
import CourierDestinationsEditor, { loadCounterCourierDestinations, saveCounterCourierDestinations, type CourierDestinationOverrides } from '../../components/admin/CourierDestinationsEditor';
import { confirmDialog } from '@/components/ui/ConfirmDialog';

interface Counter {
  id: string;
  counter_number: string;
  station_id: string;
  assigned_user_id: string | null;
  manager_id: string | null;
  is_active: boolean;
  courrier_enabled: boolean;
  stations?: {
    name: string;
    cities?: {
      name: string;
    };
  };
  assigned_user?: {
    full_name: string;
    email: string;
  };
  manager?: {
    full_name: string;
  } | null;
}

interface StationChef {
  manager_id: string;
  full_name: string;
}

interface Station {
  id: string;
  name: string;
  cities?: {
    name: string;
  };
}

interface User {
  id: string;
  full_name: string;
  email: string;
}

export default function Counters() {
  const [counters, setCounters] = useState<Counter[]>([]);
  const [stations, setStations] = useState<Station[]>([]);
  const [guichetiers, setGuichetiers] = useState<User[]>([]);
  const [stationChefs, setStationChefs] = useState<StationChef[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  // Courier destinations of the guichet (11/12/2026), like the agents' ones; null: not read
  const [courierOverrides, setCourierOverrides] = useState<CourierDestinationOverrides | null>({});

  const [formData, setFormData] = useState({
    counter_number: '',
    station_id: '',
    assigned_user_id: '',
    manager_id: '',
    is_active: true,
    courrier_enabled: false
  });

  // Station autocomplete state
  const [stationSearch, setStationSearch] = useState('');
  const [stationOpen, setStationOpen] = useState(false);

  const selectedStation = useMemo(
    () => stations.find(s => s.id === formData.station_id) ?? null,
    [stations, formData.station_id]
  );

  useEffect(() => {
    loadData();
    loadStations();
    loadGuichetiers();
  }, []);

  const loadStations = async () => {
    try {
      const { data, error } = await supabase
        .from('stations')
        .select('id, name, cities(name)')
        .eq('is_active', true)
        .order('name');

      if (error) throw error;
      setStations(data || []);
    } catch {
      toast.error('Erreur de chargement des gares');
    }
  };

  const loadGuichetiers = async () => {
    try {
      const { data, error } = await supabase
        .from('users')
        .select('id, full_name, email')
        .eq('role', 'guichetier')
        .eq('is_active', true)
        .order('full_name');

      if (error) throw error;
      setGuichetiers(data || []);
    } catch {
      toast.error('Erreur de chargement des guichetiers');
    }
  };

  // Guichetiers already assigned to a counter (excluding the one being edited)
  const assignedGuichetierIds = useMemo(() => {
    const ids = new Set<string>();
    for (const c of counters) {
      if (c.assigned_user_id && c.id !== editingId) {
        ids.add(c.assigned_user_id);
      }
    }
    return ids;
  }, [counters, editingId]);

  const availableGuichetiers = useMemo(
    () => guichetiers.filter(g => !assignedGuichetierIds.has(g.id)),
    [guichetiers, assignedGuichetierIds]
  );

  const loadStationChefs = async (stationId: string) => {
    if (!stationId) {
      setStationChefs([]);
      return;
    }
    try {
      const { data, error } = await supabase
        .from('station_managers')
        .select('manager_id, manager:manager_id(full_name)')
        .eq('station_id', stationId)
        .order('is_primary', { ascending: false });

      if (error) throw error;
      setStationChefs(
        (data || []).map((row: any) => ({
          manager_id: row.manager_id,
          full_name: row.manager?.full_name || '—',
        }))
      );
    } catch {
      setStationChefs([]);
    }
  };

  const handleStationSelect = (stationId: string) => {
    setFormData((prev) => ({ ...prev, station_id: stationId, manager_id: '' }));
    setStationSearch('');
    setStationOpen(false);
    loadStationChefs(stationId);
  };

  const loadData = async () => {
    try {
      const { data, error } = await supabase
        .from('counters')
        // Links named (11/12/2026): another table joining guichets and gares made « stations » ambiguous
        .select('*, stations!counters_station_id_fkey(name, cities!stations_city_id_fkey(name)), assigned_user:assigned_user_id(full_name, email), manager:manager_id(full_name)')
        .order('station_id')
        .order('counter_number');

      if (error) throw error;
      setCounters(data || []);
    } catch (err) {
      // The server's message, so that the cause can be found
      toast.error(`Erreur de chargement${(err as { message?: string })?.message ? ` : ${(err as { message?: string }).message}` : ''}`, { duration: 10000 });
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    try {
      const dataToSubmit = {
        ...formData,
        assigned_user_id: formData.assigned_user_id || null,
        manager_id: stationChefs.length > 1 ? (formData.manager_id || null) : null
      };

      let counterId = editingId;
      if (editingId) {
        const { error } = await supabase
          .from('counters')
          .update(dataToSubmit)
          .eq('id', editingId);

        if (error) throw error;
      } else {
        const { data, error } = await supabase
          .from('counters')
          .insert([dataToSubmit])
          .select('id')
          .single();

        if (error) throw error;
        counterId = (data as { id: string } | null)?.id ?? null;
      }
      // The guichetier takes the station of his guichet (16/12/2026): moved to a guichet of another
      // station, he kept the former one on his account and worked under it
      if (dataToSubmit.assigned_user_id && formData.station_id) {
        await supabase.from('users').update({ station_id: formData.station_id }).eq('id', dataToSubmit.assigned_user_id);
      }
      // Courier destinations of the guichet (only when they could be read: never erased by mistake)
      if (counterId && formData.courrier_enabled && courierOverrides) {
        try {
          await saveCounterCourierDestinations(counterId, courierOverrides);
        } catch {
          toast.error('Guichet enregistré, mais ses destinations courrier n\'ont pas pu l\'être');
        }
      }
      toast.success(editingId ? 'Guichet mis à jour' : 'Guichet créé');

      setShowForm(false);
      setEditingId(null);
      resetForm();
      await loadData();
    } catch (error: any) {
      toast.error(error.message);
    }
  };

  const handleEdit = (counter: Counter) => {
    setFormData({
      counter_number: counter.counter_number,
      station_id: counter.station_id,
      assigned_user_id: counter.assigned_user_id || '',
      manager_id: counter.manager_id || '',
      is_active: counter.is_active,
      courrier_enabled: counter.courrier_enabled
    });
    loadStationChefs(counter.station_id);
    setEditingId(counter.id);
    setCourierOverrides(null);
    loadCounterCourierDestinations(counter.id)
      .then(setCourierOverrides)
      .catch(() => { setCourierOverrides(null); toast.error('Destinations courrier du guichet non lues'); });
    setShowForm(true);
  };

  const handleDelete = async (id: string) => {
    if (!await confirmDialog('Voulez-vous vraiment supprimer ce guichet?')) return;

    try {
      const { error } = await supabase
        .from('counters')
        .delete()
        .eq('id', id);

      if (error) throw error;
      toast.success('Guichet supprimé');
      loadData();
    } catch (error: any) {
      toast.error(error.message);
    }
  };

  const resetForm = () => {
    setFormData({
      counter_number: '',
      station_id: '',
      assigned_user_id: '',
      manager_id: '',
      is_active: true,
      courrier_enabled: false
    });
    setStationChefs([]);
    setStationSearch('');
    setStationOpen(false);
    setCourierOverrides({});
  };

  const filtered = counters.filter((c) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return [
      c.counter_number,
      c.stations?.name,
      c.stations?.cities?.name,
      c.assigned_user?.full_name,
      c.assigned_user?.email,
      c.manager?.full_name,
    ].some((x) => (x ?? '').toLowerCase().includes(q));
  });

  // Same pagination as the guichet departures list: back to page 1 when the search changes
  const pagination = usePagination(filtered, 'sbta_admin_counters_page_size', search);

  if (loading) {
    return <div className="p-8">Chargement...</div>;
  }

  // Station autocomplete filtered list
  const stationQuery = stationSearch.trim().toLowerCase();
  const filteredStations = stationQuery
    ? stations.filter(s =>
        s.name.toLowerCase().includes(stationQuery) ||
        (s.cities?.name ?? '').toLowerCase().includes(stationQuery)
      )
    : stations;

  return (
    <div className="p-8">
      <div className="flex justify-between items-center mb-8">
        <div>
          <h1 className="text-3xl font-bold mb-2" style={{ color: 'var(--text-primary)' }}>
            Guichets
          </h1>
          <p style={{ color: 'var(--text-secondary)' }}>
            {search.trim() ? `${filtered.length} sur ${counters.length} guichets` : `${counters.length} guichets au total`}
          </p>
        </div>
        <button
          onClick={() => setShowForm(true)}
          className="px-6 py-3 rounded-lg flex items-center gap-2 text-white font-medium"
          style={{ backgroundColor: 'var(--primary)' }}
        >
          <Plus className="w-5 h-5" />
          Nouveau guichet
        </button>
      </div>

      <div className="relative mb-6 max-w-md">
        <Search className="w-5 h-5 absolute left-3 top-1/2 -translate-y-1/2" style={{ color: 'var(--text-muted)' }} />
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Rechercher un guichet, gare, guichetier, chef..."
          className="w-full pl-10 pr-10 py-3 border rounded-lg focus:outline-none focus:ring-2"
          style={{ borderColor: 'var(--border)' }}
        />
        {search && (
          <button
            onClick={() => setSearch('')}
            className="absolute right-3 top-1/2 -translate-y-1/2 p-0.5 rounded hover:bg-gray-100"
            aria-label="Effacer la recherche"
          >
            <X className="w-4 h-4" style={{ color: 'var(--text-muted)' }} />
          </button>
        )}
      </div>

      {showForm && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          {/* Taller than the screen when the guichet handles courier (its destinations): the window
              scrolls instead of being cut at the top and the bottom (11/12/2026) */}
          <div className="bg-white rounded-xl w-full max-w-md max-h-[calc(100vh-2rem)] overflow-y-auto">
            <div className="p-6 border-b">
              <h2 className="text-2xl font-bold">
                {editingId ? 'Modifier' : 'Nouveau'} guichet
              </h2>
            </div>

            <form onSubmit={handleSubmit} className="p-6">
              <div className="space-y-4">
                {/* Gare — autocomplete search */}
                <div>
                  <label className="block mb-2 font-medium">Gare *</label>
                  <div className="relative">
                    {selectedStation ? (
                      <div
                        className="w-full p-3 border rounded-lg flex items-center justify-between cursor-pointer"
                        onClick={() => { setStationOpen(true); setStationSearch(''); }}
                      >
                        <span className="flex items-center gap-2">
                          <MapPin className="w-4 h-4 flex-shrink-0" style={{ color: 'var(--primary)' }} />
                          <span className="font-medium">{selectedStation.name}</span>
                          {selectedStation.cities?.name && (
                            <span className="text-sm" style={{ color: 'var(--text-muted)' }}>
                              — {selectedStation.cities.name}
                            </span>
                          )}
                        </span>
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); handleStationSelect(''); }}
                          className="p-0.5 rounded hover:bg-gray-100"
                          title="Changer de gare"
                        >
                          <X className="w-4 h-4" style={{ color: 'var(--text-muted)' }} />
                        </button>
                      </div>
                    ) : (
                      <div className="relative">
                        <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" style={{ color: 'var(--text-muted)' }} />
                        <input
                          type="text"
                          value={stationSearch}
                          onChange={(e) => { setStationSearch(e.target.value); setStationOpen(true); }}
                          onFocus={() => setStationOpen(true)}
                          onBlur={() => setTimeout(() => setStationOpen(false), 200)}
                          className="w-full pl-10 pr-10 py-3 border rounded-lg focus:outline-none focus:ring-2"
                          style={{ borderColor: 'var(--border)' }}
                          placeholder="Rechercher une gare..."
                          required={!selectedStation}
                        />
                        <ChevronDown className="w-4 h-4 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" style={{ color: 'var(--text-muted)' }} />
                      </div>
                    )}
                    {stationOpen && !selectedStation && (
                      <div className="absolute z-30 mt-1 w-full max-h-60 overflow-auto bg-white border rounded-lg shadow-lg" style={{ borderColor: 'var(--border)' }}>
                        {filteredStations.length > 0 ? (
                          filteredStations.map((station) => (
                            <button
                              key={station.id}
                              type="button"
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() => handleStationSelect(station.id)}
                              className="w-full text-left px-3 py-2.5 hover:bg-gray-50 transition-colors flex items-center gap-2"
                            >
                              <MapPin className="w-4 h-4 flex-shrink-0" style={{ color: 'var(--primary)' }} />
                              <div>
                                <div className="font-medium text-sm" style={{ color: 'var(--text-primary)' }}>{station.name}</div>
                                {station.cities?.name && (
                                  <div className="text-xs" style={{ color: 'var(--text-muted)' }}>{station.cities.name}</div>
                                )}
                              </div>
                            </button>
                          ))
                        ) : (
                          <div className="px-3 py-2.5 text-sm" style={{ color: 'var(--text-muted)' }}>
                            Aucune gare trouvée
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                <div>
                  <label className="block mb-2 font-medium">Numéro de guichet *</label>
                  <input
                    type="text"
                    value={formData.counter_number}
                    onChange={(e) => setFormData({ ...formData, counter_number: e.target.value })}
                    className="w-full p-3 border rounded-lg"
                    placeholder="Ex: G1, Guichet 1"
                    required
                  />
                </div>

                <div>
                  <label className="block mb-2 font-medium">Guichetier assigné</label>
                  <select
                    value={formData.assigned_user_id}
                    onChange={(e) => setFormData({ ...formData, assigned_user_id: e.target.value })}
                    className="w-full p-3 border rounded-lg"
                  >
                    <option value="">Aucun (non assigné)</option>
                    {availableGuichetiers.map((user) => (
                      <option key={user.id} value={user.id}>
                        {user.full_name} ({user.email})
                      </option>
                    ))}
                  </select>
                  {availableGuichetiers.length === 0 && guichetiers.length > 0 && (
                    <p className="text-xs mt-1" style={{ color: 'var(--text-muted)' }}>
                      Tous les guichetiers sont déjà affectés à un guichet.
                    </p>
                  )}
                  {availableGuichetiers.length < guichetiers.length && availableGuichetiers.length > 0 && (
                    <p className="text-xs mt-1" style={{ color: 'var(--text-muted)' }}>
                      {guichetiers.length - availableGuichetiers.length} guichetier(s) déjà affecté(s) — non affiché(s).
                    </p>
                  )}
                </div>

                {stationChefs.length > 1 && (
                  <div>
                    <label className="block mb-2 font-medium">Chef de gare responsable</label>
                    <select
                      value={formData.manager_id}
                      onChange={(e) => setFormData({ ...formData, manager_id: e.target.value })}
                      className="w-full p-3 border rounded-lg"
                    >
                      <option value="">Aucun (visible par tous les chefs)</option>
                      {stationChefs.map((chef) => (
                        <option key={chef.manager_id} value={chef.manager_id}>
                          {chef.full_name}
                        </option>
                      ))}
                    </select>
                    <p className="text-xs mt-1" style={{ color: 'var(--text-muted)' }}>
                      Cette gare a plusieurs chefs de gare. Le chef sélectionné sera le seul à voir et gérer ce guichet et son guichetier.
                    </p>
                  </div>
                )}

                <div className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    id="courrier_enabled"
                    checked={formData.courrier_enabled}
                    onChange={(e) => setFormData({ ...formData, courrier_enabled: e.target.checked })}
                    className="w-4 h-4"
                  />
                  <label htmlFor="courrier_enabled" className="font-medium">COURRIER</label>
                </div>

                {formData.courrier_enabled && formData.station_id && (
                  courierOverrides ? (
                    <CourierDestinationsEditor
                      stationId={formData.station_id}
                      counterId={editingId}
                      stations={stations.map(s => ({ id: s.id, name: s.name, city_name: (s as { cities?: { name?: string } | null }).cities?.name }))}
                      overrides={courierOverrides}
                      onChange={setCourierOverrides}
                    />
                  ) : (
                    <p className="text-xs" style={{ color: 'var(--text-muted)' }}>Chargement des destinations courrier…</p>
                  )
                )}

                <div className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    id="is_active"
                    checked={formData.is_active}
                    onChange={(e) => setFormData({ ...formData, is_active: e.target.checked })}
                    className="w-4 h-4"
                  />
                  <label htmlFor="is_active" className="font-medium">Guichet actif</label>
                </div>
              </div>

              <div className="flex gap-4 mt-6">
                <button
                  type="submit"
                  className="px-6 py-3 rounded-lg text-white font-medium"
                  style={{ backgroundColor: 'var(--primary)' }}
                >
                  {editingId ? 'Mettre à jour' : 'Créer'}
                </button>
                <button
                  type="button"
                  onClick={() => { setShowForm(false); setEditingId(null); resetForm(); }}
                  className="px-6 py-3 rounded-lg border"
                >
                  Annuler
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <div className="bg-white rounded-xl border overflow-hidden">
        <table className="w-full">
          <thead style={{ backgroundColor: 'var(--neutral-100)' }}>
            <tr>
              <th className="text-left p-4 font-semibold">Numéro</th>
              <th className="text-left p-4 font-semibold">Gare</th>
              <th className="text-left p-4 font-semibold">Guichetier assigné</th>
              <th className="text-left p-4 font-semibold">Chef responsable</th>
              <th className="text-left p-4 font-semibold">Statut</th>
              <th className="text-left p-4 font-semibold">Actions</th>
            </tr>
          </thead>
          <tbody>
            {pagination.pageItems.map((counter) => (
              <tr key={counter.id} className="border-t hover:bg-gray-50">
                <td className="p-4">
                  <div className="flex items-center gap-2">
                    <Users className="w-4 h-4" style={{ color: 'var(--primary)' }} />
                    <span className="font-bold">{counter.counter_number}</span>
                  </div>
                </td>
                <td className="p-4">
                  {counter.stations ? (
                    <div className="flex items-center gap-2">
                      <Building2 className="w-4 h-4" style={{ color: 'var(--text-muted)' }} />
                      <div>
                        <div className="font-medium">{counter.stations.name}</div>
                        {counter.stations.cities && (
                          <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                            {counter.stations.cities.name}
                          </div>
                        )}
                      </div>
                    </div>
                  ) : (
                    <span className="text-xs" style={{ color: 'var(--text-muted)' }}>Non assignée</span>
                  )}
                </td>
                <td className="p-4">
                  {counter.assigned_user ? (
                    <div>
                      <div className="font-medium">{counter.assigned_user.full_name}</div>
                      <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                        {counter.assigned_user.email}
                      </div>
                    </div>
                  ) : (
                    <span className="text-sm" style={{ color: 'var(--text-muted)' }}>
                      Non assigné
                    </span>
                  )}
                </td>
                <td className="p-4">
                  {counter.manager ? (
                    <span className="font-medium">{counter.manager.full_name}</span>
                  ) : (
                    <span className="text-sm" style={{ color: 'var(--text-muted)' }}>
                      —
                    </span>
                  )}
                </td>
                <td className="p-4">
                  <span
                    className="px-3 py-1 rounded-full text-xs font-medium"
                    style={{
                      backgroundColor: counter.is_active ? 'var(--success-light)' : 'var(--neutral-200)',
                      color: counter.is_active ? 'var(--success)' : 'var(--neutral-600)'
                    }}
                  >
                    {counter.is_active ? 'Actif' : 'Inactif'}
                  </span>
                </td>
                <td className="p-4">
                  <div className="flex gap-2">
                    <button
                      onClick={() => handleEdit(counter)}
                      className="p-2 hover:bg-gray-100 rounded-lg"
                      title="Modifier"
                    >
                      <Edit2 className="w-4 h-4" style={{ color: 'var(--primary)' }} />
                    </button>
                    <button
                      onClick={() => handleDelete(counter.id)}
                      className="p-2 hover:bg-gray-100 rounded-lg"
                      title="Supprimer"
                    >
                      <Trash2 className="w-4 h-4" style={{ color: 'var(--danger)' }} />
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        {filtered.length === 0 && (
          <div className="text-center py-12">
            <Users className="w-16 h-16 mx-auto mb-4" style={{ color: 'var(--neutral-400)' }} />
            <p style={{ color: 'var(--text-secondary)' }}>
              {search.trim() ? 'Aucun guichet ne correspond à votre recherche' : 'Aucun guichet trouvé'}
            </p>
          </div>
        )}

        {filtered.length > 0 && (
          <div className="border-t px-4 py-2">
            <Pagination
              page={pagination.page}
              pageCount={pagination.pageCount}
              pageSize={pagination.pageSize}
              total={pagination.total}
              onPageChange={pagination.setPage}
              onPageSizeChange={pagination.setPageSize}
              itemLabel="guichets"
            />
          </div>
        )}
      </div>
    </div>
  );
}
