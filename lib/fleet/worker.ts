// F-1: the rollout driver (decision 1 of the brief: a worker-side tick under its own worker lease 'fleet', not a function called by the
// check-in). Why the worker: the check-in runs as the agent's role, which must have NO path to the engine's store (it could otherwise
// write any record); the worker already holds a fenced lease and the deadlines (lease expiry, reconcile backoff, verification deadline,
// approval window) must advance whether or not a computer checks in.
//
// One cycle, per organisation with fleet work:
//   1. the agents' reports (inbox, oldest first) are fed to the engine with the tokens only the worker holds: ack, start, result,
//      refusal (failed: nothing ran), stop, verification (the agent's detection rule: match / mismatch / inconclusive / unsupported),
//      reconcile answers from the agent's journal (applied / not_applied / partial / unknown / unsupported);
//   2. when the signer answers its health check: the engine's tick under the engine's own offering lease (expire deadlines, start
//      scheduled rollouts, advance canary and batches, offer within caps and windows), then every new offer is sent to the signer; a
//      final refusal fails the job (nothing was delivered), a transient one leaves it (the offer's lease runs out: unknown -> reconcile,
//      never a blind re-send);
//   3. read-only requests: reconcile for unknown jobs that are due, verify for jobs in verification without one, stop for a cancelled
//      restart.
import type { JobEngine } from '@/lib/jobs/engine'
import type { Clock, IdGenerator } from '@/lib/jobs/engine-deps'
import { systemClock } from '@/lib/jobs/engine-deps'
import type { Job, ReconcileOutcome, ResultOutcome, VerifyOutcome } from '@/lib/jobs/types'
import type { JsonObject } from '@/lib/jobs/canonical'
import { createFleetEngine, snapshotEnvironment, type FleetSnapshot } from '@/lib/fleet/engine'
import { PgJobStore, orgNamespace, type StoreRpc } from '@/lib/fleet/pg-store'
import type { SignerClient } from '@/lib/fleet/signer-http'

export const FLEET_LEASE_NAME = 'fleet'
export const ENGINE_LEASE_TTL_MS = 60_000

export interface FleetWorkerDeps {
  rpc: StoreRpc
  /** The worker lease ('fleet'): its token fences every write. */
  lease: { name: string; token(): number | null }
  signer: SignerClient
  /** This worker process (engine offering lease holder). */
  holder: string
  clock?: Clock
  ids?: IdGenerator
  log?: (e: Record<string, unknown>) => void
}

export type CycleReport = { orgs: number; reports: number; offered: number; signed: number; sign_failed: number; requests: number; signer_up: boolean }

type InboxItem = {
  id: string; endpoint_id: string; report_id: string; job_id: string; command_id: string | null; kind: 'ack' | 'start' | 'result' | 'verify' | 'reconcile' | 'refused' | 'stopped'
  body: Record<string, unknown>; command_lease_token: string | null; request_token: string | null; request_id: string | null
}

const RESULT_OUTCOMES = new Set<ResultOutcome>(['applied', 'failed', 'partial', 'unknown'])
const VERIFY_OUTCOMES = new Set<VerifyOutcome>(['match', 'mismatch', 'inconclusive', 'unsupported'])
const RECONCILE_OUTCOMES = new Set<ReconcileOutcome>(['applied', 'not_applied', 'partial', 'unknown', 'unsupported'])

const text = (v: unknown, max = 480) => (typeof v === 'string' ? v.slice(0, max) : '')
const obj = (v: unknown): JsonObject => (v && typeof v === 'object' && !Array.isArray(v) ? (v as JsonObject) : {})

async function fenced(deps: FleetWorkerDeps, fn: string, args: Record<string, unknown>): Promise<unknown> {
  const token = deps.lease.token()
  if (token === null) throw new Error('the fleet worker lease is not held')
  const { data, error } = await deps.rpc(fn, { p_lease_name: deps.lease.name, p_fencing_token: token, ...args })
  if (error) throw new Error(`${fn}: ${error.code ?? ''} ${error.message}`)
  return data
}

/** Feeds one agent report to the engine. Returns the outcome word stored with the report. */
export async function applyReport(engine: JobEngine, r: InboxItem): Promise<string> {
  const job = await engine.getJob(r.job_id)
  if (!job) return 'unknown_job'
  const token = r.command_lease_token
  const b = r.body
  switch (r.kind) {
    case 'ack':
    case 'start': {
      if (!token) return 'no_command'
      const res = r.kind === 'ack' ? await engine.ack(job.id, token) : await engine.start(job.id, token)
      return res.ok ? `${r.kind}:${res.value.state}` : `${r.kind}:${res.error.code}`
    }
    case 'result':
    case 'refused':
    case 'stopped': {
      if (!token) return 'no_command'
      const outcome: ResultOutcome = r.kind === 'result' ? (RESULT_OUTCOMES.has(b.outcome as ResultOutcome) ? (b.outcome as ResultOutcome) : 'unknown') : 'failed'
      const message = r.kind === 'refused' ? `refused by the computer: ${text(b.reason, 200)}` : r.kind === 'stopped' ? `stopped on request: ${text(b.message, 200)}` : text(b.message)
      const res = await engine.reportResult(job.id, token, { outcome, message })
      return res.ok ? `result:${res.value.state}` : `result:${res.error.code}`
    }
    case 'verify': {
      if (job.state !== 'verifying') return `verify:not_verifying:${job.state}`
      const outcome: VerifyOutcome = VERIFY_OUTCOMES.has(b.outcome as VerifyOutcome) ? (b.outcome as VerifyOutcome) : 'inconclusive'
      let vt = r.request_token
      if (!vt) {
        const begun = await engine.beginVerification(job.id)
        if (!begun.ok) return `verify:${begun.error.code}`
        vt = begun.value.token
      }
      const res = await engine.recordVerification(job.id, vt, { outcome, expected: obj(b.expected), observed: obj(b.observed) })
      return res.ok ? `verify:${res.value.state}` : `verify:${res.error.code}`
    }
    case 'reconcile': {
      if (!r.request_token) return 'reconcile:no_request'
      const state: ReconcileOutcome = RECONCILE_OUTCOMES.has(b.state as ReconcileOutcome) ? (b.state as ReconcileOutcome) : 'unknown'
      const res = await engine.recordReconcile(job.id, r.request_token, state)
      return res.ok ? `reconcile:${res.value.state}` : `reconcile:${res.error.code}`
    }
  }
  return 'ignored'
}

export async function runFleetOrg(deps: FleetWorkerDeps, orgId: string, report: CycleReport, signerUp: boolean): Promise<void> {
  const clock = deps.clock ?? systemClock
  const log = deps.log ?? (() => {})
  const store = new PgJobStore(deps.rpc, orgNamespace(orgId), orgId, { kind: 'worker', lease: deps.lease.name, token: () => deps.lease.token() })
  const snap = (await fenced(deps, 'fleet_worker_snapshot', { p_org: orgId })) as FleetSnapshot
  const engine = createFleetEngine({ store, env: snapshotEnvironment(snap), clock, ids: deps.ids })

  // 1. Reports.
  const inbox = ((await fenced(deps, 'fleet_worker_inbox', { p_org: orgId, p_limit: 500 })) as InboxItem[] | null) ?? []
  const done: { id: string; outcome: string }[] = []
  const closeRequests: string[] = []
  for (const item of inbox) {
    let outcome: string
    try {
      outcome = await applyReport(engine, item)
    } catch (e) {
      outcome = `error:${e instanceof Error ? e.name : 'error'}`
    }
    if ((item.kind === 'verify' || item.kind === 'reconcile') && item.request_id) closeRequests.push(item.request_id)
    done.push({ id: item.id, outcome })
  }
  if (done.length) await fenced(deps, 'fleet_worker_reports_done', { p_org: orgId, p_done: done })
  if (closeRequests.length) await fenced(deps, 'fleet_worker_request_close', { p_org: orgId, p_ids: closeRequests })
  report.reports += done.length

  // 2. Tick and signing.
  if (signerUp) {
    const fence = await engine.acquireOfferingLease(deps.holder, ENGINE_LEASE_TTL_MS)
    if (fence.ok) {
      const tick = await engine.tick(fence.value)
      report.offered += tick.offered.length
      for (const offer of tick.offered) {
        const answer = await deps.signer.sign({ org_id: orgId, job_id: offer.id, lease_token: offer.token })
        if (answer.ok) {
          report.signed += 1
          continue
        }
        report.sign_failed += 1
        log({ event: 'fleet_sign_failed', job: offer.id, reason: answer.reason })
        if (!answer.retry) {
          // Nothing was delivered: the job fails with the reason (a refusal counts toward the thresholds like any failure).
          await engine.reportResult(offer.id, offer.token, { outcome: 'failed', message: `not signed: ${answer.reason}` })
        }
      }
    } else {
      log({ event: 'fleet_engine_lease_busy', org: orgId })
    }
  }

  // 3. Read-only requests.
  const open = ((await fenced(deps, 'fleet_worker_open_requests', { p_org: orgId })) as { job_id: string; kind: string }[] | null) ?? []
  const has = new Set(open.map((q) => `${q.job_id}|${q.kind}`))
  const ask = async (job: Job, kind: 'reconcile' | 'verify' | 'stop', token: string | null) => {
    await fenced(deps, 'fleet_worker_request_open', { p_org: orgId, p_job: job.id, p_kind: kind, p_token: token, p_idempotency_key: job.idempotency_key })
    report.requests += 1
  }
  for (const j of await engine.reconcileCandidates()) {
    if (has.has(`${j.id}|reconcile`)) continue
    const begun = await engine.beginReconcile(j.id)
    if (begun.ok) await ask(j, 'reconcile', begun.value.token)
  }
  for (const j of await engine.verificationCandidates()) {
    if (has.has(`${j.id}|verify`)) continue
    const begun = await engine.beginVerification(j.id)
    if (begun.ok) await ask(j, 'verify', begun.value.token)
  }
  for (const j of await engine.jobsInStates(['offered', 'acked', 'running'])) {
    if (j.stop === 'requested' && !has.has(`${j.id}|stop`)) await ask(j, 'stop', null)
  }
}

/** One cycle over every organisation with fleet work. */
export async function runFleetCycle(deps: FleetWorkerDeps): Promise<CycleReport> {
  const report: CycleReport = { orgs: 0, reports: 0, offered: 0, signed: 0, sign_failed: 0, requests: 0, signer_up: false }
  const health = await deps.signer.health()
  report.signer_up = health.ok === true
  const orgs = ((await fenced(deps, 'fleet_worker_orgs', {})) as string[] | null) ?? []
  for (const org of orgs) {
    report.orgs += 1
    try {
      await runFleetOrg(deps, org, report, report.signer_up)
    } catch (e) {
      deps.log?.({ event: 'fleet_org_failed', org, error: e })
    }
  }
  return report
}
