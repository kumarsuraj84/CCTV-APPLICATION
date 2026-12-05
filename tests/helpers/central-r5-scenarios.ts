// M-1 fix round 5: the reviewer's round-4 attacks (re-review 4 in .superpowers/sdd/drishti2/m1-review.md: R4-1..R4-5, rr5/attack.ts and
// loss.ts, rebuilt here from the review's descriptions because the reviewer's scratch files are gone), seeded, over the real engine
// through tests/helpers/central-sim.ts. Each returns what the tests assert on: incidents ever opened and their roots, alerts, the A-1
// trigger (notifySeq), the most incidents open at once, and the LONGEST continuous time a really failing device was not covered by an
// alerting open incident (its own, or the root it is counted under).
import type { CheckConfig, CheckKind } from '@/lib/central/types'
import { CentralSim } from './central-sim'
import { prng, secs } from './central-r3-scenarios'

type Add = { parents?: string[]; uplink?: string | null; kinds?: CheckKind[]; cfg?: Partial<CheckConfig> }
const add = (sim: CentralSim, id: string, o: Add = {}) =>
  sim.addDevice({ id, locationId: 'L', parents: o.parents ?? [], uplink: o.uplink ?? null }, o.kinds ?? ['reachability'], o.cfg ?? {})

export const summary = (sim: CentralSim) => ({
  opened: sim.incidents.length,
  roots: sim.incidents.map((i) => i.rootAssetId),
  alerted: sim.incidents.filter((i) => i.everAlerted).length,
  notify: sim.incidents.reduce((a, i) => a + i.notifySeq, 0),
  maxNotify: Math.max(0, ...sim.incidents.map((i) => i.notifySeq)),
  merged: sim.incidents.filter((i) => i.closeReason === 'merged').length,
  openAtEnd: sim.open().length,
})

/**
 * Runs `sec` seconds and tracks coverage: for every device whose ground truth (`failing(id, s)`) is failing and whose evaluated state is
 * not OK, the continuous time it is NOT covered by an alerting open incident (its own, or the root it is suppressed by / counted under).
 * Returns the longest such span in seconds and the most incidents open at once.
 */
export function track(sim: CentralSim, sec: number, failing: (id: string, s: number) => boolean) {
  const since = new Map<string, number>()
  let longest = 0
  let maxOpen = 0
  for (let k = 0; k < sec; k += 15) {
    sim.tick()
    const now = secs(sim, sim.t - sim.tickMs)
    const open = sim.open()
    maxOpen = Math.max(maxOpen, open.length)
    const alerting = new Set(open.filter((i) => i.alert === 'alerting').map((i) => i.rootAssetId))
    for (const d of sim.devices) {
      const e = sim.prev.get(d.id)
      const bad = failing(d.id, now) && !!e && e.state !== 'ok' && !alerting.has(d.id) && !(e.suppressedBy && alerting.has(e.suppressedBy))
      if (!bad) { since.delete(d.id); continue }
      if (!since.has(d.id)) since.set(d.id, now)
      longest = Math.max(longest, now - since.get(d.id)! + 15)
    }
  }
  return { longestUncovered: longest, maxOpen }
}

export type LossShape = 'flat30' | 'flat200' | 'core200'

/**
 * R4-1: a location link losing p of its packets for `dur` seconds: every check at the location fails with p. 'flat30' / 'flat200': n
 * devices directly behind the router u (checked); 'core200': router u -> core switch -> 200 devices.
 */
export function longLoss(seed: number, shape: LossShape, p: number, dur: number) {
  const sim = new CentralSim(seed)
  add(sim, 'u')
  const n = shape === 'flat30' ? 30 : 200
  if (shape === 'core200') add(sim, 'core', { uplink: 'u' })
  for (let j = 0; j < n; j++) add(sim, `d${j}`, shape === 'core200' ? { parents: ['core'] } : { uplink: 'u' })
  const rf = prng(seed * 17 + 5)
  const cut = 900, R = cut + dur
  sim.answer = (_id, _k, t) => { const s = secs(sim, t); return s >= cut && s < R && rf() < p ? 'fail' : 'pass' }
  const cov = track(sim, R + 1800, () => false) // under loss nothing is really down: coverage is not asserted, only volume
  return { sim, ...cov, ...summary(sim) }
}

const INTERVALS = [30, 60, 120, 300, 600, 900, 1800, 3600]

/**
 * R4-2 B3: a 2 h WAN cut behind a router that is unchecked ('none'), whose check errors ('error') or is checked ('checked'); 30 devices
 * with reachability intervals 30..3,600 s (freshness 3 x interval).
 */
export function mixedIntervals(seed: number, router: 'none' | 'error' | 'checked') {
  const sim = new CentralSim(seed)
  add(sim, 'u', { kinds: router === 'none' ? [] : ['reachability'] })
  const D = Array.from({ length: 30 }, (_, j) => `d${j}`)
  D.forEach((d, j) => { const iv = INTERVALS[j % INTERVALS.length]; add(sim, d, { uplink: 'u', cfg: { intervalSec: iv, freshnessSec: Math.max(300, 3 * iv) } }) })
  const cut = 900, R = cut + 7200
  sim.answer = (id, _k, t) => {
    const s = secs(sim, t)
    if (id === 'u' && router === 'error') return s >= cut ? 'error' : 'pass'
    return s >= cut && s < R ? 'fail' : 'pass'
  }
  const cov = track(sim, R + 3 * 3600, (id, s) => id !== 'u' && s >= cut && s < R)
  return { sim, ...cov, ...summary(sim) }
}

/**
 * R4-2 B1: router u -> switch sw -> 40 devices that die at random times within SP s after 900 s (and come back an hour later). The
 * switch answers ('answers'), has no check ('none'), or dies at the end of the spread ('dies').
 */
export function spreadDeaths(seed: number, sw: 'answers' | 'none' | 'dies', SP: number) {
  const sim = new CentralSim(seed)
  add(sim, 'u')
  add(sim, 'sw', { uplink: 'u', kinds: sw === 'none' ? [] : ['reachability'] })
  const D = Array.from({ length: 40 }, (_, j) => `d${j}`)
  for (const d of D) add(sim, d, { parents: ['sw'] })
  const r = prng(seed * 7 + 11)
  const at = new Map(D.map((d) => [d, 900 + r() * SP]))
  at.set('sw', sw === 'dies' ? 900 + SP : Infinity)
  const back = 900 + SP + 3600
  sim.answer = (id, _k, t) => { const s = secs(sim, t); return s >= (at.get(id) ?? Infinity) && s < back ? 'fail' : 'pass' }
  const cov = track(sim, back + 3600, (id, s) => s >= (at.get(id) ?? Infinity) && s < back)
  return { sim, ...cov, ...summary(sim) }
}

/** R4-2 B2: power fading at a location: 30 devices behind router u die at random times within SP s after 900 s, the router last. */
export function powerFading(seed: number, SP: number) {
  const sim = new CentralSim(seed)
  add(sim, 'u')
  const D = Array.from({ length: 30 }, (_, j) => `d${j}`)
  for (const d of D) add(sim, d, { uplink: 'u' })
  const r = prng(seed * 7 + 13)
  const at = new Map<string, number>(D.map((d) => [d, 900 + r() * SP]))
  at.set('u', 900 + SP)
  const back = 900 + SP + 3600
  sim.answer = (id, _k, t) => { const s = secs(sim, t); return s >= at.get(id)! && s < back ? 'fail' : 'pass' }
  const cov = track(sim, back + 3600, (id, s) => s >= at.get(id)! && s < back)
  return { sim, ...cov, ...summary(sim) }
}

/** R4-4 A1: 6 PCs (reachability + agent) behind u; 3 switched off within 2 min at 900 s; a 4th dies `late` s after them. */
export function pcsOff(seed: number, late: number) {
  const sim = new CentralSim(seed)
  add(sim, 'u')
  for (let k = 0; k < 6; k++) add(sim, `pc${k}`, { uplink: 'u', kinds: ['reachability', 'agent_heartbeat'] })
  const r = prng(seed * 3 + 7)
  const at = new Map<string, number>([['pc0', 900 + r() * 120], ['pc1', 900 + r() * 120], ['pc2', 900 + r() * 120], ['pc3', 900 + late]])
  sim.answer = (id, _k, t) => (secs(sim, t) >= (at.get(id) ?? Infinity) ? 'fail' : 'pass')
  const cov = track(sim, 900 + late + 1800, (id, s) => s >= (at.get(id) ?? Infinity))
  return { sim, ...cov, ...summary(sim) }
}

/** R4-5 A2: WAN cut 900..2,700 s on a flat 30 (u checked); one device dies again `after` s after the restore and stays down. */
export function dieAfterRestore(seed: number, after: number) {
  const sim = new CentralSim(seed)
  add(sim, 'u')
  for (let j = 0; j < 30; j++) add(sim, `d${j}`, { uplink: 'u' })
  const cut = 900, R = 2700
  sim.answer = (id, _k, t) => { const s = secs(sim, t); return (s >= cut && s < R) || (id === 'd7' && s >= R + after) ? 'fail' : 'pass' }
  const cov = track(sim, R + after + 3600, (id, s) => (s >= cut + 60 && s < R) || (id === 'd7' && s >= R + after))
  return { sim, ...cov, ...summary(sim) }
}

/** R4-2 C3: a device that fails 25 % of its runs for 4 h, then a 30 min WAN cut; the router errors / is unchecked / is checked. */
export function flakyThenCut(seed: number, router: 'error' | 'none' | 'checked') {
  const sim = new CentralSim(seed)
  add(sim, 'u', { kinds: router === 'none' ? [] : ['reachability'] })
  for (let j = 0; j < 30; j++) add(sim, `d${j}`, { uplink: 'u' })
  const rf = prng(seed * 23 + 1)
  const cut = 4 * 3600, R = cut + 1800
  sim.answer = (id, _k, t) => {
    const s = secs(sim, t)
    if (id === 'u' && router === 'error') return s >= cut ? 'error' : 'pass'
    if (s >= cut && s < R) return 'fail'
    return id === 'd3' && s < cut && rf() < 0.25 ? 'fail' : 'pass'
  }
  const cov = track(sim, R + 3600, (id, s) => id !== 'u' && s >= cut && s < R)
  return { sim, ...cov, ...summary(sim) }
}

/** D1: two devices behind u, a 30 min WAN cut; the router unchecked / erroring / checked. */
export function twoDevices(seed: number, router: 'none' | 'error' | 'checked') {
  const sim = new CentralSim(seed)
  add(sim, 'u', { kinds: router === 'none' ? [] : ['reachability'] })
  add(sim, 'a', { uplink: 'u' })
  add(sim, 'b', { uplink: 'u' })
  const cut = 900, R = cut + 1800
  sim.answer = (id, _k, t) => { const s = secs(sim, t); if (id === 'u' && router === 'error') return s >= cut ? 'error' : 'pass'; return s >= cut && s < R ? 'fail' : 'pass' }
  const cov = track(sim, R + 3600, (id, s) => id !== 'u' && s >= cut && s < R)
  return { sim, ...cov, ...summary(sim) }
}

/** R4-3 E1: a PC whose agent is dead and whose reachability loses p of its runs for 2 h (u healthy, 10 other devices). */
export function agentDeadLossy(seed: number, p: number) {
  const sim = new CentralSim(seed)
  add(sim, 'u')
  for (let j = 0; j < 10; j++) add(sim, `d${j}`, { uplink: 'u' })
  add(sim, 'pc', { uplink: 'u', kinds: ['reachability', 'agent_heartbeat'] })
  const rf = prng(seed * 29 + 3)
  const start = 900, end = start + 7200
  sim.answer = (id, k, t) => {
    const s = secs(sim, t)
    if (id !== 'pc' || s < start) return 'pass'
    if (k === 'agent_heartbeat') return 'fail'
    return s < end && rf() < p ? 'fail' : 'pass'
  }
  const cov = track(sim, end + 1800, (id, s) => id === 'pc' && s >= start + 300)
  return { sim, ...cov, ...summary(sim) }
}

/** R4-5 E2: router u -> 2 switches x 20; switch A dies 20 min before a 30 min WAN cut and stays down. */
export function deadSwitchBeforeCut(seed: number) {
  const sim = new CentralSim(seed)
  add(sim, 'u')
  for (const sw of ['swA', 'swB']) {
    add(sim, sw, { uplink: 'u' })
    for (let j = 0; j < 20; j++) add(sim, `${sw}-${j}`, { parents: [sw] })
  }
  const dead = 900, cut = dead + 1200, R = cut + 1800
  sim.answer = (id, _k, t) => { const s = secs(sim, t); return (id.startsWith('swA') && s >= dead) || (s >= cut && s < R) ? 'fail' : 'pass' }
  const cov = track(sim, R + 3600, (id, s) => (id.startsWith('swA') && s >= dead) || (s >= cut + 60 && s < R))
  return { sim, ...cov, ...summary(sim) }
}

/** E3: two 10 min WAN cuts 20 min apart on a flat 30 (u checked). */
export function twoCuts(seed: number) {
  const sim = new CentralSim(seed)
  add(sim, 'u')
  for (let j = 0; j < 30; j++) add(sim, `d${j}`, { uplink: 'u' })
  const cuts = [[900, 1500], [2700, 3300]]
  sim.answer = (_id, _k, t) => { const s = secs(sim, t); return cuts.some(([a, b]) => s >= a && s < b) ? 'fail' : 'pass' }
  const cov = track(sim, 3300 + 3600, (_id, s) => cuts.some(([a, b]) => s >= a + 60 && s < b))
  return { sim, ...cov, ...summary(sim) }
}
