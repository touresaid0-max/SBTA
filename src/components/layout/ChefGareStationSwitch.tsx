import { useEffect, useState } from 'react';
import { Loader2, MapPin } from 'lucide-react';
import toast from 'react-hot-toast';
import { supabase } from '@/services/supabase';

/**
 * Chef de gare of several stations (17/12/2026): the station he works on. Every screen of the
 * chef reads it through get_my_station_id(); changing it reloads the application.
 * Not shown with one station only.
 */
export default function ChefGareStationSwitch() {
  const [stations, setStations] = useState<{ id: string; name: string; active: boolean }[]>([]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    supabase.rpc('list_my_chef_stations').then(({ data }) => {
      setStations((data ?? []) as { id: string; name: string; active: boolean }[]);
    });
  }, []);

  if (stations.length < 2) return null;
  const activeId = stations.find(s => s.active)?.id ?? '';

  const change = async (stationId: string) => {
    if (!stationId || stationId === activeId) return;
    setSaving(true);
    const { error } = await supabase.rpc('set_chef_gare_active_station', { p_station_id: stationId });
    if (error) {
      setSaving(false);
      toast.error(`Changement de gare impossible : ${error.message}`);
      return;
    }
    // Every screen reloads its figures for the new station
    window.location.reload();
  };

  return (
    <label className="flex items-center gap-2 rounded-lg border px-2.5 py-1.5" style={{ borderColor: 'var(--primary)', backgroundColor: 'var(--primary-light, #f0faf4)' }} title="Gare sur laquelle vous travaillez">
      {saving ? <Loader2 className="w-4 h-4 animate-spin" style={{ color: 'var(--primary)' }} /> : <MapPin className="w-4 h-4" style={{ color: 'var(--primary)' }} />}
      <span className="hidden sm:inline text-xs font-semibold" style={{ color: 'var(--primary)' }}>Gare</span>
      <select
        value={activeId}
        onChange={e => change(e.target.value)}
        disabled={saving}
        className="bg-transparent text-sm font-bold outline-none"
        style={{ color: 'var(--text-primary)' }}
      >
        {stations.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
      </select>
    </label>
  );
}
