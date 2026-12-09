/**
 * Recette d'un courrier = montant payé par le client moins les frais de suivi SMS.
 * Les frais SMS (100 F par courrier) sont comptés à part, jamais dans les recettes.
 */
export function parcelRevenue(p: { total_amount?: number | null; sms_tracking_fee?: number | null }): number {
  return Math.max(0, Number(p.total_amount ?? 0) - Number(p.sms_tracking_fee ?? 0))
}
