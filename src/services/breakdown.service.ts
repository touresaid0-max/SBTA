import { supabase } from './supabase';

/**
 * Declares a breakdown on a departure, from Admin › Planification and the DAF's Gestion des pannes
 * (11/12/2026): the same record as the chef de gare's « Signaler une panne » (revenue and expenses of
 * the departure at this moment, net balance, breakdown log, departure at « panne »), made on the
 * server in one step (declare_schedule_breakdown). The gestionnaire then chooses the replacement
 * bus and the split (Gestion des pannes).
 */
export async function declareBreakdown(p: { scheduleId: string; reason: string; observation?: string }): Promise<void> {
  const { error } = await supabase.rpc('declare_schedule_breakdown', {
    p_schedule_id: p.scheduleId,
    p_reason: p.reason.trim(),
    p_observation: p.observation?.trim() || null,
  });
  if (error) {
    if (/declare_schedule_breakdown|schema cache|could not find the function/i.test(error.message ?? '')) {
      throw new Error('La déclaration de panne n\'est pas encore installée sur le serveur (SQL à exécuter).');
    }
    throw new Error(error.message || 'Erreur lors du signalement');
  }
}

export interface BreakdownCandidate {
  id: string;
  departure_datetime: string;
  route_name: string | null;
  station_name: string | null;
  bus_registration: string | null;
  driver_name: string | null;
  seats_reserved: number;
  capacity: number;
  fill_rate: number;
  status: string;
  departure_number: number | null;
}

/** The departures of a day that can be declared broken down (DAF window: it has no Planification page). */
export async function fetchBreakdownCandidates(date: string): Promise<BreakdownCandidate[]> {
  const { data, error } = await supabase.rpc('breakdown_candidate_schedules', { p_date: date });
  if (error) throw new Error(error.message);
  return (data ?? []) as BreakdownCandidate[];
}
