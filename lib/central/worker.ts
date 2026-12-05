// M-1: one evaluation tick of central monitoring, per organisation, under the worker lease 'central' (its own name: separate from the
// existing 'monitor' and 'fleet' leases, D-8). Every database call is a fenced mon_worker_* function (p_lease_name + p_fencing_token,
// worker_fence in the database): a worker that lost the lease writes nothing.
//
//   1. snapshot (mon_worker_snapshot): enabled checks with their state, the devices, dependencies, location uplinks, agent evidence, the
//      maintenance windows active now, the open incidents and the last evaluation of every device;
//   2. due checks run (bounded: global concurrency, per-location concurrency and a per-location cap per tick; oldest due first; the rest
//      wait for the next tick). Network checks only for checks an administrator enabled (the snapshot holds nothing else);
//   3. the state machine applies the results (hysteresis, back-off, jitter), correlation decides devices and incidents;
//   4. one fenced write (mon_worker_apply) stores results, check states, the devices that changed (and their state periods), the incident
//      changes and the evaluation time (a long silence before it is recorded as a gap: unknown time in availability).
import { mapLimit } from '@/lib/async/pool'
import { runCheck, type AgentFacts, type CentralProbes } from '@/lib/central/checks'
import { evaluate, sameDevice, type CorrelationPolicy, type DeviceEval, type DeviceInfo, type Evaluation, type MaintenanceHit, type OpenIncident } from '@/lib/central/correlate'
import { applyRun, schedule } from '@/lib/central/state-machine'
import { freshState, NETWORK_KINDS, type CheckConfig, type CheckKind, type CheckRun, type CheckStateRow, type Outcome } from '@/lib/central/types'

export const CENTRAL_LEASE_NAME = 'central'
export const CENTRAL_TICK_MS = 15_000

export type Limits = {
  /** Network checks in flight at once (all locations). */
  concurrency: number
  /** Network checks in flight at once per location (a location's link is not flooded). */
  perLocationConcurrency: number
  /** Checks started per location per tick (the rest wait for the next tick). */
  perLocationPerTick: number
  /** Checks started per organisation per tick. */
  maxChecksPerTick: number
}
export const DEFAULT_LIMITS: Limits = { concurrency: 32, perLocationConcurrency: 4, perLocationPerTick: 100, maxChecksPerTick: 3000 }

type RpcAnswer = { data: unknown; error: { code?: string; message: string } | null }
export interface CentralDeps {
  rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<RpcAnswer>
  lease: { name: string; token(): number | null }
  probes: CentralProbes
  /** Registers the network endpoints of enabled checks with the target guard (lib/security/targets.ts registerEndpoints). */
  register?: (list: { host: string; port: number | null }[]) => void
  clock?: () => number
  rand?: () => number
  limits?: Partial<Limits>
  /** Correlation time limits (recovery grace, hold limit); defaults when left out (lib/central/correlate.ts centralPolicy). */
  policy?: Partial<CorrelationPolicy>
  log?: (e: Record<string, unknown>) => void
}

// ── The snapshot as mon_worker_snapshot returns it ─────────────────────────────────────────────────────────────────────────────────
type SnapState = { state: CheckStateRow['state']; reason: string; ev: string | null; since: string | null; cf: number; co: number; lo: Outcome | null; ld: string | null; run: string | null; due: string | null; bo: number }
export type Snapshot = {
  now: string
  assets: { id: string; loc: string | null; lc: string | null; name: string; type: string; ip: string | null; port: number | null; parents: string[] | null; uplink: string | null; cams: number }[]
  checks: { id: string; asset: string; kind: CheckKind; interval: number; timeout: number; fresh: number; open: number; close: number; params: Record<string, number>; st: SnapState | null }[]
  agents: { asset: string; checkin: string | null; next_sec: number | null; metrics_at: string | null; disks: { drive: string; free_pct: number | null }[] | null; updates_at: string | null; pending: boolean | null; last_install: string | null; hotfix: string | null }[]
  devices: { a: string; loc: string | null; state: DeviceEval['state']; display: DeviceEval['display']; cause: DeviceEval['cause']; reason: string; ev: string | null; fu: string | null; sb: string | null; via: string | null; mw: string | null; checks: DeviceEval['checks']; rs?: string | null; ps?: DeviceEval['period'] | null; at?: string | null; gu?: string | null; hs?: string | null; lf?: string | null; fs?: string | null }[]
  maintenance: { asset: string; window: string; dep: boolean }[]
  incidents: { id: string; root: string; alert: 'alerting' | 'held'; affected: number; cams: number; title: string; cause: string; we?: string | null; nb?: number | null; oa?: string | null }[]
}

export type TickReport = { org: string; checksRun: number; devicesWritten: number; opened: number; closed: number; released: number; ms: number; issues: number }

async function fenced(deps: CentralDeps, fn: string, args: Record<string, unknown>): Promise<unknown> {
  const token = deps.lease.token()
  if (token === null) throw new Error('the central monitoring lease is not held')
  const { data, error } = await deps.rpc(fn, { p_lease_name: deps.lease.name, p_fencing_token: token, ...args })
  if (error) throw new Error(`${fn}: ${error.code ?? ''} ${error.message}`)
  return data
}

const toRow = (id: string, s: SnapState | null): CheckStateRow =>
  s ? { checkId: id, state: s.state, reason: s.reason, evidenceAt: s.ev, stateSince: s.since, consecutiveFail: s.cf, consecutiveOk: s.co, lastOutcome: s.lo, lastDetail: s.ld, lastRunAt: s.run, nextDueAt: s.due, backoff: s.bo } : freshState(id)

export const toConfig = (c: Snapshot['checks'][number]): CheckConfig =>
  ({ id: c.id, assetId: c.asset, kind: c.kind, intervalSec: c.interval, timeoutMs: c.timeout, freshnessSec: c.fresh, openAfter: c.open, closeAfter: c.close, params: c.params ?? {} })

/** The checks to start this tick: due (never run or past their time), oldest first, within the per-location and per-tick caps. */
export function selectDue(checks: readonly { cfg: CheckConfig; row: CheckStateRow; location: string | null }[], now: number, limits: Limits) {
  const due = checks.filter((c) => !c.row.nextDueAt || Date.parse(c.row.nextDueAt) <= now)
    .sort((a, b) => (a.row.nextDueAt ?? '').localeCompare(b.row.nextDueAt ?? '') || a.cfg.id.localeCompare(b.cfg.id))
  const perLoc = new Map<string, number>()
  const out: typeof due = []
  for (const c of due) {
    if (out.length >= limits.maxChecksPerTick) break
    const k = c.location ?? 'none'
    const n = perLoc.get(k) ?? 0
    if (n >= limits.perLocationPerTick) continue
    perLoc.set(k, n + 1)
    out.push(c)
  }
  return out
}

/** One tick for one organisation. */
export async function runCentralOrg(deps: CentralDeps, orgId: string): Promise<TickReport> {
  const t0 = Date.now()
  const clock = deps.clock ?? (() => Date.now())
  const rand = deps.rand ?? Math.random
  const limits = { ...DEFAULT_LIMITS, ...deps.limits }
  const snap = (await fenced(deps, 'mon_worker_snapshot', { p_org: orgId })) as Snapshot
  const assets = new Map(snap.assets.map((a) => [a.id, a]))
  const agents = new Map(snap.agents.map((a) => [a.asset, a]))
  const checks = snap.checks.filter((c) => assets.has(c.asset)).map((c) => ({ cfg: toConfig(c), row: toRow(c.id, c.st), location: assets.get(c.asset)?.loc ?? null }))

  // Only endpoints of checks an administrator enabled are registered with the target guard; nothing else may be reached.
  deps.register?.(checks.filter((c) => NETWORK_KINDS.has(c.cfg.kind)).flatMap((c) => {
    const a = assets.get(c.cfg.assetId)
    if (!a?.ip) return []
    const port = c.cfg.kind === 'cert_expiry' ? (c.cfg.params.port ?? 443) : (c.cfg.params.port ?? a.port ?? null)
    return [{ host: a.ip, port }]
  }))

  const due = selectDue(checks, clock(), limits)
  const byLocation = new Map<string, typeof due>()
  for (const c of due) byLocation.set(c.location ?? 'none', [...(byLocation.get(c.location ?? 'none') ?? []), c])
  const runs: CheckRun[] = []
  const parallelLocations = Math.max(1, Math.floor(limits.concurrency / Math.max(1, limits.perLocationConcurrency)))
  await mapLimit([...byLocation.values()], parallelLocations, (list) =>
    mapLimit(list, limits.perLocationConcurrency, async (c) => {
      const a = assets.get(c.cfg.assetId)!
      const ag = agents.get(c.cfg.assetId)
      const facts: AgentFacts | null = ag
        ? { lastCheckinAt: ag.checkin, nextCheckinSec: ag.next_sec, metricsAt: ag.metrics_at, disks: ag.disks, updatesAt: ag.updates_at, pendingReboot: ag.pending, lastInstallAt: ag.last_install, newestHotfixOn: ag.hotfix }
        : null
      const started = clock()
      const r = await runCheck({ cfg: c.cfg, assetType: a.type, ip: a.ip, tcpPort: a.port, agent: facts }, deps.probes, started)
      runs.push({ checkId: c.cfg.id, at: new Date(clock()).toISOString(), outcome: r.outcome, detail: r.detail.slice(0, 300), evidenceAt: r.evidenceAt ?? null, durationMs: Math.max(0, clock() - started), reset: r.reset })
    }))

  // State machine.
  const now = clock()
  const runOf = new Map(runs.map((r) => [r.checkId, r]))
  const updated: CheckStateRow[] = []
  const all = checks.map((c) => {
    const r = runOf.get(c.cfg.id)
    if (!r) return { cfg: c.cfg, row: c.row }
    const after = applyRun(c.row, c.cfg, r)
    const s = schedule(c.cfg, after, r.outcome, now, rand)
    const row = { ...after, nextDueAt: s.nextDueAt, backoff: s.backoff }
    updated.push(row)
    return { cfg: c.cfg, row }
  })

  // Correlation.
  const carried = new Map(snap.devices.map((d) => [d.a, d]))
  const devices: DeviceInfo[] = snap.assets.map((a) => {
    const c = carried.get(a.id)
    return { id: a.id, locationId: a.loc, parents: a.parents ?? [], uplink: a.uplink, name: a.name, locationCode: a.lc, cameraCount: a.cams ?? 0,
      rootSince: c?.rs ?? null, attachedRoot: c?.at ?? null, graceUntil: c?.gu ?? null, heldSince: c?.hs ?? null, lastFailAt: c?.lf ?? null, failSince: c?.fs ?? null }
  })
  const maintenance: MaintenanceHit[] = snap.maintenance.map((m) => ({ assetId: m.asset, windowId: m.window, includeDependants: m.dep }))
  const openIncidents: OpenIncident[] = snap.incidents.map((i) => ({ id: i.id, rootAssetId: i.root, alert: i.alert, affectedCount: i.affected, cameraCount: i.cams, title: i.title, cause: i.cause, windowEndedAt: i.we ?? null, notBackCount: i.nb ?? 0, openedAt: i.oa ?? null }))
  const ev = evaluate({ now, devices, checks: all, maintenance, openIncidents, policy: deps.policy })
  const payload = buildPayload(snap, runs, updated, ev)
  const applied = (await fenced(deps, 'mon_worker_apply', { p_org: orgId, p_payload: payload })) as { devices?: number } | null
  if (ev.issues.length) deps.log?.({ event: 'central_topology_issues', org: orgId, issues: ev.issues.slice(0, 20) })
  return {
    org: orgId, checksRun: runs.length, devicesWritten: Number(applied?.devices ?? payload.devices.length), opened: ev.incidents.open.length,
    closed: ev.incidents.close.length, released: ev.incidents.release.length, ms: Date.now() - t0, issues: ev.issues.length,
  }
}

export function buildPayload(snap: Snapshot, runs: CheckRun[], updated: CheckStateRow[], ev: Evaluation) {
  const previous = new Map<string, DeviceEval>(snap.devices.map((d) => [d.a, {
    assetId: d.a, locationId: d.loc, state: d.state, display: d.display, cause: d.cause, reason: d.reason, evidenceAt: d.ev, freshUntil: d.fu,
    suppressedBy: d.sb, via: d.via, maintenanceWindowId: d.mw, checks: d.checks ?? [], rootSince: d.rs ?? null, period: d.ps ?? d.display,
    attachedRoot: d.at ?? null, graceUntil: d.gu ?? null, heldSince: d.hs ?? null, lastFailAt: d.lf ?? null, failSince: d.fs ?? null,
  }]))
  const changed = [...ev.devices.values()].filter((d) => !sameDevice(previous.get(d.assetId), d))
  const removed = [...previous.keys()].filter((id) => !ev.devices.has(id))
  return {
    results: runs.map((r) => ({ c: r.checkId, at: r.at, o: r.outcome, d: r.detail, ms: r.durationMs })),
    checks: updated.map((s) => ({ c: s.checkId, state: s.state, reason: s.reason.slice(0, 500), ev: s.evidenceAt, since: s.stateSince, cf: s.consecutiveFail, co: s.consecutiveOk, lo: s.lastOutcome, ld: s.lastDetail?.slice(0, 300) ?? null, run: s.lastRunAt, due: s.nextDueAt, bo: s.backoff })),
    devices: changed.map((d) => ({ a: d.assetId, loc: d.locationId, state: d.state, display: d.display, cause: d.cause, reason: d.reason.slice(0, 1000), ev: d.evidenceAt, fu: d.freshUntil, sb: d.suppressedBy, via: d.via, mw: d.maintenanceWindowId, rs: d.rootSince, ps: d.period, at: d.attachedRoot, gu: d.graceUntil, hs: d.heldSince, lf: d.lastFailAt, fs: d.failSince, checks: d.checks.map((c) => ({ ...c, reason: c.reason.slice(0, 300) })) })),
    removed,
    incidents: ev.incidents,
    // Review findings 1 and 3: checks to run at the next tick (dependants of a parent that recovered; held roots at the end of a window).
    recheck: ev.recheck,
  }
}

/** One tick over every organisation with enabled checks. An organisation that fails does not stop the others. */
export async function runCentralTick(deps: CentralDeps): Promise<TickReport[]> {
  const orgs = ((await fenced(deps, 'mon_worker_orgs', {})) as string[] | null) ?? []
  const out: TickReport[] = []
  for (const org of orgs) {
    try {
      out.push(await runCentralOrg(deps, org))
    } catch (e) {
      deps.log?.({ event: 'central_org_failed', org, error: e })
    }
  }
  return out
}

/** Bounded retention (mon_worker_prune): results, periods, closed incidents, ended windows, gaps. */
export async function pruneCentral(deps: CentralDeps): Promise<Record<string, number>> {
  return ((await fenced(deps, 'mon_worker_prune', {})) as Record<string, number> | null) ?? {}
}
