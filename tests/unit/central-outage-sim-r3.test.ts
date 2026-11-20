import { beforeEach, describe, expect, it } from 'vitest'
import * as S from '../helpers/central-r3-scenarios'

// M-1 fix round 3 (re-review 2 in m1-review.md; the reviewer's rr2/scenarios.ts ported to tests/helpers/central-r3-scenarios.ts),
// seeded, real engine, 15 s ticks, production jitter. Two bounds are asserted every time: the number of incidents is small AND every device
// still failing is reachable from an ALERTING open incident (its own, or the root it is counted under).

// Hundreds of synchronous simulations in a row: yield to the event loop between tests so the worker can report progress.
beforeEach(() => new Promise<void>((resolve) => setImmediate(resolve)))

// The default policy (lib/central/correlate.ts DEFAULT_POLICY), written out so this file also runs against an engine without it.
const GRACE_S = 900
const SEEDS = Array.from({ length: 40 }, (_, i) => 101 + i * 7919)

describe('round 3 P-1: a device that does not come back after a maintenance window is alerted, within window end + grace', () => {
  for (const dep of [true, false]) {
    it.each(SEEDS)(`window on the uplink (dependants: ${dep}), one NVR never comes back, seed %i`, (seed) => {
      const r = S.windowDeviceDead(seed, dep)
      expect(r.opened).toBe(1)
      expect(r.alerted).toBe(1)
      expect(r.uncovered).toEqual([])
      const i = r.sim.incidents[0]
      expect(i.alertedAt! - r.end).toBeLessThanOrEqual((GRACE_S + 60) * 1000)
      expect(i.notBackCount).toBe(1)
    })
  }
  it.each(SEEDS)('the same, but everything comes back: never alerted, closed (seed %i)', (seed) => {
    const r = S.windowDeviceDead(seed, true, false)
    expect(r.alerted).toBe(0)
    expect(r.sim.incidents[0]).toMatchObject({ everAlerted: false, closeReason: 'recovered' })
  })
})

describe('round 3 P-2: many devices behind a flapping, lossy or unverifiable parent are one common-cause incident', () => {
  for (const SP of [0, 600]) {
    it.each(SEEDS)(`uplink fails 50% of its runs, all 200 devices down 30 min, back over 0..${SP} s, seed %i`, (seed) => {
      const r = S.flappingOutage(seed, 0.5, SP)
      expect(r.opened).toBe(1)
      expect(r.sim.incidents[0].rootAssetId).toBe(r.I[0])
      expect(r.uncovered).toEqual([])
    })
  }
  for (const p of [0.5, 0.7, 0.9]) {
    it.each(SEEDS)(`packet loss ${p * 100}% on every check at the location for 30 min, seed %i`, (seed) => {
      const r = S.lossyLocation(seed, p)
      expect(r.opened).toBe(1)
      expect(r.mid.uncovered).toEqual([]) // during the loss every confirmed NOT OK is under the alerting incident
    })
  }
  for (const SP of [0, 600]) {
    it.each(SEEDS)(`uplink check errors, 200 devices cut 30 min, back over 0..${SP} s, seed %i`, (seed) => {
      const r = S.erroringUplink(seed, SP)
      expect(r.opened).toBe(1)
      expect(r.uncovered).toEqual([])
    })
  }
  it.each(SEEDS)('a switch (20 devices) behind a healthy uplink blips down 4 min, 5 devices stay down: one incident, on the switch, covering them (seed %i)', (seed) => {
    const r = S.switchBlip(seed)
    expect(r.sim.incidents.map((i) => i.rootAssetId)).toEqual(['sw'])
    expect(r.uncovered).toEqual([])
  })
  it.each(SEEDS)('WAN (check errors) -> 4 switches -> 160 devices, all cut: one incident, on the WAN (seed %i)', (seed) => {
    const r = S.nestedErroringWan(seed)
    expect(r.opened).toBe(1)
    expect(r.sim.incidents[0].rootAssetId).toBe('wan')
  })
})

describe('round 3: the bounded guarantees still hold', () => {
  for (const d of [120, 300, 600]) {
    it.each(SEEDS)(`a device back after the restore that fails again at R+${d} s is never lost (own incident, or under an alerting one), seed %i`, (seed) => {
      const r = S.backThenFail(seed, d)
      expect(r.opened).toBeLessThanOrEqual(2)
      expect(r.uncovered).toEqual([])
    })
  }
  for (const p of [0.3, 0.5, 0.7]) {
    it.each(SEEDS)(`flapping uplink (${p * 100}%), one device dead: covered by an alerting incident, at most 2 incidents, seed %i`, (seed) => {
      const r = S.flappingOne(seed, p)
      expect(r.opened).toBeLessThanOrEqual(2)
      expect(r.uncovered).toEqual([])
    })
  }
})
