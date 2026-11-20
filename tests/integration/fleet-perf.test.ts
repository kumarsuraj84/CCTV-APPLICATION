import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createEnrolmentToken } from '@/lib/agent/admin'
import type { EnrolResponse } from '@/lib/agent/protocol'
import { AgentSimulator } from '@/lib/agent/simulator'
import { FleetPC } from '@/lib/fleet/agent-sim'
import type { Actor } from '@/lib/fleet/admin'
import { cleanupOrg, createLocation, createOrg, createUser, grant, ORG_SCOPE, type TestUser } from '../setup/fixtures'
import { approvedArtifact, approvedRollout, confirmKey, fleetClient, rolloutInput, rolloutState, testSigner, testWorker, transport } from '../helpers/fleet-world'

// F-1 brief: bounded performance with 500 simulated endpoints. One rollout to 500 computers in 10 locations (canary of 5, batches of
// 100, 100 at a time), driven by the real worker cycle (monitor_worker), the real signer code and the real check-in route, until every
// computer is verified. Measured: the worker cycle, the computers' check-ins (with their fleet exchange), the whole rollout.

vi.setConfig({ testTimeout: 900_000, hookTimeout: 900_000 })

const N = Number(process.env.FLEET_PERF_ENDPOINTS ?? 500)
const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b)
  return s.length ? s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] : 0
}

describe(`F-1 performance: one rollout to ${N} simulated computers`, () => {
  let orgId: string
  let requester: TestUser
  let approver: TestUser
  let actor: Actor
  const pcs: FleetPC[] = []
  const web = () => fleetClient('app_web')

  beforeAll(async () => {
    orgId = await createOrg()
    requester = await createUser(orgId, 'admin')
    approver = await createUser(orgId, 'admin')
    for (const u of [requester, approver]) await grant(orgId, u.id, ['it.software.manage', 'it.script.run', 'admin.inventory', 'it.inventory.view'], ORG_SCOPE)
    actor = { id: requester.id, orgId }
    const sig = await testSigner()
    expect((await sig.signer.publish(orgId)).ok).toBe(true)
    await confirmKey(approver, orgId, sig.key.keyId)
    ;(globalThis as Record<string, unknown>).__fleetPerfSigner = sig
    const locations = await Promise.all(Array.from({ length: 10 }, () => createLocation(orgId)))
    for (let i = 0; i < N; i += 25) {
      await Promise.all(Array.from({ length: Math.min(25, N - i) }, async (_, k) => {
        const t = await createEnrolmentToken(web(), actor, { locationId: locations[(i + k) % 10], validHours: 1, label: 'perf' })
        if (!t.ok) throw new Error(t.error)
        const sim = new AgentSimulator({ transport, computerName: `PERF-${i + k}`, agentVersion: '0.4.0', features: ['branding', 'fleet'] })
        const r = await sim.enrol(t.token)
        if (r.status !== 200) throw new Error(`enrol ${r.status}`)
        const pc = new FleetPC(sim)
        pc.trustKeys((r.body as EnrolResponse).signing_keys ?? [])
        pcs.push(pc)
      }))
    }
  })
  afterAll(async () => {
    await cleanupOrg(orgId)
  })

  it('completes with every computer verified once; worker cycles and check-ins stay bounded', async () => {
    const sig = (globalThis as Record<string, unknown>).__fleetPerfSigner as Awaited<ReturnType<typeof testSigner>>
    const checkins: number[] = []
    const cycle = async () => {
      for (let i = 0; i < pcs.length; i += 25) {
        await Promise.all(pcs.slice(i, i + 25).map(async (pc) => {
          const t0 = performance.now()
          await pc.cycle()
          checkins.push(performance.now() - t0)
        }))
      }
    }
    await cycle() // keys -> fleet ready
    const art = await approvedArtifact(web(), requester, orgId, approver)
    const id = await approvedRollout(web(), requester, approver, orgId, rolloutInput(art.id, pcs.map((p) => p.sim.disk.endpointId!), {
      scopeKind: 'endpoint', canary: { mode: 'first_n', count: 5, soakMinutes: 0 }, batchSize: 100, globalConcurrency: 100, perLocationConcurrency: 50,
      stopAfterFailures: 10, stopAfterFailurePct: 50, stopAfterConsecutive: 10,
    }))
    const worker = await testWorker({ signer: sig.client })
    const workerMs: number[] = []
    const t0 = performance.now()
    let rounds = 0
    // Downloads are limited to 2 at a time per web process (ARTIFACT_CONCURRENCY): busy computers retry at their next check-in.
    for (; rounds < 100; rounds++) {
      const w0 = performance.now()
      await worker.run()
      workerMs.push(performance.now() - w0)
      if ((await rolloutState(orgId, id)).state === 'completed') break
      await cycle()
    }
    const totalMs = performance.now() - t0
    const st = await rolloutState(orgId, id)
    const report = {
      endpoints: N, rounds, total_s: Math.round(totalMs / 1000), worker_p50_ms: Math.round(pct(workerMs, 50)), worker_p95_ms: Math.round(pct(workerMs, 95)),
      worker_max_ms: Math.round(Math.max(...workerMs)), checkin_p50_ms: Math.round(pct(checkins, 50)), checkin_p95_ms: Math.round(pct(checkins, 95)),
    }
    console.log('fleet perf', JSON.stringify(report))
    const why: Record<string, number> = {}
    for (const j of st.jobs) {
      const k = `${j.state}:${String((j.record as { terminal_reason?: string }).terminal_reason ?? '')}:${JSON.stringify((j.record as { last_result?: unknown }).last_result ?? null).slice(0, 80)}`
      why[k] = (why[k] ?? 0) + 1
    }
    if (st.state !== 'completed') {
      const failed = st.jobs.filter((j) => j.state === 'failed').map((j) => j.id)
      const { data } = await fleetClient('app_web').rpc('fleet_store_read' as never, { p_ns: `org:${orgId}`, p_org: orgId, p_op: 'events', p_arg: { job_id: failed[0] } } as never)
      console.log('failed job events', JSON.stringify((data as { reason: string; details: unknown }[] | null)?.map((e) => [e.reason, e.details])))
    }
    expect(st.state, JSON.stringify(why)).toBe('completed')
    expect(st.jobs.filter((j) => j.state === 'verified')).toHaveLength(N)
    expect(pcs.every((pc) => [...pc.executions.values()].every((n) => n === 1) && pc.executions.size === 1)).toBe(true)
    // Bounds (local stack on the build PC): a worker cycle well under its lease, check-ins well under the agent's 60 s timeout.
    expect(report.worker_max_ms).toBeLessThan(120_000)
    expect(report.checkin_p95_ms).toBeLessThan(5_000)
  })
})
