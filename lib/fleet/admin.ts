// F-1: the administration side of fleet changes (lib/actions/admin/fleet.ts). Two database identities on purpose:
//   person  the signed-in person's own client: every permission decision (fleet_target_preview, fleet_may_operate) and every approval
//           or library review (fleet_approval_record, fleet_artifact_review) is made by the database AS THE PERSON (auth.uid(), their
//           grants at each computer's scope, their session's MFA and sign-in time). No service role can record an approval.
//   web     the web app's role (app_web): the engine's store (rollout lifecycle, after the person checks) and the library upload.
// The engine (lib/jobs/engine.ts) decides the state machine; this file builds the immutable plan from the library and the form.
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/types/database'
import { createHash } from 'node:crypto'
import { canonicalize, type JsonValue } from '@/lib/jobs/canonical'
import { KEY_DOMAIN, keyIdOf, verifyText } from '@/lib/fleet/envelope'
import type { EngineEnvironment } from '@/lib/jobs/engine'
import type { ImpactEstimate, MaintenanceWindow, Plan, RiskLevel, Rollout, TargetCandidate } from '@/lib/jobs/types'
import { maxRisk } from '@/lib/jobs/approvals'
import { validateWindow, parseZonedInstant } from '@/lib/jobs/window'
import { logger } from '@/lib/observability/logger'
import { createFleetEngine, WINDOWS_AGENT_ADAPTER, WINDOWS_AGENT_ADAPTER_VERSION, WINDOWS_AGENT_CAPABILITIES } from '@/lib/fleet/engine'
import { PgJobStore, orgNamespace } from '@/lib/fleet/pg-store'
import {
  ACTION_MIN_RISK, ACTIONS, BUILT_IN, checkDefinition, checkPackageBytes, checkParams, definitionHash, packageTypeOf,
  type ArtifactDefinition, type FleetAction, type PackageType,
} from '@/lib/fleet/library'

type Client = SupabaseClient<Database>
export type Actor = { id: string; orgId: string }
export type AdminResult<T = object> = ({ ok: true } & T) | { ok: false; error: string; issues?: string[]; rolloutId?: string }

type RpcAnswer = { data: unknown; error: { code?: string; message?: string } | null }
const rpc = (c: Client, fn: string, args: Record<string, unknown>) => c.rpc(fn as never, args as never) as unknown as PromiseLike<RpcAnswer>

const sentence = (m: string | undefined) => (m && m.length < 300 ? `${m.charAt(0).toUpperCase()}${m.slice(1)}${/[.!?]$/.test(m) ? '' : '.'}` : null)
function refusal(what: string, error: { code?: string; message?: string } | null): { ok: false; error: string } {
  logger.warn({ event: 'fleet_admin_failed', what, code: error?.code ?? 'error' })
  if (error?.code === '42501') return { ok: false, error: sentence(error.message) ?? 'You are not allowed to do this.' }
  if (error?.code === 'P0002' || error?.code === 'P0001' || error?.code === '22023') return { ok: false, error: sentence(error.message) ?? 'This is not valid.' }
  return { ok: false, error: 'This could not be saved. Please try again.' }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const isAction = (a: string): a is FleetAction => (ACTIONS as readonly string[]).includes(a)
const RISK_RANK: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2 }

// ── Library ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

export type UploadInput = {
  family: string | null; name: string; description: string | null; action: string; risk: string
  /** A package file (null for a built-in action: restart, Windows updates, a built-in uninstall). */
  file: { name: string; bytes: Buffer } | null
  /** The definition as JSON text (parameter schema, run, detection); for a built-in action the fixed one is used when empty. */
  definitionJson: string
  rollbackFamily: string | null
}

/**
 * Adds a library version. F-1 fix round (review I-2): the PERSON first asks the database for an upload ticket bound to this package's
 * SHA-256 and action (fleet_upload_ticket, as themselves: their role, their organisation-wide capability with their session's MFA, a
 * fresh sign-in); the web app's upload then consumes it, so the author recorded is the signed-in person, never a value the web app
 * passes.
 */
export async function uploadArtifact(web: Client, person: Client, input: UploadInput & { orgId: string }): Promise<AdminResult<{ id: string; version: number; family_id: string }>> {
  if (!isAction(input.action)) return { ok: false, error: 'Choose what this item does.' }
  const action = input.action
  const risk = input.risk as RiskLevel
  if (!['low', 'medium', 'high'].includes(risk)) return { ok: false, error: 'Choose the risk level.' }
  if (RISK_RANK[risk] < RISK_RANK[ACTION_MIN_RISK[action]]) return { ok: false, error: `This kind of change is at least ${ACTION_MIN_RISK[action]} risk.` }
  if (input.family !== null && !UUID.test(input.family)) return { ok: false, error: 'Library item not found.' }
  if (input.rollbackFamily !== null && !UUID.test(input.rollbackFamily)) return { ok: false, error: 'The rollback item is not in the library.' }
  let packageType: PackageType = 'none'
  let bytes: Buffer | null = null
  if (input.file) {
    const t = packageTypeOf(input.file.name)
    if (!t) return { ok: false, error: 'Choose a .msi, .exe, .ps1 or .cmd file.' }
    const bad = checkPackageBytes(t, input.file.bytes)
    if (bad) return { ok: false, error: `${bad.charAt(0).toUpperCase()}${bad.slice(1)}.` }
    packageType = t
    bytes = input.file.bytes
  }
  let raw: unknown
  const text = input.definitionJson.trim()
  if (!text && packageType === 'none' && BUILT_IN[action]) raw = BUILT_IN[action]!.definition
  else {
    try {
      raw = JSON.parse(text)
    } catch {
      return { ok: false, error: 'The definition is not valid JSON.' }
    }
  }
  const def = checkDefinition(action, packageType, raw)
  if (!def.ok) return { ok: false, error: 'The definition has problems.', issues: def.issues }
  const defHash = definitionHash(def.value)
  const sha = bytes ? createHash('sha256').update(bytes).digest('hex') : defHash
  const fileName = input.file ? input.file.name.replace(/[^A-Za-z0-9._ -]/g, '_').slice(0, 120) : null
  const ticket = await rpc(person, 'fleet_upload_ticket', { p_action: action, p_sha256: sha })
  if (ticket.error) return refusal('upload_ticket', ticket.error)
  const { data, error } = await rpc(web, 'fleet_artifact_create', {
    p_org: input.orgId, p_ticket: ticket.data, p_family: input.family, p_name: input.name.trim(), p_description: input.description, p_action: action,
    p_package_type: packageType, p_file_name: fileName, p_data_b64: bytes ? bytes.toString('base64') : null, p_sha256: sha, p_risk: risk,
    p_definition: def.value, p_definition_sha256: defHash, p_rollback_family: input.rollbackFamily,
  })
  if (error) return refusal('artifact_create', error)
  const r = data as { id: string; version: number; family_id: string }
  return { ok: true, id: r.id, version: r.version, family_id: r.family_id }
}

/** A reviewer other than the author approves or rejects a pending version, as the person (their own client). */
export async function reviewArtifact(person: Client, artifactId: string, decision: 'approved' | 'rejected', note: string | null): Promise<AdminResult> {
  if (!UUID.test(artifactId)) return { ok: false, error: 'Library item not found.' }
  const { error } = await rpc(person, 'fleet_artifact_review', { p_artifact: artifactId, p_decision: decision, p_note: note })
  return error ? refusal('artifact_review', error) : { ok: true }
}

export async function archiveArtifact(web: Client, actor: Actor, artifactId: string): Promise<AdminResult> {
  if (!UUID.test(artifactId)) return { ok: false, error: 'Library item not found.' }
  const { data, error } = await rpc(web, 'fleet_artifact_archive', { p_org: actor.orgId, p_actor: actor.id, p_artifact: artifactId })
  if (error) return refusal('artifact_archive', error)
  return data === true ? { ok: true } : { ok: false, error: 'This version is already archived or gone.' }
}

// ── Signing keys (F-1 fix round 2, re-review N-1) ──────────────────────────────────────────────────────────────────────────────────

export type SigningKeyRow = {
  key_id: string; public_x: string; public_y: string; status: string; generation: number; created_at: string; not_after: string | null
  confirmed_at: string | null; confirmed_by: string | null; proposed_old_not_after?: string | null; rotation_message: { envelope?: string; signature?: string; signed_by?: string } | null
}

/**
 * Whether a key proposal is genuine, checked in code (the database cannot verify ECDSA): its id is derived from its point; with an
 * active key, its rotation message is signed by the active key, introduces exactly this key as the next generation, and names the
 * active key as the old one. null: genuine; else why not.
 */
export function proposalProblem(p: SigningKeyRow, active: SigningKeyRow | null): string | null {
  if (keyIdOf({ x: p.public_x, y: p.public_y }) !== p.key_id) return 'the key id does not match its public point'
  if (!active) return null
  const m = p.rotation_message
  if (!m?.envelope || !m.signature || m.signed_by !== active.key_id) return 'it is not signed by the active key'
  if (!verifyText(KEY_DOMAIN, m.envelope, m.signature, { x: active.public_x, y: active.public_y })) return 'its signature does not verify with the active key'
  let body: { type?: string; old_key_id?: string; old_key_not_after?: string; new_key?: { key_id?: string; x?: string; y?: string; generation?: number } }
  try {
    body = JSON.parse(m.envelope)
  } catch {
    return 'its rotation message cannot be read'
  }
  if (body.type !== 'key_rotation' || body.old_key_id !== active.key_id || body.new_key?.key_id !== p.key_id || body.new_key?.x !== p.public_x
      || body.new_key?.y !== p.public_y || body.new_key?.generation !== active.generation + 1 || p.generation !== active.generation + 1) {
    return 'its rotation message does not introduce this key as the next generation of the active key'
  }
  // Re-review 2 P-4: the database retires the old key until the bound it was given; it must be the bound the agents got (signed).
  const signed = Date.parse(String(body.old_key_not_after ?? ''))
  const given = p.proposed_old_not_after ? Date.parse(p.proposed_old_not_after) : NaN
  if (!Number.isFinite(signed) || !Number.isFinite(given) || Math.floor(signed / 1000) !== Math.floor(given / 1000)) {
    return 'the end for the old key it was published with differs from the signed one'
  }
  return null
}

const KEY_COLUMNS = 'key_id, public_x, public_y, status, generation, created_at, not_after, confirmed_at, confirmed_by, proposed_old_not_after, rotation_message'

/** The organisation's signing keys as the person sees them (row-level security: fleet viewers), newest generation first. */
export async function listSigningKeys(person: Client, orgId: string): Promise<SigningKeyRow[]> {
  const { data } = await person.from('fleet_signing_keys' as never).select(KEY_COLUMNS).eq('org_id', orgId).order('generation', { ascending: false }).order('created_at', { ascending: false }).limit(50)
  return (data as SigningKeyRow[] | null) ?? []
}

/**
 * An administrator confirms or rejects a key proposal AS THE PERSON (fleet_key_decide: role, it.script.run for the organisation, MFA
 * session, fresh sign-in). A confirmation is offered only when the proposal verifies in code against the active key.
 */
export async function decideSigningKey(person: Client, orgId: string, keyId: string, decision: 'confirm' | 'reject'): Promise<AdminResult<{ status: string }>> {
  if (!/^[a-z0-9-]{8,64}$/.test(keyId)) return { ok: false, error: 'Signing key not found.' }
  if (decision === 'confirm') {
    const keys = await listSigningKeys(person, orgId)
    const p = keys.find((k) => k.key_id === keyId)
    if (!p) return { ok: false, error: 'Signing key not found.' }
    const why = proposalProblem(p, keys.find((k) => k.status === 'active') ?? null)
    if (why) return { ok: false, error: `This proposal cannot be confirmed: ${why}. Reject it.` }
  }
  const { data, error } = await rpc(person, 'fleet_key_decide', { p_key_id: keyId, p_decision: decision })
  if (error) return refusal('key_decide', error)
  return { ok: true, status: String((data as { status?: string } | null)?.status ?? decision) }
}

// ── Targets ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

export type TargetRow = {
  endpoint_id: string; computer_name: string | null; location_id: string | null; location_name: string | null; agent_version: string | null
  fleet_ready: boolean; last_checkin_at: string | null; allowed: boolean; reason: string | null
}

/** The computers under the chosen scopes with whether the PERSON may run this action there (the database decides, as them). */
export async function previewTargets(person: Client, action: FleetAction, scopeKind: string, scopeIds: string[]): Promise<AdminResult<{ rows: TargetRow[] }>> {
  const ids = scopeIds.filter((s) => UUID.test(s))
  const { data, error } = await rpc(person, 'fleet_target_preview', { p_action: action, p_scope_kind: scopeKind, p_scope_ids: ids })
  if (error) return refusal('target_preview', error)
  return { ok: true, rows: (data as TargetRow[] | null) ?? [] }
}

export const IMPACT: Record<FleetAction, ImpactEstimate> = {
  'software.install': { disruption: 'brief', reboot_required: false, reconnect_required: false, estimated_downtime_s: 120, notes: ['The program installs silently; a running copy may be closed.'] },
  'software.uninstall': { disruption: 'brief', reboot_required: false, reconnect_required: false, estimated_downtime_s: 120, notes: ['The program is removed silently.'] },
  'script.run': { disruption: 'brief', reboot_required: false, reconnect_required: false, estimated_downtime_s: 60, notes: ['An approved script runs as SYSTEM.'] },
  'config.deploy': { disruption: 'brief', reboot_required: false, reconnect_required: false, estimated_downtime_s: 30, notes: ['A machine setting changes.'] },
  'diagnostics.run': { disruption: 'none', reboot_required: false, reconnect_required: false, estimated_downtime_s: 0, notes: ['Read-only checks.'] },
  'device.restart': { disruption: 'service_interruption', reboot_required: true, reconnect_required: false, estimated_downtime_s: 300, notes: ['Signed-in users see a warning and the computer restarts after it.'] },
  'windows.patch': { disruption: 'brief', reboot_required: true, reconnect_required: false, estimated_downtime_s: 600, notes: ['Updates install; a pending restart is reported, never done by this action.'] },
}

// ── Rollouts ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

export type RolloutInput = {
  title: string
  artifactId: string
  params: Record<string, unknown>
  scopeKind: 'organization' | 'region' | 'cluster' | 'location' | 'endpoint'
  scopeIds: string[]
  /** Computers left out on purpose (shown as exclusions). */
  exclude: string[]
  notBefore: string
  expiresAt: string
  window: MaintenanceWindow | null
  canary: { mode: 'none' } | { mode: 'first_n'; count: number; soakMinutes: number } | { mode: 'per_location'; perLocation: number; soakMinutes: number }
  batchSize: number
  globalConcurrency: number
  perLocationConcurrency: number
  batchSoakMinutes: number
  stopAfterFailures: number
  stopAfterFailurePct: number
  stopAfterConsecutive: number
  maxAttempts: number
  risk: RiskLevel
}

type ArtifactRow = {
  id: string; family_id: string; version: number; name: string; action: string; package_type: string; sha256: string; risk: RiskLevel
  status: string; definition: ArtifactDefinition
}

async function readArtifact(person: Client, id: string): Promise<ArtifactRow | null> {
  if (!UUID.test(id)) return null
  const { data } = await person.from('fleet_artifacts' as never).select('id, family_id, version, name, action, package_type, sha256, risk, status, definition').eq('id', id).maybeSingle()
  return (data as ArtifactRow | null) ?? null
}

/** The policy version the plans of this organisation are checked against (as the person; 1 when none is set). */
async function policyVersion(person: Client, orgId: string): Promise<number> {
  const { data } = await person.from('fleet_settings' as never).select('policy_version').eq('org_id', orgId).maybeSingle()
  return Number((data as { policy_version?: number } | null)?.policy_version ?? 1)
}

/** An environment for the lifecycle steps the web app takes (validation and target resolution never ask presence). */
export const lifecycleEnvironment = (policy: number): EngineEnvironment => ({
  currentPolicyVersion: () => policy,
  currentBaseVersion: () => null,
  isOnline: () => false,
  eligibility: async () => ({ eligible: true, reasons: [] }),
  desiredState: async () => 'unknown',
})

export const webStore = (web: Client, orgId: string) =>
  new PgJobStore((fn, args) => rpc(web, fn, args) as unknown as PromiseLike<{ data: unknown; error: { code?: string; message: string } | null }>, orgNamespace(orgId), orgId, { kind: 'web' })

export function buildPlan(a: ArtifactRow, params: Record<string, string | number | boolean>, input: RolloutInput, targetIds: string[], actor: Actor, policy: number): Plan {
  const minute = 60_000
  const plan: Plan = {
    kind: a.action, adapter: WINDOWS_AGENT_ADAPTER, adapter_version: WINDOWS_AGENT_ADAPTER_VERSION,
    artifact: { id: a.id, version: String(a.version), sha256: a.sha256 },
    params, policy_version: policy,
    target_selector: { target_ids: [...targetIds].sort() },
    base_version: null,
    // A newer rollout of the same library item and action supersedes queued jobs of older ones on the same computers.
    supersedes_key: `fleet:${a.action}:${a.family_id}`,
    setting_paths: [],
    conflict_policy: 'wait',
    schedule: { not_before: input.notBefore, window: input.window },
    expires_at: input.expiresAt,
    canary: input.canary.mode === 'none' ? { mode: 'none' }
      : input.canary.mode === 'first_n' ? { mode: 'first_n', count: input.canary.count, soak_ms: input.canary.soakMinutes * minute }
      : { mode: 'per_location', per_location: input.canary.perLocation, soak_ms: input.canary.soakMinutes * minute },
    batch: {
      batch_size: input.batchSize, global_concurrency: input.globalConcurrency, per_location_concurrency: input.perLocationConcurrency,
      block_location_on_unknown: true, batch_soak_ms: input.batchSoakMinutes * minute,
    },
    thresholds: {
      stop_after_failures: input.stopAfterFailures, stop_after_failure_pct: input.stopAfterFailurePct, pct_min_finished: Math.max(1, Math.min(5, targetIds.length)),
      stop_after_consecutive_failures: input.stopAfterConsecutive,
    },
    max_attempts: input.maxAttempts,
    risk: maxRisk(input.risk, a.risk, ACTION_MIN_RISK[a.action as FleetAction]),
    requested_by: actor.id,
  }
  plan.setting_paths = WINDOWS_AGENT_CAPABILITIES.describeSettingPaths!(plan)
  return plan
}

export type Prepared = { plan: Plan; candidates: TargetCandidate[]; artifact: ArtifactRow; issues: string[] }

/** Everything the wizard shows before anything is written: the plan, included and excluded computers with reasons, problems. */
export async function prepareRollout(person: Client, actor: Actor, input: RolloutInput): Promise<AdminResult<Prepared>> {
  const issues: string[] = []
  const a = await readArtifact(person, input.artifactId)
  if (!a) return { ok: false, error: 'Library item not found.' }
  if (a.status !== 'approved') return { ok: false, error: 'Only a reviewed and approved library version can be rolled out.' }
  if (!isAction(a.action)) return { ok: false, error: 'Unknown action.' }
  const params = checkParams(a.definition.params_schema, input.params)
  if (!params.ok) issues.push(...params.issues)
  if (input.title.trim().length < 3 || input.title.trim().length > 120) issues.push('Give the rollout a title (3 to 120 characters).')
  if (input.window) issues.push(...validateWindow(input.window).map((w) => `Maintenance window: ${w}`))
  if (parseZonedInstant(input.notBefore) === null) issues.push('The start must be a date and time with its zone.')
  if (parseZonedInstant(input.expiresAt) === null) issues.push('The end must be a date and time with its zone.')
  const preview = await previewTargets(person, a.action, input.scopeKind, input.scopeIds)
  if (!preview.ok) return preview
  const exclude = new Set(input.exclude)
  const candidates: TargetCandidate[] = preview.rows.map((r) => {
    const reasons = [...(r.allowed ? [] : [r.reason ?? 'not allowed']), ...(exclude.has(r.endpoint_id) ? ['left out by the requester'] : [])]
    return {
      target_id: r.endpoint_id, location_id: r.location_id ?? 'none', model: null, firmware: null, capabilities: ['fleet'],
      compatible: reasons.length === 0, incompatibility_reasons: reasons, online: false, preflight_issues: [],
      impact: IMPACT[a.action as FleetAction], effective_inputs: { computer: r.computer_name ?? '' },
    }
  })
  if (candidates.length === 0) issues.push('No computer is under the chosen scope.')
  if (candidates.length > 5000) issues.push('At most 5,000 computers per rollout.')
  const policy = await policyVersion(person, actor.orgId)
  const plan = buildPlan(a, params.ok ? params.value : {}, input, candidates.map((c) => c.target_id), actor, policy)
  return { ok: true, plan, candidates, artifact: a, issues }
}

/**
 * What a preview showed, as one hash (review M-6): the plan with its parameters and the computers included and left out. Creating
 * requires the same hash, so the person creates exactly what they saw (anything changed in the form needs a new preview).
 */
export function previewDigest(p: Prepared): string {
  const included = p.candidates.filter((c) => c.compatible).map((c) => c.target_id).sort()
  const excluded = p.candidates.filter((c) => !c.compatible).map((c) => `${c.target_id}:${c.incompatibility_reasons.join('|')}`).sort()
  return createHash('sha256').update(`drishti.fleet-preview.v1\n${canonicalize({ plan: p.plan as unknown as JsonValue, included, excluded })}`).digest('hex')
}

/**
 * Create, validate, resolve and submit (as the requester), then the requester CONFIRMS the submitted version as the signed-in person
 * (fleet_rollout_claim: review I-2; without it nobody can approve it and the signer refuses it). Approval then needs other people.
 * `expectDigest` (the wizard): the preview's hash; a different result is refused (create exactly what was previewed).
 */
export async function createRollout(web: Client, person: Client, actor: Actor, input: RolloutInput, expectDigest?: string): Promise<AdminResult<{ rolloutId: string; state: string }>> {
  const p = await prepareRollout(person, actor, input)
  if (!p.ok) return p
  const prep = p
  if (prep.issues.length) return { ok: false, error: 'The rollout has problems.', issues: prep.issues }
  if (expectDigest !== undefined && expectDigest !== previewDigest(prep)) {
    return { ok: false, error: 'The form or the computers changed since the preview: preview again, then create.' }
  }
  const policy = prep.plan.policy_version
  const engine = createFleetEngine({ store: webStore(web, actor.orgId), env: lifecycleEnvironment(policy) })
  const created = await engine.createRollout({ title: input.title.trim(), plan: prep.plan, actor: actor.id })
  if (!created.ok) return { ok: false, error: created.error.message }
  const id = created.value.id
  const v = await engine.validate(id, actor.id)
  if (!v.ok) return { ok: false, error: v.error.message, issues: ((v.error.details?.issues ?? []) as { message: string }[]).map((i) => i.message) }
  const r = await engine.resolveTargets(id, prep.candidates, actor.id)
  if (!r.ok) return { ok: false, error: r.error.code === 'no_targets' ? 'No computer is left after the exclusions.' : r.error.message }
  const s = await engine.submit(id, actor.id)
  if (!s.ok) return { ok: false, error: s.error.message }
  // Re-review N-3: the creation is audited whatever happens next; a confirmation that fails leaves a visible, retryable state.
  await rpc(web, 'fleet_audit', {
    p_org: actor.orgId, p_actor: actor.id, p_action: 'fleet_rollout_created', p_rollout: id,
    p_detail: { title: input.title.trim(), action: prep.plan.kind, artifact: prep.plan.artifact, payload_hash: s.value.payload_hash, targets: s.value.targets.length,
      excluded: s.value.excluded.length, effective_risk: s.value.effective_risk, state: s.value.state },
  })
  if (s.value.state === 'pending_approval') {
    const claimed = await rpc(person, 'fleet_rollout_claim', { p_rollout: id, p_subject: s.value.approval_subject })
    if (claimed.error) {
      const r = refusal('rollout_claim', claimed.error)
      return { ...r, error: `The rollout was created, but your confirmation of it did not go through (${r.error.replace(/\.$/, '')}). Open the rollout and confirm it, or cancel it.`, rolloutId: id }
    }
  }
  return { ok: true, rolloutId: id, state: s.value.state }
}

/** Who must confirm the rollout's current version, and whether they did (fleet viewers; null when not visible). */
export async function rolloutConfirmation(person: Client, rolloutId: string): Promise<{ requested_by: string; subject: string | null; confirmed: boolean } | null> {
  const { data, error } = await rpc(person, 'fleet_rollout_confirmation', { p_rollout: rolloutId })
  if (error || !data) return null
  return data as { requested_by: string; subject: string | null; confirmed: boolean }
}

/** The requester confirms the current version again as the signed-in person (after a failed first confirmation). Audited. */
export async function confirmRollout(person: Client, rolloutId: string): Promise<AdminResult> {
  const c = await rolloutConfirmation(person, rolloutId)
  if (!c || !c.subject) return { ok: false, error: 'Rollout not found.' }
  if (c.confirmed) return { ok: true }
  const { error } = await rpc(person, 'fleet_rollout_claim', { p_rollout: rolloutId, p_subject: c.subject })
  return error ? refusal('rollout_claim', error) : { ok: true }
}

/**
 * Approval: first the ledger AS THE PERSON (the database checks the subject is the rollout's current one, that the person never authored
 * it, holds the capability on every computer, signed in within the hour and, at high risk, confirmed the session with the authenticator
 * app); then the engine records it (it checks the same four-eyes rules on its record). When enough approvals count, it is scheduled.
 */
export async function decideRollout(web: Client, person: Client, actor: Actor, rolloutId: string, d: { decision: 'approve' | 'reject'; subject: string; acknowledged: boolean; note: string | null }): Promise<AdminResult<{ state: string }>> {
  const ledger = await rpc(person, 'fleet_approval_record', { p_rollout: rolloutId, p_decision: d.decision, p_subject: d.subject, p_acknowledged: d.acknowledged, p_note: d.note })
  if (ledger.error) return refusal('approval_record', ledger.error)
  const engine = createFleetEngine({ store: webStore(web, actor.orgId), env: lifecycleEnvironment(await policyVersion(person, actor.orgId)) })
  if (d.decision === 'reject') {
    const r = await engine.reject(rolloutId, { approver: actor.id, subject: d.subject, note: d.note ?? 'rejected' })
    return r.ok ? { ok: true, state: r.value.state } : { ok: false, error: r.error.message }
  }
  const a = await engine.approve(rolloutId, { approver: actor.id, subject: d.subject, acknowledged_impact: d.acknowledged, note: d.note ?? undefined })
  if (!a.ok) return { ok: false, error: a.error.message }
  if (a.value.state === 'approved') {
    const s = await engine.schedule(rolloutId, actor.id)
    return s.ok ? { ok: true, state: s.value.state } : { ok: false, error: s.error.message }
  }
  return { ok: true, state: a.value.state }
}

/** Pause, resume, cancel: the person must be allowed to operate this rollout (the database decides as them); audited. */
export async function operateRollout(web: Client, person: Client, actor: Actor, rolloutId: string, op: 'pause' | 'resume' | 'cancel', note: string): Promise<AdminResult<{ state: string }>> {
  const may = await rpc(person, 'fleet_may_operate', { p_rollout: rolloutId })
  if (may.error) return refusal('may_operate', may.error)
  if (may.data !== true) return { ok: false, error: 'You are not allowed to operate this rollout.' }
  const engine = createFleetEngine({ store: webStore(web, actor.orgId), env: lifecycleEnvironment(await policyVersion(person, actor.orgId)) })
  const text = note.trim().slice(0, 500) || op
  const res: { ok: true; value: Rollout } | { ok: false; error: { message: string } } =
    op === 'pause' ? await engine.pause(rolloutId, actor.id, text) : op === 'resume' ? await engine.resume(rolloutId, actor.id, text) : await engine.cancel(rolloutId, actor.id, text)
  if (!res.ok) return { ok: false, error: res.error.message }
  await rpc(web, 'fleet_audit', {
    p_org: actor.orgId, p_actor: actor.id, p_action: op === 'pause' ? 'fleet_rollout_paused' : op === 'resume' ? 'fleet_rollout_resumed' : 'fleet_rollout_cancelled',
    p_rollout: rolloutId, p_detail: { note: text, state: res.value.state },
  })
  return { ok: true, state: res.value.state }
}

/** A person settles a job by hand after checking the computer (unknown, reconciling, verifying, blocked). Audited. */
export async function resolveJob(web: Client, person: Client, actor: Actor, rolloutId: string, jobId: string, note: string): Promise<AdminResult<{ state: string }>> {
  const may = await rpc(person, 'fleet_may_operate', { p_rollout: rolloutId })
  if (may.error || may.data !== true) return { ok: false, error: 'You are not allowed to operate this rollout.' }
  if (note.trim().length < 5) return { ok: false, error: 'Say what you checked on the computer (at least 5 characters).' }
  const engine = createFleetEngine({ store: webStore(web, actor.orgId), env: lifecycleEnvironment(1) })
  const job = await engine.getJob(jobId)
  if (!job || job.rollout_id !== rolloutId) return { ok: false, error: 'Job not found.' }
  const r = await engine.resolveManually(jobId, actor.id, note.trim().slice(0, 500))
  if (!r.ok) return { ok: false, error: r.error.message }
  await rpc(web, 'fleet_audit', { p_org: actor.orgId, p_actor: actor.id, p_action: 'fleet_job_resolved_manually', p_rollout: rolloutId, p_detail: { job_id: jobId, target_id: job.target_id, note: note.trim().slice(0, 500) } })
  return { ok: true, state: r.value.state }
}
