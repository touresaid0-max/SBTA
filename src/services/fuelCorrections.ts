/**
 * Pompiste — corrections autorisées par le superviseur, et photo du bon de livraison (30/12/2026).
 *
 * The pompiste asks for the correction of a dépotage or a fill-up (request_fuel_correction):
 * nothing changes; the superviseur pompiste is notified (bell) and authorises or refuses
 * (decide_fuel_correction). Authorised, the database applies it (tank stock, the bus's fuel
 * expense, the order's status), logs it (fuel_corrections) and the screens show the corrected
 * values in red; the pompiste is told of the decision.
 */
import { supabase } from './supabase';
import { compressImage } from '@/utils/imageCompression';

export const FUEL_PHOTO_BUCKET = 'fuel-bons';

export type FuelEntity = 'depotage' | 'enlevement';

export interface FieldCorrection {
  old: unknown;
  new: unknown;
  at: string;
  reason: string;
}

/** Latest correction of each field, per record; also every correction of the record, newest first. */
export interface RecordCorrections {
  fields: Record<string, FieldCorrection>;
  history: { at: string; reason: string; changes: Record<string, { old: unknown; new: unknown }> }[];
}

const CHUNK = 100;

export async function fetchCorrections(entity: FuelEntity, ids: string[]): Promise<Map<string, RecordCorrections>> {
  const out = new Map<string, RecordCorrections>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const { data, error } = await supabase
      .from('fuel_corrections')
      .select('entity_id, changes, reason, corrected_at')
      .eq('entity', entity)
      .in('entity_id', ids.slice(i, i + CHUNK))
      .order('corrected_at', { ascending: false });
    if (error) return out; // table not there yet (SQL not run): nothing shown in red
    for (const row of (data ?? []) as { entity_id: string; changes: Record<string, { old: unknown; new: unknown }>; reason: string; corrected_at: string }[]) {
      const rec = out.get(row.entity_id) ?? { fields: {}, history: [] };
      rec.history.push({ at: row.corrected_at, reason: row.reason, changes: row.changes });
      // Newest first: the first one met for a field is its latest correction; its « old » is the
      // value before that correction
      for (const [field, change] of Object.entries(row.changes ?? {})) {
        if (!rec.fields[field]) rec.fields[field] = { old: change.old, new: change.new, at: row.corrected_at, reason: row.reason };
      }
      out.set(row.entity_id, rec);
    }
  }
  return out;
}

const FIELD_LABELS: Record<string, string> = {
  quantity_liters: 'Quantité', unit_price: 'Prix du litre', enlevement_date: 'Date', bus: 'Bus', driver: 'Chauffeur',
  observation: 'Observation', supplier: 'Fournisseur', product: 'Produit', purchase_order: 'Bon de commande',
  delivery_note_number: 'N° du bon de livraison', announced_quantity: 'Quantité annoncée', citerne_variance: 'Écart citerne',
  stock_before: 'Stock de départ', measured_level_after: 'Niveau mesuré', photo: 'Photo du bon',
};

export function fieldLabel(field: string): string {
  return FIELD_LABELS[field] ?? field;
}

export function showValue(v: unknown): string {
  if (v === null || v === undefined || v === '') return '—';
  if (typeof v === 'number') return v.toLocaleString('fr-FR');
  if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v)) return Number(v).toLocaleString('fr-FR');
  return String(v);
}

/** Tooltip of a corrected value: what it was, when and why. */
export function correctionTitle(c: FieldCorrection | undefined): string | undefined {
  if (!c) return undefined;
  const when = new Date(c.at).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' });
  return `Corrigé le ${when} — avant : ${showValue(c.old)} — motif : ${c.reason}`;
}

/** One line per correction, for the « Corrigé » badge. */
export function historyTitle(rec: RecordCorrections | undefined): string | undefined {
  if (!rec || rec.history.length === 0) return undefined;
  return rec.history.map(h => {
    const when = new Date(h.at).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' });
    const what = Object.entries(h.changes).map(([f, c]) => `${fieldLabel(f)} : ${showValue(c.old)} → ${showValue(c.new)}`).join(' ; ');
    return `${when} — ${what} (motif : ${h.reason})`;
  }).join('\n');
}

export const CORRECTED_STYLE = { color: '#DC2626', fontWeight: 700, backgroundColor: '#FEE2E2' } as const;

/** Sends the photo of the delivery note (reduced); returns its place in the storage. */
export async function storeDepotagePhoto(depotageId: string, file: Blob): Promise<string> {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) throw new Error('Session expirée : reconnectez-vous');
  const blob = await compressImage(file);
  const path = `${user.id}/${depotageId}-${Date.now()}.jpg`;
  const { error } = await supabase.storage.from(FUEL_PHOTO_BUCKET).upload(path, blob, { contentType: 'image/jpeg', upsert: false });
  if (error) throw error;
  return path;
}

/** First photo of a dépotage: attached at once (replacing it is a correction to authorise). */
export async function uploadDepotagePhoto(depotageId: string, file: Blob): Promise<void> {
  const path = await storeDepotagePhoto(depotageId, file);
  const { error } = await supabase.rpc('attach_depotage_photo', { p_depotage_id: depotageId, p_path: path });
  if (error) throw error;
}

// ── Requests waiting for the superviseur pompiste ──

export interface CorrectionRequest {
  id: string;
  entity: FuelEntity;
  entity_id: string;
  preview: Record<string, { old: unknown; new: unknown }>;
  reason: string;
  requested_by: string | null;
  requested_at: string;
  status: 'en_attente' | 'autorisee' | 'refusee' | 'annulee';
  decided_at: string | null;
  decision_note: string | null;
  requester_name?: string;
}

const REQUEST_COLUMNS = 'id, entity, entity_id, preview, reason, requested_by, requested_at, status, decided_at, decision_note';

/** Latest request of each line (to show « en attente » or « refusée »). */
export async function fetchLatestRequests(entity: FuelEntity, ids: string[]): Promise<Map<string, CorrectionRequest>> {
  const out = new Map<string, CorrectionRequest>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const { data, error } = await supabase.from('fuel_correction_requests').select(REQUEST_COLUMNS)
      .eq('entity', entity).in('entity_id', ids.slice(i, i + CHUNK)).order('requested_at', { ascending: false });
    if (error) return out;
    for (const r of (data ?? []) as CorrectionRequest[]) if (!out.has(r.entity_id)) out.set(r.entity_id, r);
  }
  return out;
}

/** Every request waiting for a decision, oldest first, with the name of who asked. */
export async function fetchPendingRequests(entity: FuelEntity): Promise<CorrectionRequest[]> {
  const { data, error } = await supabase.from('fuel_correction_requests').select(REQUEST_COLUMNS)
    .eq('entity', entity).eq('status', 'en_attente').order('requested_at', { ascending: true });
  if (error || !data) return [];
  const rows = data as CorrectionRequest[];
  const ids = [...new Set(rows.map(r => r.requested_by).filter(Boolean))] as string[];
  if (ids.length > 0) {
    const { data: users } = await supabase.from('users').select('id, full_name').in('id', ids);
    const names = new Map(((users ?? []) as { id: string; full_name: string | null }[]).map(u => [u.id, u.full_name ?? '']));
    rows.forEach(r => { r.requester_name = r.requested_by ? names.get(r.requested_by) : undefined; });
  }
  return rows;
}

export async function requestCorrection(entity: FuelEntity, id: string, changes: Record<string, unknown>, reason: string): Promise<void> {
  const { error } = await supabase.rpc('request_fuel_correction', { p_entity: entity, p_id: id, p_changes: changes, p_reason: reason });
  if (error) throw error;
}

export async function decideCorrection(requestId: string, approve: boolean, note?: string): Promise<void> {
  const { error } = await supabase.rpc('decide_fuel_correction', { p_request: requestId, p_approve: approve, p_note: note ?? null });
  if (error) throw error;
}

export async function cancelCorrection(requestId: string): Promise<void> {
  const { error } = await supabase.rpc('cancel_fuel_correction', { p_request: requestId });
  if (error) throw error;
}

/** One line per asked change, for the tooltips. */
export function previewTitle(r: CorrectionRequest): string {
  return Object.entries(r.preview ?? {}).map(([f, c]) => `${fieldLabel(f)} : ${showValue(c.old)} → ${showValue(c.new)}`).join('\n') + `\nMotif : ${r.reason}`;
}

/** Opens the photo of the delivery note (link valid one hour). */
export async function openDepotagePhoto(path: string): Promise<void> {
  const win = window.open('', '_blank');
  const { data, error } = await supabase.storage.from(FUEL_PHOTO_BUCKET).createSignedUrl(path, 3600);
  if (error || !data?.signedUrl) { win?.close(); throw error ?? new Error('Photo introuvable'); }
  if (win) win.location.href = data.signedUrl; else window.location.href = data.signedUrl;
}
