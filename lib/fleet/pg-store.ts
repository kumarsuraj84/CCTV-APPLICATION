// F-1: the durable JobStore (lib/jobs/store.ts) over the database (migration 20261021000058). The engine (lib/jobs/engine.ts) stays the
// single source of behaviour; this file only moves its records in and out. Every write is one call to the database's atomic commit
// (fleet_store_apply: namespace row lock, fence, guards, record compare-and-set, then records, slot bumps and events in one
// transaction); reads return the records in the in-memory store's orders, so the same engine scenarios pass against both stores
// (tests/integration/fleet-store-contract.test.ts).
//
// Three callers, three entry points into the same commit:
//   web     the web app's role (fleet_store_read / _commit / _next_seq): rollout lifecycle after the person checks; never offers
//   worker  the monitor worker's role (fleet_worker_store, fenced by its worker lease 'fleet' on top of the engine's own lease)
//   service the service key (tests and diagnostics; also the only one that may take the engine lease without a worker lease)
import type { CommitResult, Changeset, JobStore } from '@/lib/jobs/store'
import { fail, ok, type Fence, type Job, type JobErrorCode, type JobEvent, type JobState, type Outcome, type Rollout } from '@/lib/jobs/types'
import type { JsonObject } from '@/lib/jobs/canonical'

type RpcAnswer = { data: unknown; error: { code?: string; message: string } | null }
export type StoreRpc = (fn: string, args: Record<string, unknown>) => PromiseLike<RpcAnswer>

export type PgStoreMode =
  | { kind: 'web' }
  | { kind: 'service' }
  /** token(): the worker lease's current token, null once it is lost (then nothing is written). */
  | { kind: 'worker'; lease: string; token: () => number | null }

/** A store call the database refused or could not answer (not a compare-and-set refusal, which is an Outcome). */
export class FleetStoreError extends Error {
  override readonly name = 'FleetStoreError'
  constructor(message: string, readonly code: string | null) {
    super(message)
  }
}

const ERROR_CODES = new Set<JobErrorCode>(['version_conflict', 'stale_fence', 'not_allowed', 'not_found'])

export const orgNamespace = (orgId: string) => `org:${orgId}`

export class PgJobStore implements JobStore {
  constructor(
    private readonly rpc: StoreRpc,
    readonly ns: string,
    readonly orgId: string,
    private readonly mode: PgStoreMode,
  ) {}

  private async call(op: string, arg: unknown): Promise<unknown> {
    let fn: string
    let args: Record<string, unknown>
    if (this.mode.kind === 'worker') {
      const token = this.mode.token()
      if (token === null) throw new FleetStoreError('the fleet worker lease is not held: nothing is written', 'WL001')
      fn = 'fleet_worker_store'
      args = { p_lease_name: this.mode.lease, p_fencing_token: token, p_ns: this.ns, p_org: this.orgId, p_op: op, p_arg: arg ?? {} }
    } else if (op === 'commit') {
      fn = 'fleet_store_commit'
      args = { p_ns: this.ns, p_org: this.orgId, p_changes: arg }
    } else if (op === 'next_seq') {
      fn = 'fleet_store_next_seq'
      args = { p_ns: this.ns, p_org: this.orgId }
    } else if (op === 'lease') {
      if (this.mode.kind !== 'service') throw new FleetStoreError('only the worker (or the service key in tests) takes the engine lease', '42501')
      const a = arg as { name: string; holder: string; now: number; ttl: number }
      fn = 'fleet_store_lease'
      args = { p_ns: this.ns, p_org: this.orgId, p_name: a.name, p_holder: a.holder, p_now: a.now, p_ttl: a.ttl }
    } else {
      fn = 'fleet_store_read'
      args = { p_ns: this.ns, p_org: this.orgId, p_op: op, p_arg: arg ?? {} }
    }
    const { data, error } = await this.rpc(fn, args)
    if (error) throw new FleetStoreError(`fleet engine data ${op}: ${error.message}`, error.code ?? null)
    return data
  }

  async getRollout(id: string): Promise<Rollout | null> {
    return ((await this.call('rollout', { id })) as Rollout | null) ?? null
  }

  async listRollouts(): Promise<Rollout[]> {
    return ((await this.call('rollouts', {})) as Rollout[] | null) ?? []
  }

  async getJob(id: string): Promise<Job | null> {
    return ((await this.call('job', { id })) as Job | null) ?? null
  }

  async listJobsByRollout(rolloutId: string): Promise<Job[]> {
    return ((await this.call('jobs_by_rollout', { rollout_id: rolloutId })) as Job[] | null) ?? []
  }

  async listJobsByTarget(targetId: string): Promise<Job[]> {
    return ((await this.call('jobs_by_target', { target_id: targetId })) as Job[] | null) ?? []
  }

  async listJobsInStates(states: JobState[]): Promise<Job[]> {
    return ((await this.call('jobs_in_states', { states })) as Job[] | null) ?? []
  }

  async listEvents(filter: { rollout_id?: string; job_id?: string } = {}): Promise<JobEvent[]> {
    const arg: Record<string, string> = {}
    if (filter.rollout_id !== undefined) arg.rollout_id = filter.rollout_id
    if (filter.job_id !== undefined) arg.job_id = filter.job_id
    return ((await this.call('events', arg)) as JobEvent[] | null) ?? []
  }

  async readSlots(keys: string[]): Promise<Record<string, number>> {
    const out = ((await this.call('slots', { keys })) as Record<string, number> | null) ?? {}
    return Object.fromEntries(keys.map((k) => [k, Number(out[k] ?? 0)]))
  }

  async acquireLease(name: string, holder: string, now: number, ttl_ms: number): Promise<Outcome<Fence>> {
    const res = (await this.call('lease', { name, holder, now, ttl: ttl_ms })) as { ok: boolean; value?: Fence; code?: string; message?: string }
    if (res.ok && res.value) return ok({ name: res.value.name, holder: res.value.holder, token: Number(res.value.token), until: Number(res.value.until) })
    return fail('stale_fence', res.message ?? `The ${name} lease is held by another worker.`)
  }

  async commit(changes: Changeset): Promise<Outcome<CommitResult>> {
    // undefined properties are left out by JSON (as the canonical form does); the database stores exactly what the engine wrote.
    const res = (await this.call('commit', JSON.parse(JSON.stringify(changes)))) as {
      ok: boolean; rollouts?: Rollout[]; jobs?: Job[]; events?: JobEvent[]; code?: string; message?: string; details?: JsonObject
    }
    if (!res.ok) {
      const code = ERROR_CODES.has(res.code as JobErrorCode) ? (res.code as JobErrorCode) : 'version_conflict'
      return fail(code, res.message ?? 'The change was refused; read again.', res.details)
    }
    return ok({ rollouts: res.rollouts ?? [], jobs: res.jobs ?? [], events: (res.events ?? []).map((e) => ({ ...e, seq: Number(e.seq) })) })
  }

  async nextRolloutSeq(): Promise<number> {
    return Number(await this.call('next_seq', {}))
  }
}
