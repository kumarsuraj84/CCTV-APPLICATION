import { beforeEach, describe, expect, it } from 'vitest'
import { COINCIDENCE_MS, DEFAULT_POLICY } from '@/lib/central/correlate'
import * as S from '../helpers/central-r5-scenarios'

// M-1 fix round 5 (re-review 4 in .superpowers/sdd/drishti2/m1-review.md: R4-1..R4-5; scenarios in tests/helpers/central-r5-scenarios.ts),
// seeded, real engine, 15 s ticks, production jitter. The grouping rule and its invariants (G1-G5) are stated at the top of
// lib/central/correlate.ts; the bounds asserted here are the ones docs/drishti/central-monitoring.md section 4.9 states.
// Packet loss over HOURS runs here (R4-1): a 6 h loss on a 30-device location, a 2 h loss on 200 devices (flat, and behind a core switch).

beforeEach(() => new Promise<void>((resolve) => setImmediate(resolve)))

const SEEDS = Array.from({ length: 40 }, (_, i) => 101 + i * 7919)
const SEEDS10 = SEEDS.slice(0, 10)
const H = 3600
/** The longest a failing device may wait uncovered while a group forms behind a parent with no evidence (G3): the hold limit plus a
 *  settle time (one coincidence window and a tick) plus the tick that sees it. */
const WAIT_BOUND_S = (DEFAULT_POLICY.holdLimitMs + COINCIDENCE_MS + 15_000) / 1000 + 15

describe('round 5 R4-1: packet loss for hours gives a bounded number of incidents and notify_seq moves', () => {
  for (const p of [0.2, 0.3, 0.5]) {
    it.each(SEEDS)(`30 devices behind a checked router, ${p * 100} % loss for 6 h: ONE incident on the router (plus at most one device confirmed before the group formed), notify_seq at most 4 (seed %i)`, (seed) => {
      const r = S.longLoss(seed, 'flat30', p, 6 * H)
      expect(r.opened).toBeLessThanOrEqual(2)
      expect(r.roots.filter((x) => x === 'u')).toHaveLength(1)
      expect(r.maxOpen).toBe(1)
      expect(r.maxNotify).toBeLessThanOrEqual(4) // opened, common -> host, not back (sticky), closed
      expect(r.openAtEnd).toBe(0)
    })
  }
  it.each(SEEDS10)('200 devices behind a checked router, 30 % loss for 2 h: ONE incident, notify_seq at most 4 (seed %i)', (seed) => {
    const r = S.longLoss(seed, 'flat200', 0.3, 2 * H)
    expect(r.roots).toEqual(['u'])
    expect(r.maxNotify).toBeLessThanOrEqual(4)
    expect(r.openAtEnd).toBe(0)
  })
  it.each(SEEDS10)(`router -> core switch -> 200 devices, 30 % loss for 2 h: at most 3 incidents (the core's group and the router's, at most 2 open at once), notify_seq at most 4 each (seed %i)`, (seed) => {
    const r = S.longLoss(seed, 'core200', 0.3, 2 * H)
    expect(r.opened).toBeLessThanOrEqual(3)
    expect(r.maxOpen).toBeLessThanOrEqual(2)
    expect(r.roots.every((x) => x === 'u' || x === 'core')).toBe(true)
    expect(r.maxNotify).toBeLessThanOrEqual(4)
    expect(r.openAtEnd).toBe(0)
  })
})

describe('round 5 R4-2: failures that start spread out give a bounded number of incidents', () => {
  for (const router of ['none', 'error', 'checked'] as const) {
    it.each(SEEDS)(`2 h WAN cut, 30 devices with intervals 30..3,600 s, router ${router}: ONE incident, nothing uncovered past the settle time (seed %i)`, (seed) => {
      const r = S.mixedIntervals(seed, router)
      expect(r.roots).toEqual(['u'])
      expect(r.longestUncovered).toBeLessThanOrEqual(60)
      expect(r.openAtEnd).toBe(0)
    })
  }
  for (const sw of ['answers', 'none', 'dies'] as const) {
    for (const SP of [300, 600, 1200]) {
      it.each(SEEDS)(`40 devices dying over ${SP} s behind a switch that ${sw === 'none' ? 'is unchecked' : sw}: ${SP < 1200 ? 'ONE incident' : 'at most 2 incidents'}, the longest uncovered wait within the hold limit + settle (seed %i)`, (seed) => {
        const r = S.spreadDeaths(seed, sw, SP)
        expect(r.opened).toBeLessThanOrEqual(SP < 1200 ? 1 : 2)
        expect(r.roots[r.roots.length - 1]).toBe('sw')
        expect(r.maxOpen).toBeLessThanOrEqual(SP < 1200 ? 1 : 2)
        expect(r.longestUncovered).toBeLessThanOrEqual(WAIT_BOUND_S)
      })
    }
  }
  for (const SP of [300, 600, 1200]) {
    it.each(SEEDS)(`power fading over ${SP} s, the router last: ${SP < 1200 ? 'ONE incident' : 'at most 2 incidents'}, ending on the router (seed %i)`, (seed) => {
      const r = S.powerFading(seed, SP)
      expect(r.opened).toBeLessThanOrEqual(SP < 1200 ? 1 : 2)
      expect(r.roots[r.roots.length - 1]).toBe('u')
      expect(r.maxOpen).toBe(1)
      expect(r.merged).toBeLessThanOrEqual(1)
      expect(r.longestUncovered).toBeLessThanOrEqual(WAIT_BOUND_S)
    })
  }
  for (const router of ['none', 'error', 'checked'] as const) {
    it.each(SEEDS)(`two devices behind a router (${router}), WAN cut: ${router === 'checked' ? 'one incident on the router' : 'one incident each (no group of 2), uncovered at most the settle time / hold limit'} (seed %i)`, (seed) => {
      const r = S.twoDevices(seed, router)
      if (router === 'checked') {
        expect(r.roots).toEqual(['u'])
        expect(r.longestUncovered).toBeLessThanOrEqual(150) // at most the settle time (120 s cap + a tick) and the tick that sees it
      } else {
        expect([...r.roots].sort()).toEqual(['a', 'b'])
        // Unchecked router: one coincidence window + a tick (R4-2: no zero settle time); erroring router: the hold limit (documented).
        expect(r.longestUncovered).toBeLessThanOrEqual(router === 'none' ? (COINCIDENCE_MS + 15_000) / 1000 + 15 : DEFAULT_POLICY.holdLimitMs / 1000 + 15)
      }
    })
  }
  for (const router of ['error', 'none', 'checked'] as const) {
    it.each(SEEDS)(`a flaky device (25 % for 4 h), then a WAN cut (router ${router}): ONE incident for the cut; the flaky device only ever has its own (seed %i)`, (seed) => {
      const r = S.flakyThenCut(seed, router)
      expect(r.roots.filter((x) => x === 'u')).toHaveLength(1)
      expect(r.roots.filter((x) => x !== 'u' && x !== 'd3')).toEqual([])
      expect(r.maxOpen).toBeLessThanOrEqual(2)
      expect(r.openAtEnd).toBe(0)
    })
  }
})

describe('round 5 R4-3: notify_seq does not move on a cause relabel', () => {
  for (const p of [0.3, 0.5]) {
    it.each(SEEDS)(`a PC whose agent is stopped and whose reachability loses ${p * 100} % for 2 h: one incident, notify_seq at most 2 (seed %i)`, (seed) => {
      const r = S.agentDeadLossy(seed, p)
      expect(r.roots).toEqual(['pc'])
      expect(r.maxNotify).toBeLessThanOrEqual(2) // opened; at most one escalation agent -> host, never back
    })
  }
})

describe('round 5 R4-4 / R4-5: independent failures keep their own incidents', () => {
  for (const late of [900, 3000]) {
    it.each(SEEDS)(`3 PCs switched off together, a 4th dying ${late} s later: the group and the 4th's own incident (plus a first PC's, merged into the group, at most once), (seed %i)`, (seed) => {
      const r = S.pcsOff(seed, late)
      expect(r.opened).toBeLessThanOrEqual(3)
      expect(r.merged).toBe(r.opened - 2)
      expect(r.sim.open().map((i) => i.rootAssetId).sort()).toEqual(['pc3', 'u'])
      expect(r.longestUncovered).toBeLessThanOrEqual(WAIT_BOUND_S)
    })
  }
  it.each(SEEDS)('a switch dead 20 min before a WAN cut keeps its own incident (never merged), still open after the WAN is back (seed %i)', (seed) => {
    const r = S.deadSwitchBeforeCut(seed)
    expect(r.roots).toEqual(['swA', 'u'])
    expect(r.merged).toBe(0)
    expect(r.sim.open().map((i) => i.rootAssetId)).toEqual(['swA'])
    expect(r.longestUncovered).toBeLessThanOrEqual(WAIT_BOUND_S)
  })
  for (const after of [60, 180, 300]) {
    it.each(SEEDS)(`a device dying ${after} s after a restore: at most 2 incidents, covered (seed %i)`, (seed) => {
      const r = S.dieAfterRestore(seed, after)
      expect(r.opened).toBeLessThanOrEqual(2)
      expect(r.longestUncovered).toBeLessThanOrEqual(WAIT_BOUND_S)
    })
  }
  it.each(SEEDS)('two 10 min WAN cuts 20 min apart: two incidents (a later failure after a recovery opens its own), notify_seq at most 3 each (seed %i)', (seed) => {
    const r = S.twoCuts(seed)
    expect(r.roots).toEqual(['u', 'u'])
    expect(r.maxNotify).toBeLessThanOrEqual(3)
    expect(r.maxOpen).toBe(1)
  })
})
