// F-1 (D-9): what the signer service does for ONE request "sign the offer of job J with lease token T" (services/signer/index.ts wraps
// it in a small authenticated HTTP interface for the worker). The signer never trusts the caller's view: the database re-checks the job
// is offered with this lease, the rollout runs, is not expired or superseded, the artifact version is approved, the endpoint is ready and
// enough non-author approvals of the CURRENT subject exist (fleet_signer_prepare); this file re-computes what only code can (the plan's
// payload hash, the approval subject, the definition hash, the parameters against the schema, the maintenance window) and builds the
// envelope FROM THE DATABASE'S FACTS, signs it, and stores it (fleet_signer_store re-checks the job and that the envelope names it).
import { randomUUID, type KeyObject } from 'node:crypto'
import { approvalSubject } from '@/lib/jobs/approvals'
import { payloadHash } from '@/lib/jobs/plan'
import type { Job, Plan, Rollout } from '@/lib/jobs/types'
import { isWindowOpen, parseZonedInstant } from '@/lib/jobs/window'
import { COMMAND_DOMAIN, KEY_DOMAIN, envelopeText, newNonce, rotationMessage, revocationMessage, signText, utcSeconds, verifyText, type CommandEnvelope } from '@/lib/fleet/envelope'
import { ACTION_MAX_VALIDITY_MS, checkDefinition, checkParams, definitionHash, type FleetAction, type PackageType } from '@/lib/fleet/library'
import type { MaintenanceWindow } from '@/lib/jobs/types'

type RpcAnswer = { data: unknown; error: { code?: string; message: string } | null }
export type SignerDb = { rpc(fn: string, args: Record<string, unknown>): PromiseLike<RpcAnswer> }

export interface SigningKey { keyId: string; privateKey: KeyObject; x: string; y: string }

export type SignRequest = { org_id: string; job_id: string; lease_token: string }
export type SignAnswer = { ok: true; command_id: string; envelope_sha256: string; not_after: string } | { ok: false; reason: string; retry: boolean }

/** Refusals that will not change by trying again (the worker fails the job: nothing was sent). */
export const FINAL_REFUSALS = new Set([
  'job_not_found', 'rollout_not_running', 'expired', 'payload_changed', 'target_changed', 'superseded', 'endpoint_not_eligible',
  'artifact_not_approved', 'rejected', 'approvals_missing', 'plan_hash', 'subject', 'definition_hash', 'parameters', 'window_closed',
  'policy_changed', 'authorship_unclaimed',
])

/** When the maintenance window that is open at `now` closes (Infinity without a window; `now` when it is closed). */
export function windowEndAfter(w: MaintenanceWindow | null, now: number): number {
  if (w === null) return Infinity
  if (!isWindowOpen(w, now)) return now
  if (w.kind === 'absolute') return parseZonedInstant(w.end) ?? now
  // Daily: step a minute at a time from the next whole minute (at most a day and a minute).
  let t = Math.floor(now / 60_000) * 60_000 + 60_000
  for (let i = 0; i < 1442; i++, t += 60_000) if (!isWindowOpen(w, t)) return t
  return now + 86_400_000
}

type Prepared = {
  ok: boolean; reason?: string; rollout: Rollout; job: Job; endpoint_id: string; counter: number; now_ms: number; policy_version: number
  approvals: { id: string; approver: string; at: string }[]; required_approvals: number
  artifact: { id: string; family_id: string; version: number; name: string; action: FleetAction; package_type: PackageType; file_name: string | null
    size_bytes: number; sha256: string; risk: string; definition: unknown; definition_sha256: string }
}

export class FleetSigner {
  constructor(private readonly o: { db: () => SignerDb; key: SigningKey; now?: () => number; log?: (e: Record<string, unknown>) => void }) {}

  get keyId(): string {
    return this.o.key.keyId
  }

  private now(): number {
    return this.o.now ? this.o.now() : Date.now()
  }

  private refuse(reason: string, job: string): SignAnswer {
    this.o.log?.({ event: 'fleet_sign_refused', reason, job })
    return { ok: false, reason, retry: !FINAL_REFUSALS.has(reason) }
  }

  async sign(req: SignRequest): Promise<SignAnswer> {
    const db = this.o.db()
    const prep = await db.rpc('fleet_signer_prepare', { p_org: req.org_id, p_job: req.job_id, p_lease_token: req.lease_token })
    if (prep.error) return { ok: false, reason: `database: ${prep.error.code ?? 'error'}`, retry: true }
    const p = prep.data as Prepared
    if (!p?.ok) return this.refuse(String(p?.reason ?? 'refused'), req.job_id)
    const r = p.rollout
    const j = p.job
    const plan: Plan = r.plan
    // Review M-1: the separate authority also refuses a plan made under an older policy (the engine re-validates too).
    if (Number(p.policy_version) !== plan.policy_version) return this.refuse('policy_changed', req.job_id)
    // What only code can re-compute: the plan hash, the subject, the definition hash, the parameters, the window.
    let planHash: string
    try {
      planHash = payloadHash(plan)
    } catch {
      return this.refuse('plan_hash', req.job_id)
    }
    if (planHash !== r.payload_hash || planHash !== j.payload_hash) return this.refuse('plan_hash', req.job_id)
    const subject = approvalSubject({
      rollout_id: r.id, revision: r.revision, payload_hash: r.payload_hash, targets: r.targets, excluded: r.excluded, impact: r.impact,
      impact_requires_acknowledgement: r.impact_requires_acknowledgement, effective_risk: r.effective_risk,
    })
    if (subject !== r.approval_subject) return this.refuse('subject', req.job_id)
    const a = p.artifact
    const def = checkDefinition(a.action, a.package_type, a.definition)
    if (!def.ok || definitionHash(def.value) !== a.definition_sha256) return this.refuse('definition_hash', req.job_id)
    const params = checkParams(def.value.params_schema, plan.params)
    if (!params.ok) return this.refuse('parameters', req.job_id)
    const now = this.now()
    if (!isWindowOpen(plan.schedule.window, now)) return this.refuse('window_closed', req.job_id)
    const notAfter = Math.min(parseZonedInstant(plan.expires_at) ?? now, windowEndAfter(plan.schedule.window, now), now + ACTION_MAX_VALIDITY_MS[a.action])
    if (notAfter <= now + 60_000) return this.refuse('window_closed', req.job_id)

    const commandId = randomUUID()
    const env: CommandEnvelope = {
      v: 1, type: 'command', command_id: commandId, org_id: req.org_id, device_id: p.endpoint_id, job_id: j.id, rollout_id: r.id,
      idempotency_key: j.idempotency_key, attempt: j.attempt, action: a.action,
      artifact: { id: a.id, family_id: a.family_id, version: String(a.version), sha256: a.sha256, size_bytes: a.size_bytes, package_type: a.package_type, file_name: a.file_name },
      definition: def.value, definition_sha256: a.definition_sha256, params: params.value, policy_version: plan.policy_version,
      payload_hash: j.payload_hash, effective_hash: j.effective_hash,
      approval: { subject, approvers: p.approvals.map((x) => x.approver), approval_ids: p.approvals.map((x) => x.id) },
      not_before: utcSeconds(Math.max(now - 60_000, parseZonedInstant(plan.schedule.not_before) ?? now)),
      not_after: utcSeconds(notAfter), issued_at: utcSeconds(now), nonce: newNonce(), counter: Number(p.counter), key_id: this.o.key.keyId,
    }
    const text = envelopeText(env)
    const signature = signText(COMMAND_DOMAIN, text, this.o.key.privateKey)
    const stored = await db.rpc('fleet_signer_store', {
      p_org: req.org_id, p_job: req.job_id, p_lease_token: req.lease_token, p_command_id: commandId, p_key_id: this.o.key.keyId,
      p_envelope: text, p_signature: signature, p_not_after: new Date(notAfter).toISOString(),
    })
    if (stored.error) return { ok: false, reason: `database: ${stored.error.code ?? 'error'}`, retry: true }
    const s = stored.data as { ok: boolean; reason?: string; envelope_sha256?: string }
    if (!s?.ok) return this.refuse(String(s?.reason ?? 'store_refused'), req.job_id)
    this.o.log?.({ event: 'fleet_command_signed', job: req.job_id, command: commandId, key: this.o.key.keyId })
    return { ok: true, command_id: commandId, envelope_sha256: String(s.envelope_sha256), not_after: env.not_after }
  }

  /**
   * Publishes this key's public point: to one organisation (p_org), or (no organisation) to every organisation without an active key, so
   * their agents can be bootstrapped. A different active key of an organisation is never replaced here: that needs rotateTo.
   */
  async publish(orgId: string | null = null): Promise<{ ok: boolean; published?: number; already?: boolean; error?: string }> {
    const r = await this.o.db().rpc('fleet_signer_key_publish', { p_org: orgId, p_key_id: this.o.key.keyId, p_x: this.o.key.x, p_y: this.o.key.y })
    if (r.error) return { ok: false, error: r.error.message }
    const d = r.data as { already?: boolean; published?: number }
    return { ok: true, already: d?.already === true, published: Number(d?.published ?? 0) }
  }

  /**
   * Rotation in every organisation where this (old) key is active: it signs the introduction of the next key (the next generation of
   * that organisation); the old key stays accepted until oldNotAfterMs (at most 30 days), or, for a compromise rotation (revokeOld),
   * is revoked by the same signed message.
   */
  async rotateTo(next: SigningKey, oldNotAfterMs: number, o: { revokeOld?: boolean } = {}): Promise<{ ok: boolean; rotated: number; error?: string }> {
    const rows = (await this.keyRows()).filter((k) => k.status === 'active')
    let rotated = 0
    for (const row of rows) {
      const org = row.org_id
      const m = rotationMessage({ keyId: this.o.key.keyId, privateKey: this.o.key.privateKey, generation: Number(row.generation ?? 1) }, next, oldNotAfterMs, this.now(), o)
      // Review M-5: never hand the database a message this key's public point does not verify.
      if (!verifyText(KEY_DOMAIN, m.envelope, m.signature, this.o.key)) return { ok: false, rotated, error: 'the rotation message does not verify' }
      const r = await this.o.db().rpc('fleet_signer_key_publish', {
        p_org: org, p_key_id: next.keyId, p_x: next.x, p_y: next.y, p_rotation: { envelope: m.envelope, signature: m.signature, signed_by: m.signed_by },
        p_old_not_after: new Date(oldNotAfterMs).toISOString(),
      })
      if (r.error) return { ok: false, rotated, error: r.error.message }
      rotated++
    }
    return { ok: true, rotated }
  }

  /** Revocation of another key (a lost or suspected one) in every organisation where this key is trusted, signed by this key. */
  async revoke(keyId: string): Promise<{ ok: boolean; revoked: number; error?: string }> {
    let revoked = 0
    for (const org of await this.trustedOrgs()) {
      const m = revocationMessage(keyId, { keyId: this.o.key.keyId, privateKey: this.o.key.privateKey }, this.now())
      const r = await this.o.db().rpc('fleet_signer_key_revoke', { p_org: org, p_key_id: keyId, p_message: { envelope: m.envelope, signature: m.signature, signed_by: m.signed_by } })
      if (r.error) return { ok: false, revoked, error: r.error.message }
      if (r.data === true) revoked++
    }
    return { ok: true, revoked }
  }

  private async keyRows(): Promise<{ org_id: string; status: string; generation?: number }[]> {
    const r = await this.o.db().rpc('fleet_signer_keys', { p_key_id: this.o.key.keyId })
    return r.error ? [] : ((r.data as { org_id: string; status: string; generation?: number }[] | null) ?? [])
  }
  /** Review I-1: only the ACTIVE key revokes (a retiring key never acts); the database and the agents also require an older target. */
  private async trustedOrgs(): Promise<string[]> {
    return (await this.keyRows()).filter((k) => k.status === 'active').map((k) => k.org_id)
  }
}
