// M-1: correlation (pure, deterministic). From the checks' states and the dependency topology it decides each device's state, which
// devices are "suppressed by parent", and the incidents (one per root cause). Rules: docs/drishti/central-monitoring.md section 4.
//
//   Topology. A device's parents are its explicit network dependencies (asset_dependencies, kind 'network'); a device without one
//   depends on its location's uplink (locations.uplink_asset_id: the WAN / SD-WAN edge / router), unless it is that uplink. Edges that
//   would close a cycle are refused: explicit ones by the database, implicit ones here (dropped and reported in `issues`).
//
//   Device state (own). No enabled check: UNKNOWN (no_checks). Reachability NOT OK: NOT OK, cause host (an agent silent at the same
//   time is explained by it). Otherwise agent check-in NOT OK while the host answers (or is not checked): NOT OK, cause agent (a
//   different cause from a host that is down). Any other check NOT OK: NOT OK, cause check. Else the worst of STALE > UNKNOWN > OK.
//
//   Correlation (fix round 1, review finding 1: decisions are never taken from a partial, jittered view). For every device whose own
//   problem a parent could explain (cause host or agent, or no current evidence: UNKNOWN / STALE), its ancestors are looked at:
//     * an ancestor DOWN (NOT OK, cause host): the device is "suppressed by parent", UNKNOWN, linked to the root (the topmost DOWN
//       device of that chain) and the nearest DOWN parent;
//     * an ancestor IN DOUBT (its reachability is failing but not confirmed yet, STALE, or failed with no confirmed state): the device
//       is held as UNKNOWN (cause parent, "waiting for <parent>"): it is not a root while the parent's own evidence is still coming in;
//     * held for at most the HOLD LIMIT (round 2, N-2); after it the device is judged on its own, or, when many devices behind that parent
//       fail, they are ONE incident on the parent ("cannot be verified");
//     * a device explained by a DOWN root stays ATTACHED to it: when the root recovers, a device not back yet is held under the root's
//       incident (re-checked at once) for a RECOVERY GRACE, then counted there as "did not come back" (round 2, N-1 / N-5 / N-7).
//   A failure a parent cannot explain (cause check: disk, restart, certificate, recording) is never suppressed (finding 5).
//   A root candidate must be ACTIVELY failing (its last result a failure) and, when its failure is one a parent could explain, stay a
//   candidate until every ancestor has a result taken after it became one (forced at once) and a settle time has passed (the longest
//   ancestor reachability interval, capped at 120 s, + one tick). What the seeded tests show for real timings is stated in
//   docs/drishti/central-monitoring.md section 4.9 (and nothing more is claimed).
//
//   Incidents close only on POSITIVE evidence (finding 2): the root OK again (recovered), the root now explained by a parent (merged), or
//   the device gone (removed). A root that turns STALE or UNKNOWN keeps its incident open, and so does a root with devices behind it still
//   not back; an incident about a device's own check stays open while that check is NOT OK (round 2, N-6).
//
//   Maintenance. A device inside an active window shows MAINTENANCE (its state is still recorded). A root inside a window opens its
//   incident HELD (no alert). When the window is over (finding 3) the incident is marked, the root and its dependants are re-checked at
//   once, and the incident alerts only on a FAILURE taken after the window ended; a pass closes it as never alerted.
import { effectiveState } from '@/lib/central/state-machine'
import type { Cause, CheckConfig, CheckKind, CheckStateRow, DisplayState, EffectiveState } from '@/lib/central/types'
import { KIND_LABELS } from '@/lib/central/types'

export type TopologyAsset = {
  id: string
  locationId: string | null
  /** Explicit network parents (asset_dependencies). */
  parents: string[]
  /** The location's uplink asset, or null. */
  uplink: string | null
}

export type Topology = { parents: Map<string, string[]>; issues: string[] }

/** True when making `parent` a parent of `child` would close a cycle in `parents`. */
export function wouldCycle(parents: ReadonlyMap<string, readonly string[]>, child: string, parent: string): boolean {
  if (child === parent) return true
  const seen = new Set<string>()
  const stack = [parent]
  while (stack.length) {
    const x = stack.pop()!
    if (x === child) return true
    if (seen.has(x)) continue
    seen.add(x)
    for (const p of parents.get(x) ?? []) stack.push(p)
  }
  return false
}

/**
 * The parents of every device, cycle-free. Explicit edges first (in id order, so the result never depends on input order); an edge that
 * would close a cycle, or names an unknown device, is dropped and reported. Then the implicit uplink edges, under the same rule.
 */
export function buildTopology(assets: readonly TopologyAsset[]): Topology {
  const known = new Set(assets.map((a) => a.id))
  const sorted = [...assets].sort((a, b) => a.id.localeCompare(b.id))
  const parents = new Map<string, string[]>()
  const issues: string[] = []
  for (const a of sorted) parents.set(a.id, [])
  for (const a of sorted) {
    for (const p of [...new Set(a.parents)].sort()) {
      if (!known.has(p)) continue // a parent outside this set (switched off, archived): no edge
      if (wouldCycle(parents, a.id, p)) {
        issues.push(`dependency ${a.id} -> ${p} refused: it would make a cycle`)
        continue
      }
      parents.get(a.id)!.push(p)
    }
  }
  for (const a of sorted) {
    if (a.parents.some((p) => known.has(p))) continue
    if (!a.uplink || a.uplink === a.id || !known.has(a.uplink)) continue
    if (wouldCycle(parents, a.id, a.uplink)) {
      issues.push(`location uplink ${a.uplink} not used for ${a.id}: it would make a cycle`)
      continue
    }
    parents.get(a.id)!.push(a.uplink)
  }
  return { parents, issues }
}

export type CheckView = { kind: CheckKind; state: EffectiveState; reason: string; evidenceAt: string | null }
export type OwnState = { state: EffectiveState; cause: Cause; reason: string; evidenceAt: string | null; freshUntil: string | null; checks: CheckView[]; last: LastRun | null }

const RANK: Record<EffectiveState, number> = { ok: 0, unknown: 1, stale: 2, not_ok: 3 }

/** The last result of the check that decides a device's state (null when it never ran). */
export type LastRun = { outcome: CheckStateRow['lastOutcome']; at: string | null }

/** A device's own state from its enabled checks (before correlation). */
export function deviceOwnState(checks: readonly { cfg: CheckConfig; row: CheckStateRow }[], now: number): OwnState {
  if (checks.length === 0) return { state: 'unknown', cause: 'no_checks', reason: 'No check is enabled for this device.', evidenceAt: null, freshUntil: null, checks: [], last: null }
  const views = [...checks]
    .sort((a, b) => a.cfg.kind.localeCompare(b.cfg.kind))
    .map(({ cfg, row }) => ({ cfg, row, eff: effectiveState(row, cfg, now) }))
  const out: CheckView[] = views.map(({ cfg, eff }) => ({ kind: cfg.kind, state: eff.state, reason: eff.reason, evidenceAt: eff.evidenceAt }))
  const of = (k: CheckKind) => views.find((v) => v.cfg.kind === k)
  const reach = of('reachability')
  const beat = of('agent_heartbeat')
  const failing = views.filter((v) => v.eff.state === 'not_ok')
  const lastOf = (v: (typeof views)[number]): LastRun => ({ outcome: v.row.lastOutcome, at: v.row.lastRunAt })
  const pick = (v: (typeof views)[number], cause: Cause, reason: string): OwnState =>
    ({ state: v.eff.state, cause, reason, evidenceAt: v.eff.evidenceAt, freshUntil: v.eff.freshUntil, checks: out, last: lastOf(v) })
  if (reach?.eff.state === 'not_ok') {
    const note = beat && beat.eff.state === 'not_ok' ? ' The agent is silent too: explained by the host not answering.' : ''
    return pick(reach, 'host', `Not reachable: ${reach.eff.reason}${note}`)
  }
  if (beat?.eff.state === 'not_ok') {
    const host = reach?.eff.state === 'ok' ? 'while the host answers' : 'and host reachability is not checked'
    return pick(beat, 'agent', `Agent not checking in ${host}: ${beat.eff.reason}`)
  }
  if (failing.length > 0) {
    const list = failing.map((v) => `${KIND_LABELS[v.cfg.kind]}: ${v.eff.reason}`).join(' ')
    const oldest = failing.reduce((a, b) => ((a.eff.evidenceAt ?? '') <= (b.eff.evidenceAt ?? '') ? a : b))
    // The newest result among the failing checks says whether the problem is still being seen.
    const newest = failing.reduce((a, b) => ((a.row.lastRunAt ?? '') >= (b.row.lastRunAt ?? '') ? a : b))
    return { ...pick(oldest, 'check', list), last: lastOf(newest) }
  }
  const worst = views.reduce((a, b) => (RANK[b.eff.state] > RANK[a.eff.state] ? b : a))
  if (worst.eff.state === 'ok') {
    // Every check is OK: the evidence is as old as the oldest check's, and it stays fresh as long as all of them do.
    const evidenceAt = views.map((v) => v.eff.evidenceAt ?? '').sort()[0] || null
    const freshUntil = views.map((v) => v.eff.freshUntil ?? '').sort()[0] || null
    return { state: 'ok', cause: 'none', reason: 'Every enabled check is OK.', evidenceAt, freshUntil, checks: out, last: lastOf(reach ?? views[0]) }
  }
  const problems = views.filter((v) => v.eff.state === worst.eff.state).map((v) => `${KIND_LABELS[v.cfg.kind]}: ${v.eff.reason}`).join(' ')
  return { state: worst.eff.state, cause: 'none', reason: problems, evidenceAt: worst.eff.evidenceAt, freshUntil: worst.eff.freshUntil, checks: out, last: lastOf(worst) }
}

export type DeviceInfo = TopologyAsset & {
  name: string
  locationCode: string | null
  cameraCount: number
  /** Carried from the device's last evaluation (mon_device_state): since when it is a root candidate. */
  rootSince?: string | null
  /** Carried: the DOWN root it was last explained by (it stays attached to that root's incident while it comes back). */
  attachedRoot?: string | null
  /** Carried: until when it may come back after its root recovered, without an incident of its own. */
  graceUntil?: string | null
  /** Carried: since when it is held because a parent cannot be verified. */
  heldSince?: string | null
  /** Carried: when its reachability or agent check last failed (the common-cause window, round 3). */
  lastFailAt?: string | null
}

/** What a device's state period is recorded as (availability): its shown state, or "suppressed" (unknown because of a parent). */
export type PeriodState = DisplayState | 'suppressed'

export type DeviceEval = {
  assetId: string
  locationId: string | null
  state: EffectiveState
  display: DisplayState
  cause: Cause
  reason: string
  evidenceAt: string | null
  freshUntil: string | null
  /** The root cause device (DOWN, recovered with dependants not back, or unverifiable with many failing), or the parent waited for. */
  suppressedBy: string | null
  /** The nearest DOWN (or doubtful) parent. */
  via: string | null
  maintenanceWindowId: string | null
  checks: CheckView[]
  /** Since when it is a root candidate (kept while it is only held, so a flapping parent cannot restart the wait). */
  rootSince: string | null
  period: PeriodState
  attachedRoot: string | null
  graceUntil: string | null
  heldSince: string | null
  lastFailAt: string | null
}

export type OpenIncident = {
  id: string; rootAssetId: string; alert: 'alerting' | 'held'; affectedCount: number; cameraCount: number; title: string; cause: string
  /** Set when the window that held the incident was first seen over (fresh checks are forced then). */
  windowEndedAt?: string | null
  /** Members whose recovery grace ran out without them coming back (round 3, P-3). */
  notBackCount?: number
}
export type MaintenanceHit = { assetId: string; windowId: string; includeDependants: boolean }

export type IncidentOps = {
  open: { rootAssetId: string; locationId: string | null; cause: Cause; title: string; held: boolean; windowId: string | null; affectedCount: number; cameraCount: number; affected: string[]; notBackCount: number }[]
  update: { id: string; title: string; affectedCount: number; cameraCount: number; affected: string[]; cause: Cause; notBackCount: number }[]
  release: { id: string }[]
  /** Held incidents whose window is now over: the time is recorded and the root and its dependants are re-checked at once. */
  windowEnded: { id: string }[]
  close: { id: string; reason: 'recovered' | 'merged' | 'removed'; mergedIntoRoot: string | null }[]
}

/**
 * Time limits of correlation (fix round 2), stated and bounded (``centralPolicy``): ``recoveryGraceMs`` how long the devices behind a
 * recovered root may take to come back while still counted under the root's incident (review N-1); ``holdLimitMs`` the longest a device
 * is held because a parent cannot be verified before it is judged on its own (review N-2), also the longest a held incident waits for a
 * result after its window ended (review N-3).
 */
export type CorrelationPolicy = { recoveryGraceMs: number; holdLimitMs: number }
export const POLICY_BOUNDS = { recoveryGraceSec: { min: 60, max: 3600 }, holdLimitSec: { min: 120, max: 3600 } } as const
export const DEFAULT_POLICY: CorrelationPolicy = { recoveryGraceMs: 900_000, holdLimitMs: 600_000 }

/**
 * The policy from the environment (CENTRAL_RECOVERY_GRACE_SEC, CENTRAL_HOLD_LIMIT_SEC), clamped to its bounds, with a warning for every
 * value that was clamped or ignored (round 3, P-4: the worker logs them once at start, so an operator sees what was really taken).
 */
export function centralPolicyReport(env: Record<string, string | undefined>): { policy: CorrelationPolicy; warnings: string[] } {
  const warnings: string[] = []
  const pick = (name: string, b: { min: number; max: number }, d: number) => {
    const v = env[name]
    if (v === undefined || v.trim() === '') return d
    const n = Number(v)
    if (!Number.isFinite(n)) {
      warnings.push(`${name}="${v.slice(0, 20)}" is not a number: the default ${d / 1000} s is used.`)
      return d
    }
    const c = Math.min(b.max, Math.max(b.min, Math.round(n)))
    if (c !== n) warnings.push(`${name}=${v.slice(0, 20)} is outside ${b.min}..${b.max} s: ${c} s is used.`)
    return c * 1000
  }
  return {
    policy: {
      recoveryGraceMs: pick('CENTRAL_RECOVERY_GRACE_SEC', POLICY_BOUNDS.recoveryGraceSec, DEFAULT_POLICY.recoveryGraceMs),
      holdLimitMs: pick('CENTRAL_HOLD_LIMIT_SEC', POLICY_BOUNDS.holdLimitSec, DEFAULT_POLICY.holdLimitMs),
    },
    warnings,
  }
}

/** The policy only (see centralPolicyReport). */
export function centralPolicy(env: Record<string, string | undefined>): CorrelationPolicy {
  return centralPolicyReport(env).policy
}
export type EvaluationInput = {
  now: number
  devices: readonly DeviceInfo[]
  checks: readonly { cfg: CheckConfig; row: CheckStateRow }[]
  maintenance: readonly MaintenanceHit[]
  openIncidents: readonly OpenIncident[]
  policy?: Partial<CorrelationPolicy>
}

/** `recheck`: checks to run at once (dependants of a root that recovered; ancestors of a new candidate; held roots at a window's end). */
export type Evaluation = { devices: Map<string, DeviceEval>; roots: string[]; incidents: IncidentOps; recheck: string[]; issues: string[] }

/** At most this many affected device ids are kept with an incident (the count is exact). */
export const AFFECTED_SAMPLE = 50
/** One worker tick: added to settle times so a parent's next result has landed. */
export const SETTLE_TICK_MS = 15_000
/** The settle wait is never longer than this (plus one tick), whatever the ancestors' intervals (review N-4). */
export const SETTLE_CAP_MS = 120_000
/**
 * Round 3 (review P-2), the common-cause rule: when at least COMMON_MIN of the units directly behind a parent (each direct child, or its
 * whole subtree when it is a parent itself), and at least COMMON_RATIO of them, failed a reachability or agent check within the hold limit
 * (or are a common cause themselves), they share one cause: the topmost such parent is the root of every device behind it that is not OK,
 * whatever the parent's own check says (down, flapping, lossy, unrunnable or even OK).
 */
export const COMMON_MIN = 3
export const COMMON_RATIO = 0.5

const ms = (s: string | null | undefined) => (s ? Date.parse(s) : NaN)
const iso = (t: number) => new Date(t).toISOString()
const OWN_CHECK_KINDS = new Set<CheckKind>(['disk_free', 'pending_reboot', 'patch_age', 'cert_expiry', 'recording_health'])

export function evaluate(input: EvaluationInput): Evaluation {
  const now = input.now
  const policy: CorrelationPolicy = { ...DEFAULT_POLICY, ...input.policy }
  const topo = buildTopology(input.devices)
  const byId = new Map(input.devices.map((d) => [d.id, d]))
  const checksOf = new Map<string, { cfg: CheckConfig; row: CheckStateRow }[]>()
  for (const c of input.checks) {
    if (!byId.has(c.cfg.assetId)) continue
    const list = checksOf.get(c.cfg.assetId) ?? []
    list.push(c)
    checksOf.set(c.cfg.assetId, list)
  }
  const own = new Map<string, OwnState>()
  for (const d of input.devices) own.set(d.id, deviceOwnState(checksOf.get(d.id) ?? [], now))
  const reachOf = (id: string) => (checksOf.get(id) ?? []).find((c) => c.cfg.kind === 'reachability')
  const openByRoot = new Map(input.openIncidents.map((i) => [i.rootAssetId, i]))

  /** DOWN: confirmed NOT OK because the host does not answer. */
  const down = (id: string) => {
    const o = own.get(id)
    return o?.state === 'not_ok' && o.cause === 'host'
  }
  /** IN DOUBT: its reachability says something may be wrong but nothing is confirmed (failing, could not run, stale, or failed with no state). */
  const doubtful = (id: string) => {
    const r = reachOf(id)
    if (!r || down(id)) return false
    const eff = effectiveState(r.row, r.cfg, now).state
    if (eff === 'stale') return true
    if (r.row.consecutiveFail > 0 && r.row.lastOutcome === 'fail') return true
    // Its check could not run last time: what it said before is not being confirmed (a reachability that never had evidence and cannot
    // run, e.g. no address, tells nothing and is passed over).
    if (r.row.lastOutcome === 'error' && r.row.state !== 'unknown') return true
    return eff === 'unknown' && r.row.lastOutcome === 'fail'
  }
  /** A check of its own (not reachability or agent check-in) is NOT OK or has no current evidence (review N-6). */
  const ownCheckFailing = (id: string) =>
    (checksOf.get(id) ?? []).some((c) => OWN_CHECK_KINDS.has(c.cfg.kind) && ['not_ok', 'stale'].includes(effectiveState(c.row, c.cfg, now).state) && c.row.state === 'not_ok')
  const ancestorsOf = (id: string): string[] => {
    const out: string[] = []
    const seen = new Set<string>([id])
    let level = [...(topo.parents.get(id) ?? [])]
    while (level.length) {
      const next: string[] = []
      for (const p of level) {
        if (seen.has(p)) continue
        seen.add(p)
        out.push(p)
        next.push(...(topo.parents.get(p) ?? []))
      }
      level = next
    }
    return out // breadth first, nearest first
  }
  const ancestors = new Map<string, string[]>()
  const anc = (id: string) => ancestors.get(id) ?? (ancestors.set(id, ancestorsOf(id)), ancestors.get(id)!)
  /** The root of a DOWN device: the topmost DOWN device above it (through DOWN ancestors only). */
  const rootOf = (id: string): string => {
    let cur = id
    for (let i = 0; i < input.devices.length + 1; i++) {
      const up = anc(cur).find(down)
      if (!up) return cur
      cur = up
    }
    return cur
  }
  const label = (id: string) => {
    const d = byId.get(id)
    return d ? `${d.name}${d.locationCode ? ` (${d.locationCode})` : ''}` : 'a device no longer monitored'
  }

  // Maintenance: direct hits, and the dependants (descendants) of windows that include them.
  const windowOf = new Map<string, string>()
  const children = new Map<string, string[]>()
  for (const [c, ps] of topo.parents) for (const p of ps) children.set(p, [...(children.get(p) ?? []), c])
  const descendants = (id: string): string[] => {
    const out: string[] = []
    const stack = [...(children.get(id) ?? [])]
    const seen = new Set<string>()
    while (stack.length) {
      const x = stack.pop()!
      if (seen.has(x)) continue
      seen.add(x)
      out.push(x)
      stack.push(...(children.get(x) ?? []))
    }
    return out
  }
  for (const h of [...input.maintenance].sort((a, b) => a.windowId.localeCompare(b.windowId))) {
    if (!byId.has(h.assetId)) continue
    if (!windowOf.has(h.assetId)) windowOf.set(h.assetId, h.windowId)
    if (!h.includeDependants) continue
    for (const x of descendants(h.assetId)) if (!windowOf.has(x)) windowOf.set(x, h.windowId)
  }

  const recheck = new Set<string>()
  const recheckCheck = (c: { cfg: CheckConfig; row: CheckStateRow }) => {
    if (!c.row.nextDueAt || ms(c.row.nextDueAt) > now) recheck.add(c.cfg.id)
  }
  const recheckDevice = (id: string) => {
    for (const c of checksOf.get(id) ?? []) recheckCheck(c)
  }
  const minutes = (t: number) => `${Math.max(1, Math.round(t / 60_000))} min`

  // Round 3 (P-2): the common-cause rule, on a window of recent failures (carried in last_fail_at), not on one tick's view.
  const watchedKind = (k: CheckKind) => k === 'reachability' || k === 'agent_heartbeat'
  const lastFail = new Map<string, number>()
  for (const d of input.devices) {
    let tf = ms(d.lastFailAt)
    for (const c of checksOf.get(d.id) ?? []) {
      if (watchedKind(c.cfg.kind) && c.row.lastOutcome === 'fail') {
        const at = ms(c.row.lastRunAt)
        if (Number.isFinite(at) && !(at <= tf)) tf = at
      }
    }
    if (Number.isFinite(tf)) lastFail.set(d.id, tf)
  }
  const watched = (x: string) => (checksOf.get(x) ?? []).some((c) => watchedKind(c.cfg.kind))
  const failedRecently = (x: string) => { const tf = lastFail.get(x); return tf !== undefined && now - tf <= policy.holdLimitMs }
  // Counted in units, bottom-up: each direct child of p is ONE unit (the child itself, or its whole subtree when the child is a parent).
  // A unit is troubled when the device failed recently, or when its own subtree is a common cause. So a failure concentrated under one
  // switch makes that switch the common cause, never the uplink above it (a switch with 20 devices is one unit of the uplink).
  const commonCause = new Set<string>()
  const ccMemo = new Map<string, boolean>()
  const hasWatched = new Map<string, boolean>()
  const unitWatched = (x: string): boolean => {
    if (hasWatched.has(x)) return hasWatched.get(x)!
    hasWatched.set(x, false)
    const v = watched(x) || (children.get(x) ?? []).some(unitWatched)
    hasWatched.set(x, v)
    return v
  }
  const isCommonCause = (p: string): boolean => {
    if (ccMemo.has(p)) return ccMemo.get(p)!
    ccMemo.set(p, false) // the topology is acyclic; this only guards a malformed input
    const units = [...new Set(children.get(p) ?? [])].filter((c) => byId.has(c) && unitWatched(c))
    const troubled = units.filter((c) => failedRecently(c) || ((children.get(c) ?? []).length > 0 && isCommonCause(c))).length
    const v = troubled >= COMMON_MIN && troubled >= COMMON_RATIO * units.length
    ccMemo.set(p, v)
    return v
  }
  for (const p of children.keys()) if (byId.has(p) && isCommonCause(p)) commonCause.add(p)
  const devices = new Map<string, DeviceEval>()
  for (const d of [...input.devices].sort((a, b) => a.id.localeCompare(b.id))) {
    const o = own.get(d.id)!
    const mw = windowOf.get(d.id) ?? null
    const activelyFailing = o.state === 'not_ok' && o.last?.outcome === 'fail'
    // A parent explains a host or agent problem, or the lack of current evidence; never a check of the device's own (finding 5).
    const explainable = o.state !== 'ok' && o.cause !== 'check'
    let e: DeviceEval = {
      assetId: d.id, locationId: d.locationId, state: o.state, display: o.state, cause: o.cause, reason: o.reason, evidenceAt: o.evidenceAt,
      freshUntil: o.freshUntil, suppressedBy: null, via: null, maintenanceWindowId: mw, checks: o.checks, rootSince: null, period: o.state,
      attachedRoot: null, graceUntil: null, heldSince: null, lastFailAt: lastFail.has(d.id) ? iso(lastFail.get(d.id)!) : null,
    }
    const keepRootSince = () => (activelyFailing ? (d.rootSince ?? iso(now)) : null)
    if (explainable) {
      const list = anc(d.id)
      const near = list.find(down)
      const attached = d.attachedRoot ?? null
      const graceEnd = ms(d.graceUntil)
      // The root: the topmost DOWN device of the chain, or the topmost common-cause parent (round 3), whichever is higher up.
      const downRoot = near ? rootOf(near) : null
      const cc = [...list].reverse().find((p) => commonCause.has(p)) ?? null
      const root = downRoot && cc ? (list.indexOf(cc) > list.indexOf(downRoot) ? cc : downRoot) : (downRoot ?? cc)
      if (root) {
        // 1. Explained by a DOWN ancestor, or by a common cause behind a parent: suppressed, attached to that root.
        const ro = own.get(root)!
        const isDown = root === downRoot
        e = { ...e, state: 'unknown', display: 'unknown', cause: 'parent', suppressedBy: root, via: near ?? root, evidenceAt: isDown ? ro.evidenceAt : e.evidenceAt, freshUntil: isDown ? ro.freshUntil : e.freshUntil, attachedRoot: root,
          reason: isDown
            ? `Not known while ${label(root)} is NOT OK: caused by ${label(root)}.${near !== root ? ' The nearest parent that is down is on the way to it.' : ''}`
            : `Not known: most devices behind ${label(root)} are failing together (a common cause there). Own result: ${o.reason}` }
      } else if (attached && (byId.has(attached) || openByRoot.has(attached) || (Number.isFinite(graceEnd) && now < graceEnd))) {
        // 2. Review N-1: its root recovered (or left) but the device is not back yet. It stays counted under the root's incident: within
        //    the grace "not back yet" (re-checked at once when the grace starts), after it "did not come back". Never an incident of its own.
        //    Review N-5: a root that was archived or lost its check keeps its devices for the grace too.
        const until = Number.isFinite(graceEnd) ? graceEnd : now + policy.recoveryGraceMs
        if (!Number.isFinite(graceEnd)) recheckDevice(d.id)
        // After the grace the device stays counted only under an incident that exists; otherwise it is judged on its own.
        const rootKnown = openByRoot.has(attached)
        if (now < until || rootKnown) {
          e = { ...e, state: 'unknown', display: 'unknown', cause: 'parent', suppressedBy: attached, via: attached, attachedRoot: attached, graceUntil: iso(until),
            reason: now < until
              ? `Not back yet after ${label(attached)} recovered (counted under its incident for up to ${minutes(policy.recoveryGraceMs)}). Own result: ${o.reason}`
              : `Did not come back after ${label(attached)} recovered (counted under its incident). Own result: ${o.reason}` }
        }
      } else {
        const doubt = list.find(doubtful)
        if (doubt) {
          // 3. A parent in doubt: held, but only for a bounded time (review N-2); the first-failure time is kept (no restart by flapping).
          const hs = ms(d.heldSince)
          const since = Number.isFinite(hs) ? hs : now
          if (now - since < policy.holdLimitMs) {
            e = { ...e, state: 'unknown', display: 'unknown', cause: 'parent', suppressedBy: doubt, via: doubt, heldSince: iso(since), rootSince: keepRootSince(),
              reason: `Not known yet: waiting for the evidence of ${label(doubt)}, which may be down (at most ${minutes(policy.holdLimitMs)}). Own result: ${o.reason}` }
          } else {
            e = { ...e, heldSince: iso(since), reason: `${label(doubt)} cannot be verified (no confirmed evidence for ${minutes(now - since)}): judged on its own. ${o.reason}` }
          }
        }
      }
    }
    devices.set(d.id, e)
  }

  // Round 3 (P-2): a common-cause parent with members out is a root of its own (one incident), unless something above explains it.
  const groupedRoots = new Set<string>()
  for (const p of commonCause) {
    if (devices.get(p)?.suppressedBy) continue
    if ([...devices.values()].some((x) => x.suppressedBy === p && x.cause === 'parent' && x.attachedRoot === p)) groupedRoots.add(p)
  }
  for (const e of devices.values()) {
    e.period = e.cause === 'parent' ? 'suppressed' : e.state
    if (e.maintenanceWindowId) {
      e.display = 'maintenance'
      e.period = 'maintenance'
    }
  }

  // Root candidates: NOT OK, not explained, still being seen failing (a NOT OK that is recovering opens nothing).
  const candidates = [...devices.values()].filter((e) => e.state === 'not_ok' && !e.suppressedBy && own.get(e.assetId)?.last?.outcome === 'fail')
  const settleMs = (id: string) => {
    if (own.get(id)?.cause === 'check') return 0 // nothing above explains it
    const intervals = anc(id).map((p) => reachOf(p)?.cfg.intervalSec ?? 0)
    const max = Math.max(0, ...intervals)
    return max > 0 ? Math.min(max * 1000, SETTLE_CAP_MS) + SETTLE_TICK_MS : 0
  }
  const roots: string[] = []
  for (const e of candidates) {
    const prev = ms(byId.get(e.assetId)?.rootSince)
    const since = Number.isFinite(prev) ? prev : now
    e.rootSince = iso(since)
    if (own.get(e.assetId)?.cause === 'check') {
      roots.push(e.assetId)
      continue
    }
    // Review N-4: every ancestor must have a result taken after the device became a candidate (forced at once), and the wait is capped.
    const stale = anc(e.assetId).map(reachOf).filter((c): c is { cfg: CheckConfig; row: CheckStateRow } => !!c && !(ms(c.row.lastRunAt) > since))
    for (const c of stale) recheckCheck(c)
    if (stale.length === 0 && now - since >= settleMs(e.assetId)) roots.push(e.assetId)
  }
  for (const p of groupedRoots) if (!roots.includes(p)) roots.push(p)

  const affected = new Map<string, string[]>()
  for (const e of devices.values()) if (e.cause === 'parent' && e.suppressedBy) affected.set(e.suppressedBy, [...(affected.get(e.suppressedBy) ?? []), e.assetId])
  const counted = (root: string) => (affected.get(root) ?? []).filter((x) => down(root) || groupedRoots.has(root) || devices.get(x)?.attachedRoot === root || openByRoot.has(root))
  const camerasUnder = (root: string) => {
    let n = byId.get(root)?.cameraCount ?? 0
    for (const a of counted(root)) n += byId.get(a)?.cameraCount ?? 0
    return n
  }
  const plural = (n: number) => `${n} device${n === 1 ? '' : 's'}`
  const title = (root: string) => {
    const e = devices.get(root)
    const n = counted(root).length
    if (!e) return `${label(root)}: no longer monitored`
    if (groupedRoots.has(root) && !down(root) && e.state !== 'ok') {
      const how = doubtful(root) ? 'it cannot be verified' : `it is ${e.display.toUpperCase()}`
      return `${label(root)}: ${plural(n)} behind it failing together (common cause; ${how})`
    }
    if (groupedRoots.has(root) && e.state === 'ok' && counted(root).some((x) => !ms(devices.get(x)?.graceUntil))) return `${label(root)}: ${plural(n)} behind it failing together (common cause; it answers)`
    if (e.state === 'ok' && n > 0) {
      const waiting = counted(root).some((x) => { const g = ms(devices.get(x)?.graceUntil); return Number.isFinite(g) && now < g })
      return `${label(root)}: recovered; ${plural(n)} behind it ${waiting ? 'not back yet' : 'did not come back'}`
    }
    if (e.state !== 'not_ok') return `${label(root)}: no current evidence (${e.display.toUpperCase()}); last seen failing${n > 0 ? `; ${plural(n)} behind it not known` : ''}`
    const what = e.cause === 'host' ? 'not reachable' : e.cause === 'agent' ? 'agent not checking in' : e.cause === 'check' ? 'check failing' : 'not known'
    return `${label(root)}: ${what}${n > 0 ? `; ${plural(n)} behind it not known` : ''}`
  }

  /** Members whose recovery grace ran out without them coming back (round 3, P-3: a machine-readable count for A-1). */
  const notBack = (root: string) => counted(root).filter((x) => { const g = ms(devices.get(x)?.graceUntil); return Number.isFinite(g) && now >= g }).length
  const ops: IncidentOps = { open: [], update: [], release: [], windowEnded: [], close: [] }
  for (const r of roots.sort()) {
    if (openByRoot.has(r)) continue
    const e = devices.get(r)!
    const list = counted(r).sort()
    const cause: Cause = groupedRoots.has(r) ? 'host' : e.cause
    ops.open.push({
      rootAssetId: r, locationId: e.locationId, cause, title: title(r), held: !!e.maintenanceWindowId, windowId: e.maintenanceWindowId,
      affectedCount: list.length, cameraCount: camerasUnder(r), affected: list.slice(0, AFFECTED_SAMPLE), notBackCount: notBack(r),
    })
  }
  for (const i of [...input.openIncidents].sort((a, b) => a.id.localeCompare(b.id))) {
    const e = devices.get(i.rootAssetId)
    if (!e) {
      ops.close.push({ id: i.id, reason: 'removed', mergedIntoRoot: null })
      continue
    }
    const list = counted(i.rootAssetId).sort()
    // Review N-6: an incident about the device's own check stays open while that check is still NOT OK, whatever its host does.
    const keepForCheck = i.cause === 'check' && ownCheckFailing(i.rootAssetId)
    // Close only on positive evidence: OK again with nothing behind it still out, or now explained by a DOWN parent.
    if (e.state === 'ok' && list.length === 0 && !keepForCheck) {
      ops.close.push({ id: i.id, reason: 'recovered', mergedIntoRoot: null })
      continue
    }
    if (e.suppressedBy && down(e.suppressedBy) && !keepForCheck) {
      ops.close.push({ id: i.id, reason: 'merged', mergedIntoRoot: rootOf(e.suppressedBy) })
      continue
    }
    if (e.suppressedBy && groupedRoots.has(e.suppressedBy) && !keepForCheck) {
      ops.close.push({ id: i.id, reason: 'merged', mergedIntoRoot: e.suppressedBy })
      continue
    }
    const t = keepForCheck && e.cause !== 'check' ? `${label(i.rootAssetId)}: check failing (its host is not answering now)` : title(i.rootAssetId)
    const cause = keepForCheck ? 'check' : groupedRoots.has(i.rootAssetId) ? 'host' : e.cause === 'parent' || e.cause === 'none' || e.cause === 'no_checks' ? (i.cause as Cause) : e.cause
    const nb = notBack(i.rootAssetId)
    if (i.affectedCount !== list.length || i.title !== t || i.cameraCount !== camerasUnder(i.rootAssetId) || i.cause !== cause || (i.notBackCount ?? 0) !== nb) {
      ops.update.push({ id: i.id, title: t, affectedCount: list.length, cameraCount: camerasUnder(i.rootAssetId), affected: list.slice(0, AFFECTED_SAMPLE), cause, notBackCount: nb })
    }
    // Held during the window. At its end: mark it and re-check the root and its dependants at once; alert only on a failure taken
    // after the end (a pass closes it, never alerted). Review N-3: no result at all within the hold limit after the end -> it alerts too.
    if (i.alert === 'held' && !e.maintenanceWindowId) {
      const ended = ms(i.windowEndedAt)
      if (!Number.isFinite(ended)) {
        ops.windowEnded.push({ id: i.id })
        recheckDevice(i.rootAssetId)
        for (const x of descendants(i.rootAssetId)) recheckDevice(x)
      } else {
        const last = own.get(i.rootAssetId)?.last
        const failedAfter = e.state === 'not_ok' && last?.outcome === 'fail' && ms(last.at) > ended
        // Only when no usable result (a pass or a failure) was taken after the end: a passing root that is still closing is left alone.
        const usableAfter = ms(last?.at) > ended && last?.outcome !== 'error'
        const silentTooLong = e.state !== 'ok' && !usableAfter && now - ended >= policy.holdLimitMs
        // Round 3 (P-1): the root recovered but devices behind it did not come back within their grace: that is news, it alerts.
        if (failedAfter || silentTooLong || nb > 0) ops.release.push({ id: i.id })
      }
    }
  }
  return { devices, roots, incidents: ops, recheck: [...recheck].sort(), issues: topo.issues }
}

/** Same device evaluation? (The worker writes only the devices that changed.) */
export function sameDevice(a: DeviceEval | undefined, b: DeviceEval): boolean {
  if (!a) return false
  return a.state === b.state && a.display === b.display && a.cause === b.cause && a.reason === b.reason && a.evidenceAt === b.evidenceAt &&
    a.freshUntil === b.freshUntil && a.suppressedBy === b.suppressedBy && a.via === b.via && a.maintenanceWindowId === b.maintenanceWindowId &&
    a.locationId === b.locationId && a.rootSince === b.rootSince && a.period === b.period && a.attachedRoot === b.attachedRoot &&
    a.graceUntil === b.graceUntil && a.heldSince === b.heldSince && a.lastFailAt === b.lastFailAt && JSON.stringify(a.checks) === JSON.stringify(b.checks)
}
