'use server'

import { revalidatePath } from 'next/cache'
import {
  archiveAsset, effectivePreview, publishPolicy, setDeliveryTarget, uploadAsset, withdrawPolicy, type PreviewRow, type PublishInput,
} from '@/lib/branding/admin'
import { MAX_IMAGE_BYTES } from '@/lib/branding/image'
import type { Saver, ScopeKind, WallpaperStyle } from '@/lib/branding/protocol'
import { requireFreshAdministration } from '@/lib/auth/fresh'
import { requireAdministration } from '@/lib/auth/profile'
import { refusalFor } from '@/lib/rate-limit-shared'
import { createAdminClient } from '@/lib/supabase/admin'

// W-1: the branding page's changes. Each needs an administrative role AND admin.inventory (for the whole organisation today; the
// database checks the policy's scope too, branding_check_admin) AND a fresh sign-in (lib/auth/fresh.ts;
// tests/unit/fresh-auth-guard.test.ts lists them as must-be-guarded), counts against the administration limits, and is checked and
// audited again by its database function (actor, scope, version, asset hash). The preview only reads.

export type FormState = { error?: string; done?: string }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const str = (f: FormData, k: string) => String(f.get(k) ?? '').trim()

export async function uploadBrandingAssetAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const g = await requireFreshAdministration('admin.inventory')
  if (!g.ok) return { error: g.error }
  const slow = await refusalFor('admin_action', g.profile.id)
  if (slow) return { error: slow }
  const file = formData.get('file')
  if (!(file instanceof File) || file.size === 0) return { error: 'Choose a picture file (PNG, JPEG or BMP).' }
  if (file.size > MAX_IMAGE_BYTES) return { error: `The file is ${(file.size / 1048576).toFixed(1)} MB: at most 10 MB.` }
  const family = str(formData, 'family_id')
  const res = await uploadAsset(createAdminClient(), { id: g.profile.id, orgId: g.profile.org_id }, {
    name: str(formData, 'name') || file.name.replace(/\.[^.]+$/, ''), family: family || null, fileName: file.name,
    bytes: Buffer.from(await file.arrayBuffer()),
  })
  revalidatePath('/admin/branding')
  if (!res.ok) return { error: res.error }
  if (res.duplicate) return { done: 'This exact picture is already in the library: nothing new was stored.' }
  const removed = res.removed.length ? ` Removed: ${res.removed.join(', ')}.` : ''
  return { done: `Uploaded as version ${res.version} (${res.width} x ${res.height}).${removed}` }
}

export async function archiveBrandingAssetAction(assetId: string): Promise<{ ok?: boolean; error?: string }> {
  const g = await requireFreshAdministration('admin.inventory')
  if (!g.ok) return { error: g.error }
  const slow = await refusalFor('admin_action', g.profile.id)
  if (slow) return { error: slow }
  if (!UUID.test(String(assetId))) return { error: 'Image not found.' }
  const res = await archiveAsset(createAdminClient(), { id: g.profile.id, orgId: g.profile.org_id }, String(assetId))
  revalidatePath('/admin/branding')
  return res.ok ? { ok: true } : { error: res.error }
}

export async function publishBrandingPolicyAction(_prev: FormState & { policyId?: string }, formData: FormData): Promise<FormState & { policyId?: string }> {
  const g = await requireFreshAdministration('admin.inventory')
  if (!g.ok) return { error: g.error }
  const slow = await refusalFor('admin_action', g.profile.id)
  if (slow) return { error: slow }
  const saver = str(formData, 'saver') as Saver | ''
  const wallpaper = str(formData, 'wallpaper_asset_id')
  const timeoutMin = Number(str(formData, 'timeout_min'))
  const input: PublishInput = {
    policyId: str(formData, 'policy_id') || null,
    name: str(formData, 'name'),
    scopeKind: (str(formData, 'scope_kind') || 'organization') as ScopeKind,
    scopeId: str(formData, 'scope_id') || null,
    mode: str(formData, 'mode') === 'enforced' ? 'enforced' : 'default',
    wallpaperAssetId: wallpaper || null,
    style: wallpaper ? (str(formData, 'style') as WallpaperStyle) : null,
    saver: saver || null,
    timeoutSec: saver && Number.isFinite(timeoutMin) ? Math.round(timeoutMin * 60) : null,
    secure: saver ? formData.get('secure') === 'on' : null,
    slideshow: saver === 'photos' ? formData.getAll('slideshow').map(String).filter(Boolean) : [],
    note: str(formData, 'note') || null,
  }
  const res = await publishPolicy(createAdminClient(), { id: g.profile.id, orgId: g.profile.org_id }, input)
  revalidatePath('/admin/branding')
  if (!res.ok) return { error: res.error }
  revalidatePath(`/admin/branding/policies/${res.policyId}`)
  return { done: `Published version ${res.version}. Computers pick it up at their next check-in.`, policyId: res.policyId }
}

export async function withdrawBrandingPolicyAction(policyId: string, reason: string): Promise<{ ok?: boolean; error?: string }> {
  const g = await requireFreshAdministration('admin.inventory')
  if (!g.ok) return { error: g.error }
  const slow = await refusalFor('admin_action', g.profile.id)
  if (slow) return { error: slow }
  if (!UUID.test(String(policyId))) return { error: 'Policy not found.' }
  const res = await withdrawPolicy(createAdminClient(), { id: g.profile.id, orgId: g.profile.org_id }, String(policyId), String(reason ?? ''))
  revalidatePath('/admin/branding')
  revalidatePath(`/admin/branding/policies/${policyId}`)
  return res.ok ? { ok: true } : { error: res.error }
}

export async function setBrandingTargetAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const g = await requireFreshAdministration('admin.inventory')
  if (!g.ok) return { error: g.error }
  const slow = await refusalFor('admin_action', g.profile.id)
  if (slow) return { error: slow }
  const res = await setDeliveryTarget(createAdminClient(), { id: g.profile.id, orgId: g.profile.org_id }, Number(str(formData, 'target_sec')))
  revalidatePath('/admin/branding')
  return res.ok ? { done: 'Saved.' } : { error: res.error }
}

/** Reads only: which computers a policy at this scope would reach, and which policy wins on each now. */
export async function previewBrandingScopeAction(scopeKind: string, scopeId: string | null): Promise<{ rows?: PreviewRow[]; error?: string }> {
  const profile = await requireAdministration('admin.inventory')
  const slow = await refusalFor('hierarchy_preview', profile.id)
  if (slow) return { error: slow }
  const res = await effectivePreview(createAdminClient(), { id: profile.id, orgId: profile.org_id }, scopeKind as ScopeKind, scopeId)
  return res.ok ? { rows: res.rows } : { error: res.error }
}
