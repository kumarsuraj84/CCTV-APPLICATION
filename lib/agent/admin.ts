import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/types/database'
import { newEnrolmentToken, tokenHash } from '@/lib/agent/protocol'
import { installCommand } from '@/lib/agent/status'
import { logger } from '@/lib/observability/logger'

// E-1: the administration side of endpoint enrolment (the Endpoints page's actions, lib/actions/admin/endpoints.ts). Every change goes
// through one audited database function that checks the acting person again (administrative role AND admin.inventory for the whole
// organisation). The enrolment token is made here, shown ONCE in the answer, and only its hash reaches the database.

type Admin = SupabaseClient<Database>
export type Actor = { id: string; orgId: string }
export type AdminResult<T = object> = ({ ok: true } & T) | { ok: false; error: string }

const rpc = (admin: Admin, fn: string, args: Record<string, unknown>) =>
  admin.rpc(fn as never, args as never) as unknown as PromiseLike<{ data: unknown; error: { code?: string; message?: string } | null }>

function refusal(what: string, error: { code?: string } | null): { ok: false; error: string } {
  logger.warn({ event: 'endpoint_admin_failed', what, code: error?.code ?? 'error' })
  if (error?.code === '42501') return { ok: false, error: 'You are not allowed to do this.' }
  if (error?.code === 'P0002') return { ok: false, error: 'Location not found.' }
  return { ok: false, error: 'This could not be saved. Please try again.' }
}

export const VALID_HOURS = [1, 4, 24, 72, 168] as const

/** The address the agents use: the app's configured https address, else (development) this server. */
export function agentServerUrl(env: Record<string, string | undefined> = process.env): string {
  const configured = env.NEXT_PUBLIC_APP_URL?.trim()
  if (configured && /^https?:\/\//i.test(configured)) return configured.replace(/\/+$/, '')
  return 'http://localhost:3212'
}

export async function createEnrolmentToken(admin: Admin, actor: Actor, input: { locationId: string | null; validHours: number; label: string | null }):
Promise<AdminResult<{ token: string; command: string; expiresAt: string }>> {
  if (!(VALID_HOURS as readonly number[]).includes(input.validHours)) return { ok: false, error: 'Choose how long the token stays valid.' }
  const label = input.label?.trim() || null
  if (label && label.length > 200) return { ok: false, error: 'The label is too long (200 characters at most).' }
  const token = newEnrolmentToken()
  const { error } = await rpc(admin, 'endpoint_token_create', {
    p_org: actor.orgId, p_actor: actor.id, p_token_hash: tokenHash(token), p_location: input.locationId, p_valid_hours: input.validHours, p_label: label,
  })
  if (error) return refusal('token_create', error)
  const expiresAt = new Date(Date.now() + input.validHours * 3600_000).toISOString()
  return { ok: true, token, command: installCommand(agentServerUrl(), token), expiresAt }
}

export async function revokeEnrolmentToken(admin: Admin, actor: Actor, tokenId: string): Promise<AdminResult> {
  const { data, error } = await rpc(admin, 'endpoint_token_revoke', { p_org: actor.orgId, p_actor: actor.id, p_token: tokenId })
  if (error) return refusal('token_revoke', error)
  return data === true ? { ok: true } : { ok: false, error: 'This token is already used, revoked or gone.' }
}

export async function revokeEndpoint(admin: Admin, actor: Actor, endpointId: string, reason: string): Promise<AdminResult> {
  const r = reason.trim()
  if (r.length < 3 || r.length > 500) return { ok: false, error: 'Say why (3 to 500 characters).' }
  const { data, error } = await rpc(admin, 'endpoint_revoke', { p_org: actor.orgId, p_actor: actor.id, p_endpoint: endpointId, p_reason: r })
  if (error) return refusal('endpoint_revoke', error)
  return data === true ? { ok: true } : { ok: false, error: 'This computer is already revoked or gone.' }
}

export async function requestRotation(admin: Admin, actor: Actor, endpointId: string): Promise<AdminResult> {
  const { data, error } = await rpc(admin, 'endpoint_request_rotation', { p_org: actor.orgId, p_actor: actor.id, p_endpoint: endpointId })
  if (error) return refusal('rotation_request', error)
  return data === true ? { ok: true } : { ok: false, error: 'This computer is revoked or gone.' }
}

export type TokenRow = {
  id: string; location_id: string | null; location_code: string | null; location_name: string | null; label: string | null
  created_by: string; created_by_name: string | null; created_at: string; expires_at: string; used_at: string | null
  used_by_endpoint: string | null; revoked_at: string | null
}

export async function listEnrolmentTokens(admin: Admin, actor: Actor): Promise<TokenRow[] | null> {
  const { data, error } = await rpc(admin, 'endpoint_tokens_list', { p_org: actor.orgId, p_actor: actor.id })
  if (error) {
    logger.warn({ event: 'endpoint_admin_failed', what: 'token_list', code: error.code ?? 'error' })
    return null
  }
  return (data ?? []) as TokenRow[]
}

export const tokenState = (t: Pick<TokenRow, 'used_at' | 'revoked_at' | 'expires_at'>, now = Date.now()): 'used' | 'revoked' | 'expired' | 'open' =>
  t.used_at ? 'used' : t.revoked_at ? 'revoked' : Date.parse(t.expires_at) <= now ? 'expired' : 'open'
