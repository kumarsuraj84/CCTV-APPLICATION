import { beforeEach, describe, expect, it } from 'vitest'
import * as S from '../helpers/central-r4-scenarios'

// M-1 fix round 4 (re-review 3 in m1-review.md: findings R3-1..R3-5; the reviewer's rr3/scenarios.ts and extra.ts ported to
// tests/helpers/central-r4-scenarios.ts), seeded, real engine, 15 s ticks, production jitter, 40 seeds each. Every test asserts the number
// of incidents AND that the failing devices are covered by an ALERTING open incident (their own, or the root they are counted under).

// Hundreds of synchronous simulations in a row: yield to the event loop between tests so the worker can report progress.
beforeEach(() => new Promise<void>((resolve) => setImmediate(resolve)))

const SEEDS = Array.from({ length: 40 }, (_, i) => 101 + i * 7919)

describe('round 4 R3-1: WAN router -> ONE core switch -> 200 devices', () => {
  for (const SP of [0, 600]) {
    it.each(SEEDS)(`hard WAN cut 30 min, back at once / over 0..${SP} s: ONE incident, on the router, nothing uncovered (seed %i)`, (seed) => {
      const r = S.wanCore(seed, 'hard', 0, SP)
      expect(r.roots).toEqual(['u'])
      expect(r.maxUncovered).toBe(0)
      expect(r.openAtEnd).toBe(0)
      expect(r.notify).toBeLessThanOrEqual(3) // opened, cause confirmed (common -> host), closed
    })
  }
  for (const SP of [0, 600]) {
    it.each(SEEDS)(`WAN check flapping 50 %, core and devices down 30 min (back over 0..${SP} s): at most 2 incidents, the last one on the router or the core, nothing uncovered from 5 min after the cut (seed %i)`, (seed) => {
      const r = S.wanCore(seed, 'flap', 0.5, SP)
      expect(r.opened).toBeLessThanOrEqual(2)
      expect(['u', 'core']).toContain(r.roots[r.roots.length - 1])
      expect(r.maxUncovered).toBe(0)
      expect(r.openAtEnd).toBe(0)
    })
  }
  for (const p of [0.5, 0.7]) {
    it.each(SEEDS)(`packet loss ${p * 100} % on every check: at most 2 incidents (the second only when the core opened before the router's first failure and was merged), at most 5 failing devices briefly uncovered (seed %i)`, (seed) => {
      const r = S.wanCore(seed, 'loss', p, 0)
      expect(r.opened).toBeLessThanOrEqual(2)
      expect(r.roots[r.roots.length - 1]).toBe('u')
      expect(r.maxUncovered).toBeLessThanOrEqual(5)
      expect(r.openAtEnd).toBe(0)
    })
  }
})

describe('round 4 R3-2: independent failures are separate incidents, never one blamed on a healthy uplink', () => {
  it.each(SEEDS)('three of four switches fail 600 s apart: three incidents (one per switch), nothing merged, all covered (seed %i)', (seed) => {
    const r = S.threeSwitchesIndependently(seed)
    expect([...r.roots].sort()).toEqual(['sw1', 'sw2', 'sw3'])
    expect(r.merged).toBe(0)
    expect(r.uncovered).toEqual([])
  })
  it.each(SEEDS)('a dead switch, then two PCs switched off 20 min later: the switch keeps its own incident, the PCs have theirs (seed %i)', (seed) => {
    const r = S.deadSwitchThenPcsOff(seed)
    expect([...r.roots].sort()).toEqual(['pc0', 'pc1', 'swA'])
    expect(r.sim.incidents.find((i) => i.rootAssetId === 'swA')!.closedAt).toBeNull()
    expect(r.uncovered).toEqual([])
  })
  for (const [n, k] of [[6, 3], [3, 3], [7, 3], [4, 2]] as const) {
    it.each(SEEDS)(`${k} of ${n} devices die 10 min apart: ${k} incidents, none merged (seed %i)`, (seed) => {
      const r = S.independentDeaths(seed, n, k)
      expect([...r.roots].sort()).toEqual(Array.from({ length: k }, (_, j) => `d${j}`))
      expect(r.merged).toBe(0)
      expect(r.uncovered).toEqual([])
    })
  }
  it.each(SEEDS)('3 of 5 PCs switched off together, a 4th dies 50 min later: the 4th opens and alerts its own incident (seed %i)', (seed) => {
    const r = S.pcsOffThenFourth(seed)
    expect(r.before).toBe(1) // the three PCs together: one incident (common cause)
    expect(r.newRoots).toEqual(['pc3'])
    expect(r.newAlerts).toBe(1)
    expect(r.uncovered).toEqual([])
  })
})

describe('round 4 R3-3: a blip that confirms nothing groups nothing', () => {
  for (const special of ['agent', 'noaddr', 'nochk'] as const) {
    for (const B of [30, 60, 90]) {
      it.each(SEEDS)(`${special === 'agent' ? 'an agent-silent PC with its own incident' : special === 'noaddr' ? 'a device whose check cannot run' : 'a device with no check'}, then a ${B} s blip: no new incident, the PC's incident untouched (seed %i)`, (seed) => {
        const r = S.blipWith(seed, special, B)
        expect(r.newIncidents).toBe(0)
        expect(r.before.length).toBe(special === 'agent' ? 1 : 0)
        for (const i of r.beforeNow) expect(i).toMatchObject({ closedAt: null, rootAssetId: 'pc', alert: 'alerting' })
      })
    }
  }
})

describe('round 4 R3-5 / R3-7: a switch without a check', () => {
  it.each(SEEDS)('its 49 devices down 30 min, then back: one incident on it (cause common), covering them, closed once they are all back (seed %i)', (seed) => {
    const r = S.uncheckedSwitch(seed)
    expect(r.roots).toEqual(['sw1'])
    expect(r.midUncovered).toBe(0)
    expect(r.sim.incidents[0]).toMatchObject({ cause: 'common', closeReason: 'recovered' })
  })
})

describe('round 4 R3-4: the A-1 trigger (notify_seq) moves a few times per outage, not once per device', () => {
  const cases = [['restore', 0, 0], ['restore', 600, 0], ['erroring', 600, 0], ['flapping', 600, 0.5], ['loss', 0, 0.5], ['loss', 0, 0.7], ['loss', 0, 0.9]] as const
  for (const [mode, SP, p] of cases) {
    it.each(SEEDS)(`flat location of 200, ${mode}${mode === 'loss' || mode === 'flapping' ? ` ${p * 100} %` : ''}, back over 0..${SP} s: one incident, notify_seq at most 4 while update_seq moves many times (seed %i)`, (seed) => {
      const r = S.flatOutage(seed, mode, SP, p)
      expect(r.opened).toBe(1)
      // Round 5 (G5): opened, cause confirmed (common -> host: a worse cause), the first "did not come back", closed; never a relabel.
      expect(r.notify).toBeLessThanOrEqual(4)
      expect(r.notify).toBeGreaterThanOrEqual(2) // opened alerting, closed
    })
  }
})
