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
//     * held for at most the HOLD LIMIT (round 2, N-2); after it the device is judged on its own;
//     * a COMMON CAUSE (round 3, made a rule about coincidence in round 4): units behind a parent that STARTED failing together are ONE
//       incident (cause `common`), on the topmost of an unbroken chain of DOWN / common-cause parents and of parents above them whose own
//       failure began with it (see COMMON_MIN and rootWalk); a grouped root waits for its ancestors and the settle time like any root;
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
//   not back; a grouped incident (cause common) closes once every device behind it is back and the root has no failing evidence of its
//   own (round 4, R3-5: an unchecked switch); an incident about a device's own check stays open while that check is NOT OK (round 2, N-6).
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
  /** Carried: when its current failure episode began (round 4: failures less than the hold limit apart are one episode). */
  failSince?: string | null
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
  failSince: string | null
}

/**
 * The cause of an incident: the root's own (host, agent, check), or `common` (round 4, review R3-7): devices behind the root failed
 * together while the root itself is not confirmed down (it answers, is unchecked, flaps or cannot be verified).
 */
export type IncidentCause = 'host' | 'agent' | 'check' | 'common'

export type OpenIncident = {
  id: string; rootAssetId: string; alert: 'alerting' | 'held'; affectedCount: number; cameraCount: number; title: string; cause: string
  /** Set when the window that held the incident was first seen over (fresh checks are forced then). */
  windowEndedAt?: string | null
  /** Members whose recovery grace ran out without them coming back (round 3, P-3). */
  notBackCount?: number
  /** When it opened (round 5: the anchor of its group, G2). */
  openedAt?: string | null
}
export type MaintenanceHit = { assetId: string; windowId: string; includeDependants: boolean }

export type IncidentOps = {
  open: { rootAssetId: string; locationId: string | null; cause: IncidentCause; title: string; held: boolean; windowId: string | null; affectedCount: number; cameraCount: number; affected: string[]; notBackCount: number }[]
  update: { id: string; title: string; affectedCount: number; cameraCount: number; affected: string[]; cause: IncidentCause; notBackCount: number }[]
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
 * The common-cause rule (round 3, review P-2; a rule about COINCIDENCE since round 4; simplified in round 5, review R4-1 / R4-2). The
 * units directly behind a parent are its direct children (a child that is a parent counts as one unit, with its whole subtree). A unit is
 * TROUBLED when its reachability or agent check failed within RECENT_FAIL_MS (or it is a common cause itself); its START is when its
 * current failure episode began (fail_since). Troubled units form RUNS: sorted by start, a unit belongs to the run before it when it
 * started at most COINCIDENCE_MS + its own detection time (its slowest reachability / agent interval, DETECT_FACTOR) after the previous
 * start. A run with a gap longer than that is a separate event. See the invariants at the top of evaluate() and
 * docs/drishti/central-monitoring.md section 4 rule 4.
 */
export const COMMON_MIN = 3
export const COMMON_RATIO = 0.5
/** Failures of different units that start within this time of each other (plus the later one's detection time) are one event. */
export const COINCIDENCE_MS = 180_000
/** A unit's detection time: its slowest reachability / agent interval times this (the scheduler's jitter is at most 10 %). */
export const DETECT_FACTOR = 1.2
/** A unit counts as troubled while its last failure is at most this old (round 4: the hold limit kept units troubled long after they were back). */
export const RECENT_FAIL_MS = 300_000
/** A failure that started this long before an incident opened (the hold limit + one window) is not part of it (G2). */
export const OLD_MS = (p: CorrelationPolicy) => p.holdLimitMs + COINCIDENCE_MS

/** G5: how bad an incident's cause is (check is its own kind and never ranked against the others). */
const CAUSE_RANK: Record<string, number> = { agent: 1, common: 2, host: 3 }
const ms = (s: string | null | undefined) => (s ? Date.parse(s) : NaN)
const iso = (t: number) => new Date(t).toISOString()
const OWN_CHECK_KINDS = new Set<CheckKind>(['disk_free', 'pending_reboot', 'patch_age', 'cert_expiry', 'recording_health'])

/**
 * Round 5 (review R4-1..R4-5): incident grouping as ONE rule with stated invariants, in place of the round-3/4 special cases (busiest
 * window, late joins, "intermittent" groups, all removed). Terms: a UNIT, TROUBLED, its START and RUNS are defined above COMMON_MIN. An
 * incident is LIVE while its cause is common, or its root is DOWN, in doubt or still in its failure episode; its ANCHOR is when it opened,
 * or its root's own episode began if that was earlier. OLDER: a start more than OLD_MS (hold limit + one window) before an anchor.
 *
 *   G1 FORMING. Behind a parent with no live incident at or above it, the largest run is ONE common cause when it holds at least
 *      COMMON_MIN units, at least COMMON_RATIO of the parent's units, at least COMMON_MIN units with evidence (confirmed, or failing on and
 *      off for COINCIDENCE_MS or more in their episode: a lossy link) and at least one confirmed unit. Units outside it are separate events.
 *   G2 HOME. Behind a parent with a live incident at or above it (its home), the group is: every run ANCHORED to the home's incident (it
 *      overlaps [anchor - OLD_MS, opened + COINCIDENCE_MS]), plus any run that is a common cause by itself (G1), plus every run while the
 *      anchored units are on and off (a quarter of them passed their last run: packet loss). Units with an open incident of their own, or
 *      counted "not back" under a recovered root, stay what they are. A device with an open incident, DOWN without a break since
 *      OLD_MS before the root that would now explain it, keeps that incident (never merged); a device whose episode is older than its root's anchor is not kept under it.
 *      A device's episode does not restart while it, an ancestor or a group incident below it is open, so one outage stays one event.
 *   G3 WAITING. A root candidate in a forming run (at least COMMON_MIN troubled units behind a parent with no group yet) waits, for at
 *      most the hold limit after it became a candidate. A candidate whose ancestors have no reachability check waits one window plus a
 *      tick (R4-2: never 0), so the units behind them can form a group first.
 *   G4 RELEASE (positive evidence only). An incident closes when nothing is counted under it, its root shows no failing evidence of its
 *      own and, when devices depend on it, has not failed within the hold limit (a flapping uplink keeps one incident), and no group exists behind
 *      it any more; a grouped incident whose devices a root ABOVE it now explains (DOWN, or its group) is merged into that root's incident
 *      (one event), as is an incident whose root is now explained by a DOWN or grouped root above it.
 *   G5 NOTIFY. An incident's cause only gets worse (agent < common < host; check is its own) and its not_back_count, once above 0, does
 *      not return to 0 while it is open: notify_seq (migration 0065) moves on open, release, the first "not back", a worse cause and the
 *      close (a merged close included), never on a relabel (R4-3) or a device coming and going.
 *
 * Bounds (the seeded tests in tests/unit/central-outage-sim-r5.test.ts; docs/drishti/central-monitoring.md section 4.9): G3 delays an
 * incident by at most the hold limit plus a settle time; packet loss for hours behind one checked router is one incident (two behind a
 * core switch: the core's group merged into the router's), notify_seq at most 4 each; independent failures in different runs, older than
 * an incident, or after a recovery, open their own incidents.
 */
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
  /** Since when a device has been NOT OK on its reachability / agent checks without a break (NaN: it is not). */
  const downSince = (id: string) => {
    const t = (checksOf.get(id) ?? []).filter((c) => (c.cfg.kind === 'reachability' || c.cfg.kind === 'agent_heartbeat') && c.row.state === 'not_ok')
      .map((c) => ms(c.row.stateSince)).filter(Number.isFinite)
    return t.length ? Math.min(...t) : NaN
  }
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

  // Failure episodes (round 4): when the reachability or agent check last failed (last_fail_at), and when the current episode began
  // (fail_since; failures less than the hold limit apart are one episode, so a flapping or lossy device keeps its first start).
  const watchedKind = (k: CheckKind) => k === 'reachability' || k === 'agent_heartbeat'
  const lastFail = new Map<string, number>()
  const failSince = new Map<string, number>()
  // Parents with a group incident (cause common) open below them: their own episode is part of that event too.
  const groupBelow = new Set<string>()
  for (const i of input.openIncidents) if (i.cause === 'common') for (const a of anc(i.rootAssetId)) groupBelow.add(a)
  for (const d of input.devices) {
    let tf = ms(d.lastFailAt)
    let fs = ms(d.failSince)
    const fresh = (checksOf.get(d.id) ?? [])
      .filter((c) => watchedKind(c.cfg.kind) && c.row.lastOutcome === 'fail')
      .map((c) => ms(c.row.lastRunAt))
      .filter((at) => Number.isFinite(at))
      .sort((a, b) => a - b)
    for (const at of fresh) {
      if (at <= tf) continue
      // A device with an open incident, behind one, or above a group incident (round 5, R4-1), is still in that episode, however long
      // it passed in between (a lossy link can pass ten runs in a row): its start stays where the outage began, so it stays in its run.
      const inOpen = openByRoot.has(d.id) || groupBelow.has(d.id) || anc(d.id).some((a) => openByRoot.has(a))
      if (!Number.isFinite(tf) || !Number.isFinite(fs) || (at - tf > policy.holdLimitMs && !inOpen)) fs = at
      tf = at
    }
    if (Number.isFinite(tf)) lastFail.set(d.id, tf)
    if (Number.isFinite(tf) && Number.isFinite(fs)) failSince.set(d.id, fs)
  }
  /** How long a unit may take to see a failure that already happened (its slowest reachability / agent interval, with jitter). */
  const detectMs = (x: string) =>
    Math.max(0, ...(checksOf.get(x) ?? []).filter((c) => watchedKind(c.cfg.kind)).map((c) => c.cfg.intervalSec * 1000 * DETECT_FACTOR))
  /** TROUBLED: failed within RECENT_FAIL_MS, or since its last run (a check run once an hour stays troubled until its next result). */
  const recent = (x: string) => { const tf = lastFail.get(x); return tf !== undefined && now - tf <= Math.max(RECENT_FAIL_MS, detectMs(x)) }
  /** In a failure episode (last failure within the hold limit). */
  const inEpisode = (x: string) => { const tf = lastFail.get(x); return tf !== undefined && now - tf <= policy.holdLimitMs }
  const watched = (x: string) => (checksOf.get(x) ?? []).some((c) => watchedKind(c.cfg.kind))
  const hasWatched = new Map<string, boolean>()
  const unitWatched = (x: string): boolean => {
    if (hasWatched.has(x)) return hasWatched.get(x)!
    hasWatched.set(x, false)
    const v = watched(x) || (children.get(x) ?? []).some(unitWatched)
    hasWatched.set(x, v)
    return v
  }
  /** Failing evidence of a parent's own that began with a failure starting at `start` (round 4: what lets a parent explain it). */
  const failingWith = (a: string, start: number) => {
    if (down(a)) return true
    if (doubtful(a) && !inEpisode(a)) return true // its check cannot run or is stale: it cannot be cleared
    const fs = failSince.get(a)
    if (!inEpisode(a) || fs === undefined || fs < start - COINCIDENCE_MS) return false
    // Its episode began with the group's (a lossy WAN may fail its first run a little later), or it already has an open incident of
    // this episode (devices still failing under it join it instead of opening another).
    return fs - start <= COINCIDENCE_MS || (live(a) && !older(start, a))
  }
  /** Confirmed: NOT OK with cause host or agent, or already counted under an incident (attached). */
  const confirmedOwn = (x: string) => {
    const o = own.get(x)
    return (o?.state === 'not_ok' && (o.cause === 'host' || o.cause === 'agent')) || !!byId.get(x)?.attachedRoot
  }
  type Unit = { c: string; s: number }
  /** The runs of units (sorted by start): a unit joins the run before it when it started within COINCIDENCE_MS + its detection time. */
  const runsOf = (act: readonly Unit[]): Unit[][] => {
    const out: Unit[][] = []
    for (const x of act) {
      const cur = out[out.length - 1]
      if (cur && x.s - cur[cur.length - 1].s <= COINCIDENCE_MS + detectMs(x.c)) cur.push(x)
      else out.push([x])
    }
    return out
  }
  /**
   * LIVE (G2): the open incident on p (any cause but a device's own check) is the home of failures behind p while its cause is common, p
   * is DOWN, in doubt or failed within the hold limit, or at least COMMON_MIN devices behind p that failed with it are still troubled.
   */
  const liveMemo = new Map<string, boolean>()
  const live = (p: string): boolean => {
    if (liveMemo.has(p)) return liveMemo.get(p)!
    const i = openByRoot.get(p)
    let v = !!i && i.cause !== 'check' && (i.cause === 'common' || down(p) || doubtful(p) || inEpisode(p))
    if (i && !v && i.cause !== 'check') {
      const t0 = anchor(p)
      v = descendants(p).filter((x) => {
        const fs = failSince.get(x)
        return recent(x) && fs !== undefined && !openByRoot.has(x) && !byId.get(x)?.graceUntil &&
          (!Number.isFinite(t0) || (fs <= eventEnd(p) && fs >= t0 - OLD_MS(policy)))
      }).length >= COMMON_MIN
    }
    liveMemo.set(p, v)
    return v
  }
  /** When the open incident on r opened (NaN: no incident, or a snapshot without the time). */
  const openedAt = (r: string) => ms(openByRoot.get(r)?.openedAt)
  /** When the event of the open incident on r began: it opened, or r's own failure episode began before that (kept while it is open). */
  const anchor = (r: string) => { const fs = failSince.get(r); return fs !== undefined && fs < openedAt(r) ? fs : openedAt(r) }
  /** The last start that is still part of the open incident on r's event: one window after it opened. */
  const eventEnd = (r: string) => (Number.isFinite(openedAt(r)) ? openedAt(r) : anchor(r)) + COINCIDENCE_MS
  /** OLDER (G2, R4-5): a failure that started at `s`, more than OLD_MS before the open incident on r opened, is a problem of its own. */
  const older = (s: number, r: string) => s < anchor(r) - OLD_MS(policy)
  /** The live incident nearest p (p itself, else the nearest ancestor): the home of the failures behind p, or null. */
  const homeMemo = new Map<string, string | null>()
  const homeOf = (p: string): string | null => {
    if (homeMemo.has(p)) return homeMemo.get(p)!
    homeMemo.set(p, null)
    const h = [p, ...anc(p)].find(live) ?? null
    homeMemo.set(p, h)
    return h
  }
  type Group = { start: number; members: Set<string> }
  const ccMemo = new Map<string, Group | null>()
  /** G3: the largest run behind a parent that has no group yet (it may still be forming). */
  const forming = new Map<string, Unit[]>()
  /** When a unit's trouble started: its own episode (if it failed recently) or the start of its own common cause. */
  const unitStart = (c: string): number | null => {
    const s: number[] = []
    if (recent(c) && failSince.has(c)) s.push(failSince.get(c)!)
    const g = ccOf(c)
    if (g) s.push(g.start)
    return s.length ? Math.min(...s) : null
  }
  /** Evidence a unit gives a forming group (G1): confirmed, or failing on and off for at least COINCIDENCE_MS in its episode (a lossy link). */
  const evidenced = (x: string) => {
    if (ccMemo.get(x) || confirmedOwn(x)) return true
    const tf = lastFail.get(x)
    const fs = failSince.get(x)
    return tf !== undefined && fs !== undefined && tf - fs >= COINCIDENCE_MS
  }
  /** A run belongs to the incident on h when it began by the time that incident opened (+ one window) and was not over long before. */
  const anchored = (run: readonly Unit[], h: string) => {
    const t0 = anchor(h)
    return !Number.isFinite(t0) || (run[0].s <= eventEnd(h) && run[run.length - 1].s >= t0 - OLD_MS(policy))
  }
  /** The common cause behind p (counted bottom-up, per unit, on runs of coincident starts: G1 / G2), or null. */
  function ccOf(p: string): Group | null {
    if (ccMemo.has(p)) return ccMemo.get(p)!
    ccMemo.set(p, null) // the topology is acyclic; this only guards a malformed input
    const units = [...new Set(children.get(p) ?? [])].filter((c) => byId.has(c) && unitWatched(c))
    const home = homeOf(p)
    const act = units
      .map((c) => ({ c, s: unitStart(c) }))
      .filter((x): x is Unit => x.s !== null)
      // G2: under a home, a unit with an incident of its own, or counted as not back, stays what it is.
      .filter((x) => !home || (!openByRoot.has(x.c) && !byId.get(x.c)?.graceUntil))
      .sort((a, b) => a.s - b.s || a.c.localeCompare(b.c))
    const runs = runsOf(act)
    if (!runs.length) return null
    // G1: a run is a common cause by itself when it is big enough, a large enough share of p's units, and shows evidence.
    const qualifies = (run: Unit[]) => run.length >= COMMON_MIN && run.length >= COMMON_RATIO * units.length &&
      run.filter((x) => evidenced(x.c)).length >= COMMON_MIN && run.some((x) => ccMemo.get(x.c) || confirmedOwn(x.c))
    // The largest run (the latest on a tie) is the event in progress.
    const largest = runs.reduce((x, y) => (y.length >= x.length ? y : x))
    // G2: under a home, the runs that belong to its incident (whatever their size) and any run that is a common cause by itself. When the
    // home's own units fail ON AND OFF (at least a quarter of them passed their last run: a degraded link), every later failure behind p
    // is that link too; a fresh failure behind units that are hard down (PCs switched off) is its own (R3-2 QC).
    const own0 = home ? runs.filter((r) => anchored(r, home)).flat() : []
    const onAndOff = own0.length > 0 && own0.filter((x) => own.get(x.c)?.last?.outcome === 'pass').length * 4 >= own0.length
    const members = home ? runs.filter((r) => onAndOff || anchored(r, home) || qualifies(r)).flat() : qualifies(largest) ? largest : null
    if (members && !members.length) return null
    if (!members) {
      forming.set(p, largest)
      return null
    }
    const g = { start: Math.min(...members.map((x) => x.s)), members: new Set(members.map((x) => x.c)) }
    ccMemo.set(p, g)
    return g
  }
  for (const p of children.keys()) if (byId.has(p)) ccOf(p)
  /** x heads a failing group: a common cause itself, or a unit directly behind it is troubled. The start of that trouble, or null. */
  const groupStart = (x: string): number | null => {
    const s: number[] = []
    for (const c of children.get(x) ?? []) {
      if (!byId.has(c)) continue
      const u = unitStart(c)
      if (u !== null) s.push(u)
    }
    if (!s.length) return null
    if (inEpisode(x) && failSince.has(x)) s.push(failSince.get(x)!)
    return Math.min(...s)
  }
  const memberOf = (p: string, id: string) => {
    const g = ccMemo.get(p)
    if (!g) return false
    return g.members.has(id) || anc(id).some((x) => g.members.has(x))
  }
  /**
   * The root that explains device `id` (round 4): walking up from it, the topmost of an unbroken chain of
   *   * DOWN ancestors (confirmed: the host does not answer),
   *   * common-cause ancestors whose group the device belongs to (coincidence, see COMMON_MIN), and
   *   * ancestors directly above such a root (or above the device when it heads a failing group itself) with failing evidence of their
   *     own that began with it (a flapping, lossy or unverifiable WAN above a core switch: one incident, on the WAN; review R3-1).
   * A healthy parent above a confirmed DOWN root never takes it over (review R3-2). Null: nothing above explains it.
   */
  const rootWalk = (id: string): string | null => {
    let R: string | null = null
    let start = NaN
    const gs = groupStart(id)
    if (gs !== null) {
      R = id
      start = gs
    }
    for (const a of anc(id)) {
      if (down(a)) {
        R = a
        start = groupStart(a) ?? failSince.get(a) ?? start
        continue
      }
      const g = ccMemo.get(a)
      if (g && memberOf(a, id)) {
        R = a
        start = g.start
        continue
      }
      if (R !== null && Number.isFinite(start) && (R === id || anc(R).includes(a)) && failingWith(a, start)) R = a
    }
    return R === null || R === id ? null : R
  }

  /** How a device was explained: by a root (1), counted under a recovered root (2), or held while a parent is in doubt (3). */
  const how = new Map<string, 'root' | 'grace' | 'held'>()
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
      failSince: failSince.has(d.id) ? iso(failSince.get(d.id)!) : null,
    }
    const keepRootSince = () => (activelyFailing ? (d.rootSince ?? iso(now)) : null)
    if (explainable) {
      const list = anc(d.id)
      const near = list.find(down)
      const attached = d.attachedRoot ?? null
      const graceEnd = ms(d.graceUntil)
      const walked = rootWalk(d.id)
      // Round 5 (G2): a device with an open incident of its own that has been DOWN without a break since more than OLD_MS before the
      // root's failure is a separate problem (a PC or switch dead for an hour before its uplink went down): it keeps its own incident,
      // never merged into the newer one. A device that failed on and off meanwhile (a lossy core switch) is part of the same event.
      const rootT = walked === null ? NaN : Number.isFinite(anchor(walked)) ? anchor(walked)
        : Math.min(failSince.get(walked) ?? now, Number.isFinite(downSince(walked)) ? downSince(walked) : now)
      const root = walked !== null && openByRoot.has(d.id) && downSince(d.id) < rootT - OLD_MS(policy) ? null : walked
      // Only a device with failing evidence of its own stays counted under a root that recovered: a device that cannot be checked or has
      // no check is shown under a root while it is down, never counted as "did not come back" (round 4, review R3-3).
      const evidence = o.state === 'not_ok' || o.last?.outcome === 'fail'
      // Round 4 (R3-1): a device counted under an open incident stays with it while what explains it now is below that incident's root
      // (a core switch still down after the WAN came back): no second incident for the same outage.
      // Round 5 (R4-5): a device DOWN without a break since more than OLD_MS before its root's event is not kept under that root.
      const isOlder = !!attached && older(downSince(d.id), attached)
      // Round 5 (G2): once a root that was confirmed down is OK again, a device still out is "not back", never a member of a new group.
      const rootBack = !!attached && own.get(attached)?.state === 'ok' && !!openByRoot.get(attached) && openByRoot.get(attached)!.cause !== 'common'
      const keepAttached = !!attached && attached !== d.id && openByRoot.has(attached) && evidence && !isOlder &&
        (root === null || (root === attached && rootBack) || (root !== attached && anc(root).includes(attached)))
      if (root && !keepAttached) {
        // 1. Explained by a DOWN ancestor, a common cause, or a failing parent above them: suppressed, attached to that root.
        const ro = own.get(root)!
        const isDown = down(root)
        how.set(d.id, 'root')
        e = { ...e, state: 'unknown', display: 'unknown', cause: 'parent', suppressedBy: root, via: near ?? root, evidenceAt: isDown ? ro.evidenceAt : e.evidenceAt, freshUntil: isDown ? ro.freshUntil : e.freshUntil,
          attachedRoot: o.state === 'not_ok' || attached === root ? root : null,
          reason: isDown
            ? `Not known while ${label(root)} is NOT OK: caused by ${label(root)}.${near && near !== root ? ' The nearest parent that is down is on the way to it.' : ''}`
            : `Not known: devices behind ${label(root)} started failing together (a common cause there). Own result: ${o.reason}` }
      } else if (evidence && attached && !isOlder && (keepAttached || byId.has(attached) || openByRoot.has(attached) || (Number.isFinite(graceEnd) && now < graceEnd))) {
        // 2. Review N-1: its root recovered (or left) but the device is not back yet. It stays counted under the root's incident: within
        //    the grace "not back yet" (re-checked at once when the grace starts), after it "did not come back". Never an incident of its own.
        //    Review N-5: a root that was archived or lost its check keeps its devices for the grace too.
        const until = Number.isFinite(graceEnd) ? graceEnd : now + policy.recoveryGraceMs
        if (!Number.isFinite(graceEnd)) recheckDevice(d.id)
        // After the grace the device stays counted only under an incident that exists; otherwise it is judged on its own.
        const rootKnown = openByRoot.has(attached)
        if (now < until || rootKnown) {
          how.set(d.id, 'grace')
          e = { ...e, state: 'unknown', display: 'unknown', cause: 'parent', suppressedBy: attached, via: attached, attachedRoot: attached, graceUntil: iso(until),
            reason: now < until
              ? `Not back yet after ${label(attached)} recovered (counted under its incident for up to ${minutes(policy.recoveryGraceMs)}). Own result: ${o.reason}`
              : `Did not come back after ${label(attached)} recovered (counted under its incident). Own result: ${o.reason}` }
        }
      } else if (!openByRoot.has(d.id)) {
        // A device with an open incident of its own is already judged: a parent in doubt does not hold it (round 4, R3-3).
        const doubt = list.find(doubtful)
        if (doubt) {
          // 3. A parent in doubt: held, but only for a bounded time (review N-2); the first-failure time is kept (no restart by flapping).
          const hs = ms(d.heldSince)
          const since = Number.isFinite(hs) ? hs : now
          if (now - since < policy.holdLimitMs) {
            how.set(d.id, 'held')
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
  // A root that is itself counted under another root (a core switch still down under the WAN's open incident): its devices are counted
  // there too, so every failing device is reachable from the incident that covers it.
  for (const e of devices.values()) {
    if (how.get(e.assetId) !== 'root' || !e.suppressedBy) continue
    let r = e.suppressedBy
    for (let k = 0; k < input.devices.length; k++) {
      const re = devices.get(r)
      const h = how.get(r)
      if (!re?.suppressedBy || (h !== 'root' && h !== 'grace') || re.suppressedBy === e.assetId) break
      r = re.suppressedBy
    }
    if (r !== e.suppressedBy) {
      e.suppressedBy = r
      if (e.attachedRoot) e.attachedRoot = r
    }
  }

  // A root that is not DOWN and explains devices (a common cause, or a failing parent above them) is a GROUPED root: one incident.
  const groupedRoots = new Set<string>()
  for (const e of devices.values()) {
    if (how.get(e.assetId) !== 'root' || !e.suppressedBy) continue
    const r = e.suppressedBy
    if (!down(r) && !devices.get(r)?.suppressedBy) groupedRoots.add(r)
  }
  for (const e of devices.values()) {
    e.period = e.cause === 'parent' ? 'suppressed' : e.state
    if (e.maintenanceWindowId) {
      e.display = 'maintenance'
      e.period = 'maintenance'
    }
  }

  // Root candidates: NOT OK, not explained, still being seen failing (a NOT OK that is recovering opens nothing).
  const candidates = [...devices.values()].filter((e) => e.state === 'not_ok' && !e.suppressedBy && !groupedRoots.has(e.assetId) && own.get(e.assetId)?.last?.outcome === 'fail')
  const settleMs = (id: string) => {
    const intervals = anc(id).map((p) => reachOf(p)?.cfg.intervalSec ?? 0)
    const max = Math.max(0, ...intervals)
    // Round 5 (R4-2): ancestors none of which is checked: one coincidence window, so the units behind them can show a group first.
    return max > 0 ? Math.min(max * 1000, SETTLE_CAP_MS) + SETTLE_TICK_MS : anc(id).length ? COINCIDENCE_MS + SETTLE_TICK_MS : 0
  }
  const roots: string[] = []
  // Review N-4 (and round 4, R3-1: a grouped root too): every ancestor must have a result taken after it became a candidate (forced at
  // once), and the settle time (capped) has passed; a failure of the device's own check (cause check) has nothing above to wait for.
  const settle = (id: string) => {
    const prev = ms(byId.get(id)?.rootSince)
    const since = Number.isFinite(prev) ? prev : now
    devices.get(id)!.rootSince = iso(since)
    const stale = anc(id).map(reachOf).filter((c): c is { cfg: CheckConfig; row: CheckStateRow } => !!c && !(ms(c.row.lastRunAt) > since))
    for (const c of stale) recheckCheck(c)
    if (stale.length === 0 && now - since >= settleMs(id) && !(waiting(id) && now - since < policy.holdLimitMs)) roots.push(id)
  }
  /** G3: in a forming run of at least COMMON_MIN troubled units behind a parent with no group yet (bounded by the hold limit, above). */
  const waiting = (id: string) => (topo.parents.get(id) ?? []).some((p) => {
    const run = forming.get(p)
    return !!run && !ccMemo.get(p) && run.length >= COMMON_MIN && run.some((x) => x.c === id)
  })
  for (const e of candidates) {
    if (own.get(e.assetId)?.cause === 'check') {
      const prev = ms(byId.get(e.assetId)?.rootSince)
      e.rootSince = iso(Number.isFinite(prev) ? prev : now)
      roots.push(e.assetId)
      continue
    }
    settle(e.assetId)
  }
  for (const p of [...groupedRoots].sort()) settle(p)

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
    const name = byId.get(root)?.name ?? root
    // G5: an incident whose root was confirmed down keeps that story once the root answers again: recovered, devices not back.
    const pinnedDown = ['host', 'agent'].includes(openByRoot.get(root)?.cause ?? '')
    if (groupedRoots.has(root) && !down(root) && !(pinnedDown && e.state === 'ok' && n > 0)) {
      // R4-4: the devices behind it are what failed; the parent itself is only where their common cause lies.
      const o = own.get(root)!
      const how = o.cause === 'no_checks' ? 'is not checked' : e.state === 'ok' ? 'answers' : doubtful(root) ? 'cannot be verified' : `is ${e.display.toUpperCase()}`
      return `${plural(n)} behind ${label(root)} failing together (common cause; ${name} itself ${how})`
    }
    const g = ccMemo.get(root)
    if (n === 0 && g && !down(root)) return `${label(root)}: ${plural(g.members.size)} behind it failing now and then (none down right now)`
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
  const opening = new Set<string>()
  for (const r of roots.sort()) {
    if (openByRoot.has(r)) continue
    const e = devices.get(r)!
    const list = counted(r).sort()
    const cause: IncidentCause = groupedRoots.has(r) ? 'common' : (e.cause as IncidentCause)
    opening.add(r)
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
    const o = own.get(i.rootAssetId)!
    const list = counted(i.rootAssetId).sort()
    // Review N-6: an incident about the device's own check stays open while that check is still NOT OK, whatever its host does.
    const keepForCheck = i.cause === 'check' && ownCheckFailing(i.rootAssetId)
    // Close only on positive evidence: nothing behind it still out, and the root OK again; or (round 4, R3-5) a grouped incident whose root
    // has no failing evidence of its own (no check, or a check that answers or cannot run), so an unchecked switch's incident closes once
    // every device behind it is back.
    const noOwnFailure = e.state === 'ok' || o.cause === 'no_checks' || (i.cause === 'common' && o.state !== 'not_ok' && o.last?.outcome !== 'fail')
    // G4: and no group behind it any more (no unit behind it failed within RECENT_FAIL_MS), and a root that devices depend on did not
    // fail within the hold limit (its failure episode: a flapping or lossy uplink keeps ONE incident open, not one per down spell).
    if (list.length === 0 && noOwnFailure && !keepForCheck && !groupedRoots.has(i.rootAssetId) && !ccMemo.get(i.rootAssetId) &&
      !(i.cause !== 'check' && (children.get(i.rootAssetId) ?? []).length > 0 && inEpisode(i.rootAssetId))) {
      ops.close.push({ id: i.id, reason: 'recovered', mergedIntoRoot: null })
      continue
    }
    // Now explained by a root above (DOWN, or a group it belongs to): merged into that root's incident, once that incident exists.
    const into = e.suppressedBy
    if (how.get(i.rootAssetId) === 'root' && into && !keepForCheck && (openByRoot.has(into) || opening.has(into))) {
      ops.close.push({ id: i.id, reason: 'merged', mergedIntoRoot: into })
      continue
    }
    // Round 5: a group incident whose root answers, while the devices behind it are now explained by a root ABOVE it (the WAN went down
    // during a lossy spell at the core switch): one event, merged into that root's incident.
    if (i.cause === 'common' && !e.suppressedBy && !keepForCheck) {
      // Only devices the root above explains NOW (DOWN, or its group), not ones merely still counted under it while they come back.
      const up = (children.get(i.rootAssetId) ?? []).filter((c) => how.get(c) === 'root').map((c) => devices.get(c)?.suppressedBy)
        .find((r) => !!r && anc(i.rootAssetId).includes(r))
      if (up && (openByRoot.has(up) || opening.has(up))) {
        ops.close.push({ id: i.id, reason: 'merged', mergedIntoRoot: up })
        continue
      }
    }
    const t = keepForCheck && e.cause !== 'check' ? `${label(i.rootAssetId)}: check failing (its host is not answering now)` : title(i.rootAssetId)
    let cause: IncidentCause = keepForCheck ? 'check' : groupedRoots.has(i.rootAssetId) ? 'common'
      : e.cause === 'parent' || e.cause === 'none' || e.cause === 'no_checks' ? (i.cause as IncidentCause) : (e.cause as IncidentCause)
    // G5 (R3-4, R4-3): the recorded cause only gets worse, so a flap or a relabel (host -> agent, host -> common) moves no notification.
    if (i.cause !== 'check' && cause !== 'check' && (CAUSE_RANK[i.cause] ?? 0) > (CAUSE_RANK[cause] ?? 0)) cause = i.cause as IncidentCause
    // G5: not_back_count does not return to 0 while the incident is open (the latest count above 0 is kept), so "devices did not come
    // back" is one escalation per incident, not one per lossy device that comes and goes.
    const nb = notBack(i.rootAssetId) || (i.notBackCount ?? 0)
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
    a.graceUntil === b.graceUntil && a.heldSince === b.heldSince && a.lastFailAt === b.lastFailAt && a.failSince === b.failSince && JSON.stringify(a.checks) === JSON.stringify(b.checks)
}
