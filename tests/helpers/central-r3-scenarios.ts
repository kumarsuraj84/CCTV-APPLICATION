// M-1 fix round 3: the reviewer's round-2 scenarios (rr2/scenarios.ts), seeded, over the real engine through tests/helpers/central-sim.ts.
// Each returns what the tests assert on: incidents ever opened / alerted, and whether every device that is failing at the end is reachable
// from an ALERTING open incident (its own, or its root's).
import type { CheckConfig } from '@/lib/central/types'
import { CentralSim } from './central-sim'

export const prng = (s: number) => () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648 }
const ids = (n: number) => Array.from({ length: n }, (_, i) => `d${String(i).padStart(3, '0')}`)
export const secs = (sim: CentralSim, t: number) => (t - sim.T0) / 1000

export function loc(seed: number, n: number, child: Partial<CheckConfig> = {}, up: Partial<CheckConfig> = {}) {
  const sim = new CentralSim(seed)
  const I = ids(n)
  sim.addDevice({ id: I[0], locationId: 'L', parents: [], uplink: null }, ['reachability'], up)
  for (const id of I.slice(1)) sim.addDevice({ id, locationId: 'L', parents: [], uplink: I[0] }, ['reachability'], child)
  return { sim, I }
}

/** Every device in `failing` is OK, or covered by an open ALERTING incident (its own, or the root it is counted under). */
export function uncovered(sim: CentralSim, failing: Iterable<string>): string[] {
  const alerting = new Set(sim.open().filter((i) => i.alert === 'alerting').map((i) => i.rootAssetId))
  const out: string[] = []
  for (const id of failing) {
    const d = sim.prev.get(id)
    if (!d || d.state === 'ok') continue
    if (alerting.has(id)) continue
    if (d.suppressedBy && alerting.has(d.suppressedBy)) continue
    out.push(id)
  }
  return out
}

export type Outcome = { opened: number; alerted: number; uncovered: string[] }
const result = (sim: CentralSim, failingAtEnd: Iterable<string>): Outcome => ({ opened: sim.incidents.length, alerted: sim.incidents.filter((i) => i.everAlerted).length, uncovered: uncovered(sim, failingAtEnd) })

/** P1: window on the uplink; power work; the uplink back before the end; one device never comes back. */
export function windowDeviceDead(seed: number, dependants: boolean, deviceDead = true) {
  const { sim, I } = loc(seed, 50)
  const cut = 600, R = 1800, END = 2400
  sim.answer = (id, _k, t) => { const s = secs(sim, t); if (deviceDead && id === I[7] && s >= cut) return 'fail'; return s >= cut && s < R ? 'fail' : 'pass' }
  sim.run(300)
  sim.maintenance = [{ assetId: I[0], windowId: 'w', includeDependants: dependants }]
  sim.run(END - 300)
  sim.maintenance = []
  const end = sim.t
  sim.run(6 * 3600)
  return { sim, I, end, ...result(sim, deviceDead ? [I[7]] : []) }
}

/** P4d: flapping uplink (fails with p) during a real outage of every device; devices back over 0..SP s. */
export function flappingOutage(seed: number, p: number, SP: number) {
  const { sim, I } = loc(seed, 200)
  const r = prng(seed * 5 + 3)
  const back = new Map(I.map((id) => [id, r() * SP]))
  const rf = prng(seed * 13 + 1)
  const cut = 900, R = 900 + 1800
  sim.answer = (id, _k, t) => { const s = secs(sim, t); if (id === I[0]) return s >= cut && s < R && rf() < p ? 'fail' : 'pass'; return s >= cut && s < R + back.get(id)! ? 'fail' : 'pass' }
  sim.run(R + SP + 3600)
  return { sim, I, ...result(sim, []) }
}

/** P8: packet loss: every check at the location fails with p for 30 min. */
export function lossyLocation(seed: number, p: number) {
  const { sim, I } = loc(seed, 200)
  const rf = prng(seed * 17 + 5)
  const cut = 900, R = 2700
  let mid: Outcome | null = null
  sim.answer = (_id, _k, t) => { const s = secs(sim, t); return s >= cut && s < R && rf() < p ? 'fail' : 'pass' }
  for (let s = 0; s < R + 1800; s += 15) {
    sim.tick()
    if (!mid && secs(sim, sim.t) >= R - 15) mid = result(sim, I.filter((id) => sim.prev.get(id)?.state === 'not_ok'))
  }
  return { sim, I, mid: mid!, ...result(sim, []) }
}

/** P4c: uplink check errors; 200 devices cut 30 min; back over 0..SP s. */
export function erroringUplink(seed: number, SP: number) {
  const { sim, I } = loc(seed, 200)
  const r = prng(seed * 5 + 3)
  const back = new Map(I.map((id) => [id, r() * SP]))
  const cut = 900, R = 900 + 1800
  sim.answer = (id, _k, t) => { const s = secs(sim, t); if (id === I[0]) return s >= 600 ? 'error' : 'pass'; return s >= cut && s < R + back.get(id)! ? 'fail' : 'pass' }
  sim.run(R + SP + 3600)
  return { sim, I, ...result(sim, []) }
}

/** P5: WAN (check errors) -> 4 switches -> 160 devices, all cut 30 min, then back. */
export function nestedErroringWan(seed: number) {
  const sim = new CentralSim(seed)
  sim.addDevice({ id: 'wan', locationId: 'L', parents: [], uplink: null })
  for (let s = 0; s < 4; s++) {
    sim.addDevice({ id: `sw${s}`, locationId: 'L', parents: ['wan'], uplink: null })
    for (let k = 0; k < 40; k++) sim.addDevice({ id: `sw${s}-${k}`, locationId: 'L', parents: [`sw${s}`], uplink: null })
  }
  const cut = 900, R = 2700
  sim.answer = (id, _k, t) => { const s = secs(sim, t); if (id === 'wan') return s >= 600 ? 'error' : 'pass'; return s >= cut && s < R ? 'fail' : 'pass' }
  sim.run(R + 1800)
  return { sim, ...result(sim, []) }
}

/** P2: a device comes back after the restore, then fails again (a separate failure) at R + d. */
export function backThenFail(seed: number, d: number) {
  const { sim, I } = loc(seed, 200)
  const cut = 1200, R = 3000
  sim.answer = (id, _k, t) => { const s = secs(sim, t); if (id === I[7] && s >= R + d) return 'fail'; return s >= cut && s < R ? 'fail' : 'pass' }
  sim.run(R + d + 3600)
  return { sim, I, ...result(sim, [I[7]]) }
}

/** P9: flapping uplink (fails with p), ONE device dead. */
export function flappingOne(seed: number, p: number) {
  const { sim, I } = loc(seed, 50)
  const r = prng(seed * 11 + 7)
  sim.answer = (id, _k, t) => { const s = secs(sim, t); if (id === I[0]) return s >= 600 && r() < p ? 'fail' : 'pass'; return id === I[7] && s >= 600 ? 'fail' : 'pass' }
  sim.run(600 + 7200)
  return { sim, I, ...result(sim, [I[7]]) }
}

/** P6: a switch (20 devices) behind a healthy uplink blips DOWN for 4 minutes; 5 devices behind it do not come back. */
export function switchBlip(seed: number) {
  const { sim, I } = loc(seed, 10)
  sim.addDevice({ id: 'sw', locationId: 'L', parents: [], uplink: I[0] })
  for (let k = 0; k < 20; k++) sim.addDevice({ id: `s${k}`, locationId: 'L', parents: ['sw'], uplink: null })
  sim.answer = (id, _k, t) => {
    const s = secs(sim, t)
    if (id === 'sw') return s >= 600 && s < 840 ? 'fail' : 'pass'
    if (/^s\d+$/.test(id)) return s >= 600 && (Number(id.slice(1)) < 5 || s < 840) ? 'fail' : 'pass'
    return 'pass'
  }
  sim.run(600 + 3600)
  return { sim, I, ...result(sim, ['s0', 's1', 's2', 's3', 's4']) }
}
