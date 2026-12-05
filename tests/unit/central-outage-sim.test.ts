import { beforeEach, describe, expect, it } from 'vitest'
import { evaluate, type DeviceEval, type OpenIncident } from '@/lib/central/correlate'
import { applyRun, schedule } from '@/lib/central/state-machine'
import { DEFAULTS, freshState, type CheckConfig, type CheckStateRow } from '@/lib/central/types'
import { DEFAULT_LIMITS, selectDue } from '@/lib/central/worker'
import { CentralSim, location } from '../helpers/central-sim'

// M-1 fix round 1, review findings 1-3: seeded simulations of real timing (15 s ticks, production jitter, DEFAULT_LIMITS, default
// check settings) over the real engine. Before the fix the reviewer measured 121-183 alerting incidents at the onset of a 200-device
// location outage and up to 191 at its recovery; 9 incidents for one continuous recording failure; and an alert for a device repaired
// at the end of its maintenance window.

// Hundreds of synchronous simulations in a row: yield to the event loop between tests so the worker can report progress
// (otherwise vitest's worker RPC times out: "Timeout calling onTaskUpdate").
beforeEach(() => new Promise<void>((resolve) => setImmediate(resolve)))

const SEEDS = Array.from({ length: 40 }, (_, i) => 1 + i * 7919)

describe('review finding 1: a location outage is ONE alert, at the onset and at the recovery, whatever the jitter', () => {
  it.each(SEEDS)('seed %i: 200 devices behind the uplink; WAN cut for 30 min, then restored for 30 min', (seed) => {
    const { sim, ids } = location(seed)
    let wanDown = false
    sim.answer = () => (wanDown ? 'fail' : 'pass')
    sim.run(1200) // 20 min all OK
    expect(sim.incidents).toEqual([])
    wanDown = true
    sim.run(1800)
    expect(sim.incidents.map((i) => i.rootAssetId)).toEqual([ids[0]])
    expect(sim.open()[0]).toMatchObject({ alert: 'alerting', affectedCount: 199 })
    wanDown = false
    sim.run(1800)
    expect(sim.incidents).toHaveLength(1) // nothing new opened at the recovery
    expect(sim.incidents.filter((i) => i.everAlerted)).toHaveLength(1)
    expect(sim.incidents[0]).toMatchObject({ closeReason: 'recovered' })
    expect([...sim.prev.values()].every((d) => d.state === 'ok')).toBe(true)
  })

  it.each(SEEDS.slice(0, 10))('seed %i: only the uplink fails: one incident, the devices behind it stay OK', (seed) => {
    const { sim, ids } = location(seed)
    let down = false
    sim.answer = (id) => (down && id === ids[0] ? 'fail' : 'pass')
    sim.run(600)
    down = true
    sim.run(1200)
    expect(sim.incidents.map((i) => i.rootAssetId)).toEqual([ids[0]])
    expect(sim.incidents[0].affectedCount).toBe(0)
  })

  it.each(SEEDS.slice(0, 10))('seed %i: a real second failure behind a healthy uplink still opens its own incident (after the settle time)', (seed) => {
    const { sim, ids } = location(seed)
    let down = false
    sim.answer = (id) => (down && id === ids[7] ? 'fail' : 'pass')
    sim.run(600)
    down = true
    sim.run(900)
    expect(sim.incidents.map((i) => i.rootAssetId)).toEqual([ids[7]])
    expect(sim.incidents[0].everAlerted).toBe(true)
  })

  it.each(SEEDS.slice(0, 10))('seed %i: multi-level (router -> 4 switches -> 40 devices each): one incident when the router fails', (seed) => {
    const sim = new CentralSim(seed)
    sim.addDevice({ id: 'router', locationId: 'L', parents: [], uplink: null })
    for (let s = 0; s < 4; s++) {
      sim.addDevice({ id: `sw${s}`, locationId: 'L', parents: ['router'], uplink: null })
      for (let k = 0; k < 40; k++) sim.addDevice({ id: `sw${s}-d${k}`, locationId: 'L', parents: [`sw${s}`], uplink: null })
    }
    let down = false
    sim.answer = () => (down ? 'fail' : 'pass')
    sim.run(600)
    down = true
    sim.run(1800)
    down = false
    sim.run(1800)
    expect(sim.incidents.map((i) => i.rootAssetId)).toEqual(['router'])
    expect(sim.incidents[0].closeReason).toBe('recovered')
  })
})

describe('review finding 2: absence of evidence never closes an incident; back-off never outlives freshness', () => {
  it.each(SEEDS.slice(0, 10))('seed %i: one continuous recording failure for 3 hours is ONE incident (defaults, back-off capped by freshness)', (seed) => {
    const sim = new CentralSim(seed)
    sim.addDevice({ id: 'nvr', locationId: 'L', parents: [], uplink: null }, ['recording_health'])
    let failing = false
    sim.answer = () => (failing ? 'fail' : 'pass')
    sim.run(600)
    failing = true
    sim.run(3 * 3600)
    expect(sim.incidents).toHaveLength(1)
    expect(sim.incidents[0].closedAt).toBeNull()
    // Never STALE in between.
    expect(sim.prev.get('nvr')!.state).toBe('not_ok')
  })
  it('a root whose checks stop running (errors) goes STALE but its incident stays open; it closes on a pass', () => {
    const sim = new CentralSim(3)
    sim.addDevice({ id: 'a', locationId: 'L', parents: [], uplink: null })
    let mode: 'pass' | 'fail' | 'error' = 'pass'
    sim.answer = () => mode
    sim.run(300)
    mode = 'fail'
    sim.run(600)
    expect(sim.open()).toHaveLength(1)
    mode = 'error'
    sim.run(3600)
    expect(sim.prev.get('a')!.state).toBe('stale')
    expect(sim.open()).toHaveLength(1)
    expect(sim.open()[0].title).toMatch(/no current evidence/)
    mode = 'pass'
    sim.run(900)
    expect(sim.incidents).toHaveLength(1)
    expect(sim.incidents[0].closeReason).toBe('recovered')
  })
  it('a stale uplink does not release the devices behind it as roots at once; after the hold limit (round 2, N-2) it is ONE incident on the uplink', () => {
    const { sim, ids } = location(11, 50)
    let mode: 'pass' | 'fail' | 'error' = 'pass'
    sim.answer = (id) => (id === ids[0] ? (mode === 'fail' ? 'error' : mode) : mode)
    sim.run(300)
    mode = 'fail' // the uplink's check cannot run (no answer from the probe host), the devices behind it fail
    sim.run(450)
    // Round 3 (P-2): most devices behind it fail together: one common-cause incident on the uplink at once (no waiting for the hold limit).
    expect(sim.incidents.map((i) => i.rootAssetId)).toEqual([ids[0]])
    sim.run(1800)
    expect(sim.prev.get(ids[0])!.state).toBe('stale')
    expect(sim.incidents.map((i) => i.rootAssetId)).toEqual([ids[0]])
    expect(sim.incidents[0]).toMatchObject({ affectedCount: 49, everAlerted: true, title: expect.stringContaining('failing together (common cause; d000 itself cannot be verified)') })
    expect([...sim.prev.values()].filter((d) => d.cause === 'parent')).toHaveLength(49)
  })
})

describe('review finding 3: the end of a maintenance window forces fresh checks before any alert', () => {
  const windowSim = (seed: number) => {
    const sim = new CentralSim(seed)
    sim.addDevice({ id: 'sw', locationId: 'L', parents: [], uplink: null })
    for (let k = 0; k < 5; k++) sim.addDevice({ id: `d${k}`, locationId: 'L', parents: ['sw'], uplink: null })
    return sim
  }
  it.each(SEEDS.slice(0, 10))('seed %i: repaired just before the window ends -> never alerts, closes', (seed) => {
    const sim = windowSim(seed)
    let down = false
    sim.answer = () => (down ? 'fail' : 'pass')
    sim.run(300)
    sim.maintenance = [{ assetId: 'sw', windowId: 'w1', includeDependants: true }]
    down = true
    sim.run(1800) // backed off inside the window
    expect(sim.open()).toEqual([expect.objectContaining({ rootAssetId: 'sw', alert: 'held' })])
    down = false // repaired a moment before the end
    sim.tick()
    sim.maintenance = []
    sim.run(900)
    expect(sim.incidents).toHaveLength(1)
    expect(sim.incidents[0]).toMatchObject({ everAlerted: false, closeReason: 'recovered' })
    expect(sim.incidents[0].windowEndedAt).not.toBeNull()
  })
  it.each(SEEDS.slice(0, 10))('seed %i: still failing at the end -> alerts on a failure taken AFTER the end, once', (seed) => {
    const sim = windowSim(seed)
    sim.answer = (id) => (sim.t > Date.parse('2026-11-20T00:05:00Z') && id === 'sw' ? 'fail' : 'pass')
    sim.run(300)
    sim.maintenance = [{ assetId: 'sw', windowId: 'w1', includeDependants: true }]
    sim.run(1800)
    sim.maintenance = []
    const endAt = sim.t
    sim.run(600)
    const i = sim.incidents
    expect(i).toHaveLength(1)
    expect(i[0].everAlerted).toBe(true)
    expect(i[0].alertedAt!).toBeGreaterThan(endAt)
    expect(i[0].alertedAt! - endAt).toBeLessThanOrEqual(60_000) // the forced check ran at once, not after the back-off
  })
})

// The reviewer's simulation (scratchpad sim-outage.ts), kept as a seeded test: it drives applyRun / schedule / selectDue / evaluate itself
// and only adds what the worker now carries between ticks (each device's root-candidate time) and the re-checks it applies.
function reviewerSim(kind: 'reachability' | 'recording_health', seed0: number, routerOnly: boolean) {
  let seed = seed0
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 }
  const N = 200
  const ids = Array.from({ length: N }, (_, i) => `d${String(i).padStart(3, '0')}`)
  const router = ids[0]
  const d = DEFAULTS[kind]
  const cfgs: CheckConfig[] = ids.map((id) => ({ id: `c-${id}`, assetId: id, kind, intervalSec: d.intervalSec, timeoutMs: d.timeoutMs, freshnessSec: d.freshnessSec, openAfter: d.openAfter, closeAfter: d.closeAfter, params: {} }))
  const rows = new Map<string, CheckStateRow>(cfgs.map((c) => [c.id, freshState(c.id)]))
  const devices = ids.map((id) => ({ id, locationId: 'L', parents: [], uplink: router, name: id, locationCode: 'L', cameraCount: 0 }))
  let prev = new Map<string, DeviceEval>()
  let open: OpenIncident[] = []
  let opened = 0
  let t = Date.parse('2026-11-20T00:00:00Z')
  let down: (id: string) => boolean = () => false
  const tick = () => {
    const due = selectDue(cfgs.map((cfg) => ({ cfg, row: rows.get(cfg.id)!, location: 'L' })), t, DEFAULT_LIMITS)
    for (const c of due) {
      const outcome = down(c.cfg.assetId) ? 'fail' : 'pass'
      const after = applyRun(c.row, c.cfg, { checkId: c.cfg.id, at: new Date(t).toISOString(), outcome, detail: outcome, durationMs: 1 })
      const s = schedule(c.cfg, after, outcome, t, rand)
      rows.set(c.cfg.id, { ...after, nextDueAt: s.nextDueAt, backoff: s.backoff })
    }
    // Carries what the worker carries between ticks (mon_device_state): root-candidate time, attachment, grace end, hold start.
    const ev = evaluate({ now: t, devices: devices.map((x) => { const p = prev.get(x.id); return { ...x, rootSince: p?.rootSince ?? null, attachedRoot: p?.attachedRoot ?? null, graceUntil: p?.graceUntil ?? null, heldSince: p?.heldSince ?? null, lastFailAt: p?.lastFailAt ?? null, failSince: p?.failSince ?? null } }), checks: cfgs.map((cfg) => ({ cfg, row: rows.get(cfg.id)! })), maintenance: [], openIncidents: open })
    prev = ev.devices
    for (const o of ev.incidents.open) { opened++; open.push({ id: `i${opened}`, rootAssetId: o.rootAssetId, alert: 'alerting', affectedCount: o.affectedCount, cameraCount: 0, title: o.title, cause: o.cause }) }
    for (const c of ev.incidents.close) open = open.filter((i) => i.id !== c.id)
    for (const u of ev.incidents.update) Object.assign(open.find((x) => x.id === u.id)!, { affectedCount: u.affectedCount, title: u.title })
    for (const id of ev.recheck) rows.set(id, { ...rows.get(id)!, nextDueAt: new Date(t).toISOString(), backoff: 0 })
    t += 15_000
  }
  const run = (sec: number) => { for (let s = 0; s < sec; s += 15) tick() }
  run(1200)
  down = (id) => (routerOnly ? id === router : true)
  const before = opened
  run(1800)
  const onset = opened - before
  down = () => false
  const before2 = opened
  run(1800)
  return { onset, recovery: opened - before2, stillOpen: open.length }
}

describe("the reviewer's simulation, seeded", () => {
  it.each([1, 2, 3, 42, 1234])('seed %i: reachability, whole location: 1 incident at the onset, 0 at the recovery, none left open', (seed) => {
    expect(reviewerSim('reachability', seed, false)).toEqual({ onset: 1, recovery: 0, stillOpen: 0 })
  })
  it.each([1, 2, 3])('seed %i: reachability, router only', (seed) => {
    expect(reviewerSim('reachability', seed, true)).toEqual({ onset: 1, recovery: 0, stillOpen: 0 })
  })
})
