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
//   Correlation. A device is DOWN when its own state is NOT OK with cause host. A device that is not OK by its own evidence and has a
//   DOWN ancestor (any level, any of its parents) is "suppressed by parent": its state is UNKNOWN, cause parent, linked to the root (the
//   topmost DOWN device of that chain) and to the nearest DOWN parent. A device whose own checks pass stays OK under a down parent (its
//   evidence says it answers). Roots are the devices left NOT OK and not suppressed; each root has exactly one open incident.
//
//   Maintenance. A device inside an active window shows MAINTENANCE (its state is still recorded). A root inside a window opens its
//   incident HELD (no alert); at the end of the window it is re-evaluated: still failing -> alerting, recovered -> closed, never alerted.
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
export type OwnState = { state: EffectiveState; cause: Cause; reason: string; evidenceAt: string | null; freshUntil: string | null; checks: CheckView[] }

const RANK: Record<EffectiveState, number> = { ok: 0, unknown: 1, stale: 2, not_ok: 3 }

/** A device's own state from its enabled checks (before correlation). */
export function deviceOwnState(checks: readonly { cfg: CheckConfig; row: CheckStateRow }[], now: number): OwnState {
  if (checks.length === 0) return { state: 'unknown', cause: 'no_checks', reason: 'No check is enabled for this device.', evidenceAt: null, freshUntil: null, checks: [] }
  const views = [...checks]
    .sort((a, b) => a.cfg.kind.localeCompare(b.cfg.kind))
    .map(({ cfg, row }) => ({ cfg, eff: effectiveState(row, cfg, now) }))
  const out: CheckView[] = views.map(({ cfg, eff }) => ({ kind: cfg.kind, state: eff.state, reason: eff.reason, evidenceAt: eff.evidenceAt }))
  const of = (k: CheckKind) => views.find((v) => v.cfg.kind === k)
  const reach = of('reachability')
  const beat = of('agent_heartbeat')
  const failing = views.filter((v) => v.eff.state === 'not_ok')
  const pick = (v: (typeof views)[number], cause: Cause, reason: string): OwnState =>
    ({ state: v.eff.state, cause, reason, evidenceAt: v.eff.evidenceAt, freshUntil: v.eff.freshUntil, checks: out })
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
    return { ...pick(oldest, 'check', list) }
  }
  const worst = views.reduce((a, b) => (RANK[b.eff.state] > RANK[a.eff.state] ? b : a))
  if (worst.eff.state === 'ok') {
    // Every check is OK: the evidence is as old as the oldest check's, and it stays fresh as long as all of them do.
    const evidenceAt = views.map((v) => v.eff.evidenceAt ?? '').sort()[0] || null
    const freshUntil = views.map((v) => v.eff.freshUntil ?? '').sort()[0] || null
    return { state: 'ok', cause: 'none', reason: 'Every enabled check is OK.', evidenceAt, freshUntil, checks: out }
  }
  const problems = views.filter((v) => v.eff.state === worst.eff.state).map((v) => `${KIND_LABELS[v.cfg.kind]}: ${v.eff.reason}`).join(' ')
  return { state: worst.eff.state, cause: 'none', reason: problems, evidenceAt: worst.eff.evidenceAt, freshUntil: worst.eff.freshUntil, checks: out }
}

export type DeviceInfo = TopologyAsset & { name: string; locationCode: string | null; cameraCount: number }

export type DeviceEval = {
  assetId: string
  locationId: string | null
  state: EffectiveState
  display: DisplayState
  cause: Cause
  reason: string
  evidenceAt: string | null
  freshUntil: string | null
  /** The root cause device (topmost DOWN ancestor) when suppressed by parent. */
  suppressedBy: string | null
  /** The nearest DOWN parent when suppressed by parent. */
  via: string | null
  maintenanceWindowId: string | null
  checks: CheckView[]
}

export type OpenIncident = { id: string; rootAssetId: string; alert: 'alerting' | 'held'; affectedCount: number; cameraCount: number; title: string; cause: string }
export type MaintenanceHit = { assetId: string; windowId: string; includeDependants: boolean }

export type IncidentOps = {
  open: { rootAssetId: string; locationId: string | null; cause: Cause; title: string; held: boolean; windowId: string | null; affectedCount: number; cameraCount: number; affected: string[] }[]
  update: { id: string; title: string; affectedCount: number; cameraCount: number; affected: string[]; cause: Cause }[]
  release: { id: string }[]
  close: { id: string; reason: 'recovered' | 'merged' | 'removed'; mergedIntoRoot: string | null }[]
}

export type EvaluationInput = {
  now: number
  devices: readonly DeviceInfo[]
  checks: readonly { cfg: CheckConfig; row: CheckStateRow }[]
  maintenance: readonly MaintenanceHit[]
  openIncidents: readonly OpenIncident[]
}

export type Evaluation = { devices: Map<string, DeviceEval>; roots: string[]; incidents: IncidentOps; issues: string[] }

/** At most this many affected device ids are kept with an incident (the count is exact). */
export const AFFECTED_SAMPLE = 50

export function evaluate(input: EvaluationInput): Evaluation {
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
  for (const d of input.devices) own.set(d.id, deviceOwnState(checksOf.get(d.id) ?? [], input.now))
  const down = (id: string) => {
    const o = own.get(id)
    return o?.state === 'not_ok' && o.cause === 'host'
  }

  // The nearest DOWN ancestor (breadth first, parents in id order), memoised; the topology is acyclic.
  const nearestDown = new Map<string, string | null>()
  const findNearest = (id: string): string | null => {
    if (nearestDown.has(id)) return nearestDown.get(id)!
    let found: string | null = null
    const seen = new Set<string>([id])
    let level = [...(topo.parents.get(id) ?? [])]
    while (level.length && !found) {
      const next: string[] = []
      for (const p of level) {
        if (seen.has(p)) continue
        seen.add(p)
        if (down(p)) {
          found = p
          break
        }
        next.push(...(topo.parents.get(p) ?? []))
      }
      level = next
    }
    nearestDown.set(id, found)
    return found
  }
  // The root of a chain: from a DOWN device, keep going up while a DOWN ancestor exists.
  const rootOf = (id: string): string => {
    let cur = id
    for (let i = 0; i < input.devices.length + 1; i++) {
      const up = findNearest(cur)
      if (!up) return cur
      cur = up
    }
    return cur
  }

  // Maintenance: direct hits, and the dependants (descendants) of windows that include them.
  const windowOf = new Map<string, string>()
  const children = new Map<string, string[]>()
  for (const [c, ps] of topo.parents) for (const p of ps) children.set(p, [...(children.get(p) ?? []), c])
  for (const h of [...input.maintenance].sort((a, b) => a.windowId.localeCompare(b.windowId))) {
    if (!byId.has(h.assetId)) continue
    if (!windowOf.has(h.assetId)) windowOf.set(h.assetId, h.windowId)
    if (!h.includeDependants) continue
    const stack = [...(children.get(h.assetId) ?? [])]
    const seen = new Set<string>()
    while (stack.length) {
      const x = stack.pop()!
      if (seen.has(x)) continue
      seen.add(x)
      if (!windowOf.has(x)) windowOf.set(x, h.windowId)
      stack.push(...(children.get(x) ?? []))
    }
  }

  const devices = new Map<string, DeviceEval>()
  for (const d of [...input.devices].sort((a, b) => a.id.localeCompare(b.id))) {
    const o = own.get(d.id)!
    const near = o.state === 'ok' ? null : findNearest(d.id)
    const mw = windowOf.get(d.id) ?? null
    let e: DeviceEval
    if (near) {
      const root = rootOf(near)
      const rd = byId.get(root)
      const ro = own.get(root)!
      const name = rd ? `${rd.name}${rd.locationCode ? ` (${rd.locationCode})` : ''}` : 'its parent'
      e = {
        assetId: d.id, locationId: d.locationId, state: 'unknown', display: 'unknown', cause: 'parent',
        reason: `Not known while ${name} is NOT OK: caused by ${name}.${near !== root ? ' The nearest parent that is down is on the way to it.' : ''}`,
        evidenceAt: ro.evidenceAt, freshUntil: ro.freshUntil, suppressedBy: root, via: near, maintenanceWindowId: mw, checks: o.checks,
      }
    } else {
      e = { assetId: d.id, locationId: d.locationId, state: o.state, display: o.state, cause: o.cause, reason: o.reason, evidenceAt: o.evidenceAt, freshUntil: o.freshUntil, suppressedBy: null, via: null, maintenanceWindowId: mw, checks: o.checks }
    }
    if (mw) e.display = 'maintenance'
    devices.set(d.id, e)
  }

  // Roots and what they explain.
  const roots = [...devices.values()].filter((e) => e.state === 'not_ok' && !e.suppressedBy).map((e) => e.assetId)
  const affected = new Map<string, string[]>()
  for (const e of devices.values()) if (e.suppressedBy) affected.set(e.suppressedBy, [...(affected.get(e.suppressedBy) ?? []), e.assetId])
  const camerasUnder = (root: string) => {
    let n = byId.get(root)?.cameraCount ?? 0
    for (const a of affected.get(root) ?? []) n += byId.get(a)?.cameraCount ?? 0
    return n
  }
  const title = (root: string) => {
    const d = byId.get(root)
    const e = devices.get(root)!
    const what = e.cause === 'host' ? 'not reachable' : e.cause === 'agent' ? 'agent not checking in' : 'check failing'
    const n = affected.get(root)?.length ?? 0
    return `${d?.name ?? 'Device'}${d?.locationCode ? ` (${d.locationCode})` : ''}: ${what}${n > 0 ? `; ${n} device${n === 1 ? '' : 's'} behind it not known` : ''}`
  }

  const ops: IncidentOps = { open: [], update: [], release: [], close: [] }
  const openByRoot = new Map(input.openIncidents.map((i) => [i.rootAssetId, i]))
  const rootSet = new Set(roots)
  for (const r of roots.sort()) {
    const e = devices.get(r)!
    const list = (affected.get(r) ?? []).sort()
    const existing = openByRoot.get(r)
    if (!existing) {
      ops.open.push({
        rootAssetId: r, locationId: e.locationId, cause: e.cause, title: title(r), held: !!e.maintenanceWindowId, windowId: e.maintenanceWindowId,
        affectedCount: list.length, cameraCount: camerasUnder(r), affected: list.slice(0, AFFECTED_SAMPLE),
      })
      continue
    }
    const t = title(r)
    if (existing.affectedCount !== list.length || existing.title !== t || existing.cameraCount !== camerasUnder(r) || existing.cause !== e.cause) {
      ops.update.push({ id: existing.id, title: t, affectedCount: list.length, cameraCount: camerasUnder(r), affected: list.slice(0, AFFECTED_SAMPLE), cause: e.cause })
    }
    // Held during the window; at its end (the root is no longer inside one) it is re-evaluated: still failing, so it alerts now.
    if (existing.alert === 'held' && !e.maintenanceWindowId) ops.release.push({ id: existing.id })
  }
  for (const i of [...input.openIncidents].sort((a, b) => a.id.localeCompare(b.id))) {
    if (rootSet.has(i.rootAssetId)) continue
    const e = devices.get(i.rootAssetId)
    if (!e) ops.close.push({ id: i.id, reason: 'removed', mergedIntoRoot: null })
    else if (e.suppressedBy) ops.close.push({ id: i.id, reason: 'merged', mergedIntoRoot: e.suppressedBy })
    else ops.close.push({ id: i.id, reason: 'recovered', mergedIntoRoot: null })
  }
  return { devices, roots, incidents: ops, issues: topo.issues }
}

/** Same device evaluation? (The worker writes only the devices that changed.) */
export function sameDevice(a: DeviceEval | undefined, b: DeviceEval): boolean {
  if (!a) return false
  return a.state === b.state && a.display === b.display && a.cause === b.cause && a.reason === b.reason && a.evidenceAt === b.evidenceAt &&
    a.freshUntil === b.freshUntil && a.suppressedBy === b.suppressedBy && a.via === b.via && a.maintenanceWindowId === b.maintenanceWindowId &&
    a.locationId === b.locationId && JSON.stringify(a.checks) === JSON.stringify(b.checks)
}
