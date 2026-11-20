import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { getCentralDashboard, listIncidents } from '@/lib/central/queries'
import { adminClient, atLocation, cleanupOrg, createLocation, createOrg, createUser, grant, ORG_SCOPE, type TestUser } from '../setup/fixtures'
import { addressPrefix, centralWorker, createDevices, deviceStates, enableChecks, FakeNetwork, incidents, purgeMonitoring, setUplink } from '../helpers/central-world'

// M-1 brief, decision 7: 5,000 simulated devices over 200 locations (each location: its uplink router and the devices behind it; one
// location of 200 devices). Fake probes only. Measured and asserted against the budgets stated in docs/drishti/central-monitoring.md
// section 8: one evaluation tick (snapshot, checks, evaluation, one fenced write) and the dashboard query as a person. And at this
// scale, a location-wide outage of 200 devices produces exactly ONE root incident.

vi.setConfig({ testTimeout: 900_000, hookTimeout: 900_000 })

export const BUDGETS = { tickP95Ms: 5_000, tickMaxMs: 10_000, dashboardMs: 1_000 }
const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b)
  return s.length ? s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] : 0
}

describe('M-1 performance: 5,000 devices over 200 locations', () => {
  let org: string
  let admin: TestUser
  let viewer: TestUser
  const locations: string[] = []
  const routers: string[] = []
  const behind: string[][] = []
  const prefix = addressPrefix()

  beforeAll(async () => {
    org = await createOrg()
    admin = await createUser(org, 'admin')
    await grant(org, admin.id, ['admin.inventory', 'it.monitoring.view'], ORG_SCOPE)
    for (let i = 0; i < 200; i += 20) locations.push(...(await Promise.all(Array.from({ length: 20 }, () => createLocation(org)))))
    viewer = await createUser(org, 'operator')
    await grant(org, viewer.id, 'it.monitoring.view', atLocation(locations[5]))
    let k = 0
    for (let i = 0; i < 200; i++) {
      const n = i === 0 ? 200 : i === 1 ? 48 : 24 // 200 + 48 + 198 x 24 = 5,000
      const ids = await createDevices(org, locations[i], n, { prefix, start: k, name: `L${i}` })
      k += n
      routers.push(ids[0])
      behind.push(ids.slice(1))
      await setUplink(locations[i], ids[0])
    }
    await enableChecks(admin.client, [...routers, ...behind.flat()], 'reachability', { concurrency: 32 })
  })
  afterAll(async () => {
    // Review N-8: the monitoring history of 5,000 devices goes in bounded batches before the inventory purge (statement timeout).
    if (org) for (let i = 0; i < 200 && (await purgeMonitoring(org)) > 0; i++);
    await cleanupOrg(org)
  })

  it('evaluation ticks and the dashboard stay inside their budgets; a 200-device location outage is one incident', async () => {
    const all = [...routers, ...behind.flat()]
    expect(all).toHaveLength(5000)
    const net = new FakeNetwork()
    // Fix round 1 (review finding 1): real tick spacing (15 s) and production jitter (seeded), not lock-step.
    const w = await centralWorker(org, net, { stepSec: 15, seed: 20261120 })
    const tickMs: number[] = []
    const timed = async () => {
      const t0 = performance.now()
      const r = await w.tick()
      tickMs.push(performance.now() - t0)
      return r
    }
    // Warm-up: every check runs at least once (3,000 checks per tick at most, 100 per location per tick).
    let st = await deviceStates(org)
    for (let i = 0; i < 16; i++) {
      await timed()
      st = await deviceStates(org)
      if ([...st.values()].filter((d) => d.display === 'ok').length === 5000) break
    }
    expect(st.size).toBe(5000)
    expect([...st.values()].filter((d) => d.display === 'ok').length).toBe(5000)

    // Location 0 (200 devices) loses its uplink and every device behind it stops answering.
    const ips = (await adminClient().from('assets').select('ip').eq('location_id', locations[0])).data!.map((a) => a.ip!)
    expect(ips).toHaveLength(200)
    for (const ip of ips) net.down.add(ip)
    for (let i = 0; i < 40; i++) {
      await timed()
      const open = (await incidents(org)).filter((x) => x.status === 'open')
      st = await deviceStates(org)
      const suppressed = behind[0].filter((id) => st.get(id)?.suppressed_by === routers[0]).length
      if (open.length === 1 && suppressed === 199) break
    }
    const open = (await incidents(org)).filter((x) => x.status === 'open')
    expect(open).toHaveLength(1)
    expect(open[0]).toMatchObject({ root_asset_id: routers[0], affected_count: 199 })
    expect([...st.values()].filter((d) => d.state === 'not_ok')).toHaveLength(1)

    // The dashboard as people: the administrator (organisation-wide, first page) and a viewer of one location.
    const dashMs: number[] = []
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now()
      const d = await getCentralDashboard(admin.client)
      dashMs.push(performance.now() - t0)
      expect(d.counts).toMatchObject({ total: 5000, not_ok: 1, suppressed: 199 })
      expect(d.rows).toHaveLength(200)
    }
    const t1 = performance.now()
    const vd = await getCentralDashboard(viewer.client)
    dashMs.push(performance.now() - t1)
    expect(vd.counts.total).toBe(24)
    const t2 = performance.now()
    expect((await listIncidents(admin.client)).open).toHaveLength(1)
    const incidentsMs = performance.now() - t2

    // Power comes back (review N-1): the uplink first, then the devices behind it 30-90 s later (none in the first two ticks, then 40 more
    // every 15 s tick), as NVRs and PCs boot. Longer returns (0..600 s) are covered by the seeded unit simulations. Nothing new opens: the late ones are counted under the uplink's incident while they come back.
    const routerIp = (await adminClient().from('assets').select('ip').eq('id', routers[0]).single()).data!.ip!
    net.down.delete(routerIp)
    const late = [...net.down]
    for (let i = 0; i < 60; i++) {
      for (const ip of late.splice(0, i >= 2 ? 40 : 0)) net.down.delete(ip)
      await timed()
      st = await deviceStates(org)
      if ([...st.values()].every((d) => d.display === 'ok')) break
    }
    expect([...st.values()].filter((d) => d.display !== 'ok')).toEqual([])
    // ONE incident for the whole outage, onset and recovery, opened once, alerted once, closed as recovered.
    const ever = await incidents(org)
    expect(ever).toHaveLength(1)
    expect(ever[0]).toMatchObject({ root_asset_id: routers[0], status: 'closed', close_reason: 'recovered', alert: 'alerting' })

    const report = {
      devices: all.length, locations: 200, ticks: tickMs.length, tick_p50_ms: Math.round(pct(tickMs, 50)), tick_p95_ms: Math.round(pct(tickMs, 95)),
      tick_max_ms: Math.round(Math.max(...tickMs)), dashboard_p50_ms: Math.round(pct(dashMs, 50)), dashboard_max_ms: Math.round(Math.max(...dashMs)),
      incidents_ms: Math.round(incidentsMs),
    }
    console.log('central perf', JSON.stringify(report))
    expect(report.tick_p95_ms).toBeLessThan(BUDGETS.tickP95Ms)
    expect(report.tick_max_ms).toBeLessThan(BUDGETS.tickMaxMs)
    expect(report.dashboard_max_ms).toBeLessThan(BUDGETS.dashboardMs)
  })
})
