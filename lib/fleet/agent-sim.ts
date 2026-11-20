// F-1: a TypeScript stand-in for the Windows agent's fleet executor (agent/windows/agent/Drishti.Agent.Fleet.ps1) for the tests: the
// same protocol, the same order of checks and the same journal discipline, on a simulated "disk" the test can keep across a crash.
//   - keys: trusted from enrolment (or the first fleet check-in); changed only by signed rotation / revocation messages;
//   - every delivered command is verified BEFORE anything else (signature, device, window, replay, artifact hash form); a refusal is
//     reported and nothing runs;
//   - the package is downloaded and its SHA-256 checked; an INTENT record is written to the journal before acting; the outcome after;
//   - a command whose idempotency key is already in the journal is never run again: its journal answer is reported;
//   - after a crash (intent without outcome) nothing is re-run: the server's reconcile request is answered by the DETECTION RULE;
//   - verification is the detection rule, never the exit code;
//   - queued commands are dropped when the server lists them as withdrawn, and re-checked (expiry) before they run.
// Nothing here touches a real PC.
import { randomUUID } from 'node:crypto'
import { createHash } from 'node:crypto'
import type { CheckinResponse } from '@/lib/agent/protocol'
import type { AgentSimulator } from '@/lib/agent/simulator'
import { applyKeyMessage, checkEnvelope, pruneReplay, trustedFromList, type CommandEnvelope, type ReplayState, type SignedCommand, type TrustedKey } from '@/lib/fleet/envelope'
import type { FleetReport, FleetReportKind } from '@/lib/fleet/agent-protocol'
import { checkParams } from '@/lib/fleet/library'
import type { JsonObject } from '@/lib/jobs/canonical'

/** 'unknown': the run timed out and was ended (or the executor failed mid-run): something may have changed. */
export type ExecOutcome = { outcome: 'applied' | 'failed' | 'partial' | 'unknown'; exit_code: number; message?: string; output?: string; reboot_pending?: boolean }

/** What the simulated computer does when it executes; default: applies and the detection then matches. */
export type Behaviour = (env: CommandEnvelope, pc: FleetPC) => ExecOutcome | Promise<ExecOutcome>

export type JournalEntry = {
  idempotency_key: string; job_id: string; command_id: string; attempt: number
  /** intent: written before acting; done: outcome recorded; not_applied: a crash left an intent and the detection rule showed nothing happened
   *  (answered to the server's reconcile request; only a LATER attempt of the same job may then run). */
  state: 'intent' | 'done' | 'not_applied'; outcome: ExecOutcome | null; at: number
  /** The action was launched (the program started): from here on something may have changed even without an outcome. */
  launched?: boolean
}

/**
 * The answer to the server's reconcile request, from the journal and the detection rule (never by running again). F-1 fix round
 * (review I-3): a run that STARTED is never reported as not applied: its detection decides (match: applied; a recorded partial stays
 * partial; otherwise unknown, so a person decides). Only an intent that never launched, with a mismatching detection, is not applied.
 * The PowerShell agent's Get-DrishtiReconcileAnswer is the twin (parity test).
 */
export function reconcileAnswer(entry: Pick<JournalEntry, 'state' | 'launched'> & { outcome: { outcome: string } | null } | null, detection: 'match' | 'mismatch' | 'inconclusive' | 'unsupported'): 'applied' | 'not_applied' | 'partial' | 'unknown' {
  if (!entry) return 'not_applied'
  if (entry.state === 'not_applied') return 'not_applied'
  if (entry.state === 'done') {
    const o = entry.outcome?.outcome
    if (o === 'applied' || detection === 'match') return 'applied'
    if (o === 'partial') return 'partial'
    return 'unknown'
  }
  if (detection === 'match') return 'applied'
  if (detection === 'mismatch') return entry.launched ? 'unknown' : 'not_applied'
  return 'unknown'
}

export type FleetDisk = {
  keys: TrustedKey[]
  replay: { seen: [string, { counter: number; not_after_ms: number }][]; counter_floor: number }
  journal: JournalEntry[]
  pending: FleetReport[]
  queued: SignedCommand[]
  /** Simulated machine state the detection rules read: installed product codes / markers, boot time. */
  state: { installed: string[]; boot_ms: number; restart_scheduled_ms: number | null }
}

export const emptyFleetDisk = (): FleetDisk => ({ keys: [], replay: { seen: [], counter_floor: 0 }, journal: [], pending: [], queued: [], state: { installed: [], boot_ms: 0, restart_scheduled_ms: null } })

export class FleetPC {
  disk: FleetDisk
  /** Runs per idempotency key (tests assert "never twice"). */
  readonly executions = new Map<string, number>()
  /** Set to make the next execution stop right after the intent record (a power loss mid-action). */
  crashAfterIntent = false
  /** Set to make the next execution stop after the program started (the action may have changed something). */
  crashAfterLaunch = false
  /** Detection answers this instead of the machine state (e.g. 'inconclusive'). */
  detectionOverride: 'match' | 'mismatch' | 'inconclusive' | null = null
  lastAnswer: CheckinResponse | null = null
  refusals: string[] = []
  /** A command delivered again after it was seen (a lost answer): never run twice, never reported as a refusal. */
  duplicates = 0
  /** While true, verified commands wait in the queue (a computer that is busy or switched off before it acts). */
  holdQueue = false

  constructor(readonly sim: AgentSimulator, private readonly o: { behaviour?: Behaviour; now?: () => number; disk?: FleetDisk } = {}) {
    this.disk = o.disk ? structuredClone(o.disk) : emptyFleetDisk()
  }

  now(): number {
    return this.o.now ? this.o.now() : Date.now()
  }

  /** The keys received at enrolment (EnrolResponse.signing_keys). */
  trustKeys(keys: { key_id: string; x: string; y: string; not_after?: string | null; generation?: number }[]): void {
    for (const k of trustedFromList(keys)) {
      if (!this.disk.keys.some((x) => x.key_id === k.key_id)) this.disk.keys.push(k)
    }
  }

  private replayState(): ReplayState {
    return { seen: new Map(this.disk.replay.seen), counter_floor: this.disk.replay.counter_floor }
  }

  private saveReplay(r: ReplayState) {
    this.disk.replay = { seen: [...r.seen.entries()], counter_floor: r.counter_floor }
  }

  private report(kind: FleetReportKind, job_id: string, command_id: string | undefined, body: JsonObject): void {
    this.disk.pending.push({ report_id: `${kind}:${command_id ?? job_id}:${randomUUID().slice(0, 8)}`, job_id, command_id, kind, body })
  }

  /** The detection rule of a command, on the simulated machine state. */
  detect(env: CommandEnvelope): { outcome: 'match' | 'mismatch' | 'inconclusive' | 'unsupported'; observed: JsonObject; expected: JsonObject } {
    if (this.detectionOverride) return { outcome: this.detectionOverride, expected: {}, observed: { override: this.detectionOverride } }
    const d = env.definition.detection
    const has = (code: string) => this.disk.state.installed.includes(code)
    switch (d.type) {
      case 'msi_product': return { outcome: has(d.product_code) === d.present ? 'match' : 'mismatch', expected: { present: d.present }, observed: { present: has(d.product_code) } }
      case 'file_sha256': return { outcome: has(d.sha256) ? 'match' : 'mismatch', expected: { sha256: d.sha256 }, observed: { present: has(d.sha256) } }
      case 'file_version': return { outcome: has(d.path) ? 'match' : 'mismatch', expected: { min_version: d.min_version }, observed: { present: has(d.path) } }
      case 'file_absent': return { outcome: has(d.path) ? 'mismatch' : 'match', expected: { absent: true }, observed: { absent: !has(d.path) } }
      case 'registry_value': return { outcome: has(`${d.key}\\${d.name}`) ? 'match' : 'mismatch', expected: { value: String(d.equals) }, observed: { present: has(`${d.key}\\${d.name}`) } }
      case 'service_state': return { outcome: has(`svc:${d.name}:${d.state}`) ? 'match' : 'mismatch', expected: { state: d.state }, observed: {} }
      case 'boot_after_command': {
        const s = this.disk.state.restart_scheduled_ms
        return { outcome: s !== null && this.disk.state.boot_ms > s ? 'match' : 'mismatch', expected: { boot_after: s ?? 0 }, observed: { boot: this.disk.state.boot_ms } }
      }
      case 'no_missing_updates': return { outcome: has('updates:current') ? 'match' : 'mismatch', expected: { missing: 0 }, observed: { missing: has('updates:current') ? 0 : 1 } }
      default: return { outcome: 'unsupported', expected: {}, observed: {} }
    }
  }

  /** The default behaviour: the action takes effect on the simulated machine. */
  static applies(env: CommandEnvelope, pc: FleetPC): ExecOutcome {
    const d = env.definition.detection
    const add = (x: string) => { if (!pc.disk.state.installed.includes(x)) pc.disk.state.installed.push(x) }
    if (d.type === 'msi_product') {
      if (d.present) add(d.product_code)
      else pc.disk.state.installed = pc.disk.state.installed.filter((x) => x !== d.product_code)
    } else if (d.type === 'file_sha256') add(d.sha256)
    else if (d.type === 'file_version') add(d.path)
    else if (d.type === 'registry_value') add(`${d.key}\\${d.name}`)
    else if (d.type === 'service_state') add(`svc:${d.name}:${d.state}`)
    else if (d.type === 'no_missing_updates') add('updates:current')
    else if (d.type === 'boot_after_command') pc.disk.state.restart_scheduled_ms = pc.now()
    return { outcome: 'applied', exit_code: 0, output: 'done' }
  }

  /** The computer restarted (after a scheduled restart): boot time moves on. */
  reboot(): void {
    this.disk.state.boot_ms = this.now()
  }

  /** Returns 'busy' when the package server was busy (the command stays queued for the next check-in). */
  private async execute(cmd: SignedCommand, env: CommandEnvelope): Promise<void | 'busy'> {
    // Idempotency: a key already journalled is never run again; its record is reported.
    const prior = this.disk.journal.find((j) => j.idempotency_key === env.idempotency_key)
    if (prior && !(prior.state === 'not_applied' && env.attempt > prior.attempt)) {
      // F-1 fix round (review I-3): the recorded outcome is reported against THIS command (a later attempt has a new command and
      // lease; the old command's report would be refused as stale and the job would loop to "attempts exhausted").
      if (prior.state === 'done' && prior.outcome) {
        this.report('ack', env.job_id, env.command_id, {})
        this.reportOutcome(env, { ...prior.outcome, message: `from the journal: this change already ran (attempt ${prior.attempt})` })
      }
      return
    }
    if (prior) this.disk.journal = this.disk.journal.filter((j) => j !== prior)
    if (!checkParams(env.definition.params_schema, env.params).ok) {
      this.report('refused', env.job_id, env.command_id, { reason: 'bad_parameters' })
      return
    }
    if (env.artifact.package_type !== 'none') {
      const got = await this.sim.fetchArtifact(env.artifact.sha256)
      // A busy or unreachable package server is not a refusal: the command waits for the next check-in (as the PowerShell agent).
      if ([0, 429, 502, 503, 504].includes(got.status)) return 'busy'
      if (got.status !== 200 || !got.bytes) {
        this.report('refused', env.job_id, env.command_id, { reason: 'download_failed', message: `status ${got.status}` })
        return
      }
      if (createHash('sha256').update(got.bytes).digest('hex') !== env.artifact.sha256) {
        this.report('refused', env.job_id, env.command_id, { reason: 'artifact_hash_mismatch' })
        return
      }
    }
    // The intent record BEFORE acting.
    const entry: JournalEntry = { idempotency_key: env.idempotency_key, job_id: env.job_id, command_id: cmd.command_id, attempt: env.attempt, state: 'intent', outcome: null, at: this.now() }
    this.disk.journal.push(entry)
    this.report('ack', env.job_id, env.command_id, {})
    this.report('start', env.job_id, env.command_id, {})
    if (this.crashAfterIntent) {
      this.crashAfterIntent = false
      // Power lost: the ack/start reports were in memory only (the journal entry survives, the reports with it in the real agent are
      // re-derived from the journal; here we drop them to model the worst case).
      this.disk.pending = this.disk.pending.filter((p) => p.command_id !== cmd.command_id)
      throw new Error('simulated crash after the intent record')
    }
    entry.launched = true
    this.executions.set(env.idempotency_key, (this.executions.get(env.idempotency_key) ?? 0) + 1)
    if (this.crashAfterLaunch) {
      this.crashAfterLaunch = false
      this.disk.pending = this.disk.pending.filter((p) => p.command_id !== cmd.command_id)
      throw new Error('simulated crash while the action ran')
    }
    const out = await (this.o.behaviour ?? FleetPC.applies)(env, this)
    entry.state = 'done'
    entry.outcome = out
    this.reportOutcome(env, out)
  }

  private reportOutcome(env: CommandEnvelope, out: ExecOutcome): void {
    this.report('result', env.job_id, env.command_id, { outcome: out.outcome, exit_code: out.exit_code, message: out.message ?? '', output_tail: out.output ?? '', reboot_pending: out.reboot_pending ?? false })
    if (out.outcome === 'applied') {
      const v = this.detect(env)
      this.report('verify', env.job_id, env.command_id, { outcome: v.outcome, expected: v.expected, observed: v.observed })
    }
  }

  private envOf(jobId: string): CommandEnvelope | null {
    for (const c of [...this.knownCommands.values()]) if (c.job_id === jobId) return c
    return null
  }
  private readonly knownCommands = new Map<string, CommandEnvelope>()

  /** One agent cycle: check in with the fleet upload, then handle the answer (keys, acks, withdrawals, requests, commands). */
  async cycle(): Promise<CheckinResponse | null> {
    const upload = { has_keys: this.disk.keys.length > 0, key_ids: this.disk.keys.map((k) => k.key_id), reports: this.disk.pending.slice(0, 50) }
    const results = await this.sim.checkin({ fleet: upload })
    const last = [...results].reverse().find((r) => r.status === 200)
    if (!last) return null
    const a = last.body as CheckinResponse
    this.lastAnswer = a
    const f = a.fleet
    if (!f) return a
    if (f.keys && this.disk.keys.length === 0) this.trustKeys(f.keys)
    for (const m of f.key_messages ?? []) applyKeyMessage(this.disk.keys, m, this.now())
    const acked = new Set(f.acked)
    this.disk.pending = this.disk.pending.filter((p) => !acked.has(p.report_id))
    const withdrawn = new Set(f.withdrawn)
    this.disk.queued = this.disk.queued.filter((c) => !withdrawn.has(c.command_id))
    for (const q of f.requests) {
      const journal = this.disk.journal.find((j) => j.idempotency_key === q.idempotency_key)
      const env = this.envOf(q.job_id)
      if (q.kind === 'reconcile') {
        // From the journal; an intent without an outcome (crash) is decided by the detection rule, never by running again.
        const det = journal && (journal.state === 'intent' || (journal.state === 'done' && journal.outcome?.outcome !== 'applied')) && env ? this.detect(env).outcome : 'unsupported'
        const state = reconcileAnswer(journal ?? null, det)
        if (journal?.state === 'intent' && state === 'not_applied') journal.state = 'not_applied'
        this.report('reconcile', q.job_id, journal?.command_id, { state, evidence: journal ? `journal:${journal.state}` : 'no journal entry' })
      } else if (q.kind === 'verify' && env) {
        const v = this.detect(env)
        this.report('verify', q.job_id, journal?.command_id, { outcome: v.outcome, expected: v.expected, observed: v.observed })
      } else if (q.kind === 'stop') {
        // A command still waiting here is dropped unrun; a scheduled restart is aborted; something already running is left to complete.
        const waiting = this.disk.queued.find((c) => this.knownCommands.get(c.command_id)?.job_id === q.job_id)
        if (waiting) {
          this.disk.queued = this.disk.queued.filter((c) => c !== waiting)
          this.report('stopped', q.job_id, waiting.command_id, { message: 'dropped before it ran: the rollout was stopped' })
        } else if (this.disk.state.restart_scheduled_ms !== null && this.disk.state.boot_ms <= this.disk.state.restart_scheduled_ms) {
          this.disk.state.restart_scheduled_ms = null
          this.report('stopped', q.job_id, journal?.command_id, { message: 'restart cancelled by the administrator' })
        }
      }
    }
    // New commands are verified and queued, then the queue runs (each re-checked for expiry first).
    const replay = this.replayState()
    pruneReplay(replay, this.now())
    for (const cmd of a.commands ?? []) {
      if (this.disk.queued.some((q) => q.command_id === cmd.command_id)) continue
      const chk = checkEnvelope(cmd, { deviceId: this.sim.disk.endpointId ?? '', keys: this.disk.keys, replay, nowMs: this.now() })
      if (!chk.ok && chk.reason === 'replayed') {
        this.duplicates++
        continue
      }
      if (!chk.ok) {
        this.refusals.push(chk.reason)
        // A replay of a command already handled is not reported (the job has its answer); everything else is.
        const job = (() => { try { return (JSON.parse(cmd.envelope) as { job_id?: string }).job_id ?? null } catch { return null } })()
        if (job && chk.reason !== 'replayed') this.report('refused', job, cmd.command_id, { reason: chk.reason })
        continue
      }
      replay.seen.set(chk.envelope.command_id, { counter: chk.envelope.counter, not_after_ms: Date.parse(chk.envelope.not_after) })
      this.knownCommands.set(cmd.command_id, chk.envelope)
      this.disk.queued.push(cmd)
    }
    this.saveReplay(replay)
    await this.runQueue()
    return a
  }

  /** Runs what is queued; a command past its end by now is refused (offline return revalidation), never run. */
  async runQueue(): Promise<void> {
    while (!this.holdQueue && this.disk.queued.length > 0) {
      const cmd = this.disk.queued[0]
      const env = this.knownCommands.get(cmd.command_id) ?? (JSON.parse(cmd.envelope) as CommandEnvelope)
      this.knownCommands.set(cmd.command_id, env)
      if (this.now() >= Date.parse(env.not_after)) {
        this.disk.queued.shift()
        this.report('refused', env.job_id, env.command_id, { reason: 'expired' })
        continue
      }
      if ((await this.execute(cmd, env)) === 'busy') return
      this.disk.queued.shift()
    }
  }

  /** A restart of the agent process (the disk survives; in-memory command copies are rebuilt from the journal and queue). */
  restart(): FleetPC {
    const pc = new FleetPC(this.sim, { ...this.o, disk: this.disk })
    for (const [id, env] of this.knownCommands) pc.knownCommands.set(id, env)
    for (const [k, n] of this.executions) pc.executions.set(k, n)
    return pc
  }
}
