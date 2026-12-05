// M-1 fix round 1 (review finding 1, from the reviewer's sim-outage.ts): a pure, seeded simulation of the worker's loop over the REAL
// engine (applyRun, schedule with production jitter, selectDue with DEFAULT_LIMITS, evaluate) at real 15 s ticks, applying the incident
// operations and the re-checks the way mon_worker_apply does. No database, no network. Every incident ever opened and ever alerted is
// counted, so a test can assert "one cause, one alert" for the onset AND the recovery of an outage.
import { evaluate, type CorrelationPolicy, type DeviceEval, type DeviceInfo, type MaintenanceHit, type OpenIncident } from '@/lib/central/correlate'
import { applyRun, schedule } from '@/lib/central/state-machine'
import { DEFAULTS, freshState, type CheckConfig, type CheckKind, type CheckStateRow, type Outcome } from '@/lib/central/types'
import { DEFAULT_LIMITS, selectDue } from '@/lib/central/worker'

/** notifySeq / updateSeq: what migration 0065 stores in mon_incidents.notify_seq / update_seq for the same operations (round 4, R3-4). */
export type SimIncident = Omit<OpenIncident, 'openedAt'> & { openedAt: number; alertedAt: number | null; closedAt: number | null; closeReason: string | null; everAlerted: boolean; notifySeq: number; updateSeq: number }

export class CentralSim {
  t = Date.parse('2026-11-20T00:00:00Z')
  readonly tickMs = 15_000
  rows = new Map<string, CheckStateRow>()
  cfgs: CheckConfig[] = []
  devices: DeviceInfo[] = []
  prev = new Map<string, DeviceEval>()
  incidents: SimIncident[] = []
  maintenance: MaintenanceHit[] = []
  /** What each check answers now (asset id, kind, time in ms). */
  answer: (assetId: string, kind: CheckKind, t: number) => Outcome = () => 'pass'
  policy: Partial<CorrelationPolicy> | undefined = undefined
  readonly T0 = Date.parse('2026-11-20T00:00:00Z')
  private seed: number
  private n = 0

  constructor(seed: number) {
    this.seed = seed
  }
  rand = () => {
    this.seed = (this.seed * 1103515245 + 12345) % 2147483648
    return this.seed / 2147483648
  }
  addDevice(d: Omit<DeviceInfo, 'name' | 'locationCode' | 'cameraCount'> & { name?: string }, kinds: CheckKind[] = ['reachability'], o: Partial<CheckConfig> = {}) {
    this.devices.push({ ...d, name: d.name ?? d.id, locationCode: 'L', cameraCount: 0 })
    for (const kind of kinds) {
      const def = DEFAULTS[kind]
      const cfg: CheckConfig = { id: `c-${d.id}-${kind}`, assetId: d.id, kind, intervalSec: def.intervalSec, timeoutMs: def.timeoutMs, freshnessSec: def.freshnessSec, openAfter: def.openAfter, closeAfter: def.closeAfter, params: {}, ...o }
      this.cfgs.push(cfg)
      this.rows.set(cfg.id, freshState(cfg.id))
    }
  }
  open() { return this.incidents.filter((i) => i.closedAt === null) }
  tick() {
    const t = this.t
    const loc = new Map(this.devices.map((d) => [d.id, d.locationId]))
    const due = selectDue(this.cfgs.map((cfg) => ({ cfg, row: this.rows.get(cfg.id)!, location: loc.get(cfg.assetId) ?? null })), t, DEFAULT_LIMITS)
    for (const c of due) {
      const outcome = this.answer(c.cfg.assetId, c.cfg.kind, t)
      const after = applyRun(c.row, c.cfg, { checkId: c.cfg.id, at: new Date(t).toISOString(), outcome, detail: outcome, durationMs: 1 })
      const s = schedule(c.cfg, after, outcome, t, this.rand)
      this.rows.set(c.cfg.id, { ...after, nextDueAt: s.nextDueAt, backoff: s.backoff })
    }
    const devices = this.devices.map((d) => {
      const p = this.prev.get(d.id)
      return { ...d, rootSince: p?.rootSince ?? null, attachedRoot: p?.attachedRoot ?? null, graceUntil: p?.graceUntil ?? null, heldSince: p?.heldSince ?? null, lastFailAt: p?.lastFailAt ?? null, failSince: p?.failSince ?? null }
    })
    const ids = new Set(this.devices.map((d) => d.id))
    const ev = evaluate({ now: t, devices, checks: this.cfgs.filter((c) => ids.has(c.assetId)).map((cfg) => ({ cfg, row: this.rows.get(cfg.id)! })), maintenance: this.maintenance, openIncidents: this.open().map((i) => ({ ...i, openedAt: new Date(i.openedAt).toISOString() })), policy: this.policy })
    this.prev = ev.devices
    // As mon_worker_apply: opens, updates, releases, window ends, closes, then the re-checks.
    for (const o of ev.incidents.open) {
      this.incidents.push({ id: `i${++this.n}`, rootAssetId: o.rootAssetId, alert: o.held ? 'held' : 'alerting', affectedCount: o.affectedCount, cameraCount: 0, title: o.title, cause: o.cause,
        openedAt: t, alertedAt: o.held ? null : t, closedAt: null, closeReason: null, everAlerted: !o.held, windowEndedAt: null, notBackCount: o.notBackCount, notifySeq: o.held ? 0 : 1, updateSeq: 1 })
    }
    for (const u of ev.incidents.update) {
      const i = this.incidents.find((x) => x.id === u.id)!
      const escalated = i.alert === 'alerting' && (((i.notBackCount ?? 0) === 0 && u.notBackCount > 0) || i.cause !== u.cause)
      Object.assign(i, { affectedCount: u.affectedCount, title: u.title, cause: u.cause, notBackCount: u.notBackCount, notifySeq: i.notifySeq + (escalated ? 1 : 0), updateSeq: i.updateSeq + 1 })
    }
    for (const r of ev.incidents.release) {
      const i = this.incidents.find((x) => x.id === r.id)!
      if (i.alert !== 'held') continue
      Object.assign(i, { alert: 'alerting', alertedAt: t, everAlerted: true, notifySeq: i.notifySeq + 1, updateSeq: i.updateSeq + 1 })
    }
    for (const w of ev.incidents.windowEnded) Object.assign(this.incidents.find((i) => i.id === w.id)!, { windowEndedAt: new Date(t).toISOString() })
    for (const c of ev.incidents.close) {
      const i = this.incidents.find((x) => x.id === c.id)!
      Object.assign(i, { closedAt: t, closeReason: c.reason, notifySeq: i.notifySeq + (i.alert === 'alerting' ? 1 : 0), updateSeq: i.updateSeq + 1 })
    }
    for (const id of ev.recheck) {
      const r = this.rows.get(id)!
      this.rows.set(id, { ...r, nextDueAt: new Date(t).toISOString(), backoff: 0 })
    }
    this.t += this.tickMs
    return ev
  }
  run(sec: number) {
    for (let s = 0; s < sec; s += 15) this.tick()
  }
}

/** A location of `n` devices behind its uplink (device 0), every device with the given check kind at its defaults. */
export function location(seed: number, n = 200, kind: CheckKind = 'reachability'): { sim: CentralSim; ids: string[] } {
  const sim = new CentralSim(seed)
  const ids = Array.from({ length: n }, (_, i) => `d${String(i).padStart(3, '0')}`)
  for (const id of ids) sim.addDevice({ id, locationId: 'L', parents: [], uplink: ids[0] }, [kind])
  return { sim, ids }
}
