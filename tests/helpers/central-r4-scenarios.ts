// M-1 fix round 4: the reviewer's round-3 scenarios (re-review 3 in .superpowers/sdd/drishti2/m1-review.md: rr3/scenarios.ts and extra.ts),
// seeded, over the real engine through tests/helpers/central-sim.ts. Each returns what the tests assert on: incidents ever opened and
// their roots, alerts, the A-1 trigger (notifySeq), and the failing devices not covered by an ALERTING open incident.
import type { CheckKind } from '@/lib/central/types'
import { CentralSim } from './central-sim'
import { prng, secs, uncovered } from './central-r3-scenarios'

const add = (sim: CentralSim, id: string, o: { parents?: string[]; uplink?: string | null; kinds?: CheckKind[] } = {}) =>
  sim.addDevice({ id, locationId: 'L', parents: o.parents ?? [], uplink: o.uplink ?? null }, o.kinds ?? ['reachability'])

const summary = (sim: CentralSim) => ({
  opened: sim.incidents.length,
  roots: sim.incidents.map((i) => i.rootAssetId),
  alerted: sim.incidents.filter((i) => i.everAlerted).length,
  notify: sim.incidents.reduce((a, i) => a + i.notifySeq, 0),
  updates: sim.incidents.reduce((a, i) => a + i.updateSeq, 0),
})

/** WAN router u -> ONE core switch -> 200 devices (the usual location). */
function coreLocation(seed: number) {
  const sim = new CentralSim(seed)
  add(sim, 'u')
  add(sim, 'core', { uplink: 'u' })
  const D = Array.from({ length: 200 }, (_, j) => `d${j}`)
  for (const d of D) add(sim, d, { parents: ['core'] })
  return { sim, all: ['u', 'core', ...D] }
}

/**
 * R3-1. mode 'hard': the WAN cut 30 min (u, core, devices fail), back at once or over 0..SP s. 'flap': u fails p of its runs while core
 * and devices are hard down. 'loss': every check at the location fails with p. `maxUncovered`: the most failing devices not covered by
 * an alerting incident at any tick from 5 min after the cut to the restore.
 */
export function wanCore(seed: number, mode: 'hard' | 'flap' | 'loss', p: number, SP: number) {
  const { sim, all } = coreLocation(seed)
  const r = prng(seed * 3 + 1)
  const back = new Map(all.map((id) => [id, id === 'u' ? 0 : r() * SP]))
  const rf = prng(seed * 19 + 1)
  const cut = 900, R = 2700
  sim.answer = (id, _k, t) => {
    const s = secs(sim, t)
    if (mode === 'loss') return s >= cut && s < R && rf() < p ? 'fail' : 'pass'
    if (mode === 'flap' && id === 'u') return s >= cut && s < R && rf() < p ? 'fail' : 'pass'
    return s >= cut && s < R + back.get(id)! ? 'fail' : 'pass'
  }
  let maxUncovered = 0
  for (let s = 0; s < R + SP + 3600; s += 15) {
    sim.tick()
    const now = secs(sim, sim.t)
    if (now >= cut + 300 && now < R) maxUncovered = Math.max(maxUncovered, uncovered(sim, all).length)
  }
  return { sim, maxUncovered, openAtEnd: sim.open().length, ...summary(sim) }
}

/** R3-2 QA5: router -> 4 switches x 49; three switches (and their devices) fail independently, 600 s apart, and stay down. */
export function threeSwitchesIndependently(seed: number) {
  const sim = new CentralSim(seed)
  add(sim, 'u')
  for (let k = 0; k < 4; k++) {
    add(sim, `sw${k}`, { uplink: 'u' })
    for (let j = 0; j < 49; j++) add(sim, `sw${k}-${j}`, { parents: [`sw${k}`] })
  }
  sim.answer = (id, _k, t) => { const s = secs(sim, t); return (id.startsWith('sw1') && s >= 900) || (id.startsWith('sw2') && s >= 1500) || (id.startsWith('sw3') && s >= 2100) ? 'fail' : 'pass' }
  sim.run(4500)
  const failing = sim.devices.map((d) => d.id).filter((id) => /^sw[123]/.test(id))
  return { sim, merged: sim.incidents.filter((i) => i.closeReason === 'merged').length, uncovered: uncovered(sim, failing), ...summary(sim) }
}

/** R3-2 QB: router -> 2 switches x 20 + 4 PCs; switch A dies at 600 s, PCs 0 and 1 are switched off at 1800 s. */
export function deadSwitchThenPcsOff(seed: number) {
  const sim = new CentralSim(seed)
  add(sim, 'u')
  for (const sw of ['swA', 'swB']) {
    add(sim, sw, { uplink: 'u' })
    for (let j = 0; j < 20; j++) add(sim, `${sw}-${j}`, { parents: [sw] })
  }
  for (let k = 0; k < 4; k++) add(sim, `pc${k}`, { uplink: 'u', kinds: ['reachability', 'agent_heartbeat'] })
  sim.answer = (id, _k, t) => { const s = secs(sim, t); return (id.startsWith('swA') && s >= 600) || ((id === 'pc0' || id === 'pc1') && s >= 1800) ? 'fail' : 'pass' }
  sim.run(1800 + 3600)
  const failing = ['swA', ...Array.from({ length: 20 }, (_, j) => `swA-${j}`), 'pc0', 'pc1']
  return { sim, uncovered: uncovered(sim, failing), ...summary(sim) }
}

/** R3-2 QE: n devices behind a healthy uplink; k of them die independently, 600 s apart. */
export function independentDeaths(seed: number, n: number, k: number) {
  const sim = new CentralSim(seed)
  add(sim, 'u')
  for (let j = 0; j < n; j++) add(sim, `d${j}`, { uplink: 'u' })
  sim.answer = (id, _k, t) => { const s = secs(sim, t); const j = Number(id.slice(1)); return id !== 'u' && j < k && s >= 600 + j * 600 ? 'fail' : 'pass' }
  sim.run(600 + k * 600 + 1800)
  const failing = Array.from({ length: k }, (_, j) => `d${j}`)
  return { sim, merged: sim.incidents.filter((i) => i.closeReason === 'merged').length, uncovered: uncovered(sim, failing), ...summary(sim) }
}

/** R3-2 QC: 3 of 5 PCs switched off together at 600 s; a 4th dies at 3600 s. */
export function pcsOffThenFourth(seed: number) {
  const sim = new CentralSim(seed)
  add(sim, 'u')
  for (let k = 0; k < 5; k++) add(sim, `pc${k}`, { uplink: 'u', kinds: ['reachability', 'agent_heartbeat'] })
  sim.answer = (id, _k, t) => { const s = secs(sim, t); return (['pc0', 'pc1', 'pc2'].includes(id) && s >= 600) || (id === 'pc3' && s >= 3600) ? 'fail' : 'pass' }
  sim.run(3600)
  const before = sim.incidents.length
  const alertsBefore = sim.incidents.filter((i) => i.everAlerted).length
  sim.run(1800)
  const after = sim.incidents.slice(before)
  return { sim, before, newIncidents: after.length, newAlerts: sim.incidents.filter((i) => i.everAlerted).length - alertsBefore, newRoots: after.map((i) => i.rootAssetId), uncovered: uncovered(sim, ['pc0', 'pc1', 'pc2', 'pc3']) }
}

/**
 * R3-3 QD / QD2 / QD3: 29 devices behind the uplink plus one special device: 'agent' a PC whose agent is silent from 300 s (its own
 * incident), 'noaddr' a device whose check cannot run, 'nochk' a device with no check. A B-second blip of every check at 1800 s.
 */
export function blipWith(seed: number, special: 'agent' | 'noaddr' | 'nochk', B: number) {
  const sim = new CentralSim(seed)
  add(sim, 'u')
  for (let k = 1; k < 30; k++) add(sim, `d${k}`, { uplink: 'u' })
  if (special === 'agent') add(sim, 'pc', { uplink: 'u', kinds: ['reachability', 'agent_heartbeat'] })
  if (special === 'noaddr') add(sim, 'noaddr', { uplink: 'u' })
  if (special === 'nochk') add(sim, 'nochk', { uplink: 'u', kinds: [] })
  sim.answer = (id, k, t) => {
    const s = secs(sim, t)
    if (id === 'noaddr') return 'error'
    if (k === 'agent_heartbeat') return s >= 300 ? 'fail' : 'pass'
    return s >= 1800 && s < 1800 + B ? 'fail' : 'pass'
  }
  sim.run(1800)
  const before = sim.incidents.map((i) => ({ ...i }))
  sim.run(3 * 3600)
  const after = sim.incidents.slice(before.length)
  return { sim, before, newIncidents: after.length, newRoots: after.map((i) => i.rootAssetId), beforeNow: before.map((b) => sim.incidents.find((i) => i.id === b.id)!) }
}

/** R3-5 QA2b: router -> 4 switches x 49, switch 1 has NO check; its 49 devices are down 30 min, then back. */
export function uncheckedSwitch(seed: number) {
  const sim = new CentralSim(seed)
  add(sim, 'u')
  for (let k = 0; k < 4; k++) {
    add(sim, `sw${k}`, { uplink: 'u', kinds: k === 1 ? [] : ['reachability'] })
    for (let j = 0; j < 49; j++) add(sim, `sw${k}-${j}`, { parents: [`sw${k}`] })
  }
  sim.answer = (id, _k, t) => { const s = secs(sim, t); return id.startsWith('sw1-') && s >= 900 && s < 2700 ? 'fail' : 'pass' }
  let midUncovered = 0
  const members = Array.from({ length: 49 }, (_, j) => `sw1-${j}`)
  for (let s = 0; s < 2700 + 2 * 3600; s += 15) {
    sim.tick()
    const now = secs(sim, sim.t)
    if (now >= 1200 && now < 2700) midUncovered = Math.max(midUncovered, uncovered(sim, members).length)
  }
  return { sim, midUncovered, ...summary(sim) }
}

/** R3-4: the A-1 trigger over one outage-and-restore on a flat location of 200: restore over 0..SP s ('restore'), uplink check errors
 * ('erroring'), uplink fails 50 % ('flapping'), packet loss p on every check ('loss'). */
export function flatOutage(seed: number, mode: 'restore' | 'erroring' | 'flapping' | 'loss', SP: number, p = 0.5) {
  const sim = new CentralSim(seed)
  const I = Array.from({ length: 200 }, (_, i) => `d${String(i).padStart(3, '0')}`)
  for (const id of I) sim.addDevice({ id, locationId: 'L', parents: [], uplink: id === I[0] ? null : I[0] })
  const r = prng(seed * 5 + 3)
  const back = new Map(I.map((id) => [id, id === I[0] ? 0 : r() * SP]))
  const rf = prng(seed * 13 + 1)
  const cut = 900, R = 2700
  sim.answer = (id, _k, t) => {
    const s = secs(sim, t)
    if (mode === 'loss') return s >= cut && s < R && rf() < p ? 'fail' : 'pass'
    if (id === I[0] && mode === 'erroring') return s >= 600 ? 'error' : 'pass'
    if (id === I[0] && mode === 'flapping') return s >= cut && s < R && rf() < p ? 'fail' : 'pass'
    return s >= cut && s < R + back.get(id)! ? 'fail' : 'pass'
  }
  sim.run(R + SP + 3600)
  return { sim, ...summary(sim) }
}
