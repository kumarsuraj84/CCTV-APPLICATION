import { describe, expect, it } from 'vitest'
import { deviceAvailability, formatPct, mergeIntervals, sumAvailability, type Period } from '@/lib/central/availability'
import { notProvidedRecordingHealth, runCheck, safeDetail, type CentralProbes, type CheckTarget } from '@/lib/central/checks'
import { buildTopology, centralPolicy, centralPolicyReport, DEFAULT_POLICY, deviceOwnState, evaluate, sameDevice, wouldCycle, type DeviceInfo, type OpenIncident } from '@/lib/central/correlate'
import { applyRun, effectiveState, formatAge, schedule } from '@/lib/central/state-machine'
import { configProblem, DEFAULTS, freshState, type CheckConfig, type CheckKind, type CheckStateRow, type Outcome } from '@/lib/central/types'
import { selectDue, DEFAULT_LIMITS } from '@/lib/central/worker'

// M-1 (docs/drishti/central-monitoring.md): the pure engine. State machine (every transition, hysteresis, stale, unknown), scheduling
// (back-off, jitter), check runners with fakes (no credential or outside text in a result), correlation (parent/child, multi-level,
// cycles, shared parents, flapping, maintenance, a 200-device location outage = one incident) and availability (unknown excluded).

const T0 = Date.parse('2026-11-20T10:00:00Z')
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString()
const cfg = (kind: CheckKind, o: Partial<CheckConfig> = {}): CheckConfig => {
  const d = DEFAULTS[kind]
  return { id: o.id ?? `c-${kind}`, assetId: o.assetId ?? 'a', kind, intervalSec: d.intervalSec, timeoutMs: d.timeoutMs, freshnessSec: d.freshnessSec, openAfter: d.openAfter, closeAfter: d.closeAfter, params: { ...d.params }, ...o }
}
const run = (row: CheckStateRow, c: CheckConfig, outcome: Outcome, sec: number, detail: string = outcome) => applyRun(row, c, { checkId: c.id, at: at(sec), outcome, detail, durationMs: 1 })
const seq = (c: CheckConfig, outcomes: Outcome[], start = freshState(c.id)) => outcomes.reduce((row, o, i) => run(row, c, o, i * 60), start)

describe('M-1 state machine', () => {
  const reach = cfg('reachability') // open 3, close 2, fresh 300 s

  it('unknown -> ok on the first pass, with the evidence time and the time it changed', () => {
    const r = run(freshState('c'), reach, 'pass', 0, 'answers TCP 80 (3 ms)')
    expect(r).toMatchObject({ state: 'ok', evidenceAt: at(0), stateSince: at(0), consecutiveOk: 1, consecutiveFail: 0, reason: 'answers TCP 80 (3 ms)' })
  })
  it('ok -> not_ok only after openAfter failures in a row; before that the state is kept, the reason counts and the evidence does not move', () => {
    let r = seq(reach, ['pass'])
    r = run(r, reach, 'fail', 60, 'no answer')
    expect(r).toMatchObject({ state: 'ok', consecutiveFail: 1, evidenceAt: at(0) })
    expect(r.reason).toContain('1 of 3 failures')
    r = run(r, reach, 'fail', 120)
    expect(r.state).toBe('ok')
    r = run(r, reach, 'fail', 180, 'no answer')
    expect(r).toMatchObject({ state: 'not_ok', stateSince: at(180), evidenceAt: at(180), reason: 'no answer' })
  })
  it('not_ok -> ok only after closeAfter passes in a row', () => {
    let r = seq(reach, ['fail', 'fail', 'fail'])
    expect(r.state).toBe('not_ok')
    r = run(r, reach, 'pass', 200)
    expect(r.state).toBe('not_ok')
    expect(r.reason).toContain('1 of 2 successes')
    r = run(r, reach, 'pass', 260)
    expect(r).toMatchObject({ state: 'ok', stateSince: at(260) })
  })
  it('unknown -> not_ok after openAfter failures (stays UNKNOWN while counting)', () => {
    let r = run(freshState('c'), reach, 'fail', 0)
    expect(r.state).toBe('unknown')
    r = seq(reach, ['fail', 'fail', 'fail'])
    expect(r.state).toBe('not_ok')
  })
  it('flapping: alternating results never open or close a state (hysteresis)', () => {
    const flap: Outcome[] = Array.from({ length: 20 }, (_, i) => (i % 2 ? 'pass' : 'fail'))
    expect(seq(reach, ['pass', ...flap]).state).toBe('ok')
    expect(seq(reach, ['fail', 'fail', 'fail', ...flap.map((o) => (o === 'pass' ? 'pass' : 'fail') as Outcome)]).state).toBe('not_ok')
  })
  it('error: no evidence either way. A never-checked check stays UNKNOWN with the reason; a known state is kept, its evidence time does not move', () => {
    const u = run(freshState('c'), reach, 'error', 0, 'the device has no address')
    expect(u).toMatchObject({ state: 'unknown', evidenceAt: null })
    expect(u.reason).toContain('could not run: the device has no address')
    const ok = seq(reach, ['pass'])
    const e = run(ok, reach, 'error', 60, 'x')
    expect(e).toMatchObject({ state: 'ok', evidenceAt: at(0), consecutiveOk: 1, consecutiveFail: 0, lastOutcome: 'error' })
  })
  it('effective state: STALE when the evidence is older than the freshness window (with its age); UNKNOWN never turns stale', () => {
    const ok = seq(reach, ['pass'])
    expect(effectiveState(ok, reach, T0 + 299_000).state).toBe('ok')
    const s = effectiveState(ok, reach, T0 + 301_000)
    expect(s.state).toBe('stale')
    expect(s.reason).toMatch(/Last evidence 5 min old \(limit 5 min\); last known OK/)
    const notOk = seq(reach, ['fail', 'fail', 'fail'])
    expect(effectiveState(notOk, reach, T0 + 120_000 + 301_000).state).toBe('stale')
    expect(effectiveState(freshState('c'), reach, T0 + 10 ** 9).state).toBe('unknown')
    // An error keeps the state but not its freshness: errors forever -> STALE.
    const e = run(ok, reach, 'error', 600)
    expect(effectiveState(e, reach, T0 + 600_000).state).toBe('stale')
  })
  it('ages read plainly', () => {
    expect([formatAge(30_000), formatAge(300_000), formatAge(3 * 3600_000), formatAge(3 * 86400_000)]).toEqual(['30 s', '5 min', '3 h', '3 d'])
  })
  it('scheduling: interval with bounded jitter; back-off only once NOT OK is confirmed or the check cannot run, at most x4; reset by a pass', () => {
    const mid = () => 0.5
    const opening = seq(reach, ['pass', 'fail'])
    expect(schedule(reach, opening, 'fail', T0, mid)).toEqual({ nextDueAt: at(60), backoff: 0 })
    const down = seq(reach, ['fail', 'fail', 'fail'])
    const b1 = schedule(reach, down, 'fail', T0, mid)
    expect(b1).toEqual({ nextDueAt: at(120), backoff: 1 })
    const b2 = schedule(reach, { ...down, backoff: 1 }, 'fail', T0, mid)
    expect(b2.backoff).toBe(2)
    expect(schedule(reach, { ...down, backoff: 2 }, 'fail', T0, mid)).toEqual({ nextDueAt: at(240), backoff: 2 })
    expect(schedule(reach, { ...freshState('c'), backoff: 0 }, 'error', T0, mid).backoff).toBe(1)
    expect(schedule(reach, { ...down, state: 'ok', backoff: 2 }, 'pass', T0, mid).backoff).toBe(0)
    for (const r of [0, 0.999]) {
      const d = Date.parse(schedule(reach, opening, 'pass', T0, () => r).nextDueAt) - T0
      expect(d).toBeGreaterThanOrEqual(54_000)
      expect(d).toBeLessThanOrEqual(66_000)
    }
  })
  it('settings are bounded (the same bounds as the database)', () => {
    const base = { intervalSec: 60, timeoutMs: 3000, freshnessSec: 300, openAfter: 3, closeAfter: 2, params: {} }
    expect(configProblem('reachability', base)).toBeNull()
    expect(configProblem('reachability', { ...base, openAfter: 11 })).toMatch(/1 to 10/)
    expect(configProblem('reachability', { ...base, intervalSec: 10 })).toMatch(/interval/)
    expect(configProblem('reachability', { ...base, timeoutMs: 60_000 })).toMatch(/timeout/)
    expect(configProblem('reachability', { ...base, freshnessSec: 30 })).toMatch(/freshness/)
    // Fix round 1 (review finding 2): room for a backed-off run before the evidence turns stale.
    expect(configProblem('reachability', { ...base, freshnessSec: 119 })).toMatch(/twice the interval/)
    expect(configProblem('reachability', { ...base, freshnessSec: 120 })).toBeNull()
    for (const [k, d] of Object.entries(DEFAULTS)) expect(configProblem(k, { ...d }), k).toBeNull()
    expect(configProblem('reachability', { ...base, params: { port: 70000 } })).toMatch(/port/)
    expect(configProblem('reachability', { ...base, params: { command: 1 } })).toMatch(/not a setting/)
    expect(configProblem('nope', base)).toMatch(/Unknown/)
  })
})

describe('M-1 check runners (fakes only; nothing real is contacted)', () => {
  const probes = (o: Partial<CentralProbes> = {}): CentralProbes => ({
    tcp: async () => ({ ok: true }), icmp: async () => ({ ok: true }), cert: async () => ({ ok: true, validTo: new Date(T0 + 90 * 86400_000).toISOString() }),
    recording: notProvidedRecordingHealth, ...o,
  })
  const target = (kind: CheckKind, o: Partial<CheckTarget> = {}): CheckTarget => ({ cfg: cfg(kind), assetType: 'server', ip: '10.1.2.3', tcpPort: 80, agent: null, ...o })

  it('reachability: TCP to the device port, ping without one; failures are fails, a refusal by the target guard is "could not run"', async () => {
    expect(await runCheck(target('reachability'), probes(), T0)).toMatchObject({ outcome: 'pass' })
    let used = ''
    await runCheck(target('reachability', { tcpPort: null }), probes({ icmp: async () => { used = 'icmp'; return { ok: true } } }), T0)
    expect(used).toBe('icmp')
    expect(await runCheck(target('reachability'), probes({ tcp: async () => ({ ok: false, error: 'The port refused the connection.' }) }), T0))
      .toEqual({ outcome: 'fail', detail: 'TCP 80: the port refused the connection' })
    expect((await runCheck(target('reachability'), probes({ tcp: async () => ({ ok: false, error: 'This address is not a registered NVR or device address, so no connection is made.' }) }), T0)).outcome).toBe('error')
    expect(await runCheck(target('reachability', { ip: null }), probes(), T0)).toEqual({ outcome: 'error', detail: 'the device has no address' })
  })
  it('the timeout is enforced by the runner even when a probe hangs', async () => {
    const t = target('reachability', { cfg: cfg('reachability', { timeoutMs: 500 }) })
    const r = await runCheck(t, probes({ tcp: () => new Promise(() => {}) }), T0)
    expect(r).toEqual({ outcome: 'fail', detail: 'no answer to TCP 80 within 500 ms' })
  })
  it('no credential or outside text reaches a result: unknown probe words and thrown errors become fixed phrases', async () => {
    const secret = 'admin:Sup3rS3cret@10.1.2.3 password=hunter2'
    expect(safeDetail(secret)).toBe('the connection failed')
    const a = await runCheck(target('reachability'), probes({ tcp: async () => ({ ok: false, error: secret }) }), T0)
    const b = await runCheck(target('reachability'), probes({ tcp: async () => { throw new Error(secret) } }), T0)
    const c = await runCheck(target('cert_expiry'), probes({ cert: async () => ({ ok: false, error: secret }) }), T0)
    // The recording-health hook takes a code and numbers only; an answer with anything else is "unknown answer", never its text.
    const d = await runCheck(target('recording_health', { assetType: 'nvr' }), probes({ recording: { check: async () => ({ code: secret, detail: `${secret} <script>` }) as never } }), T0)
    expect(d.outcome).toBe('error')
    for (const r of [a, b, c, d]) {
      expect(r.detail).not.toMatch(/hunter2|Sup3r|@10\.1|<script>/)
    }
  })
  it('certificate expiry: valid / expiring inside the warning / expired; unreadable is "could not run", never NOT OK', async () => {
    const valid = (days: number) => probes({ cert: async () => ({ ok: true, validTo: new Date(T0 + days * 86400_000).toISOString() }) })
    expect((await runCheck(target('cert_expiry'), valid(90), T0)).outcome).toBe('pass')
    expect(await runCheck(target('cert_expiry'), valid(5), T0)).toMatchObject({ outcome: 'fail', detail: expect.stringContaining('expires in 5 day(s)') })
    expect(await runCheck(target('cert_expiry'), valid(-2), T0)).toMatchObject({ outcome: 'fail', detail: expect.stringContaining('expired 2 day(s) ago') })
    expect((await runCheck(target('cert_expiry'), probes({ cert: async () => ({ ok: false, error: 'No answer in time.' }) }), T0)).outcome).toBe('error')
  })
  it('agent checks read the evidence with its own collection time (old data ages into STALE)', async () => {
    const agent = { lastCheckinAt: at(-120), nextCheckinSec: 300, metricsAt: at(-3600), disks: [{ drive: 'C:', free_pct: 4.5 }, { drive: 'D:', free_pct: 50 }], updatesAt: at(-7200), pendingReboot: true, lastInstallAt: '2026-09-01T00:00:00Z', newestHotfixOn: '2026-10-30' }
    expect(await runCheck(target('agent_heartbeat', { agent }), probes(), T0)).toMatchObject({ outcome: 'pass', evidenceAt: at(-120) })
    expect(await runCheck(target('agent_heartbeat', { agent: { ...agent, lastCheckinAt: at(-3600) } }), probes(), T0)).toMatchObject({ outcome: 'fail', evidenceAt: at(0) })
    expect(await runCheck(target('agent_heartbeat', { agent: { ...agent, lastCheckinAt: null } }), probes(), T0)).toMatchObject({ outcome: 'error' })
    expect(await runCheck(target('disk_free', { agent }), probes(), T0)).toEqual({ outcome: 'fail', detail: 'C: 4% free (minimum 10%)', evidenceAt: at(-3600) })
    expect(await runCheck(target('pending_reboot', { agent }), probes(), T0)).toMatchObject({ outcome: 'fail', evidenceAt: at(-7200) })
    expect((await runCheck(target('patch_age', { agent }), probes(), T0)).outcome).toBe('pass')
    expect((await runCheck(target('patch_age', { agent: { ...agent, newestHotfixOn: null, lastInstallAt: '2026-01-01T00:00:00Z' } }), probes(), T0)).outcome).toBe('fail')
    expect(await runCheck(target('disk_free'), probes(), T0)).toMatchObject({ outcome: 'error', detail: 'no agent is enrolled on this device' })
  })
  it('NVR recording health is a hook for C-1: until it exists the check cannot run (UNKNOWN, never a guess)', async () => {
    expect(await runCheck(target('recording_health', { assetType: 'nvr' }), probes(), T0)).toMatchObject({ outcome: 'error', detail: expect.stringContaining('C-1') })
    expect((await runCheck(target('recording_health'), probes(), T0)).outcome).toBe('error')
    const c1 = (h: { code: 'recording' | 'gaps' | 'storage_error' | 'not_recording'; gapMinutes?: number }) => probes({ recording: { check: async () => h } })
    expect(await runCheck(target('recording_health', { assetType: 'nvr' }), c1({ code: 'recording' }), T0)).toMatchObject({ outcome: 'pass' })
    expect(await runCheck(target('recording_health', { assetType: 'nvr' }), c1({ code: 'gaps', gapMinutes: 12.4 }), T0)).toMatchObject({ outcome: 'fail', detail: 'recording gaps of 12 min' })
  })
})

// ── Correlation ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
type Dev = { id: string; loc?: string; parents?: string[]; uplink?: string | null; cams?: number }
// rootSince an hour ago: these static pictures are SETTLED states (the settle time itself is tested on its own below).
const device = (d: Dev & { rootSince?: string | null; attachedRoot?: string | null }): DeviceInfo => ({ id: d.id, locationId: d.loc ?? 'L1', parents: d.parents ?? [], uplink: d.uplink ?? null, name: d.id.toUpperCase(), locationCode: 'L001', cameraCount: d.cams ?? 0, rootSince: d.rootSince === undefined ? at(-3600) : d.rootSince, attachedRoot: d.attachedRoot ?? null })
const reachRow = (id: string, state: 'ok' | 'not_ok' | 'unknown', evSec = 0): { cfg: CheckConfig; row: CheckStateRow } => {
  const c = cfg('reachability', { id: `r-${id}`, assetId: id })
  // The last result agrees with the state (a NOT OK is being seen failing now); the state was reached an hour ago.
  return { cfg: c, row: { ...freshState(c.id), state, evidenceAt: state === 'unknown' ? null : at(evSec), reason: state, stateSince: state === 'unknown' ? null : at(-3600),
    lastOutcome: state === 'unknown' ? null : state === 'ok' ? 'pass' : 'fail', lastRunAt: state === 'unknown' ? null : at(evSec), consecutiveFail: state === 'not_ok' ? 3 : 0 } }
}
const evalAt = (devices: Dev[], states: Record<string, 'ok' | 'not_ok' | 'unknown'>, o: { incidents?: OpenIncident[]; maintenance?: { assetId: string; windowId: string; includeDependants: boolean }[]; extra?: { cfg: CheckConfig; row: CheckStateRow }[] } = {}) =>
  evaluate({ now: T0 + 10_000, devices: devices.map(device), checks: [...Object.entries(states).map(([id, s]) => reachRow(id, s)), ...(o.extra ?? [])], maintenance: o.maintenance ?? [], openIncidents: o.incidents ?? [] })

describe('M-1 correlation', () => {
  it('topology: explicit parents, else the location uplink; cycles are refused (explicit and through uplinks)', () => {
    const t = buildTopology([
      { id: 'r', locationId: 'L', parents: [], uplink: 'r' },
      { id: 's', locationId: 'L', parents: ['r'], uplink: 'r' },
      { id: 'd', locationId: 'L', parents: [], uplink: 'r' },
      { id: 'e', locationId: 'L', parents: ['s'], uplink: 'r' },
    ])
    expect(Object.fromEntries(t.parents)).toEqual({ r: [], s: ['r'], d: ['r'], e: ['s'] })
    expect(wouldCycle(t.parents, 'r', 'e')).toBe(true)
    expect(wouldCycle(t.parents, 'd', 'e')).toBe(false)
    expect(wouldCycle(t.parents, 'd', 'd')).toBe(true)
    const cyc = buildTopology([{ id: 'a', locationId: null, parents: ['b'], uplink: null }, { id: 'b', locationId: null, parents: ['a'], uplink: null }])
    expect(cyc.issues).toHaveLength(1)
    expect([...cyc.parents.values()].flat()).toHaveLength(1)
    // The uplink U has an explicit parent X at the same location; X would get U as its implicit parent: a cycle, dropped.
    const up = buildTopology([{ id: 'u', locationId: 'L', parents: ['x'], uplink: 'u' }, { id: 'x', locationId: 'L', parents: [], uplink: 'u' }])
    expect(up.parents.get('x')).toEqual([])
    expect(up.issues[0]).toMatch(/uplink/)
  })
  it('own state: no checks -> UNKNOWN; host down explains a silent agent; agent silent while the host answers is a different cause', () => {
    expect(deviceOwnState([], T0)).toMatchObject({ state: 'unknown', cause: 'no_checks' })
    const beat = (s: 'ok' | 'not_ok') => ({ cfg: cfg('agent_heartbeat', { id: 'hb', assetId: 'a' }), row: { ...freshState('hb'), state: s, evidenceAt: at(0), reason: s } })
    const r = (s: 'ok' | 'not_ok') => reachRow('a', s)
    const host = deviceOwnState([r('not_ok'), beat('not_ok')], T0 + 1000)
    expect(host).toMatchObject({ state: 'not_ok', cause: 'host' })
    expect(host.reason).toContain('explained by the host not answering')
    expect(deviceOwnState([r('ok'), beat('not_ok')], T0 + 1000)).toMatchObject({ state: 'not_ok', cause: 'agent', reason: expect.stringContaining('while the host answers') })
    expect(deviceOwnState([beat('not_ok')], T0 + 1000)).toMatchObject({ cause: 'agent', reason: expect.stringContaining('not checked') })
    const disk = { cfg: cfg('disk_free', { id: 'df', assetId: 'a' }), row: { ...freshState('df'), state: 'not_ok' as const, evidenceAt: at(0), reason: 'C: 3% free' } }
    expect(deviceOwnState([r('ok'), disk], T0 + 1000)).toMatchObject({ state: 'not_ok', cause: 'check' })
    expect(deviceOwnState([r('ok'), { ...disk, row: { ...freshState('df') } }], T0 + 1000)).toMatchObject({ state: 'unknown' })
    expect(deviceOwnState([r('ok')], T0 + 10 ** 7)).toMatchObject({ state: 'stale' })
  })
  it('parent NOT OK: the children that fail are UNKNOWN "suppressed by parent", linked to the root; a child whose own checks pass stays OK', () => {
    const e = evalAt([{ id: 'r' }, { id: 'a', parents: ['r'] }, { id: 'b', parents: ['r'] }], { r: 'not_ok', a: 'not_ok', b: 'ok' })
    expect(e.devices.get('a')).toMatchObject({ state: 'unknown', cause: 'parent', suppressedBy: 'r', via: 'r' })
    expect(e.devices.get('a')!.reason).toMatch(/caused by R \(L001\)/)
    expect(e.devices.get('b')).toMatchObject({ state: 'ok', suppressedBy: null })
    expect(e.roots).toEqual(['r'])
    expect(e.incidents.open).toHaveLength(1)
    expect(e.incidents.open[0]).toMatchObject({ rootAssetId: 'r', affectedCount: 1, held: false })
  })
  it('a never-checked child under a down parent is suppressed too (UNKNOWN, cause parent)', () => {
    const e = evalAt([{ id: 'r' }, { id: 'a', parents: ['r'] }], { r: 'not_ok', a: 'unknown' })
    expect(e.devices.get('a')).toMatchObject({ cause: 'parent', suppressedBy: 'r' })
  })
  it('multi-level: router -> switch -> devices; with router and switch down the root is the router, the switch is suppressed', () => {
    const devs = [{ id: 'r' }, { id: 's', parents: ['r'] }, { id: 'a', parents: ['s'] }, { id: 'b', parents: ['s'] }]
    const e = evalAt(devs, { r: 'not_ok', s: 'not_ok', a: 'not_ok', b: 'not_ok' })
    expect(e.roots).toEqual(['r'])
    expect(e.devices.get('a')).toMatchObject({ suppressedBy: 'r', via: 's' })
    expect(e.devices.get('s')).toMatchObject({ suppressedBy: 'r', via: 'r' })
    expect(e.incidents.open).toEqual([expect.objectContaining({ rootAssetId: 'r', affectedCount: 3 })])
    // Only the switch down: the switch is the root.
    const e2 = evalAt(devs, { r: 'ok', s: 'not_ok', a: 'not_ok', b: 'not_ok' })
    expect(e2.roots).toEqual(['s'])
  })
  it('shared parents: two children of one parent, and a child with two parents of which one is down', () => {
    const e = evalAt([{ id: 'p1' }, { id: 'p2' }, { id: 'c', parents: ['p1', 'p2'] }, { id: 'd', parents: ['p1'] }], { p1: 'ok', p2: 'not_ok', c: 'not_ok', d: 'not_ok' })
    expect(e.devices.get('c')).toMatchObject({ suppressedBy: 'p2' })
    expect(e.devices.get('d')).toMatchObject({ state: 'not_ok', suppressedBy: null })
    expect(e.roots.sort()).toEqual(['d', 'p2'])
  })
  it('a parent whose only problem is a full disk does not explain its children (only a host that does not answer does)', () => {
    const disk = { cfg: cfg('disk_free', { id: 'df', assetId: 'r' }), row: { ...freshState('df'), state: 'not_ok' as const, evidenceAt: at(0), reason: 'C: 2% free', lastOutcome: 'fail' as const, lastRunAt: at(0) } }
    const e = evalAt([{ id: 'r' }, { id: 'a', parents: ['r'] }], { r: 'ok', a: 'not_ok' }, { extra: [disk] })
    expect(e.roots.sort()).toEqual(['a', 'r'])
    expect(e.devices.get('a')!.suppressedBy).toBeNull()
  })
  it('a location-wide outage of 200 devices produces exactly ONE root incident (the uplink), 199 devices suppressed', () => {
    const devs: Dev[] = [{ id: 'uplink', uplink: 'uplink' }, ...Array.from({ length: 199 }, (_, i) => ({ id: `d${String(i).padStart(3, '0')}`, uplink: 'uplink' }))]
    const states = Object.fromEntries(devs.map((d) => [d.id, 'not_ok' as const]))
    const e = evalAt(devs, states)
    expect(e.roots).toEqual(['uplink'])
    expect(e.incidents.open).toHaveLength(1)
    expect(e.incidents.open[0]).toMatchObject({ rootAssetId: 'uplink', affectedCount: 199 })
    expect(e.incidents.open[0].affected).toHaveLength(50)
    expect([...e.devices.values()].filter((d) => d.cause === 'parent')).toHaveLength(199)
  })
  it('incidents: unchanged root -> nothing; the parent fails after the child -> the child incident is merged into the parent; recovery closes; a removed device closes', () => {
    const inc = (id: string, root: string, affected = 0): OpenIncident => ({ id, rootAssetId: root, alert: 'alerting', affectedCount: affected, cameraCount: 0, title: '', cause: 'host' })
    const devs = [{ id: 'r' }, { id: 'a', parents: ['r'] }]
    const same = evalAt(devs, { r: 'not_ok', a: 'not_ok' })
    const t = same.incidents.open[0].title
    const again = evalAt(devs, { r: 'not_ok', a: 'not_ok' }, { incidents: [{ ...inc('i1', 'r', 1), title: t }] })
    expect(again.incidents).toEqual({ open: [], update: [], release: [], windowEnded: [], close: [] })
    const merged = evalAt(devs, { r: 'not_ok', a: 'not_ok' }, { incidents: [inc('ia', 'a')] })
    expect(merged.incidents.open.map((o) => o.rootAssetId)).toEqual(['r'])
    expect(merged.incidents.close).toEqual([{ id: 'ia', reason: 'merged', mergedIntoRoot: 'r' }])
    const recovered = evalAt(devs, { r: 'ok', a: 'ok' }, { incidents: [inc('i1', 'r', 1)] })
    expect(recovered.incidents.close).toEqual([{ id: 'i1', reason: 'recovered', mergedIntoRoot: null }])
    const gone = evalAt([{ id: 'a' }], { a: 'ok' }, { incidents: [inc('i1', 'r')] })
    expect(gone.incidents.close).toEqual([{ id: 'i1', reason: 'removed', mergedIntoRoot: null }])
    const grew = evalAt([...devs, { id: 'b', parents: ['r'] }], { r: 'not_ok', a: 'not_ok', b: 'not_ok' }, { incidents: [{ ...inc('i1', 'r', 1), title: t }] })
    expect(grew.incidents.update).toEqual([expect.objectContaining({ id: 'i1', affectedCount: 2 })])
  })
  it('maintenance: devices show MAINTENANCE (state still recorded); a root inside a window opens HELD; released when the window is over and it still fails', () => {
    const devs = [{ id: 'r' }, { id: 'a', parents: ['r'] }, { id: 'x' }]
    const win = [{ assetId: 'r', windowId: 'w1', includeDependants: true }]
    const e = evalAt(devs, { r: 'not_ok', a: 'not_ok', x: 'ok' }, { maintenance: win })
    expect(e.devices.get('r')).toMatchObject({ display: 'maintenance', state: 'not_ok', maintenanceWindowId: 'w1' })
    expect(e.devices.get('a')).toMatchObject({ display: 'maintenance', maintenanceWindowId: 'w1' })
    expect(e.devices.get('x')!.display).toBe('ok')
    expect(e.incidents.open).toEqual([expect.objectContaining({ rootAssetId: 'r', held: true, windowId: 'w1' })])
    const held: OpenIncident = { id: 'i1', rootAssetId: 'r', alert: 'held', affectedCount: 1, cameraCount: 0, title: e.incidents.open[0].title, cause: 'host' }
    expect(evalAt(devs, { r: 'not_ok', a: 'not_ok', x: 'ok' }, { maintenance: win, incidents: [held] }).incidents.release).toEqual([])
    // Fix round 1 (review finding 3): the window is over -> marked and re-checked first, no release on the old result ...
    const ended = evalAt(devs, { r: 'not_ok', a: 'not_ok', x: 'ok' }, { incidents: [held] })
    expect(ended.incidents.release).toEqual([])
    expect(ended.incidents.windowEnded).toEqual([{ id: 'i1' }])
    expect(ended.recheck).toEqual(expect.arrayContaining(['r-r', 'r-a']))
    // ... a failure taken before the end releases nothing; one taken after the end does.
    expect(evalAt(devs, { r: 'not_ok', a: 'not_ok', x: 'ok' }, { incidents: [{ ...held, windowEndedAt: at(5) }] }).incidents.release).toEqual([])
    expect(evalAt(devs, { r: 'not_ok', a: 'not_ok', x: 'ok' }, { incidents: [{ ...held, windowEndedAt: at(-60) }] }).incidents.release).toEqual([{ id: 'i1' }])
    // Recovered inside the window: closed (the database records it as never alerted).
    expect(evalAt(devs, { r: 'ok', a: 'ok', x: 'ok' }, { maintenance: win, incidents: [held] }).incidents.close).toEqual([{ id: 'i1', reason: 'recovered', mergedIntoRoot: null }])
    // Without "dependants" only the device itself.
    const own = evalAt(devs, { r: 'ok', a: 'ok', x: 'ok' }, { maintenance: [{ ...win[0], includeDependants: false }] })
    expect(own.devices.get('a')!.display).toBe('ok')
  })
  it('flapping at device level: hysteresis keeps the device OK until openAfter failures, so no incident opens and closes on every blip', () => {
    const c = cfg('reachability', { id: 'r-a', assetId: 'a' })
    let row = seq(c, ['pass'])
    for (let i = 1; i <= 10; i++) {
      row = run(row, c, i % 2 ? 'fail' : 'pass', i * 60)
      const e = evaluate({ now: T0 + i * 60_000, devices: [device({ id: 'a' })], checks: [{ cfg: c, row }], maintenance: [], openIncidents: [] })
      expect(e.incidents.open).toEqual([])
    }
  })
  it('device comparison drives the worker writes', () => {
    const e = evalAt([{ id: 'a' }], { a: 'ok' })
    const d = e.devices.get('a')!
    expect(sameDevice(d, { ...d })).toBe(true)
    expect(sameDevice(d, { ...d, reason: 'x' })).toBe(false)
    expect(sameDevice(undefined, d)).toBe(false)
  })
})

describe('M-1 availability (known time only)', () => {
  const H = 3600_000
  it('unknown time is excluded from availability and reported as coverage', () => {
    const periods: Period[] = [{ state: 'ok', from: 0, to: 6 * H }, { state: 'not_ok', from: 6 * H, to: 8 * H }, { state: 'unknown', from: 8 * H, to: 10 * H }]
    const a = deviceAvailability(periods, [], 0, 10 * H, 10 * H)
    expect(a).toMatchObject({ okSec: 6 * 3600, notOkSec: 2 * 3600, unknownSec: 2 * 3600, knownSec: 8 * 3600 })
    expect(a.availabilityPct).toBeCloseTo(75)
    expect(a.coveragePct).toBeCloseTo(80)
    expect(a.unknownPct).toBeCloseTo(20)
  })
  it('time no period covers, and evaluation gaps, are unknown (never up)', () => {
    const a = deviceAvailability([{ state: 'ok', from: 2 * H, to: null }], [{ from: 4 * H, to: 5 * H }], 0, 10 * H, 10 * H)
    expect(a).toMatchObject({ okSec: 7 * 3600, unknownSec: 3 * 3600 })
    expect(a.availabilityPct).toBe(100)
    expect(a.coveragePct).toBeCloseTo(70)
  })
  it('stale counts as unknown; maintenance is reported on its own and left out of coverage', () => {
    const a = deviceAvailability([{ state: 'stale', from: 0, to: 2 * H }, { state: 'maintenance', from: 2 * H, to: 4 * H }, { state: 'ok', from: 4 * H, to: null }], [], 0, 10 * H, 10 * H)
    expect(a).toMatchObject({ unknownSec: 7200, maintenanceSec: 7200, okSec: 6 * 3600 })
    expect(a.coveragePct).toBeCloseTo(75)
  })
  it('nothing known: availability "No data", coverage 0; time after now is not counted', () => {
    const a = deviceAvailability([], [], 0, 10 * H, 5 * H)
    expect(a).toMatchObject({ totalSec: 5 * 3600, unknownSec: 5 * 3600, availabilityPct: null, coveragePct: 0 })
    expect(formatPct(a.availabilityPct)).toBe('No data')
  })
  it('sums recompute percentages from time; intervals merge', () => {
    const one = deviceAvailability([{ state: 'ok', from: 0, to: null }], [], 0, H, H)
    const two = deviceAvailability([{ state: 'not_ok', from: 0, to: null }], [], 0, H, H)
    const s = sumAvailability([one, two])
    expect(s.availabilityPct).toBeCloseTo(50)
    expect(s.coveragePct).toBeCloseTo(100)
    expect(mergeIntervals([{ from: 0, to: 5 }, { from: 3, to: 8 }, { from: 10, to: 12 }], 0, 11)).toEqual([{ from: 0, to: 8 }, { from: 10, to: 11 }])
    expect(formatPct(99.99)).toBe('99.9%')
  })
})

describe('M-1 scheduling of a tick', () => {
  it('due checks run oldest first, within the per-location and per-tick caps', () => {
    const mk = (i: number, loc: string, due: string | null) => ({ cfg: cfg('reachability', { id: `c${String(i).padStart(3, '0')}` }), row: { ...freshState(`c${i}`), nextDueAt: due }, location: loc })
    const list = [
      ...Array.from({ length: 150 }, (_, i) => mk(i, 'A', at(-i))),
      ...Array.from({ length: 10 }, (_, i) => mk(200 + i, 'B', null)),
      mk(300, 'C', at(60)),
    ]
    const due = selectDue(list, T0, DEFAULT_LIMITS)
    expect(due.filter((c) => c.location === 'A')).toHaveLength(DEFAULT_LIMITS.perLocationPerTick)
    expect(due.filter((c) => c.location === 'B')).toHaveLength(10)
    expect(due.some((c) => c.location === 'C')).toBe(false)
    // Oldest A checks first.
    expect(due.filter((c) => c.location === 'A')[0].row.nextDueAt).toBe(at(-149))
    expect(selectDue(list, T0, { ...DEFAULT_LIMITS, maxChecksPerTick: 5 })).toHaveLength(5)
  })
})

describe('M-1 fix round 1: correlation rules from the review', () => {
  const row = (id: string, o: Partial<CheckStateRow>): { cfg: CheckConfig; row: CheckStateRow } => {
    const c = cfg('reachability', { id: `r-${id}`, assetId: id })
    return { cfg: c, row: { ...freshState(c.id), ...o } }
  }
  const failing = (sec = 0) => ({ state: 'not_ok' as const, evidenceAt: at(sec), stateSince: at(sec - 120), lastOutcome: 'fail' as const, lastRunAt: at(sec), consecutiveFail: 3, reason: 'no answer' })
  const fine = (sec = 0) => ({ state: 'ok' as const, evidenceAt: at(sec), stateSince: at(-7200), lastOutcome: 'pass' as const, lastRunAt: at(sec), reason: 'answers' })
  const ev = (checks: { cfg: CheckConfig; row: CheckStateRow }[], devices: DeviceInfo[], incidents: OpenIncident[] = []) =>
    evaluate({ now: T0 + 10_000, devices, checks, maintenance: [], openIncidents: incidents })

  it('finding 1: a child confirmed NOT OK while its parent is failing but not yet confirmed is held (UNKNOWN, waiting), not a root', () => {
    const e = ev([row('p', { ...fine(-60), consecutiveFail: 1, lastOutcome: 'fail', lastRunAt: at(0) }), row('c', failing())], [device({ id: 'p' }), device({ id: 'c', parents: ['p'] })])
    expect(e.devices.get('c')).toMatchObject({ state: 'unknown', cause: 'parent', suppressedBy: 'p', reason: expect.stringContaining('waiting') })
    expect(e.roots).toEqual([])
    expect(e.incidents.open).toEqual([])
  })
  it('finding 1: a new root with ancestors waits the settle time (rootSince is carried); without ancestors it opens at once', () => {
    const devs = [device({ id: 'p' }), device({ id: 'c', parents: ['p'], rootSince: null })]
    const first = ev([row('p', fine()), row('c', failing())], devs)
    expect(first.incidents.open).toEqual([])
    expect(first.devices.get('c')!.rootSince).toBe(new Date(T0 + 10_000).toISOString())
    const later = evaluate({ now: T0 + 10_000 + 75_000, devices: [devs[0], { ...devs[1], rootSince: first.devices.get('c')!.rootSince }], checks: [row('p', fine(80)), row('c', failing(80))], maintenance: [], openIncidents: [] })
    expect(later.incidents.open.map((o) => o.rootAssetId)).toEqual(['c'])
    expect(ev([row('lone', failing())], [device({ id: 'lone', rootSince: null })]).incidents.open).toHaveLength(1)
  })
  it('finding 1 / round 2 N-1: after its DOWN root recovers, an attached child is held under the root (grace), re-checked once, never a root', () => {
    const p = row('p', { ...fine(), stateSince: at(0) })
    const c = row('c', { ...failing(-30), nextDueAt: at(200) })
    const e = ev([p, c], [device({ id: 'p' }), device({ id: 'c', parents: ['p'], attachedRoot: 'p' })], [{ id: 'i1', rootAssetId: 'p', alert: 'alerting', affectedCount: 1, cameraCount: 0, title: 'x', cause: 'host' }])
    expect(e.devices.get('c')).toMatchObject({ state: 'unknown', cause: 'parent', suppressedBy: 'p', attachedRoot: 'p', reason: expect.stringContaining('Not back yet') })
    expect(e.recheck).toEqual(['r-c'])
    expect(e.roots).toEqual([])
    // The root's incident stays open (recovered, 1 device not back yet), it is not closed while a device behind it is out.
    expect(e.incidents.close).toEqual([])
    expect(e.incidents.update[0]).toMatchObject({ affectedCount: 1, title: expect.stringContaining('recovered; 1 device behind it not back yet') })
  })
  it('round 2 N-7: a parent whose check turned OK for the first time (never down) holds nothing', () => {
    const p = row('p', { ...fine(), stateSince: at(0) })
    const c = row('c', { ...failing(-30), nextDueAt: at(200) })
    const e = ev([p, c], [device({ id: 'p' }), device({ id: 'c', parents: ['p'] })])
    expect(e.devices.get('c')).toMatchObject({ state: 'not_ok', cause: 'host', suppressedBy: null })
    expect(e.devices.get('c')!.reason).not.toMatch(/Re-checking|was down/)
  })
  it('round 2 policy: bounded, from the environment', () => {
    expect(centralPolicy({})).toEqual(DEFAULT_POLICY)
    expect(centralPolicy({ CENTRAL_RECOVERY_GRACE_SEC: '5', CENTRAL_HOLD_LIMIT_SEC: '999999' })).toEqual({ recoveryGraceMs: 60_000, holdLimitMs: 3_600_000 })
    expect(centralPolicy({ CENTRAL_RECOVERY_GRACE_SEC: 'x', CENTRAL_HOLD_LIMIT_SEC: '300' })).toEqual({ recoveryGraceMs: 900_000, holdLimitMs: 300_000 })
    // Round 3 (P-4): every clamped or ignored value is reported (the worker logs it once at start); accepted values are not.
    expect(centralPolicyReport({ CENTRAL_RECOVERY_GRACE_SEC: '5', CENTRAL_HOLD_LIMIT_SEC: 'abc' }).warnings).toEqual([
      'CENTRAL_RECOVERY_GRACE_SEC=5 is outside 60..3600 s: 60 s is used.', 'CENTRAL_HOLD_LIMIT_SEC="abc" is not a number: the default 600 s is used.'])
    expect(centralPolicyReport({ CENTRAL_RECOVERY_GRACE_SEC: '600' }).warnings).toEqual([])
  })
  it('finding 1: a NOT OK whose last result is a pass (recovering) opens nothing new', () => {
    const e = ev([row('a', { ...failing(), lastOutcome: 'pass', consecutiveOk: 1 })], [device({ id: 'a' })])
    expect(e.incidents.open).toEqual([])
  })
  it('finding 2: an incident whose root turned STALE stays open (no "recovered" on absence of evidence)', () => {
    const stale = row('a', failing(-3600))
    const e = ev([stale], [device({ id: 'a' })], [{ id: 'i1', rootAssetId: 'a', alert: 'alerting', affectedCount: 0, cameraCount: 0, title: 'x', cause: 'host' }])
    expect(e.devices.get('a')!.state).toBe('stale')
    expect(e.incidents.close).toEqual([])
    expect(e.incidents.update[0].title).toMatch(/no current evidence/)
  })
  it('finding 2: back-off never waits past the freshness window', () => {
    const rec = cfg('recording_health') // 300 s / 900 s
    const down = { ...freshState('c'), state: 'not_ok' as const, evidenceAt: at(0), backoff: 2 }
    for (const r of [0, 0.5, 0.999]) {
      const s = schedule(rec, down, 'fail', T0, () => r)
      expect(Date.parse(s.nextDueAt) - T0).toBeLessThanOrEqual(900_000 - 30_000 - 15_000)
      expect(Date.parse(s.nextDueAt) - T0).toBeGreaterThanOrEqual(270_000)
    }
  })
  it('finding 5: a device behind a down parent with its OWN problem (disk full) is not hidden: its own root', () => {
    const disk = { cfg: cfg('disk_free', { id: 'df', assetId: 'c' }), row: { ...freshState('df'), state: 'not_ok' as const, evidenceAt: at(0), lastOutcome: 'fail' as const, lastRunAt: at(0), reason: 'C: 2% free' } }
    const e = ev([row('p', failing()), row('c', fine()), disk], [device({ id: 'p' }), device({ id: 'c', parents: ['p'] })])
    expect(e.devices.get('c')).toMatchObject({ state: 'not_ok', cause: 'check', suppressedBy: null })
    expect(e.roots.sort()).toEqual(['c', 'p'])
  })
  it('finding 7: a suppressed device records its period as "suppressed" (unknown because of a parent)', () => {
    const e = ev([row('p', failing()), row('c', failing())], [device({ id: 'p' }), device({ id: 'c', parents: ['p'] })])
    expect(e.devices.get('c')!.period).toBe('suppressed')
    expect(e.devices.get('p')!.period).toBe('not_ok')
  })
  it('finding 11: an agent that is no longer enrolled drops the state of its checks at once (UNKNOWN), not after the freshness window', async () => {
    const c = cfg('disk_free')
    const okRow = { ...freshState(c.id), state: 'ok' as const, evidenceAt: at(0), reason: 'fine' }
    const r = await runCheck({ cfg: c, assetType: 'windows_pc', ip: null, tcpPort: null, agent: null }, { tcp: async () => ({ ok: true }), icmp: async () => ({ ok: true }), cert: async () => ({ ok: false }), recording: notProvidedRecordingHealth }, T0)
    expect(r.reset).toBe(true)
    const after = applyRun(okRow, c, { checkId: c.id, at: at(60), outcome: r.outcome, detail: r.detail, durationMs: 1, reset: r.reset })
    expect(after).toMatchObject({ state: 'unknown', evidenceAt: null })
  })
})