import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { cancelWindow, createWindow, saveCheck, setDependency } from '@/lib/central/admin'
import { availabilityByLocation, getCentralDashboard, listIncidents, listWindows } from '@/lib/central/queries'
import { runCentralOrg } from '@/lib/central/worker'
import { adminClient, atLocation, cleanupOrg, createLocation, createOrg, createUser, grant, ORG_SCOPE, type TestUser } from '../setup/fixtures'
import { serviceClient } from '../setup/service-keys'
import { rpcOf as leaseRpc, takeTestLease, testLeaseName } from '../setup/lease'
import { addressPrefix, centralWorker, createDevices, deviceStates, enableChecks, FakeNetwork, incidents, personClient, purgeMonitoring, rpcOf, setUplink } from '../helpers/central-world'

// M-1 (docs/drishti/central-monitoring.md): central monitoring end to end against the local database, with FAKE probes only (no real
// device, PC or NVR is contacted) and test organisations only: evaluation, correlation and incidents, permissions as the person (camera
// only, another location, non-administrator, another organisation), fencing between two workers, maintenance suppression and the
// end-of-window re-evaluation, retention bounds, evaluation gaps, the dependency editor and its cycle refusal, and the audit rows.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** Ticks until the condition holds (a confirmed NOT OK backs off to 2x and 4x the interval, so recovery needs a few ticks). */
async function tickUntil(w: { tick(): Promise<unknown> }, done: () => Promise<boolean>, max = 10): Promise<number> {
  for (let i = 1; i <= max; i++) {
    await w.tick()
    if (await done()) return i
  }
  throw new Error('condition not reached')
}
const openFor = async (orgId: string, root: string) => (await incidents(orgId)).filter((i) => i.status === 'open' && i.root_asset_id === root)

describe('M-1 central monitoring (database)', () => {
  let orgA: string
  let orgB: string
  let L1: string
  let L2: string
  let admin: TestUser
  let viewerL2: TestUser
  let cameraOnly: TestUser
  let operator: TestUser
  let adminB: TestUser
  let router: string
  let devices: string[]
  let other: string
  const prefix = addressPrefix()

  beforeAll(async () => {
    orgA = await createOrg()
    orgB = await createOrg()
    L1 = await createLocation(orgA)
    L2 = await createLocation(orgA)
    admin = await createUser(orgA, 'admin')
    await grant(orgA, admin.id, ['admin.inventory', 'it.monitoring.view'], ORG_SCOPE)
    viewerL2 = await createUser(orgA, 'operator')
    await grant(orgA, viewerL2.id, 'it.monitoring.view', atLocation(L2))
    cameraOnly = await createUser(orgA, 'operator')
    await grant(orgA, cameraOnly.id, ['cctv.live', 'cctv.playback'], ORG_SCOPE)
    operator = await createUser(orgA, 'operator')
    await grant(orgA, operator.id, ['it.monitoring.view', 'it.inventory.view'], ORG_SCOPE)
    adminB = await createUser(orgB, 'admin')
    await grant(orgB, adminB.id, ['admin.inventory', 'it.monitoring.view'], ORG_SCOPE)
    ;[router] = await createDevices(orgA, L1, 1, { prefix, name: 'ROUTER', type: 'router' })
    devices = await createDevices(orgA, L1, 3, { prefix, start: 10 })
    ;[other] = await createDevices(orgA, L2, 1, { prefix, start: 200, name: 'L2DEV' })
    await setUplink(L1, router)
    await enableChecks(admin.client, [router, ...devices, other], 'reachability', { openAfter: 3, closeAfter: 2 })
  })
  afterAll(async () => {
    if (orgA) while ((await purgeMonitoring(orgA)) > 0);
    await cleanupOrg(orgA)
    await cleanupOrg(orgB)
  })

  it('evaluation end to end: OK, then the location uplink fails -> one root incident, the devices behind it suppressed; recovery closes it', async () => {
    const net = new FakeNetwork()
    const w = await centralWorker(orgA, net)
    await w.tick()
    let st = await deviceStates(orgA)
    expect([router, ...devices, other].map((id) => st.get(id)?.display)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok'])
    expect(await incidents(orgA)).toEqual([])
    // Only the registered fake addresses were asked; nothing else.
    expect(net.asked.every((h) => h.startsWith(prefix.split('.').slice(0, 2).join('.')))).toBe(true)

    const routerIp = (await adminClient().from('assets').select('ip').eq('id', router).single()).data!.ip!
    const devIps = (await adminClient().from('assets').select('ip').in('id', devices)).data!.map((d) => d.ip!)
    for (const ip of [routerIp, ...devIps]) net.down.add(ip)
    await w.tick()
    await w.tick()
    st = await deviceStates(orgA)
    expect(st.get(router)!.display).toBe('ok') // 2 of 3 failures: not yet (hysteresis)
    expect(st.get(router)!.reason).toBe('Every enabled check is OK.')
    await w.tick()
    st = await deviceStates(orgA)
    expect(st.get(router)).toMatchObject({ state: 'not_ok', cause: 'host' })
    for (const d of devices) expect(st.get(d)).toMatchObject({ state: 'unknown', cause: 'parent', suppressed_by: router })
    expect(st.get(other)!.display).toBe('ok')
    const open = (await incidents(orgA)).filter((i) => i.status === 'open')
    expect(open).toHaveLength(1)
    expect(open[0]).toMatchObject({ root_asset_id: router, affected_count: 3, alert: 'alerting', cause: 'host' })

    // As the administrator: the dashboard with reasons and "caused by", and the incidents list.
    const dash = await getCentralDashboard(admin.client, { locationId: L1 })
    expect(dash.counts).toMatchObject({ total: 4, not_ok: 1, unknown: 3, suppressed: 3 })
    expect(dash.rows[0]).toMatchObject({ id: router, shown: 'not_ok' })
    expect(dash.rows.find((r) => r.id === devices[0])).toMatchObject({ shown: 'unknown', root_name: 'ROUTER-0', cause: 'parent' })
    const inc = await listIncidents(admin.client)
    expect(inc.open.map((i) => i.root_name)).toEqual(['ROUTER-0'])

    net.down.clear()
    let sawOneOfTwo = false
    await tickUntil(w, async () => {
      const s = (await adminClient().from('mon_check_state').select('reason, state').eq('asset_id', router).single()).data!
      if (s.state === 'not_ok' && s.reason.includes('1 of 2 successes')) sawOneOfTwo = true
      return (await openFor(orgA, router)).length === 0
    })
    expect(sawOneOfTwo).toBe(true) // the close hysteresis was seen on the way
    const all = await incidents(orgA)
    expect(all.filter((i) => i.status === 'open')).toHaveLength(0)
    expect(all[0]).toMatchObject({ status: 'closed', close_reason: 'recovered', alert: 'alerting' })
    st = await deviceStates(orgA)
    expect([router, ...devices].every((id) => st.get(id)!.display === 'ok')).toBe(true)
    // Periods: the router went ok -> not_ok -> ok.
    const periods = (await adminClient().from('mon_periods').select('state, ended_at').eq('asset_id', router).order('started_at')).data!
    expect(periods.map((p) => p.state)).toEqual(['ok', 'not_ok', 'ok'])
    expect(periods.at(-1)!.ended_at).toBeNull()
    // Fix round 1 (review finding 7): the devices behind it recorded that time as unknown BECAUSE OF A PARENT.
    const child = (await adminClient().from('mon_periods').select('state').eq('asset_id', devices[0]).order('started_at')).data!.map((p) => p.state)
    expect(child).toContain('suppressed')
    // Fix round 1 (review finding 1): one incident for the whole episode, opened once and alerted once.
    expect((await incidents(orgA)).filter((i) => i.root_asset_id !== router)).toEqual([])
  })

  it('availability is computed over known time and reports coverage, as the person', async () => {
    const now = new Date()
    const a = await availabilityByLocation(admin.client, { from: new Date(now.getTime() - 3600_000), to: now, now })
    const l1 = a.locations.find((l) => l.locationId === L1)!
    expect(l1.devices).toBe(4)
    // Monitoring started minutes ago: most of the hour is unknown, so coverage is low and availability counts known time only.
    expect(l1.availability.coveragePct!).toBeLessThan(50)
    expect(l1.availability.unknownSec).toBeGreaterThan(0)
    expect(l1.availability.availabilityPct === null || l1.availability.availabilityPct <= 100).toBe(true)
  })

  it('permissions: camera-only sees nothing; another location sees only its own; a non-administrator and another organisation cannot change anything', async () => {
    const cam = await getCentralDashboard(cameraOnly.client)
    expect(cam.counts.total).toBe(0)
    expect(cam.rows).toEqual([])
    for (const t of ['mon_device_state', 'mon_checks', 'mon_incidents', 'mon_results', 'mon_periods', 'mon_windows', 'mon_eval'] as const) {
      expect((await cameraOnly.client.from(t).select('*')).data, t).toEqual([])
    }
    const l2 = await getCentralDashboard(viewerL2.client)
    expect(l2.rows.map((r) => r.id)).toEqual([other])
    expect((await viewerL2.client.from('mon_incidents').select('id')).data).toEqual([])
    expect((await viewerL2.client.from('mon_device_state').select('asset_id')).data!.map((r) => r.asset_id)).toEqual([other])

    // A non-administrator with the IT view (and the inventory view) cannot change checks, dependencies or windows.
    const op = await saveCheck(operator.client, { assetId: devices[0], kind: 'reachability', enabled: false, intervalSec: 60, timeoutMs: 3000, freshnessSec: 300, openAfter: 3, closeAfter: 2, params: {} })
    expect(op).toEqual({ ok: false, error: expect.stringMatching(/only an administrator/i) })
    expect((await setDependency(operator.client, devices[0], router)).ok).toBe(false)
    expect((await createWindow(operator.client, { scopeKind: 'location', scopeId: L1, includeDependants: false, timezone: 'UTC', reason: 'patching', kind: 'once', startsAt: new Date().toISOString(), endsAt: new Date(Date.now() + 3600_000).toISOString() })).ok).toBe(false)
    // An administrator WITHOUT admin.inventory.
    const plainAdmin = await createUser(orgA, 'admin')
    await grant(orgA, plainAdmin.id, 'it.monitoring.view', ORG_SCOPE)
    // Fix round 1 (review finding 12): refused exactly like a device that does not exist (no existence oracle).
    expect(await setDependency(plainAdmin.client, devices[0], router)).toEqual({ ok: false, error: 'Device not found.' })
    // Cross-organisation IDOR: B's administrator names A's devices and window.
    expect(await saveCheck(adminB.client, { assetId: devices[0], kind: 'reachability', enabled: true, intervalSec: 60, timeoutMs: 3000, freshnessSec: 300, openAfter: 3, closeAfter: 2, params: {} }))
      .toEqual({ ok: false, error: 'Device not found.' })
    expect(await setDependency(adminB.client, devices[0], null)).toEqual({ ok: false, error: 'Device not found.' })
    const win = await createWindow(admin.client, { scopeKind: 'location', scopeId: L2, includeDependants: false, timezone: 'Asia/Kolkata', reason: 'IDOR probe', kind: 'once', startsAt: new Date(Date.now() + 86400_000).toISOString(), endsAt: new Date(Date.now() + 90000_000).toISOString() })
    expect(win.ok).toBe(true)
    expect(await cancelWindow(adminB.client, (win as { value: string }).value, null)).toEqual({ ok: false, error: 'Window not found.' })
    expect((await adminB.client.from('mon_windows').select('id')).data).toEqual([])
    expect((await getCentralDashboard(adminB.client)).counts.total).toBe(0)
    // A stale sign-in (more than an hour ago) is refused by the database itself.
    const stale = personClient(admin, { signedInSecAgo: 2 * 3600 })
    expect(await setDependency(stale, devices[0], router)).toEqual({ ok: false, error: expect.stringMatching(/confirm your sign-in again/i) })
    expect((await cancelWindow(admin.client, (win as { value: string }).value, 'done')).ok).toBe(true)
  })

  it('the service roles: agent_service and app_web get nothing new; monitor_worker only its fenced functions', async () => {
    const agent = serviceClient('agent_service')
    expect((await rpcOf(agent)('mon_worker_orgs', { p_lease_name: 'x', p_fencing_token: 1 })).error).not.toBeNull()
    expect((await agent.from('mon_device_state').select('asset_id')).error).not.toBeNull()
    const web = serviceClient('app_web')
    expect((await web.from('mon_device_state').select('asset_id')).error).not.toBeNull()
    expect((await rpcOf(web)('mon_worker_snapshot', { p_lease_name: 'x', p_fencing_token: 1, p_org: orgA })).error).not.toBeNull()
    const mw = serviceClient('monitor_worker')
    expect((await mw.from('mon_checks').select('id')).error).not.toBeNull()
    expect((await rpcOf(mw)('mon_check_save', { p_asset: devices[0], p_kind: 'reachability', p_enabled: true, p_interval_sec: 60, p_timeout_ms: 3000, p_freshness_sec: 300, p_open_after: 1, p_close_after: 1, p_params: {} })).error).not.toBeNull()
    expect((await rpcOf(adminClient())('privilege_violations')).data).toEqual([])
  })

  it('fencing: a worker whose lease was taken over writes nothing (WL001); the new holder evaluates', async () => {
    const net = new FakeNetwork()
    const name = testLeaseName()
    const a = await takeTestLease(name)
    const mw = serviceClient('monitor_worker')
    const depsA = { rpc: rpcOf(mw), lease: { name, token: () => a.token }, probes: net.probes() }
    const before = (await adminClient().from('mon_eval').select('last_evaluated_at').eq('org_id', orgA).single()).data!.last_evaluated_at
    // A hands back its lease (e.g. paused and expired), B takes it with a new token.
    await leaseRpc(adminClient())('worker_release_lease', { p_name: name, p_holder: a.holder, p_fencing_token: a.token })
    const b = await takeTestLease(name)
    expect(b.token).toBeGreaterThan(a.token)
    await expect(runCentralOrg(depsA, orgA)).rejects.toThrow(/WL001/)
    const applyA = await rpcOf(mw)('mon_worker_apply', { p_lease_name: name, p_fencing_token: a.token, p_org: orgA, p_payload: { devices: [], results: [], checks: [], removed: [devices[0]], incidents: {} } })
    expect(applyA.error?.code).toBe('WL001')
    expect((await adminClient().from('mon_eval').select('last_evaluated_at').eq('org_id', orgA).single()).data!.last_evaluated_at).toBe(before)
    expect((await deviceStates(orgA)).has(devices[0])).toBe(true)
    await runCentralOrg({ ...depsA, lease: { name, token: () => b.token } }, orgA)
    expect((await adminClient().from('mon_eval').select('last_evaluated_at').eq('org_id', orgA).single()).data!.last_evaluated_at).not.toBe(before)
  })

  it('maintenance: a failure inside a window is HELD (no alert) and alerts at the end of the window when it still fails', async () => {
    const net = new FakeNetwork()
    const w = await centralWorker(orgA, net)
    const ip = (await adminClient().from('assets').select('ip').eq('id', other).single()).data!.ip!
    const now = Date.now()
    const win = await createWindow(admin.client, { scopeKind: 'asset', scopeId: other, includeDependants: true, timezone: 'Europe/London', reason: 'switch firmware', kind: 'once', startsAt: new Date(now - 60_000).toISOString(), endsAt: new Date(now + 6_000).toISOString() })
    expect(win.ok).toBe(true)
    const windows = await listWindows(admin.client)
    expect(windows.find((x) => x.id === (win as { value: string }).value)).toMatchObject({ active_now: true, timezone: 'Europe/London', scope_kind: 'asset' })
    net.down.add(ip)
    for (let i = 0; i < 3; i++) await w.tick()
    let st = await deviceStates(orgA)
    expect(st.get(other)).toMatchObject({ display: 'maintenance', state: 'not_ok', maintenance_window_id: (win as { value: string }).value })
    let open = (await incidents(orgA)).filter((i) => i.status === 'open' && i.root_asset_id === other)
    expect(open).toEqual([expect.objectContaining({ alert: 'held', alerted_at: null, held_window_id: (win as { value: string }).value })])
    // The window ends; still failing -> the end is recorded, fresh checks are forced, and it alerts on a failure taken after the end.
    await sleep(Math.max(0, now + 6_500 - Date.now()))
    await w.tick()
    open = (await incidents(orgA)).filter((i) => i.status === 'open' && i.root_asset_id === other)
    expect(open[0].window_ended_at).not.toBeNull()
    await tickUntil(w, async () => (await openFor(orgA, other))[0]?.alert === 'alerting', 4)
    open = await openFor(orgA, other)
    expect(open[0].alerted_at).not.toBeNull()
    expect(open[0].released_at).not.toBeNull()
    expect(Date.parse(open[0].alerted_at!)).toBeGreaterThanOrEqual(Date.parse(open[0].window_ended_at!))
    st = await deviceStates(orgA)
    expect(st.get(other)).toMatchObject({ display: 'not_ok', maintenance_window_id: null })
    net.down.clear()
    await tickUntil(w, async () => (await openFor(orgA, other)).length === 0)
  })

  it('maintenance: a failure that recovers inside its window closes without ever alerting; cancelling a window ends it at once', async () => {
    const net = new FakeNetwork()
    const w = await centralWorker(orgA, net)
    const ip = (await adminClient().from('assets').select('ip').eq('id', other).single()).data!.ip!
    const win = await createWindow(admin.client, { scopeKind: 'location', scopeId: L2, includeDependants: false, timezone: 'Asia/Kolkata', reason: 'power work', kind: 'once', startsAt: new Date(Date.now() - 60_000).toISOString(), endsAt: new Date(Date.now() + 3600_000).toISOString() })
    expect(win.ok).toBe(true)
    net.down.add(ip)
    for (let i = 0; i < 3; i++) await w.tick()
    const held = (await incidents(orgA)).filter((i) => i.status === 'open' && i.root_asset_id === other)
    expect(held).toEqual([expect.objectContaining({ alert: 'held' })])
    net.down.clear()
    await tickUntil(w, async () => (await openFor(orgA, other)).length === 0)
    const closed = (await incidents(orgA)).find((i) => i.id === held[0].id)!
    expect(closed).toMatchObject({ status: 'closed', close_reason: 'recovered', alert: 'none', alerted_at: null })
    expect((await cancelWindow(admin.client, (win as { value: string }).value, 'finished early')).ok).toBe(true)
    await w.tick()
    expect((await deviceStates(orgA)).get(other)!.display).toBe('ok')
    expect((await cancelWindow(admin.client, (win as { value: string }).value, null))).toEqual({ ok: false, error: 'This window is already over.' })
  })

  it('fix round 1 (review finding 3): a device repaired just before its window ends never alerts; its incident closes', async () => {
    const net = new FakeNetwork()
    const w = await centralWorker(orgA, net)
    const ip = (await adminClient().from('assets').select('ip').eq('id', other).single()).data!.ip!
    const now = Date.now()
    const win = await createWindow(admin.client, { scopeKind: 'asset', scopeId: other, includeDependants: false, timezone: 'UTC', reason: 'reboot test', kind: 'once', startsAt: new Date(now - 60_000).toISOString(), endsAt: new Date(now + 5_000).toISOString() })
    expect(win.ok).toBe(true)
    net.down.add(ip)
    for (let i = 0; i < 6; i++) await w.tick() // confirmed and backed off inside the window
    const held = await openFor(orgA, other)
    expect(held).toEqual([expect.objectContaining({ alert: 'held' })])
    net.down.clear() // repaired
    await sleep(Math.max(0, now + 5_500 - Date.now()))
    await tickUntil(w, async () => (await openFor(orgA, other)).length === 0, 8)
    const closed = (await incidents(orgA)).find((i) => i.id === held[0].id)!
    expect(closed).toMatchObject({ status: 'closed', close_reason: 'recovered', alert: 'none', alerted_at: null })
    expect(closed.window_ended_at).not.toBeNull()
  })

  it('fix round 3 (P-1, P-3): a device that does not come back after a window on its uplink is alerted, with a machine-readable marker', async () => {
    const net = new FakeNetwork()
    const w = await centralWorker(orgA, net)
    const ipOf = async (id: string) => (await adminClient().from('assets').select('ip').eq('id', id).single()).data!.ip!
    const now = Date.now()
    const win = await createWindow(admin.client, { scopeKind: 'asset', scopeId: router, includeDependants: true, timezone: 'UTC', reason: 'power work', kind: 'once', startsAt: new Date(now - 60_000).toISOString(), endsAt: new Date(now + 8_000).toISOString() })
    expect(win.ok).toBe(true)
    for (const id of [router, ...devices]) net.down.add(await ipOf(id))
    for (let i = 0; i < 4; i++) await w.tick()
    expect(await openFor(orgA, router)).toEqual([expect.objectContaining({ alert: 'held' })])
    net.down.clear()
    net.down.add(await ipOf(devices[2])) // this one never comes back
    await sleep(Math.max(0, now + 8_500 - Date.now()))
    await tickUntil(w, async () => (await openFor(orgA, router))[0]?.alert === 'alerting', 30)
    const i = (await openFor(orgA, router))[0]
    expect(i).toMatchObject({ alert: 'alerting', not_back_count: 1 })
    expect(i.not_back_since).not.toBeNull()
    expect(Number(i.update_seq)).toBeGreaterThan(1)
    // Round 4 (R3-4): the A-1 trigger moved once, at the release (0 while held), however often update_seq moved.
    expect(Number(i.notify_seq)).toBe(1)
    // Round 4 (R3-2): the failure episode start is carried for the device that stays down.
    expect((await adminClient().from('mon_device_state').select('fail_since').eq('asset_id', devices[2]).single()).data!.fail_since).not.toBeNull()
    // Repaired: it comes back, the incident closes; nothing else ever opened.
    net.down.clear()
    await tickUntil(w, async () => (await openFor(orgA, router)).length === 0, 12)
    expect((await incidents(orgA)).filter((x) => x.opened_at >= i.opened_at).map((x) => x.root_asset_id)).toEqual([router])
    expect(Number((await incidents(orgA)).find((x) => x.id === i.id)!.notify_seq)).toBe(2) // + 1 at the close of an incident that alerted
  })
  it('fix round 1 (review finding 4): weekly windows across real daylight-saving changes (Europe/London, 2027), as the person', async () => {
    const active = async (at: string, start = '10:00', minutes = 60, from = '2027-10-01', until = '2027-11-30') =>
      (await rpcOf(admin.client)('mon_window_active', { p_kind: 'weekly', p_tz: 'Europe/London', p_starts: null, p_ends: null, p_weekdays: [7], p_start: start, p_minutes: minutes, p_from: from, p_until: until, p_at: at })).data
    expect(await active('2027-10-24T09:30:00Z')).toBe(true) // 10:30 BST
    expect(await active('2027-10-24T10:30:00Z')).toBe(false)
    expect(await active('2027-10-31T10:30:00Z')).toBe(true) // 10:30 GMT after the change
    expect(await active('2027-10-31T09:30:00Z')).toBe(false)
    expect(await active('2027-03-28T03:15:00Z', '00:30', 180, '2027-03-01', '2027-04-30')).toBe(true) // spans the spring jump
    expect(await active('2027-03-28T03:31:00Z', '00:30', 180, '2027-03-01', '2027-04-30')).toBe(false)
  })

  it('weekly windows are zone-explicit; bad input is refused', async () => {
    const ok = await createWindow(admin.client, { scopeKind: 'location', scopeId: L1, includeDependants: false, timezone: 'Asia/Kolkata', reason: 'weekly backup', kind: 'weekly', weekdays: [1, 3], startTime: '22:00', durationMinutes: 240, validFrom: '2026-11-01', validUntil: '2027-03-31' })
    expect(ok.ok).toBe(true)
    const row = (await adminClient().from('mon_windows').select('timezone, expires_at, weekdays').eq('id', (ok as { value: string }).value).single()).data!
    expect(row.timezone).toBe('Asia/Kolkata')
    expect(new Date(row.expires_at).toISOString()).toBe('2027-03-31T20:30:00.000Z') // 31 Mar 22:00 IST + 4 h = 1 Apr 02:00 IST
    const bad = (x: Partial<Parameters<typeof createWindow>[1]>) => createWindow(admin.client, { scopeKind: 'location', scopeId: L1, includeDependants: false, timezone: 'UTC', reason: 'x-test', kind: 'once', startsAt: new Date().toISOString(), endsAt: new Date(Date.now() + 60_000).toISOString(), ...x } as never)
    expect((await bad({ timezone: 'Mars/Olympus' })).ok).toBe(false)
    expect((await bad({ endsAt: new Date(Date.now() + 8 * 86400_000).toISOString() })).ok).toBe(false)
    expect((await bad({ startsAt: new Date(Date.now() - 7200_000).toISOString(), endsAt: new Date(Date.now() - 3600_000).toISOString() })).ok).toBe(false)
    expect((await bad({ reason: 'x' })).ok).toBe(false)
    expect((await bad({ scopeKind: 'location', includeDependants: true })).ok).toBe(false)
    expect((await cancelWindow(admin.client, (ok as { value: string }).value, null)).ok).toBe(true)
  })

  it('dependency editor: sets and clears a parent; a cycle is refused, also one closed through the location uplink', async () => {
    expect(await setDependency(admin.client, devices[1], devices[0])).toEqual({ ok: true, value: true })
    expect(await setDependency(admin.client, devices[0], devices[1])).toEqual({ ok: false, error: 'This dependency would make a cycle.' })
    // The router is L1's uplink; devices[0] (no explicit parent) depends on it implicitly: router -> devices[0] closes a cycle.
    expect(await setDependency(admin.client, router, devices[0])).toEqual({ ok: false, error: 'This dependency would make a cycle.' })
    expect(await setDependency(admin.client, devices[0], devices[0])).toEqual({ ok: false, error: 'A device cannot depend on itself.' })
    const d = (await adminClient().from('asset_dependencies').select('parent_asset_id').eq('child_asset_id', devices[1]).eq('kind', 'network')).data!
    expect(d).toEqual([{ parent_asset_id: devices[0] }])
    expect((await setDependency(admin.client, devices[1], null)).ok).toBe(true)
    expect((await adminClient().from('asset_dependencies').select('id').eq('child_asset_id', devices[1])).data).toEqual([])
  })

  it('check settings are bounded by the database too (a direct call with junk is refused)', async () => {
    const call = (o: Record<string, unknown>) => rpcOf(admin.client)('mon_check_save', { p_asset: devices[0], p_kind: 'reachability', p_enabled: true, p_interval_sec: 60, p_timeout_ms: 3000, p_freshness_sec: 300, p_open_after: 3, p_close_after: 2, p_params: {}, ...o })
    expect((await call({ p_open_after: 50 })).error?.code).toBe('22023')
    // Fix round 1 (review finding 2): freshness below twice the interval is refused (room for a backed-off run).
    expect((await call({ p_interval_sec: 300, p_freshness_sec: 500 })).error?.code).toBe('22023')
    expect((await call({ p_params: { command: 'rm -rf' } })).error?.code).toBe('22023')
    expect((await call({ p_params: { port: 99999 } })).error?.code).toBe('22023')
    expect((await call({ p_kind: 'recording_health' })).error?.message).toMatch(/NVRs only/)
    expect((await call({})).error).toBeNull()
  })

  it('every change is audited', async () => {
    const actions = new Set(((await adminClient().from('admin_audit_log').select('action').eq('org_id', orgA)).data ?? []).map((r) => r.action))
    for (const a of ['mon_check_saved', 'mon_dependency_set', 'mon_dependency_cleared', 'mon_window_created', 'mon_window_cancelled']) expect(actions.has(a), a).toBe(true)
  })

  it('evaluation gaps: a silence longer than 3 minutes is recorded and counts as unknown time', async () => {
    const net = new FakeNetwork()
    const w = await centralWorker(orgA, net)
    await w.tick()
    await rpcOf(adminClient())('mon_age_test', { p_org: orgA, p_seconds: 600 })
    await w.tick()
    const gaps = (await adminClient().from('mon_eval_gaps').select('gap_from, gap_to').eq('org_id', orgA)).data!
    expect(gaps.length).toBeGreaterThanOrEqual(1)
    const g = gaps.at(-1)!
    expect(Date.parse(g.gap_to) - Date.parse(g.gap_from)).toBeGreaterThan(590_000)
    // While the evaluation is silent, the dashboard says STALE for every device (not the last state as if it were current).
    await rpcOf(adminClient())('mon_age_test', { p_org: orgA, p_seconds: 600 })
    const d = await getCentralDashboard(admin.client, { locationId: L1 })
    expect(d.evaluation_stale).toBe(true)
    expect(d.counts.stale).toBe(d.counts.total)
    await w.tick()
  })

  it('retention is bounded: results (7 days, 300 per check), periods (90 days), closed incidents (180 days), windows and gaps (90 days)', async () => {
    const lease = await takeTestLease()
    const mw = serviceClient('monitor_worker')
    const fence = { p_lease_name: lease.name, p_fencing_token: lease.token }
    const check = (await adminClient().from('mon_checks').select('id').eq('asset_id', devices[2]).single()).data!.id
    const t = Date.now()
    const results = Array.from({ length: 350 }, (_, i) => ({ c: check, at: new Date(t - i * 1000).toISOString(), o: 'pass', d: 'answers', ms: 1 }))
    expect((await rpcOf(mw)('mon_worker_apply', { ...fence, p_org: orgA, p_payload: { results, checks: [], devices: [], removed: [], incidents: {} } })).error).toBeNull()
    let r = await rpcOf(mw)('mon_worker_prune', { ...fence, p_org: orgA })
    expect(r.error).toBeNull()
    const left = (await adminClient().from('mon_results').select('id', { count: 'exact', head: true }).eq('check_id', check)).count!
    expect(left).toBe(300)
    await rpcOf(adminClient())('mon_age_test', { p_org: orgA, p_seconds: 200 * 86400 })
    r = await rpcOf(mw)('mon_worker_prune', { ...fence, p_org: orgA })
    const n = r.data as Record<string, number>
    expect(n.results_old).toBeGreaterThan(0)
    expect(n.periods).toBeGreaterThan(0)
    expect(n.incidents).toBeGreaterThan(0)
    expect(n.windows).toBeGreaterThan(0)
    expect(n.gaps).toBeGreaterThan(0)
    expect((await adminClient().from('mon_results').select('id', { count: 'exact', head: true }).eq('org_id', orgA)).count).toBe(0)
    expect((await adminClient().from('mon_incidents').select('id').eq('org_id', orgA).eq('status', 'closed')).data).toEqual([])
    // Open periods stay (they are the current state).
    expect((await adminClient().from('mon_periods').select('id').eq('org_id', orgA).is('ended_at', null)).data!.length).toBeGreaterThan(0)
    // The test helper refuses a real organisation.
    const real = await rpcOf(adminClient())('mon_age_test', { p_org: '00000000-0000-0000-0000-000000000000', p_seconds: 1 })
    expect(real.error).not.toBeNull()
    // Round 2 (N-8): the bounded clean-up refuses a real organisation too, and empties a test one batch by batch.
    expect((await rpcOf(adminClient())('mon_purge_test', { p_org: '00000000-0000-0000-0000-000000000000', p_limit: 10 })).error).not.toBeNull()
  })
})
