'use server'

import { revalidatePath } from 'next/cache'
import { createEnrolmentToken, requestRotation, revokeEndpoint, revokeEnrolmentToken } from '@/lib/agent/admin'
import { requireFreshAdministration } from '@/lib/auth/fresh'
import { refusalFor } from '@/lib/rate-limit-shared'
import { createAdminClient } from '@/lib/supabase/admin'

// E-1: the Endpoints page's changes. Each needs an administrative role AND admin.inventory for the whole organisation AND a fresh
// sign-in (the one guard, lib/auth/fresh.ts; tests/unit/fresh-auth-guard.test.ts lists them as must-be-guarded), counts against the
// administration limits, and is checked and audited again by its database function.

export type TokenFormState = { error?: string; token?: string; command?: string; expiresAt?: string }
export type EndpointActionResult = { ok?: boolean; error?: string }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export async function createEnrolmentTokenAction(_prev: TokenFormState, formData: FormData): Promise<TokenFormState> {
  const g = await requireFreshAdministration('admin.inventory')
  if (!g.ok) return { error: g.error }
  const slow = await refusalFor('admin_action', g.profile.id)
  if (slow) return { error: slow }
  const location = String(formData.get('location_id') ?? '')
  if (location && !UUID.test(location)) return { error: 'Choose a location.' }
  const res = await createEnrolmentToken(createAdminClient(), { id: g.profile.id, orgId: g.profile.org_id }, {
    locationId: location || null, validHours: Number(formData.get('valid_hours') ?? 72), label: String(formData.get('label') ?? ''),
  })
  revalidatePath('/admin/endpoints')
  return res.ok ? { token: res.token, command: res.command, expiresAt: res.expiresAt } : { error: res.error }
}

export async function revokeEnrolmentTokenAction(tokenId: string): Promise<EndpointActionResult> {
  const g = await requireFreshAdministration('admin.inventory')
  if (!g.ok) return { error: g.error }
  const slow = await refusalFor('admin_action', g.profile.id)
  if (slow) return { error: slow }
  if (!UUID.test(String(tokenId))) return { error: 'Token not found.' }
  const res = await revokeEnrolmentToken(createAdminClient(), { id: g.profile.id, orgId: g.profile.org_id }, String(tokenId))
  revalidatePath('/admin/endpoints')
  return res.ok ? { ok: true } : { error: res.error }
}

export async function revokeEndpointAction(endpointId: string, reason: string): Promise<EndpointActionResult> {
  const g = await requireFreshAdministration('admin.inventory')
  if (!g.ok) return { error: g.error }
  const slow = await refusalFor('admin_action', g.profile.id)
  if (slow) return { error: slow }
  if (!UUID.test(String(endpointId))) return { error: 'Computer not found.' }
  const res = await revokeEndpoint(createAdminClient(), { id: g.profile.id, orgId: g.profile.org_id }, String(endpointId), String(reason ?? ''))
  revalidatePath('/admin/endpoints')
  revalidatePath(`/admin/endpoints/${endpointId}`)
  return res.ok ? { ok: true } : { error: res.error }
}

export async function rotateEndpointCredentialAction(endpointId: string): Promise<EndpointActionResult> {
  const g = await requireFreshAdministration('admin.inventory')
  if (!g.ok) return { error: g.error }
  const slow = await refusalFor('admin_action', g.profile.id)
  if (slow) return { error: slow }
  if (!UUID.test(String(endpointId))) return { error: 'Computer not found.' }
  const res = await requestRotation(createAdminClient(), { id: g.profile.id, orgId: g.profile.org_id }, String(endpointId))
  revalidatePath('/admin/endpoints')
  revalidatePath(`/admin/endpoints/${endpointId}`)
  return res.ok ? { ok: true } : { error: res.error }
}
