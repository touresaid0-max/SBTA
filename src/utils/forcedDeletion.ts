/**
 * What a forced deletion of a station or an itinerary would erase (14/12/2026), read in the
 * server's refusal « A_CONFIRMER:{…} » (admin_delete_station / admin_delete_route). Null when the
 * refusal is something else.
 */
export interface ForcedDeletionInfo {
  departs: { departs: number; tickets: number; montant: number; courriers: number };
  historique: Record<string, number>;
}

const HISTORY_LABELS: Record<string, string> = {
  reservations: 'ticket(s)', baggage_tickets: 'bagage(s)', parcels: 'courrier(s)', counter_charges: 'dépense(s)',
  ramassage_collections: 'ramassage(s)', ramassage_notifications: 'fiche(s) de ramassage', sms_logs: 'SMS',
  station_daily_reports: 'rapport(s) journalier(s)', parcel_tracking_events: 'suivi(s) de courrier',
  parcel_service_expenses: 'dépense(s) courrier', parcel_early_withdrawals: 'retrait(s) anticipé(s)',
  counter_shifts: 'service(s) de guichet', schedule_breakdowns: 'panne(s)', mobile_bookings: 'réservation(s) mobile',
  kiosk_tickets: 'ticket(s) borne', convoys: 'convoi(s)', driver_daily_logs: 'feuille(s) de route',
};

export function readForcedDeletion(message: string | undefined): ForcedDeletionInfo | null {
  const m = /A_CONFIRMER:(\{.*\})/s.exec(message ?? '');
  if (!m) return null;
  try {
    return JSON.parse(m[1]) as ForcedDeletionInfo;
  } catch {
    return null;
  }
}

/** « 2 départ(s) avec ventes : 41 ticket(s) pour 269 000 F » and « Historique : 1 courrier(s)… » */
export function forcedDeletionText(info: ForcedDeletionInfo): string {
  const lines: string[] = [];
  const d = info.departs;
  if (d && d.departs > 0) {
    lines.push(`• ${d.departs} départ(s) avec ventes : ${d.tickets} ticket(s) pour ${Number(d.montant).toLocaleString('fr-FR')} F${d.courriers ? `, ${d.courriers} courrier(s)` : ''}`);
  }
  const hist = Object.entries(info.historique ?? {}).filter(([, n]) => n > 0);
  if (hist.length > 0) {
    lines.push(`• Historique : ${hist.map(([k, n]) => `${n} ${HISTORY_LABELS[k] ?? k}`).join(', ')}`);
  }
  return lines.join('\n');
}
