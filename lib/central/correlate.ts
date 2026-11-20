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
//     * an ancestor that RECOVERED after the device's last result: the device is held and re-checked at once (`recheck`); its old
//       failure was taken while the parent was down and decides nothing.
//   A failure a parent cannot explain (cause check: disk, restart, certificate, recording) is never suppressed (finding 5).
//   A root candidate must be ACTIVELY failing (its last result a failure) and, when its failure is one a parent could explain, stay a
//   candidate for a settle time (the longest reachability interval among its ancestors + one tick) before its incident opens. So one
//   cause opens one incident at the onset and none at the recovery, whatever the order the jittered checks land in.
//
//   Incidents close only on POSITIVE evidence (finding 2): the root OK again (recovered), the root now explained by a parent (merged), or
//   the device gone (removed). A root that turns STALE or UNKNOWN keeps its incident open.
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
  /** Since when the device has been a root candidate (from its last evaluation), or null. */
  rootSince?: string | null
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
  /** The root cause device (topmost DOWN ancestor), or the ancestor in doubt / just recovered the device waits for. */
  suppressedBy: string | null
  /** The nearest DOWN (or doubtful) parent. */
  via: string | null
  maintenanceWindowId: string | null
  checks: CheckView[]
  /** Since when it is a root candidate (null when it is not one); the incident opens once it has settled. */
  rootSince: string | null
  period: PeriodState
}

export type OpenIncident = {
  id: string; rootAssetId: string; alert: 'alerting' | 'held'; affectedCount: number; cameraCount: number; title: string; cause: string
  /** Set when the window that held the incident was first seen over (fresh checks are forced then). */
  windowEndedAt?: string | null
}
export type MaintenanceHit = { assetId: string; windowId: string; includeDependants: boolean }

export type IncidentOps = {
  open: { rootAssetId: string; locationId: string | null; cause: Cause; title: string; held: boolean; windowId: string | null; affectedCount: number; cameraCount: number; affected: string[] }[]
  update: { id: string; title: string; affectedCount: number; cameraCount: number; affected: string[]; cause: Cause }[]
  release: { id: string }[]
  /** Held incidents whose window is now over: the time is recorded and the root and its dependants are re-checked at once. */
  windowEnded: { id: string }[]
  close: { id: string; reason: 'recovered' | 'merged' | 'removed'; mergedIntoRoot: string | null }[]
}

export type EvaluationInput = {
  now: number
  devices: readonly DeviceInfo[]
  checks: readonly { cfg: CheckConfig; row: CheckStateRow }[]
  maintenance: readonly MaintenanceHit[]
  openIncidents: readonly OpenIncident[]
}

/** `recheck`: checks to run at once (dependants of a parent that just recovered; roots and dependants at the end of a window). */
export type Evaluation = { devices: Map<string, DeviceEval>; roots: string[]; incidents: IncidentOps; recheck: string[]; issues: string[] }

/** At most this many affected device ids are kept with an incident (the count is exact). */
export const AFFECTED_SAMPLE = 50
/** One worker tick: added to settle times so a parent's next result has landed. */
export const SETTLE_TICK_MS = 15_000
/** A child's result taken this close to its parent's recovery is not trusted to be after it. */
export const RECOVERY_MARGIN_MS = 5_000

const ms = (s: string | null | undefined) => (s ? Date.parse(s) : NaN)

export function evaluate(input: EvaluationInput): Evaluation {
  const now = input.now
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
  /** When its reachability last turned OK (null when it is not OK). */
  const okSince = (id: string): number | null => {
    const r = reachOf(id)
    if (!r || r.row.state !== 'ok' || down(id)) return null
    const t = ms(r.row.stateSince)
    return Number.isFinite(t) ? t : null
  }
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
    return d ? `${d.name}${d.locationCode ? ` (${d.locationCode})` : ''}` : 'its parent'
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
  const recheckDevice = (id: string) => {
    for (const c of checksOf.get(id) ?? []) if (!c.row.nextDueAt || ms(c.row.nextDueAt) > now) recheck.add(c.cfg.id)
  }
  const devices = new Map<string, DeviceEval>()
  for (const d of [...input.devices].sort((a, b) => a.id.localeCompare(b.id))) {
    const o = own.get(d.id)!
    const mw = windowOf.get(d.id) ?? null
    // A parent explains a host or agent problem, or the lack of current evidence; never a check of the device's own (finding 5).
    const explainable = o.state !== 'ok' && o.cause !== 'check'
    let e: DeviceEval = {
      assetId: d.id, locationId: d.locationId, state: o.state, display: o.state, cause: o.cause, reason: o.reason, evidenceAt: o.evidenceAt,
      freshUntil: o.freshUntil, suppressedBy: null, via: null, maintenanceWindowId: mw, checks: o.checks, rootSince: null, period: o.state,
    }
    if (explainable) {
      const list = anc(d.id)
      const near = list.find(down)
      const doubt = near ? undefined : list.find(doubtful)
      const lastAt = ms(o.last?.at)
      const recovered = near || doubt ? undefined
        : list.find((p) => { const t = okSince(p); return t !== null && (!Number.isFinite(lastAt) || lastAt < t + RECOVERY_MARGIN_MS) && o.last?.outcome !== null })
      if (near) {
        const root = rootOf(near)
        const ro = own.get(root)!
        e = { ...e, state: 'unknown', display: 'unknown', cause: 'parent', suppressedBy: root, via: near, evidenceAt: ro.evidenceAt, freshUntil: ro.freshUntil,
          reason: `Not known while ${label(root)} is NOT OK: caused by ${label(root)}.${near !== root ? ' The nearest parent that is down is on the way to it.' : ''}` }
      } else if (doubt) {
        e = { ...e, state: 'unknown', display: 'unknown', cause: 'parent', suppressedBy: doubt, via: doubt,
          reason: `Not known yet: waiting for the evidence of ${label(doubt)}, which may be down. Own result: ${o.reason}` }
      } else if (recovered && o.state !== 'unknown') {
        e = { ...e, state: 'unknown', display: 'unknown', cause: 'parent', suppressedBy: recovered, via: recovered,
          reason: `Re-checking: its last result was taken while ${label(recovered)} was down.` }
        recheckDevice(d.id)
      }
    }
    if (e.cause === 'parent') e.period = 'suppressed'
    if (mw) {
      e.display = 'maintenance'
      e.period = 'maintenance'
    }
    devices.set(d.id, e)
  }

  // Root candidates: NOT OK, not explained by a parent, and still being seen failing (the last result a failure).
  const candidates = [...devices.values()].filter((e) => e.state === 'not_ok' && !e.suppressedBy && own.get(e.assetId)?.last?.outcome === 'fail')
  const settleMs = (id: string) => {
    if (own.get(id)?.cause === 'check') return 0 // nothing above explains it
    const intervals = anc(id).map((p) => reachOf(p)?.cfg.intervalSec ?? 0)
    const max = Math.max(0, ...intervals)
    return max > 0 ? max * 1000 + SETTLE_TICK_MS : 0
  }
  const roots: string[] = []
  for (const e of candidates) {
    const prev = ms(byId.get(e.assetId)?.rootSince)
    const since = Number.isFinite(prev) ? prev : now
    e.rootSince = new Date(since).toISOString()
    if (now - since >= settleMs(e.assetId)) roots.push(e.assetId)
  }

  const affected = new Map<string, string[]>()
  for (const e of devices.values()) if (e.suppressedBy && down(e.suppressedBy)) affected.set(e.suppressedBy, [...(affected.get(e.suppressedBy) ?? []), e.assetId])
  const camerasUnder = (root: string) => {
    let n = byId.get(root)?.cameraCount ?? 0
    for (const a of affected.get(root) ?? []) n += byId.get(a)?.cameraCount ?? 0
    return n
  }
  const title = (root: string) => {
    const e = devices.get(root)!
    const what = e.cause === 'host' ? 'not reachable' : e.cause === 'agent' ? 'agent not checking in' : e.cause === 'check' ? 'check failing' : 'no current evidence'
    const n = affected.get(root)?.length ?? 0
    return `${label(root)}: ${what}${n > 0 ? `; ${n} device${n === 1 ? '' : 's'} behind it not known` : ''}`
  }

  const ops: IncidentOps = { open: [], update: [], release: [], windowEnded: [], close: [] }
  const openByRoot = new Map(input.openIncidents.map((i) => [i.rootAssetId, i]))
  const rootSet = new Set(roots)
  for (const r of roots.sort()) {
    if (openByRoot.has(r)) continue
    const e = devices.get(r)!
    const list = (affected.get(r) ?? []).sort()
    ops.open.push({
      rootAssetId: r, locationId: e.locationId, cause: e.cause, title: title(r), held: !!e.maintenanceWindowId, windowId: e.maintenanceWindowId,
      affectedCount: list.length, cameraCount: camerasUnder(r), affected: list.slice(0, AFFECTED_SAMPLE),
    })
  }
  for (const i of [...input.openIncidents].sort((a, b) => a.id.localeCompare(b.id))) {
    const e = devices.get(i.rootAssetId)
    if (!e) {
      ops.close.push({ id: i.id, reason: 'removed', mergedIntoRoot: null })
      continue
    }
    // Close only on positive evidence: OK again, or now explained by a DOWN parent. STALE / UNKNOWN / recovering keep it open.
    if (e.state === 'ok') {
      ops.close.push({ id: i.id, reason: 'recovered', mergedIntoRoot: null })
      continue
    }
    if (e.suppressedBy && down(e.suppressedBy)) {
      ops.close.push({ id: i.id, reason: 'merged', mergedIntoRoot: e.suppressedBy })
      continue
    }
    const list = (affected.get(i.rootAssetId) ?? []).sort()
    const t = rootSet.has(i.rootAssetId) || e.state === 'not_ok' ? title(i.rootAssetId) : `${label(i.rootAssetId)}: no current evidence (${e.display.toUpperCase()}); last seen failing`
    const cause = e.cause === 'parent' || e.cause === 'none' || e.cause === 'no_checks' ? (i.cause as Cause) : e.cause
    if (i.affectedCount !== list.length || i.title !== t || i.cameraCount !== camerasUnder(i.rootAssetId) || i.cause !== cause) {
      ops.update.push({ id: i.id, title: t, affectedCount: list.length, cameraCount: camerasUnder(i.rootAssetId), affected: list.slice(0, AFFECTED_SAMPLE), cause })
    }
    // Held during the window. At its end: mark it and re-check the root and its dependants at once; alert only on a failure taken
    // after the end (a pass closes it, never alerted, through the recovery above once the state is OK).
    if (i.alert === 'held' && !e.maintenanceWindowId) {
      const ended = ms(i.windowEndedAt)
      if (!Number.isFinite(ended)) {
        ops.windowEnded.push({ id: i.id })
        recheckDevice(i.rootAssetId)
        for (const x of descendants(i.rootAssetId)) recheckDevice(x)
      } else {
        const last = own.get(i.rootAssetId)?.last
        if (e.state === 'not_ok' && last?.outcome === 'fail' && ms(last.at) > ended) ops.release.push({ id: i.id })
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
    a.locationId === b.locationId && a.rootSince === b.rootSince && a.period === b.period && JSON.stringify(a.checks) === JSON.stringify(b.checks)
}
