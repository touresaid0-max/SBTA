import { supabase } from './supabase'
import { buildReceiptData, printParcelTicket } from '@/utils/printParcelTicket'
import { fetchParcelAgentInfo } from './parcel.service'
import type { Parcel } from '@/types/parcel.types'

/**
 * Reprint of a courier receipt (21/12/2026). The courier supervisor (or the admin) authorizes the
 * reprint of one parcel, with a reason; any agent of the parcel's departure station then reprints
 * it once, marked DUPLICATA, and the authorization is used.
 */
export interface ParcelReprintAuthorization {
  id: string
  parcel_id: string
  parcel_code: string
  origin_station_id: string
  reason: string
  authorized_by_name: string | null
  authorized_at: string
}

interface RpcResult { success: boolean; error?: string; already_pending?: boolean }

const COLUMNS = 'id, parcel_id, parcel_code, origin_station_id, reason, authorized_by_name, authorized_at'

/** Pending authorizations, by parcel (empty without network, or before the migration). */
export async function fetchPendingParcelReprints(filter: { stationId?: string; parcelIds?: string[] } = {}): Promise<Map<string, ParcelReprintAuthorization>> {
  const out = new Map<string, ParcelReprintAuthorization>()
  try {
    let query = supabase.from('parcel_reprint_authorizations').select(COLUMNS).eq('status', 'pending')
    if (filter.stationId) query = query.eq('origin_station_id', filter.stationId)
    if (filter.parcelIds) {
      if (filter.parcelIds.length === 0) return out
      query = query.in('parcel_id', filter.parcelIds.slice(0, 500))
    }
    const { data, error } = await query
    if (error || !data) return out
    for (const row of data as ParcelReprintAuthorization[]) out.set(row.parcel_id, row)
  } catch { /* no authorization shown */ }
  return out
}

export async function authorizeParcelReprint(parcelId: string, reason: string): Promise<RpcResult> {
  const { data, error } = await supabase.rpc('authorize_parcel_reprint', { p_parcel_id: parcelId, p_reason: reason })
  if (error) return { success: false, error: error.message }
  return data as RpcResult
}

export async function revokeParcelReprint(authorizationId: string): Promise<RpcResult> {
  const { data, error } = await supabase.rpc('revoke_parcel_reprint', { p_authorization_id: authorizationId })
  if (error) return { success: false, error: error.message }
  return data as RpcResult
}

/**
 * Reprints the receipt marked DUPLICATA, then uses the authorization. Returns an error message,
 * or null when done.
 */
export async function reprintAuthorizedParcel(
  parcel: Parcel,
  auth: ParcelReprintAuthorization,
  copy: 'client' | 'agency' | 'both',
  stationName: string,
  stationPhone: string,
): Promise<string | null> {
  const agentInfo = await fetchParcelAgentInfo(parcel.origin_station_id, parcel.destination_station_id).catch(() => null)
  const { data: stationData } = await supabase
    .from('stations')
    .select('courier_qr_enabled')
    .eq('id', parcel.origin_station_id)
    .maybeSingle()
  const data = buildReceiptData(parcel, stationName || parcel.origin_station_name, stationPhone, null, parcel.driver_name, agentInfo, stationData?.courier_qr_enabled ?? true)
  await printParcelTicket({ ...data, duplicate: true }, copy)
  const { data: res, error } = await supabase.rpc('consume_parcel_reprint', { p_authorization_id: auth.id })
  if (error) return error.message
  const result = res as RpcResult
  return result?.success ? null : (result?.error ?? 'Autorisation non utilisée')
}
