import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/types/database'
import { checkImage } from '@/lib/branding/image'
import { SAVERS, SCOPE_KINDS, STYLES, type Saver, type ScopeKind, type WallpaperStyle } from '@/lib/branding/protocol'
import { logger } from '@/lib/observability/logger'

// W-1: the administration side of branding (lib/actions/admin/branding.ts). Every change goes through ONE audited database function
// that checks the acting person again (administrative role AND admin.inventory covering the scope: branding_check_admin). The image is
// validated and cleaned here (lib/branding/image.ts) before the bytes travel to the database, which checks their SHA-256 again.

type Admin = SupabaseClient<Database>
export type Actor = { id: string; orgId: string }
export type AdminResult<T = object> = ({ ok: true } & T) | { ok: false; error: string }

const rpc = (admin: Admin, fn: string, args: Record<string, unknown>) =>
  admin.rpc(fn as never, args as never) as unknown as PromiseLike<{ data: unknown; error: { code?: string; message?: string } | null }>

/** The database's own words for a refused input are plain sentences written for people (22023 / P0001 / P0002); anything else is not shown. */
function refusal(what: string, error: { code?: string; message?: string } | null): { ok: false; error: string } {
  logger.warn({ event: 'branding_admin_failed', what, code: error?.code ?? 'error' })
  if (error?.code === '42501') return { ok: false, error: 'You are not allowed to do this.' }
  if (error?.code === 'P0002') return { ok: false, error: sentence(error.message) ?? 'Not found.' }
  if (error?.code === 'P0001' || error?.code === '22023') return { ok: false, error: sentence(error.message) ?? 'This is not valid.' }
  return { ok: false, error: 'This could not be saved. Please try again.' }
}
const sentence = (m: string | undefined) => (m && m.length < 300 ? `${m.charAt(0).toUpperCase()}${m.slice(1)}${/[.!?]$/.test(m) ? '' : '.'}` : null)

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export async function uploadAsset(admin: Admin, actor: Actor, input: { name: string; family: string | null; fileName: string; bytes: Buffer }):
Promise<AdminResult<{ id: string; version: number; duplicate: boolean; removed: string[]; width: number; height: number }>> {
  const name = input.name.trim()
  if (name.length < 1 || name.length > 120) return { ok: false, error: 'Give the image a name (1 to 120 characters).' }
  if (input.family !== null && !UUID.test(input.family)) return { ok: false, error: 'Image not found.' }
  const check = await checkImage(input.bytes, input.fileName)
  if (!check.ok) return { ok: false, error: check.error }
  const { data, error } = await rpc(admin, 'branding_asset_create', {
    p_org: actor.orgId, p_actor: actor.id, p_name: name, p_family: input.family, p_format: check.format, p_width: check.width,
    p_height: check.height, p_data_b64: check.bytes.toString('base64'), p_sha256: check.sha256, p_removed: check.removed,
  })
  if (error) return refusal('asset_create', error)
  const r = data as { id: string; version: number; duplicate: boolean; archived?: boolean; name?: string }
  // Review M-3: the same picture already in the library but archived cannot be picked: say so instead of "already there".
  if (r.duplicate && r.archived) return { ok: false, error: `This exact picture is already in the library as "${r.name ?? 'an archived picture'}", but archived. Ask for it to be restored, or upload a changed file.` }
  return { ok: true, id: r.id, version: r.version, duplicate: r.duplicate, removed: check.removed, width: check.width, height: check.height }
}

export async function archiveAsset(admin: Admin, actor: Actor, assetId: string): Promise<AdminResult> {
  const { data, error } = await rpc(admin, 'branding_asset_archive', { p_org: actor.orgId, p_actor: actor.id, p_asset: assetId })
  if (error) return refusal('asset_archive', error)
  return data === true ? { ok: true } : { ok: false, error: 'This image is already archived or gone.' }
}

export type PublishInput = {
  policyId: string | null
  name: string
  scopeKind: ScopeKind
  scopeId: string | null
  mode: 'default' | 'enforced'
  wallpaperAssetId: string | null
  style: WallpaperStyle | null
  saver: Saver | null
  timeoutSec: number | null
  secure: boolean | null
  slideshow: string[]
  note: string | null
}

/** Plain-word checks before the database (which checks everything again). */
export function publishProblem(i: PublishInput): string | null {
  if (i.policyId !== null && !UUID.test(i.policyId)) return 'Policy not found.'
  if (i.policyId === null) {
    if (!(SCOPE_KINDS as readonly string[]).includes(i.scopeKind)) return 'Choose where the policy applies.'
    if (i.scopeKind !== 'organization' && (!i.scopeId || !UUID.test(i.scopeId))) return 'Choose the region, cluster, location or computer.'
    if (i.name.trim().length < 1 || i.name.trim().length > 120) return 'Give the policy a name (1 to 120 characters).'
  }
  if (i.mode !== 'default' && i.mode !== 'enforced') return 'Choose default or enforced.'
  if (!i.wallpaperAssetId && !i.saver) return 'Choose a wallpaper, a screensaver, or both.'
  if (i.wallpaperAssetId && (!UUID.test(i.wallpaperAssetId) || !i.style || !(STYLES as readonly string[]).includes(i.style))) return 'Choose the wallpaper image and its display style.'
  if (i.saver) {
    if (!(SAVERS as readonly string[]).includes(i.saver)) return 'Only the Windows screensavers in the list can be used (a custom .scr is an executable package and is not accepted in this release).'
    if (i.timeoutSec === null || !Number.isInteger(i.timeoutSec) || i.timeoutSec < 60 || i.timeoutSec > 7200) return 'The idle time is 1 to 120 minutes.'
    if (i.secure === null) return 'Say whether the sign-in screen shows when the screensaver ends.'
    if (i.saver === 'photos' && (i.slideshow.length < 1 || i.slideshow.length > 10 || i.slideshow.some((x) => !UUID.test(x)))) return 'Choose 1 to 10 images for the slideshow.'
  }
  if (i.note && i.note.length > 500) return 'The note is too long (500 characters at most).'
  return null
}

export async function publishPolicy(admin: Admin, actor: Actor, i: PublishInput): Promise<AdminResult<{ policyId: string; versionId: string; version: number }>> {
  const problem = publishProblem(i)
  if (problem) return { ok: false, error: problem }
  const { data, error } = await rpc(admin, 'branding_policy_publish', {
    p_org: actor.orgId, p_actor: actor.id, p_policy: i.policyId, p_name: i.name.trim(), p_scope_kind: i.scopeKind,
    p_scope_id: i.scopeKind === 'organization' ? actor.orgId : i.scopeId, p_mode: i.mode, p_wallpaper: i.wallpaperAssetId,
    p_style: i.wallpaperAssetId ? i.style : null, p_saver: i.saver, p_timeout_sec: i.saver ? i.timeoutSec : null,
    p_secure: i.saver ? i.secure : null, p_slideshow: i.saver === 'photos' ? i.slideshow : null, p_note: i.note?.trim() || null,
  })
  if (error) return refusal('policy_publish', error)
  const r = data as { policy_id: string; version_id: string; version: number }
  return { ok: true, policyId: r.policy_id, versionId: r.version_id, version: r.version }
}

export async function withdrawPolicy(admin: Admin, actor: Actor, policyId: string, reason: string): Promise<AdminResult> {
  const r = reason.trim()
  if (r.length < 3 || r.length > 500) return { ok: false, error: 'Say why (3 to 500 characters).' }
  const { data, error } = await rpc(admin, 'branding_policy_withdraw', { p_org: actor.orgId, p_actor: actor.id, p_policy: policyId, p_reason: r })
  if (error) return refusal('policy_withdraw', error)
  return data === true ? { ok: true } : { ok: false, error: 'This policy is already withdrawn.' }
}

export async function setDeliveryTarget(admin: Admin, actor: Actor, seconds: number): Promise<AdminResult> {
  if (!Number.isInteger(seconds) || seconds < 60 || seconds > 3600) return { ok: false, error: 'The target is 60 to 3600 seconds.' }
  const { error } = await rpc(admin, 'branding_settings_set', { p_org: actor.orgId, p_actor: actor.id, p_target_sec: seconds })
  return error ? refusal('settings', error) : { ok: true }
}

export type PreviewRow = {
  endpoint_id: string; endpoint_name: string; location_code: string | null; location_name: string | null
  current_policy_id: string | null; current_policy_name: string | null; current_scope_kind: ScopeKind | null; wins: boolean
}

export async function effectivePreview(admin: Admin, actor: Actor, scopeKind: ScopeKind, scopeId: string | null): Promise<AdminResult<{ rows: PreviewRow[] }>> {
  if (!(SCOPE_KINDS as readonly string[]).includes(scopeKind)) return { ok: false, error: 'Choose where the policy applies.' }
  if (scopeKind !== 'organization' && (!scopeId || !UUID.test(scopeId))) return { ok: false, error: 'Choose the region, cluster, location or computer.' }
  const { data, error } = await rpc(admin, 'branding_effective_preview', {
    p_org: actor.orgId, p_actor: actor.id, p_scope_kind: scopeKind, p_scope_id: scopeKind === 'organization' ? actor.orgId : scopeId,
  })
  if (error) return refusal('preview', error)
  return { ok: true, rows: (data ?? []) as PreviewRow[] }
}
