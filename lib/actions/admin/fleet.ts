'use server'

import { revalidatePath } from 'next/cache'
import { requireFreshFleet } from '@/lib/auth/fresh'
import {
  archiveArtifact, confirmRollout, createRollout, decideRollout, decideSigningKey, operateRollout, prepareRollout, previewDigest, resolveJob, reviewArtifact, uploadArtifact, type RolloutInput,
} from '@/lib/fleet/admin'
import type { JsonObject } from '@/lib/jobs/canonical'
import { redactDetails } from '@/lib/jobs/redact'
import { MAX_PACKAGE_BYTES } from '@/lib/fleet/library'
import { refusalFor } from '@/lib/rate-limit-shared'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import type { MaintenanceWindow } from '@/lib/jobs/types'

// F-1: the fleet screens' changes (docs/drishti/fleet-changes.md). Each needs an administrative role AND a fleet capability AND a fresh
// sign-in (requireFreshFleet, lib/auth/fresh.ts; tests/unit/fresh-auth-guard.test.ts lists them as must-be-guarded), counts against
// the administration limits, and is decided again by the database AS THE PERSON (their own client: the capability at every computer's
// scope, MFA for high risk, nobody approves their own change) before the engine records it. Everything is audited.

export type FleetFormState = { error?: string; issues?: string[]; done?: string; id?: string }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const str = (f: FormData, k: string) => String(f.get(k) ?? '').trim()
const num = (f: FormData, k: string, d: number) => {
  const n = Number(str(f, k))
  return Number.isFinite(n) && str(f, k) !== '' ? n : d
}
const actorOf = (p: { id: string; org_id: string }) => ({ id: p.id, orgId: p.org_id })

export async function uploadFleetArtifactAction(_prev: FleetFormState, formData: FormData): Promise<FleetFormState> {
  const g = await requireFreshFleet()
  if (!g.ok) return { error: g.error }
  const slow = await refusalFor('admin_action', g.profile.id)
  if (slow) return { error: slow }
  const file = formData.get('file')
  const hasFile = file instanceof File && file.size > 0
  // Size before buffering: the bytes are read only when the declared size is within the limit.
  if (hasFile && (file as File).size > MAX_PACKAGE_BYTES) return { error: `The file is ${((file as File).size / 1048576).toFixed(1)} MB: at most 10 MB.` }
  // The person asks for the upload ticket as themselves (their own client); the web app's role only stores the bytes against it.
  const res = await uploadArtifact(createAdminClient(), await createClient(), {
    orgId: g.profile.org_id, family: str(formData, 'family_id') || null, name: str(formData, 'name'), description: str(formData, 'description') || null,
    action: str(formData, 'action'), risk: str(formData, 'risk'),
    file: hasFile ? { name: (file as File).name, bytes: Buffer.from(await (file as File).arrayBuffer()) } : null,
    definitionJson: String(formData.get('definition') ?? ''), rollbackFamily: str(formData, 'rollback_family_id') || null,
  })
  revalidatePath('/admin/fleet')
  if (!res.ok) return { error: res.error, issues: res.issues }
  return { done: `Stored as version ${res.version}. Another administrator must review it before it can be used.`, id: res.id }
}

export async function reviewFleetArtifactAction(artifactId: string, decision: 'approved' | 'rejected', note: string): Promise<{ ok?: boolean; error?: string }> {
  const g = await requireFreshFleet()
  if (!g.ok) return { error: g.error }
  const slow = await refusalFor('admin_action', g.profile.id)
  if (slow) return { error: slow }
  if (decision !== 'approved' && decision !== 'rejected') return { error: 'Choose approve or reject.' }
  const res = await reviewArtifact(await createClient(), String(artifactId), decision, String(note ?? '').trim().slice(0, 500) || null)
  revalidatePath('/admin/fleet')
  revalidatePath(`/admin/fleet/artifacts/${artifactId}`)
  return res.ok ? { ok: true } : { error: res.error }
}

export async function archiveFleetArtifactAction(artifactId: string): Promise<{ ok?: boolean; error?: string }> {
  const g = await requireFreshFleet()
  if (!g.ok) return { error: g.error }
  const slow = await refusalFor('admin_action', g.profile.id)
  if (slow) return { error: slow }
  const res = await archiveArtifact(createAdminClient(), actorOf(g.profile), String(artifactId))
  revalidatePath('/admin/fleet')
  return res.ok ? { ok: true } : { error: res.error }
}

function windowOf(f: FormData): MaintenanceWindow | null {
  const kind = str(f, 'window_kind')
  if (kind === 'daily') {
    const days = f.getAll('window_days').map((d) => Number(d)).filter((d) => Number.isInteger(d))
    return { kind: 'daily', time_zone: str(f, 'window_zone') || 'Asia/Kolkata', start: str(f, 'window_start'), end: str(f, 'window_end'), ...(days.length ? { days } : {}) }
  }
  if (kind === 'absolute') return { kind: 'absolute', start: str(f, 'window_abs_start'), end: str(f, 'window_abs_end') }
  return null
}

/** "2026-11-21T22:00" from a datetime-local field plus the chosen zone offset ("+05:30") as an explicit instant. */
const zoned = (local: string, offset: string) => (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(local) && /^[+-]\d{2}:\d{2}$|^Z$/.test(offset) ? `${local}:00${offset}` : local)

function rolloutInputOf(f: FormData): RolloutInput {
  const params: Record<string, unknown> = {}
  for (const [k, v] of f.entries()) if (k.startsWith('param_')) params[k.slice(6)] = String(v)
  const canaryMode = str(f, 'canary_mode')
  const offset = str(f, 'tz_offset') || '+05:30'
  return {
    title: str(f, 'title'), artifactId: str(f, 'artifact_id'), params,
    scopeKind: (str(f, 'scope_kind') || 'location') as RolloutInput['scopeKind'],
    scopeIds: f.getAll('scope_id').map(String).filter(Boolean), exclude: f.getAll('exclude').map(String).filter(Boolean),
    notBefore: zoned(str(f, 'not_before'), offset), expiresAt: zoned(str(f, 'expires_at'), offset), window: windowOf(f),
    canary: canaryMode === 'none' ? { mode: 'none' } : canaryMode === 'per_location'
      ? { mode: 'per_location', perLocation: num(f, 'canary_count', 1), soakMinutes: num(f, 'canary_soak_min', 30) }
      : { mode: 'first_n', count: num(f, 'canary_count', 1), soakMinutes: num(f, 'canary_soak_min', 30) },
    batchSize: num(f, 'batch_size', 10), globalConcurrency: num(f, 'global_concurrency', 10), perLocationConcurrency: num(f, 'per_location_concurrency', 2),
    batchSoakMinutes: num(f, 'batch_soak_min', 10), stopAfterFailures: num(f, 'stop_after_failures', 3), stopAfterFailurePct: num(f, 'stop_after_failure_pct', 20),
    stopAfterConsecutive: num(f, 'stop_after_consecutive', 2), maxAttempts: num(f, 'max_attempts', 2),
    risk: (['low', 'medium', 'high'].includes(str(f, 'risk')) ? str(f, 'risk') : 'medium') as RolloutInput['risk'],
  }
}

export type PreviewState = FleetFormState & {
  plan?: unknown
  /** The hash of what was shown (review M-6): Create sends it back and is refused when the result would differ. */
  digest?: string
  included?: { id: string; name: string; location: string }[]
  excluded?: { id: string; name: string; reasons: string[] }[]
  impact?: string[]
  effectiveRisk?: string
}

/** Reads only: the plan the form makes, the computers it reaches and the ones left out (with reasons), the impact. */
export async function previewFleetRolloutAction(_prev: PreviewState, formData: FormData): Promise<PreviewState> {
  const g = await requireFreshFleet()
  if (!g.ok) return { error: g.error }
  const slow = await refusalFor('hierarchy_preview', g.profile.id)
  if (slow) return { error: slow }
  const p = await prepareRollout(await createClient(), actorOf(g.profile), rolloutInputOf(formData))
  if (!p.ok) return { error: p.error, issues: p.issues }
  const included = p.candidates.filter((c) => c.compatible).map((c) => ({ id: c.target_id, name: String(c.effective_inputs?.computer ?? c.target_id.slice(0, 8)), location: c.location_id }))
  const excluded = p.candidates.filter((c) => !c.compatible).map((c) => ({ id: c.target_id, name: String(c.effective_inputs?.computer ?? c.target_id.slice(0, 8)), reasons: c.incompatibility_reasons }))
  // Review M-6: the parameters are shown redacted (a value named like a secret never reaches the browser).
  const plan = { ...p.plan, params: redactDetails(p.plan.params as JsonObject) }
  return { issues: p.issues, plan, digest: previewDigest(p), included, excluded, impact: p.candidates[0]?.impact?.notes ?? [], effectiveRisk: p.plan.risk }
}

export async function createFleetRolloutAction(_prev: FleetFormState, formData: FormData): Promise<FleetFormState> {
  const g = await requireFreshFleet()
  if (!g.ok) return { error: g.error }
  const slow = await refusalFor('admin_action', g.profile.id)
  if (slow) return { error: slow }
  const digest = str(formData, 'preview_digest')
  if (!/^[0-9a-f]{64}$/.test(digest)) return { error: 'Preview first: you create exactly what you saw.' }
  const res = await createRollout(createAdminClient(), await createClient(), actorOf(g.profile), rolloutInputOf(formData), digest)
  revalidatePath('/admin/fleet')
  if (!res.ok) return { error: res.error, issues: res.issues, id: res.rolloutId }
  return { done: res.state === 'pending_approval' ? 'Created. It now waits for approval by another administrator.' : `Created (${res.state}).`, id: res.rolloutId }
}

export async function decideFleetRolloutAction(rolloutId: string, decision: 'approve' | 'reject', subject: string, acknowledged: boolean, note: string): Promise<{ ok?: boolean; error?: string; state?: string }> {
  const g = await requireFreshFleet()
  if (!g.ok) return { error: g.error }
  const slow = await refusalFor('admin_action', g.profile.id)
  if (slow) return { error: slow }
  if (!/^[0-9a-f]{64}$/.test(String(subject))) return { error: 'Open the rollout again and look at it before deciding.' }
  const res = await decideRollout(createAdminClient(), await createClient(), actorOf(g.profile), String(rolloutId), {
    decision: decision === 'reject' ? 'reject' : 'approve', subject: String(subject), acknowledged: acknowledged === true, note: String(note ?? '').trim().slice(0, 500) || null,
  })
  revalidatePath(`/admin/fleet/rollouts/${rolloutId}`)
  return res.ok ? { ok: true, state: res.state } : { error: res.error }
}

export async function operateFleetRolloutAction(rolloutId: string, op: 'pause' | 'resume' | 'cancel', note: string): Promise<{ ok?: boolean; error?: string; state?: string }> {
  const g = await requireFreshFleet()
  if (!g.ok) return { error: g.error }
  const slow = await refusalFor('admin_action', g.profile.id)
  if (slow) return { error: slow }
  if (!['pause', 'resume', 'cancel'].includes(op)) return { error: 'Unknown action.' }
  const res = await operateRollout(createAdminClient(), await createClient(), actorOf(g.profile), String(rolloutId), op, String(note ?? ''))
  revalidatePath(`/admin/fleet/rollouts/${rolloutId}`)
  return res.ok ? { ok: true, state: res.state } : { error: res.error }
}

/** Re-review N-3: the requester confirms the rollout's current version again (their first confirmation did not go through). */
export async function confirmFleetRolloutAction(rolloutId: string): Promise<{ ok?: boolean; error?: string }> {
  const g = await requireFreshFleet()
  if (!g.ok) return { error: g.error }
  const slow = await refusalFor('admin_action', g.profile.id)
  if (slow) return { error: slow }
  if (!UUID.test(String(rolloutId))) return { error: 'Rollout not found.' }
  const res = await confirmRollout(await createClient(), String(rolloutId))
  revalidatePath(`/admin/fleet/rollouts/${rolloutId}`)
  return res.ok ? { ok: true } : { error: res.error }
}

/** Re-review N-1: an administrator confirms or rejects a signing-key proposal as the person (MFA session, fresh sign-in). */
export async function decideFleetKeyAction(keyId: string, decision: 'confirm' | 'reject'): Promise<{ ok?: boolean; error?: string }> {
  const g = await requireFreshFleet()
  if (!g.ok) return { error: g.error }
  const slow = await refusalFor('admin_action', g.profile.id)
  if (slow) return { error: slow }
  if (decision !== 'confirm' && decision !== 'reject') return { error: 'Choose confirm or reject.' }
  const res = await decideSigningKey(await createClient(), g.profile.org_id, String(keyId), decision)
  revalidatePath('/admin/fleet')
  return res.ok ? { ok: true } : { error: res.error }
}

export async function resolveFleetJobAction(rolloutId: string, jobId: string, note: string): Promise<{ ok?: boolean; error?: string }> {
  const g = await requireFreshFleet()
  if (!g.ok) return { error: g.error }
  const slow = await refusalFor('admin_action', g.profile.id)
  if (slow) return { error: slow }
  if (!UUID.test(String(rolloutId)) || !UUID.test(String(jobId))) return { error: 'Job not found.' }
  const res = await resolveJob(createAdminClient(), await createClient(), actorOf(g.profile), String(rolloutId), String(jobId), String(note ?? ''))
  revalidatePath(`/admin/fleet/rollouts/${rolloutId}`)
  return res.ok ? { ok: true } : { error: res.error }
}
