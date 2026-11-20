import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createEnrolmentToken } from '@/lib/agent/admin'
import { asAgentDb, handleAsset, handleCheckin, handleEnrol, type AgentDeps } from '@/lib/agent/service'
import { AgentSimulator, type Transport } from '@/lib/agent/simulator'
import { publishPolicy, uploadAsset } from '@/lib/branding/admin'
import { percentile, type DesiredBranding } from '@/lib/branding/protocol'
import { statusEndpoints } from '@/lib/branding/queries'
import { png } from '../helpers/images'
import { cleanupOrg, createLocation, createOrg, createUser, grant, ORG_SCOPE, type TestUser } from '../setup/fixtures'
import { serviceClient } from '../setup/service-keys'

// W-1 brief item 5: a bounded performance check. 500 simulated PCs (the real route code, the agent's own database key) check in and
// receive the desired state of one organisation-wide policy, download its picture, and report back; the status board reads all 500
// as the administrator. Run 25 at a time (a fleet does not check in in step: E-1 adds jitter). Synthetic test organisation only.

const N = 500
const PARALLEL = 25
const allow = { hit: async () => ({ allowed: true as const }) }
const deps = (): AgentDeps => ({ db: () => asAgentDb(serviceClient('agent_service')), limiter: allow, env: {} })
const transport: Transport = async (path, init) => {
  const req = new Request(`http://drishti.test${path}`, init)
  return path === '/api/agent/enrol' ? handleEnrol(req, deps()) : path === '/api/agent/asset' ? handleAsset(req, deps()) : handleCheckin(req, deps())
}
async function inBatches<T, R>(items: T[], fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = []
  for (let i = 0; i < items.length; i += PARALLEL) out.push(...(await Promise.all(items.slice(i, i + PARALLEL).map(fn))))
  return out
}

describe('W-1: 500 PCs check in and receive the desired state (bounded performance check)', () => {
  let orgId: string
  let admin: TestUser
  const pcs: AgentSimulator[] = []

  beforeAll(async () => {
    orgId = await createOrg()
    const locations = await Promise.all(Array.from({ length: 10 }, () => createLocation(orgId)))
    admin = await createUser(orgId, 'admin')
    await grant(orgId, admin.id, ['admin.inventory', 'it.inventory.view'], ORG_SCOPE)
    const actor = { id: admin.id, orgId }
    await inBatches(Array.from({ length: N }, (_, i) => i), async (i) => {
      const t = await createEnrolmentToken(serviceClient('app_web'), actor, { locationId: locations[i % 10], validHours: 1, label: 'perf' })
      if (!t.ok) throw new Error(t.error)
      const s = new AgentSimulator({ transport, computerName: `PERF-${i}`, agentVersion: '0.3.0' })
      const r = await s.enrol(t.token)
      if (r.status !== 200) throw new Error(`enrol ${r.status}`)
      pcs.push(s)
    })
    const a = await uploadAsset(serviceClient('app_web'), actor, { name: 'perf', family: null, fileName: 'perf.png', bytes: png(1280, 720, { seed: 42 }) })
    if (!a.ok) throw new Error(a.error)
    const p = await publishPolicy(serviceClient('app_web'), actor, { policyId: null, name: 'Perf', scopeKind: 'organization', scopeId: null, mode: 'default', wallpaperAssetId: a.id, style: 'fill', saver: null, timeoutSec: null, secure: null, slideshow: [], note: null })
    if (!p.ok) throw new Error(p.error)
  }, 600_000)
  afterAll(async () => {
    await cleanupOrg(orgId)
  }, 300_000)

  it(`every one of ${N} PCs receives the same desired state; p95 of a check-in stays under 2 s with ${PARALLEL} at a time`, async () => {
    const started = Date.now()
    const timings: number[] = []
    const versions = new Set<string>()
    await inBatches(pcs, async (s) => {
      const t0 = Date.now()
      const r = await s.checkin()
      timings.push(Date.now() - t0)
      expect(r.at(-1)?.status).toBe(200)
      const b = (r.at(-1)!.body as { branding: DesiredBranding | null }).branding
      if (b) versions.add(b.version_id)
    })
    const total = Date.now() - started
    expect(versions.size).toBe(1)
    expect(timings).toHaveLength(N)
    const p95 = percentile(timings, 95)!
    // The measured numbers are the point of this check (recorded in the W-1 report).
    console.log(`W-1 perf: ${N} check-ins with desired state in ${total} ms; p50 ${percentile(timings, 50)} ms, p95 ${p95} ms`)
    expect(p95).toBeLessThan(2000)
    expect(total).toBeLessThan(120_000)
  }, 300_000)

  it('the 500 download the picture once each and report back; the status board reads all of them as the administrator', async () => {
    const sha = ((await pcs[0].checkin()).at(-1)!.body as { branding: DesiredBranding }).branding.wallpaper!.sha256
    const started = Date.now()
    await inBatches(pcs, async (s) => {
      const d = await s.fetchAsset(sha)
      expect(d.status).toBe(200)
      const r = await s.checkin({ brandingReport: { version_id: ((await s.checkin()).at(-1)!.body as { branding: DesiredBranding }).branding.version_id, observed_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'), endpoint: { state: 'staged' }, sessions: [] } })
      expect(r.at(-1)?.status).toBe(200)
    })
    const t0 = Date.now()
    const board = (await statusEndpoints(admin.client))!
    const boardMs = Date.now() - t0
    console.log(`W-1 perf: ${N} downloads + reports in ${Date.now() - started - boardMs} ms; status board of ${board.length} in ${boardMs} ms`)
    expect(board).toHaveLength(N)
    expect(board.every((b) => b.state === 'waiting_for_login')).toBe(true)
    expect(boardMs).toBeLessThan(5000)
  }, 300_000)
})
