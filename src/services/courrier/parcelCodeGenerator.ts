import { db } from './db'
import { supabase } from '@/services/supabase'
import { trustedNow, trustedNowIso } from '@/services/offline/deviceClock'

export const APP_TRACKING_URL = 'https://sbta-gestion.cloud'

function pad(num: number, len: number): string {
  return num.toString().padStart(len, '0')
}

export function formatReference(date: Date, code: string): string {
  const mm = pad(date.getMonth() + 1, 2)
  const dd = pad(date.getDate(), 2)
  const hh = pad(date.getHours(), 2)
  const mi = pad(date.getMinutes(), 2)
  // The whole code, as on the server: the reference is unique, and with numbers that follow on
  // the last 4 characters repeat between agencies (530001, 230001, 630001 → 0001)
  return `${mm}/${dd}-${hh}${mi}-${code}`
}

// ── Parcel codes per post (11/12/2026) ──
// The real code is printed even without network (ticket of the client and ticket stuck on the
// parcel), with no code « H » and no number kept in advance. Each post (browser of a PC) that
// registers parcels gets once, online, a post number in its station (1 to 9: migrations
// 20261211120000 and 20261211140000), then makes its codes itself, online or not:
//   agency code (2 digits) + post number (1 digit) + number that follows (4 digits at least)
//   e.g. ADJAME-AGBOVILLE (15), post 1: 1510001, 1510002…; post 2: 1520001… (7 digits;
//   8 digits from 2026-12-11 to its change the same day: 15010001)
// Two posts never have the same post number in a station: their codes cannot meet. The parcel
// goes to the server with its code (kept by the server's trigger) as soon as the network is back.
// Earlier codes keep their form (6 digits given by the server, or « H » for offline ones).

interface ParcelPostRecord {
  post_id: string
  agency_code: string
  post_number: number
  /** Last number used by this post */
  last_seq: number
}

// The post of the PC (« auto ») per station, and since 11/12/2026 the post of each agent who has a
// courier code set in Admin › Gares (station_agents.parcel_post_number): his codes follow him,
// whatever the PC. A code is made with the agent's post when he has one, else with the PC's.
const postKey = (stationId: string, userId?: string | null) =>
  userId ? `parcel_post_${stationId}_${userId}` : `parcel_post_${stationId}`
let registering: Promise<ParcelPostRecord | null> | null = null

/** Code of the post: agency code + post number (1 digit) + number (4 digits at least). */
export function formatPostParcelCode(agencyCode: string, postNumber: number, seq: number): string {
  return `${agencyCode}${postNumber}${pad(seq, 4)}`
}

async function readKey(key: string): Promise<ParcelPostRecord | null> {
  const rec = await db.referentiels.get(key)
  const d = rec?.data as ParcelPostRecord | undefined
  return d && d.post_id && d.agency_code && d.post_number ? d : null
}

/** The post used for this agent: his own when he has a courier code, else the PC's */
async function readPost(stationId: string, userId?: string | null): Promise<ParcelPostRecord | null> {
  return (userId ? await readKey(postKey(stationId, userId)) : null) ?? await readKey(postKey(stationId))
}

async function writePost(stationId: string, rec: ParcelPostRecord, userId?: string | null): Promise<void> {
  await db.referentiels.put({ key: postKey(stationId, userId), type: 'parcel_codes', data: rec, updated_at: trustedNowIso() })
}

/**
 * Post number of this browser for the station, asked to the server (online): the same one when
 * it is already known, a free one otherwise. Kept on the device. Without the server, the one kept.
 */
export function registerParcelPost(stationId: string, userId?: string | null): Promise<ParcelPostRecord | null> {
  if (registering) return registering
  registering = (async () => {
    try {
      const known = await readPost(stationId, userId)
      const { data, error } = await supabase.rpc('register_parcel_post', { p_station_id: stationId, p_post_id: known?.post_id ?? null })
      if (error) throw error
      const row = (Array.isArray(data) ? data[0] : data) as
        { post_id: string; agency_code: string; post_number: number; last_sequence: number | null; is_agent?: boolean } | null
      if (!row?.post_id) return known
      // The agent's own post (courier code set in Admin › Gares), else the PC's (« auto »)
      const owner = row.is_agent && userId ? userId : null
      return await db.transaction('rw', db.referentiels, async () => {
        const cur = await readKey(postKey(stationId, owner))
        const samePost = cur?.post_id === row.post_id
        const rec: ParcelPostRecord = {
          post_id: row.post_id,
          agency_code: row.agency_code,
          post_number: row.post_number,
          // The higher of the device's count and the parcels of this post already on the server
          last_seq: Math.max(samePost ? cur!.last_seq : 0, row.last_sequence ?? 0),
        }
        await writePost(stationId, rec, owner)
        // No courier code (any more) for this agent: the PC's post only
        if (!owner && userId) await db.referentiels.delete(postKey(stationId, userId))
        return rec
      })
    } catch {
      return await readPost(stationId, userId)
    } finally {
      registering = null
    }
  })()
  return registering
}

/** Post number asked once only (guichet's sync): nothing when the device already has one. */
export async function ensureParcelPost(stationId: string, userId?: string | null): Promise<void> {
  if (!(await readPost(stationId, userId))) await registerParcelPost(stationId, userId)
}

/** Next code of this agent's post (or the PC's), not used yet; null when there is no post for this agency code. */
export async function peekPostParcelCode(stationId: string, agencyCode: string, userId?: string | null): Promise<string | null> {
  const rec = await readPost(stationId, userId)
  if (!rec || rec.agency_code !== agencyCode) return null
  return formatPostParcelCode(rec.agency_code, rec.post_number, rec.last_seq + 1)
}

/** The code was printed on a parcel (or is taken): the numbers of its post go past it. */
export async function usedPostParcelCode(stationId: string, code: string, userId?: string | null): Promise<void> {
  await db.transaction('rw', db.referentiels, async () => {
    for (const owner of userId ? [userId, null] : [null]) {
      const rec = await readKey(postKey(stationId, owner))
      if (!rec) continue
      const prefix = `${rec.agency_code}${rec.post_number}`
      if (!code.startsWith(prefix)) continue
      const seq = Number(code.slice(prefix.length))
      if (Number.isInteger(seq) && seq > rec.last_seq) await writePost(stationId, { ...rec, last_seq: seq }, owner)
      return
    }
  })
}

/** Codes reserved in advance by earlier versions, still kept on this device: removed. */
export async function removeReservedParcelCodes(): Promise<void> {
  await db.referentiels.where('key').startsWith('parcel_codes_').delete()
  await db.referentiels.where('key').startsWith('parcel_reserve_').delete()
}

/** Reference, link and number of the day of a parcel saved on this post without network. */
export async function parcelCodesFor(stationId: string, code: string): Promise<{
  parcel_code: string
  reference: string
  daily_sequence: number
  tracking_url: string
}> {
  return {
    parcel_code: code,
    reference: formatReference(trustedNow(), code),
    daily_sequence: await getNextDailySequence(stationId),
    tracking_url: `${APP_TRACKING_URL}/track/${code}`,
  }
}

/**
 * Departure station of a parcel code, from the stations kept on the device: the station whose
 * agency code starts the code (the longest one when several match). null when none matches.
 */
export async function stationNameOfCode(code: string): Promise<string | null> {
  const record = await db.referentiels.get('stations_all')
  const stations = (record?.data as { name: string; agency_code?: string | null }[] | undefined) ?? []
  let best: { name: string; len: number } | null = null
  for (const s of stations) {
    const ac = (s.agency_code ?? '').trim()
    if (ac && code.startsWith(ac) && code.length > ac.length && (!best || ac.length > best.len)) best = { name: s.name, len: ac.length }
  }
  return best?.name ?? null
}

/** Agency code of a station, from the stations kept on the device ('' when it has none). */
export async function stationAgencyCode(stationId: string): Promise<string> {
  const record = await db.referentiels.get('stations_all')
  const station = (record?.data as { id: string; agency_code?: string | null }[] | undefined)?.find(s => s.id === stationId)
  return (station?.agency_code ?? '').trim()
}

/**
 * Get the next daily sequence number for a station, counting both
 * local parcels and matching the online trigger's logic (max + 1).
 */
async function getNextDailySequence(stationId: string): Promise<number> {
  const today = trustedNowIso().split('T')[0]
  const localParcels = await db.parcels
    .where('origin_station_id')
    .equals(stationId)
    .toArray()

  let maxSeq = 0
  for (const p of localParcels) {
    if (p.registered_at && p.registered_at.startsWith(today)) {
      if (p.daily_sequence > maxSeq) maxSeq = p.daily_sequence
    }
  }
  return maxSeq + 1
}
