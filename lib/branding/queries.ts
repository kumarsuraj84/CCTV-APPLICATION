import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/types/database'
import { agentTooOldForBranding, type BrandingState, type DeliveryRow, type Saver, type ScopeKind, type WallpaperStyle } from '@/lib/branding/protocol'
import { fetchAll } from '@/lib/supabase/fetch-all'

// W-1: what the branding screens read, ALWAYS through the person's own sign-in: the metadata (policies, versions, images) through
// row-level security (IT view or admin.inventory), the per-computer and per-account states through the database functions
// branding_status_endpoints / branding_status_sessions, which keep only the endpoints of the person's IT view (it_view_asset_ids).
// Camera-only people get nothing. tests/integration/branding-db.test.ts runs these exact reads as people.

type Client = SupabaseClient<Database>
const rpc = (c: Client, fn: string, args: Record<string, unknown>) =>
  c.rpc(fn as never, args as never) as unknown as PromiseLike<{ data: unknown; error: { code?: string; message?: string } | null }>

export type AssetRow = {
  id: string; family_id: string; version: number; name: string; format: 'png' | 'jpg' | 'bmp'; width: number; height: number; size_bytes: number
  sha256: string; metadata_removed: string[]; created_at: string; archived_at: string | null
}
export type VersionRow = {
  id: string; policy_id: string; version: number; mode: 'default' | 'enforced'; wallpaper_asset_id: string | null; wallpaper_sha256: string | null
  wallpaper_style: WallpaperStyle | null; screensaver_saver: Saver | null; screensaver_timeout_sec: number | null; screensaver_secure: boolean | null
  slideshow: { asset_id: string; sha256: string }[] | null; note: string | null; published_at: string; published_by: string
}
export type PolicyRow = {
  id: string; name: string; scope_kind: ScopeKind; scope_id: string; status: 'active' | 'withdrawn'; current_version_id: string | null
  created_at: string; withdrawn_at: string | null; withdraw_reason: string | null
}
export type EndpointStatus = {
  endpoint_id: string; endpoint_name: string; location_code: string | null; location_name: string | null; last_checkin_at: string | null
  next_checkin_sec: number; policy_id: string; policy_name: string; scope_kind: ScopeKind; version_id: string; version: number; mode: 'default' | 'enforced'
  state: BrandingState; reason: string | null; state_at: string | null; received_at: string | null; staged_at: string | null; verified_at: string | null
}
export type SessionStatus = {
  endpoint_id: string; endpoint_name: string; location_code: string | null; policy_id: string; version_id: string; user_sid: string
  session_id: number | null; session_kind: 'console' | 'rdp' | 'unknown'; state: BrandingState; reason: string | null; drift: boolean; attempts: number
  observed_at: string; state_at: string; verified_at: string | null
}

export async function listAssets(rls: Client): Promise<AssetRow[]> {
  return (await fetchAll((from, to) => rls.from('branding_assets')
    .select('id, family_id, version, name, format, width, height, size_bytes, sha256, metadata_removed, created_at, archived_at')
    .order('created_at', { ascending: false }).order('id').range(from, to))) as unknown as AssetRow[]
}

export async function listPolicies(rls: Client): Promise<PolicyRow[]> {
  return (await fetchAll((from, to) => rls.from('branding_policies')
    .select('id, name, scope_kind, scope_id, status, current_version_id, created_at, withdrawn_at, withdraw_reason')
    .order('status').order('created_at', { ascending: false }).order('id').range(from, to))) as unknown as PolicyRow[]
}

const VERSION = 'id, policy_id, version, mode, wallpaper_asset_id, wallpaper_sha256, wallpaper_style, screensaver_saver, screensaver_timeout_sec, screensaver_secure, slideshow, note, published_at, published_by'

export async function versionsOf(rls: Client, ids: string[]): Promise<VersionRow[]> {
  if (ids.length === 0) return []
  const out: VersionRow[] = []
  for (let i = 0; i < ids.length; i += 200) {
    const { data } = await rls.from('branding_policy_versions').select(VERSION).in('id', ids.slice(i, i + 200))
    out.push(...((data ?? []) as unknown as VersionRow[]))
  }
  return out
}

export async function policyDetail(rls: Client, id: string): Promise<{ policy: PolicyRow; versions: VersionRow[] } | null> {
  const { data, error } = await rls.from('branding_policies').select('id, name, scope_kind, scope_id, status, current_version_id, created_at, withdrawn_at, withdraw_reason').eq('id', id).maybeSingle()
  if (error || !data) return null
  const { data: versions } = await rls.from('branding_policy_versions').select(VERSION).eq('policy_id', id).order('version', { ascending: false }).limit(100)
  return { policy: data as unknown as PolicyRow, versions: (versions ?? []) as unknown as VersionRow[] }
}

/** Null when it could not be read (the screen says so). */
export async function statusEndpoints(rls: Client, o: { policy?: string; endpoint?: string } = {}): Promise<EndpointStatus[] | null> {
  const { data, error } = await rpc(rls, 'branding_status_endpoints', { p_policy: o.policy ?? null, p_endpoint: o.endpoint ?? null })
  if (error) return null
  const rows = (data ?? []) as EndpointStatus[]
  // Fix round 2 (re-review M-R3): a computer whose agent is older than W-1 can never fetch the version: say so instead of "waiting".
  const waiting = rows.filter((r) => r.state === 'waiting_for_device').map((r) => r.endpoint_id)
  const versions = new Map<string, string | null>()
  for (let i = 0; i < waiting.length; i += 200) {
    const { data: e } = await rls.from('endpoints').select('asset_id, agent_version').in('asset_id', waiting.slice(i, i + 200))
    for (const x of (e ?? []) as { asset_id: string; agent_version: string | null }[]) versions.set(x.asset_id, x.agent_version)
  }
  return rows.map((r) => (r.state === 'waiting_for_device' && agentTooOldForBranding(versions.get(r.endpoint_id))
    ? { ...r, reason: `The agent on this computer (version ${versions.get(r.endpoint_id)}) is too old for wallpaper and screensaver: reinstall it with the current agent.` }
    : r))
}

export async function statusSessions(rls: Client, o: { policy?: string; endpoint?: string } = {}): Promise<SessionStatus[] | null> {
  const { data, error } = await rpc(rls, 'branding_status_sessions', { p_policy: o.policy ?? null, p_endpoint: o.endpoint ?? null })
  return error ? null : ((data ?? []) as SessionStatus[])
}

export async function deliveriesOf(rls: Client, versionIds: string[]): Promise<(DeliveryRow & { version_id: string; endpoint_id: string })[]> {
  if (versionIds.length === 0) return []
  return (await fetchAll((from, to) => rls.from('branding_deliveries').select('endpoint_id, version_id, effective_at, online_at_publish, received_at, staged_at, verified_at')
    .in('version_id', versionIds.slice(0, 200)).order('received_at', { ascending: false }).order('endpoint_id').range(from, to))) as unknown as (DeliveryRow & { version_id: string; endpoint_id: string })[]
}

export async function deliveryTarget(rls: Client): Promise<number> {
  const { data } = await rls.from('branding_settings').select('delivery_target_sec').maybeSingle()
  return (data as { delivery_target_sec?: number } | null)?.delivery_target_sec ?? 60
}

/** Counts per state (every state present, zero included). */
export function countStates<T extends { state: BrandingState }>(rows: T[]): Record<BrandingState, number> {
  const out = { waiting_for_device: 0, downloading: 0, staged: 0, applied_awaiting_verification: 0, configuration_verified: 0, waiting_for_login: 0, policy_conflict: 0, failed: 0 }
  for (const r of rows) out[r.state] = (out[r.state] ?? 0) + 1
  return out
}
