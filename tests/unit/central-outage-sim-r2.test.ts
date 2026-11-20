import { beforeEach, describe, expect, it } from 'vitest'
import type { CheckConfig, CheckKind, Outcome } from '@/lib/central/types'
import { CentralSim } from '../helpers/central-sim'

// M-1 fix round 2 (re-review 1 in m1-review.md, scenarios from the reviewer's rr1/scenarios.ts, seeded): real timing over the real engine.
// N-1 staggered returns after a recovery, N-2 bounded holds behind a parent that cannot be verified, N-3 a window ending while the root
// cannot be checked, N-4 settle latency, N-5 a down parent leaving, N-6 a device's own check across a WAN outage, N-7 first evidence.

// The default policy (lib/central/correlate.ts DEFAULT_POLICY), written out so this file also runs against an engine without it.
// Hundreds of synchronous simulations in a row: yield to the event loop between tests so the worker can report progress
// (otherwise vitest's worker RPC times out: "Timeout calling onTaskUpdate").
beforeEach(() => new Promise<void>((resolve) => setImmediate(resolve)))

const DEFAULT_POLICY = { recoveryGraceMs: 900_000, holdLimitMs: 600_000 }
const SEEDS = Array.from({ length: 40 }, (_, i) => 101 + i * 7919)
const prng = (s: number) => () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648 }
const ids = (n: number) => Array.from({ length: n }, (_, i) => `d${String(i).padStart(3, '0')}`)

function loc(seed: number, n: number, child: Partial<CheckConfig> = {}, up: Partial<CheckConfig> = {}) {
  const sim = new CentralSim(seed)
  const I = ids(n)
  sim.addDevice({ id: I[0], locationId: 'L', parents: [], uplink: null }, ['reachability'], up)
  for (const id of I.slice(1)) sim.addDevice({ id, locationId: 'L', parents: [], uplink: I[0] }, ['reachability'], child)
  return { sim, I }
}
const secs = (sim: CentralSim, t: number) => (t - sim.T0) / 1000
const alerted = (sim: CentralSim, fromSec = 0) => sim.incidents.filter((i) => i.everAlerted && secs(sim, i.openedAt) >= fromSec)

describe('round 2 N-1: devices coming back late after their uplink recovered do not open incidents of their own', () => {
  for (const SP of [120, 240, 600]) {
    it.each(SEEDS)(`power restore, devices back within 0..${SP} s of the uplink, seed %i: ONE alert for the whole outage`, (seed) => {
      const { sim, I } = loc(seed, 200)
      const r = prng(seed * 5 + 3)
      const back = new Map(I.map((id, k) => [id, k === 0 ? 0 : r() * SP]))
      const cut = 1200, R = 3000
      sim.answer = (id, _k, t) => { const s = secs(sim, t); return s >= cut && s < R + back.get(id)! ? 'fail' : 'pass' }
      sim.run(R + SP + 1800)
      expect(sim.incidents).toHaveLength(1)
      expect(alerted(sim)).toHaveLength(1)
      expect(sim.incidents[0]).toMatchObject({ rootAssetId: I[0], closeReason: 'recovered' })
    })
  }
  it.each(SEEDS)('skewed onset and recovery (each device loses / regains the link within 180 s), seed %i: one alert', (seed) => {
    const { sim, I } = loc(seed, 200)
    const r = prng(seed * 3 + 1)
    const dn = new Map(I.map((id) => [id, r() * 180]))
    const upd = new Map(I.map((id) => [id, r() * 180]))
    const cut = 1200, restore = 3000
    sim.answer = (id, _k, t) => { const s = secs(sim, t); return s >= cut + dn.get(id)! && s < restore + upd.get(id)! ? 'fail' : 'pass' }
    sim.run(restore + 180 + 1800)
    expect(alerted(sim, restore)).toHaveLength(0) // nothing at the recovery
    expect(alerted(sim).length).toBeLessThanOrEqual(2) // the onset: the uplink, and at most one device that lost its link 180 s earlier
  })
  it.each(SEEDS.slice(0, 20))('five devices stay down after the restore, seed %i: no extra alert; counted under the uplink incident, which stays open', (seed) => {
    const { sim, I } = loc(seed, 200)
    const dead = new Set(I.slice(10, 15))
    const cut = 1200, R = 3000
    sim.answer = (id, _k, t) => { const s = secs(sim, t); return s >= cut && (s < R || dead.has(id)) ? 'fail' : 'pass' }
    sim.run(R + DEFAULT_POLICY.recoveryGraceMs / 1000 + 900)
    expect(alerted(sim)).toHaveLength(1)
    expect(sim.open()).toEqual([expect.objectContaining({ rootAssetId: I[0], affectedCount: 5, title: expect.stringContaining('5 devices behind it did not come back') })])
  })
  it.each(SEEDS.slice(0, 20))('a genuinely separate failure after everything came back still alerts, seed %i', (seed) => {
    const { sim, I } = loc(seed, 50)
    const cut = 1200, R = 3000, later = R + 1500
    sim.answer = (id, _k, t) => { const s = secs(sim, t); return (s >= cut && s < R) || (id === I[9] && s >= later) ? 'fail' : 'pass' }
    sim.run(later + 900)
    const own = sim.incidents.filter((i) => i.rootAssetId === I[9])
    expect(own).toHaveLength(1)
    expect(own[0].everAlerted).toBe(true)
    expect(secs(sim, own[0].alertedAt!) - later).toBeLessThanOrEqual(420)
  })
})

describe('round 2 N-2: the hold behind a parent that cannot be verified is bounded', () => {
  const BOUND = DEFAULT_POLICY.holdLimitMs / 1000 + 3 * 60 + 120 + 60 // hold limit + open_after x interval (+ jitter) + settle + ticks
  it.each(SEEDS)('one device dead behind an uplink whose check cannot run, seed %i: it alerts on its own within the bound', (seed) => {
    const { sim, I } = loc(seed, 50)
    sim.answer = (id, _k, t) => { const s = secs(sim, t); if (id === I[0]) return s >= 600 ? 'error' : 'pass'; return id === I[7] && s >= 900 ? 'fail' : 'pass' }
    sim.run(900 + 7200)
    const d7 = sim.incidents.filter((i) => i.rootAssetId === I[7] && i.everAlerted)
    expect(d7).toHaveLength(1)
    expect(secs(sim, d7[0].alertedAt!) - 900).toBeLessThanOrEqual(BOUND)
    expect(d7[0].title).toMatch(/cannot be verified|not reachable/)
    expect(alerted(sim)).toHaveLength(1)
  })
  it.each(SEEDS.slice(0, 20))('200 devices failing behind an uplink whose check cannot run, seed %i: one incident (on the uplink), within the bound', (seed) => {
    const { sim, I } = loc(seed, 200)
    sim.answer = (id, _k, t) => { const s = secs(sim, t); if (id === I[0]) return s >= 600 ? 'error' : 'pass'; return s >= 600 ? 'fail' : 'pass' }
    sim.run(600 + 3600)
    expect(alerted(sim).map((i) => i.rootAssetId)).toEqual([I[0]])
    expect(secs(sim, alerted(sim)[0].alertedAt!) - 600).toBeLessThanOrEqual(BOUND)
    expect(sim.open()[0].affectedCount).toBe(199)
  })
  for (const p of [0.3, 0.5, 0.7]) {
    it.each(SEEDS.slice(0, 20))(`flapping uplink (fails ${p * 100}% of its runs), one device dead, seed %i: something alerts within the bound`, (seed) => {
      const { sim, I } = loc(seed, 50)
      const r = prng(seed * 11 + 7)
      sim.answer = (id, _k, t) => { const s = secs(sim, t); if (id === I[0]) return s >= 600 && r() < p ? 'fail' : 'pass'; return id === I[7] && s >= 600 ? 'fail' : 'pass' }
      sim.run(600 + 7200)
      const first = alerted(sim).filter((i) => i.rootAssetId === I[7] || i.rootAssetId === I[0]).sort((a, b) => a.alertedAt! - b.alertedAt!)[0]
      expect(first).toBeDefined()
      expect(secs(sim, first.alertedAt!) - 600).toBeLessThanOrEqual(BOUND)
    })
  }
})

describe('round 2 N-3, N-4, N-5, N-6, N-7', () => {
  it.each(SEEDS.slice(0, 20))('N-3: a window ends while the root cannot be checked, seed %i: it alerts within the hold limit, not never', (seed) => {
    const sim = new CentralSim(seed)
    sim.addDevice({ id: 'sw', locationId: 'L', parents: [], uplink: null })
    let mode: Outcome = 'pass'
    sim.answer = () => mode
    sim.run(300)
    sim.maintenance = [{ assetId: 'sw', windowId: 'w', includeDependants: true }]
    mode = 'fail'
    sim.run(1200)
    mode = 'error'
    sim.maintenance = []
    const end = sim.t
    sim.run(3600)
    expect(sim.incidents).toHaveLength(1)
    expect(sim.incidents[0].everAlerted).toBe(true)
    expect(sim.incidents[0].alertedAt! - end).toBeLessThanOrEqual(DEFAULT_POLICY.holdLimitMs + 30_000)
  })
  for (const ui of [300, 3600]) {
    it.each(SEEDS.slice(0, 20))(`N-4: one device dies behind an uplink checked every ${ui} s, seed %i: its alert does not wait for the uplink's interval`, (seed) => {
      const { sim, I } = loc(seed, 10, {}, { intervalSec: ui, freshnessSec: ui * 2 })
      sim.answer = (id, _k, t) => (id === I[3] && secs(sim, t) >= 7200 ? 'fail' : 'pass')
      sim.run(7200 + 2 * ui + 900)
      const i = sim.incidents.find((x) => x.rootAssetId === I[3])!
      expect(i.everAlerted).toBe(true)
      expect(secs(sim, i.alertedAt!) - 7200).toBeLessThanOrEqual(3 * 66 + 135 + 30)
    })
  }
  for (const how of ['archived', 'check switched off'] as const) {
    it.each(SEEDS.slice(0, 10))(`N-5: the down uplink is ${how} while the location is cut, seed %i: its devices do not alert at once`, (seed) => {
      const { sim, I } = loc(seed, 50)
      let down = false
      sim.answer = () => (down ? 'fail' : 'pass')
      sim.run(600)
      down = true
      sim.run(900)
      const before = sim.incidents.length
      if (how === 'archived') sim.devices = sim.devices.filter((d) => d.id !== I[0])
      else sim.cfgs = sim.cfgs.filter((c) => c.assetId !== I[0])
      sim.run(DEFAULT_POLICY.recoveryGraceMs / 1000 - 60)
      expect(sim.incidents.slice(before).filter((i) => i.everAlerted)).toEqual([])
    })
  }
  it.each(SEEDS.slice(0, 20))('N-6: an NVR recording failure stays ONE incident through a WAN cut and restore, seed %i', (seed) => {
    const { sim, I } = loc(seed, 20)
    sim.addDevice({ id: 'nvr', locationId: 'L', parents: [], uplink: I[0] }, ['reachability', 'recording_health'] as CheckKind[])
    let wan = false
    sim.answer = (id, k, t) => {
      const s = secs(sim, t)
      if (wan) return id === 'nvr' && k === 'recording_health' ? 'error' : 'fail'
      return id === 'nvr' && k === 'recording_health' && s >= 600 ? 'fail' : 'pass'
    }
    sim.run(1800)
    wan = true
    sim.run(1800)
    wan = false
    sim.run(1800)
    const nvr = sim.incidents.filter((i) => i.rootAssetId === 'nvr')
    expect(nvr).toHaveLength(1)
    expect(nvr[0].closedAt).toBeNull()
  })
  it('N-7: a parent whose check gives its first evidence holds and re-checks nothing', () => {
    const sim = new CentralSim(5)
    sim.addDevice({ id: 'p', locationId: 'L', parents: [], uplink: null })
    sim.addDevice({ id: 'c', locationId: 'L', parents: ['p'], uplink: null })
    sim.answer = (id) => (id === 'c' ? 'fail' : 'pass')
    for (let k = 0; k < 20; k++) {
      const ev = sim.tick()
      expect(ev.devices.get('c')!.reason).not.toMatch(/was down|Re-checking|Not back yet/)
    }
  })
})
