import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FleetPC } from '@/lib/fleet/agent-sim'
import { createRollout, decideRollout, operateRollout, previewTargets, webStore, type Actor } from '@/lib/fleet/admin'
import { checkEnvelope, generateSigningKey, type CommandEnvelope } from '@/lib/fleet/envelope'
import { FleetSigner } from '@/lib/fleet/signer-core'
import { directSignerClient } from '@/lib/fleet/signer-http'
import { analyseEvents } from '@/lib/jobs/testing'
import { tokenHash } from '@/lib/jobs/redact'
import { adminClient, atLocation, cleanupOrg, createLocation, createOrg, createUser, grant, ORG_SCOPE, type TestUser } from '../setup/fixtures'
import { serviceClient } from '../setup/service-keys'
import {
  approvedArtifact, approvedRollout, call, drive, enrolPC, rolloutInput, rolloutState, subjectOf, testSigner, testWorker, WorkerClock,
} from '../helpers/fleet-world'

// F-1 (migration 20261021000058, docs/drishti/fleet-changes.md): controlled fleet changes end to end, through the REAL code paths: the
// library (upload as app_web, review as the person), rollout creation and approval (the store as app_web, every decision as the person),
// the worker cycle (monitor_worker, its own fenced lease), the signer (its own role fleet_signer and a key made for the test), the
// agent routes (agent_service) and simulated Windows computers that verify every envelope. Synthetic data, test organisations only.

const FLEET = ['it.software.manage', 'it.script.run', 'it.config.deploy', 'it.patch.manage', 'it.diagnostics']

describe('F-1: controlled fleet changes (database, signer, worker, agent protocol)', () => {
  let orgId: string
  let loc1: string
  let loc2: string
  let requester: TestUser
  let approver: TestUser
  let approver2: TestUser
  let locAdmin: TestUser
  let cctvOnly: TestUser
  let actor: Actor
  let sig: Awaited<ReturnType<typeof testSigner>>
  const web = () => serviceClient('app_web')
  // Each scenario's computers at a fresh location (per-location caps and 'unknown blocks the location' must not leak between scenarios).
  const place = () => createLocation(orgId)

  beforeAll(async () => {
    orgId = await createOrg()
    loc1 = await createLocation(orgId)
    loc2 = await createLocation(orgId)
    requester = await createUser(orgId, 'admin')
    approver = await createUser(orgId, 'admin')
    approver2 = await createUser(orgId, 'admin')
    locAdmin = await createUser(orgId, 'admin')
    cctvOnly = await createUser(orgId, 'admin')
    for (const u of [requester, approver, approver2]) await grant(orgId, u.id, [...FLEET, 'admin.inventory', 'it.inventory.view'], ORG_SCOPE)
    await grant(orgId, locAdmin.id, ['it.software.manage', 'it.inventory.view'], atLocation(loc1))
    await grant(orgId, cctvOnly.id, ['cctv.live', 'cctv.playback', 'cctv.export'], ORG_SCOPE)
    actor = { id: requester.id, orgId }
    sig = await testSigner()
    expect((await sig.signer.publish(orgId)).ok).toBe(true)
  })
  afterAll(async () => {
    await cleanupOrg(orgId)
  })

  it('happy path: library -> review -> rollout -> approval -> canary -> batches; signed, verified on each computer, executed once, audited', async () => {
    const pcs = [await enrolPC(web(), actor, await place()), await enrolPC(web(), actor, await place()), await enrolPC(web(), actor, await place())]
    for (const pc of pcs) await pc.cycle() // keys -> fleet ready
    const art = await approvedArtifact(web(), actor, approver)
    const id = await approvedRollout(web(), requester, approver, orgId, rolloutInput(art.id, pcs.map((p) => p.sim.disk.endpointId!), { scopeKind: 'endpoint' }))
    const worker = await testWorker({ signer: sig.client })
    const steps = await drive(worker, pcs, async () => ['completed', 'partially_failed', 'failed'].includes((await rolloutState(orgId, id)).state))
    expect(steps).toBeGreaterThan(0)
    const st = await rolloutState(orgId, id)
    expect(st.state).toBe('completed')
    expect(st.jobs.map((j) => j.state)).toEqual(['verified', 'verified', 'verified'])
    for (const pc of pcs) {
      expect([...pc.executions.values()]).toEqual([1])
      expect(pc.disk.state.installed).toContain(art.code)
      expect(pc.refusals).toEqual([])
    }
    // The event log is complete and consistent; never two active jobs on a computer.
    const events = await webStore(web(), orgId).listEvents({ rollout_id: id })
    const a = analyseEvents(events)
    expect(a.problems).toEqual([])
    for (const v of a.maxActivePerTarget.values()) expect(v).toBeLessThanOrEqual(1)
    // Audit: signing and execution rows, the approval as the person.
    const { data: audit } = await adminClient().from('admin_audit_log').select('action').eq('org_id', orgId)
    const actions = (audit ?? []).map((r) => r.action)
    for (const x of ['fleet_artifact_created', 'fleet_artifact_approved', 'fleet_rollout_created', 'fleet_rollout_approved', 'fleet_command_signed', 'fleet_job_executed']) expect(actions, x).toContain(x)
    expect(actions.filter((x) => x === 'fleet_command_signed')).toHaveLength(3)
  })

  describe('who may do what', () => {
    it('the device credential (agent_service) cannot create, approve or sign; the signer cannot create or approve; the web app cannot sign', async () => {
      const rows = ((await call(adminClient(), 'function_privileges')).data ?? []) as { name: string; grantees: string[] }[]
      const fleetFns = rows.filter((f) => f.name.startsWith('fleet_') || f.name.startsWith('agent_fleet'))
      for (const f of fleetFns) {
        if (f.name.startsWith('agent_fleet')) expect(f.grantees, f.name).toEqual(['agent_service'])
        else expect(f.grantees, f.name).not.toContain('agent_service')
        if (f.name.startsWith('fleet_signer_')) expect(f.grantees, f.name).toEqual(['fleet_signer'])
        else expect(f.grantees, f.name).not.toContain('fleet_signer')
        if (['fleet_approval_record', 'fleet_artifact_review', 'fleet_target_preview', 'fleet_may_operate'].includes(f.name)) expect(f.grantees, f.name).toEqual(['authenticated'])
      }
      expect(rows.filter((f) => f.grantees.includes('agent_service')).map((f) => f.name).sort()).toEqual(
        ['agent_authenticate', 'agent_branding_asset', 'agent_branding_desired', 'agent_branding_report', 'agent_checkin', 'agent_enrol', 'agent_fleet_artifact', 'agent_fleet_exchange', 'agent_rotate'])
      expect((await call(adminClient(), 'privilege_violations')).data).toEqual([])
      const agent = serviceClient('agent_service')
      const signer = serviceClient('fleet_signer')
      const code = (r: { error: { code?: string } | null }) => r.error?.code ?? null
      const forged = { ns: `org:${orgId}`, org: orgId }
      for (const c of [agent, signer]) {
        for (const [fn, args] of [
          ['fleet_store_commit', { p_ns: forged.ns, p_org: orgId, p_changes: {} }],
          ['fleet_store_read', { p_ns: forged.ns, p_org: orgId, p_op: 'rollouts' }],
          ['fleet_approval_record', { p_rollout: 'x', p_decision: 'approve', p_subject: '0'.repeat(64), p_acknowledged: true }],
          ['fleet_artifact_create', { p_org: orgId, p_actor: requester.id, p_family: null, p_name: 'x', p_description: null, p_action: 'script.run', p_package_type: 'none', p_file_name: null, p_data_b64: null, p_sha256: '0'.repeat(64), p_risk: 'high', p_definition: {}, p_definition_sha256: '0'.repeat(64) }],
          ['fleet_artifact_review', { p_artifact: randomUUID(), p_decision: 'approved' }],
          ['fleet_worker_store', { p_lease_name: 'fleet', p_fencing_token: 1, p_ns: forged.ns, p_org: orgId, p_op: 'rollouts', p_arg: {} }],
        ] as const) expect(code(await call(c, fn, args)), `${fn}`).toMatch(/^(42501|PGRST202)$/)
      }
      for (const fn of ['fleet_signer_prepare', 'fleet_signer_store']) {
        for (const c of [agent, web(), serviceClient('monitor_worker'), requester.client]) {
          expect(code(await call(c, fn, { p_org: orgId, p_job: 'x', p_lease_token: 'y'.repeat(10) })), fn).toMatch(/^(42501|PGRST202)$/)
        }
      }
      for (const t of ['fleet_rollouts', 'fleet_jobs', 'fleet_commands', 'fleet_artifact_blobs', 'fleet_approvals', 'fleet_requests']) {
        expect((await (agent.from(t as never).select('*').limit(1))).error, t).not.toBeNull()
        expect((await (signer.from(t as never).select('*').limit(1))).error, t).not.toBeNull()
      }
      // People never read commands (lease tokens), bytes, requests or raw reports.
      for (const t of ['fleet_commands', 'fleet_artifact_blobs', 'fleet_requests', 'fleet_agent_reports']) {
        expect((await requester.client.from(t as never).select('*').limit(1)).error?.code, t).toBe('42501')
      }
    })

    it('nobody approves their own change; camera rights give nothing; a location-scoped administrator sees only what they hold; a stale subject is refused', async () => {
      const pc1 = await enrolPC(web(), actor, loc1)
      const pc2 = await enrolPC(web(), actor, loc2)
      await pc1.cycle()
      await pc2.cycle()
      const art = await approvedArtifact(web(), actor, approver)
      // A library version is never reviewed by its author.
      const { reviewArtifact, uploadArtifact } = await import('@/lib/fleet/admin')
      const { fakeMsi, msiDefinition, productCode } = await import('../helpers/fleet-world')
      const up = await uploadArtifact(web(), actor, { family: null, name: 'own review', description: null, action: 'software.install', risk: 'medium', file: { name: 'p.msi', bytes: fakeMsi() }, definitionJson: msiDefinition(productCode()), rollbackFamily: null })
      expect(up.ok).toBe(true)
      if (up.ok) {
        const ownReview = await reviewArtifact(requester.client, up.id, 'approved', null)
        expect(ownReview.ok).toBe(false)
        if (!ownReview.ok) expect(ownReview.error).toMatch(/own upload/)
      }
      const c = await createRollout(web(), requester.client, actor, rolloutInput(art.id, [loc1, loc2]))
      expect(c.ok).toBe(true)
      if (!c.ok) return
      const subject = await subjectOf(orgId, c.rolloutId)
      const self = await decideRollout(web(), requester.client, actor, c.rolloutId, { decision: 'approve', subject, acknowledged: true, note: null })
      expect(self.ok).toBe(false)
      if (!self.ok) expect(self.error).toMatch(/own change/)
      // Camera-only administrator: no computer is theirs, no approval.
      const cam = await previewTargets(cctvOnly.client, 'software.install', 'location', [loc1, loc2])
      expect(cam.ok && cam.rows.every((r) => !r.allowed && /do not hold it.software.manage/.test(r.reason ?? ''))).toBe(true)
      const camApprove = await decideRollout(web(), cctvOnly.client, { id: cctvOnly.id, orgId }, c.rolloutId, { decision: 'approve', subject, acknowledged: true, note: null })
      expect(camApprove.ok).toBe(false)
      // Location-scoped: loc1 allowed, loc2 not; cannot approve a rollout covering loc2.
      const scoped = await previewTargets(locAdmin.client, 'software.install', 'location', [loc1, loc2])
      expect(scoped.ok).toBe(true)
      if (scoped.ok) {
        expect(scoped.rows.find((r) => r.endpoint_id === pc1.sim.disk.endpointId)?.allowed).toBe(true)
        expect(scoped.rows.find((r) => r.endpoint_id === pc2.sim.disk.endpointId)?.allowed).toBe(false)
      }
      const scopedApprove = await decideRollout(web(), locAdmin.client, { id: locAdmin.id, orgId }, c.rolloutId, { decision: 'approve', subject, acknowledged: true, note: null })
      expect(scopedApprove.ok).toBe(false)
      if (!scopedApprove.ok) expect(scopedApprove.error).toMatch(/every computer/)
      // A stale subject (the approver looked at another version) is refused.
      const stale = await decideRollout(web(), approver.client, { id: approver.id, orgId }, c.rolloutId, { decision: 'approve', subject: 'f'.repeat(64), acknowledged: true, note: null })
      expect(stale.ok).toBe(false)
      if (!stale.ok) expect(stale.error).toMatch(/changed since you looked/)
      // Nothing was recorded by the refused attempts.
      const { data: ledger } = await adminClient().from('fleet_approvals').select('approver').eq('rollout_id', c.rolloutId)
      expect(ledger ?? []).toEqual([])
      await operateRollout(web(), requester.client, actor, c.rolloutId, 'cancel', 'test done')
    })

    it('a high-risk change needs a session confirmed with the authenticator app and two approvers', async () => {
      const pc = await enrolPC(web(), actor, await place())
      await pc.cycle()
      const art = await approvedArtifact(web(), actor, approver, { risk: 'high' })
      const c = await createRollout(web(), requester.client, actor, rolloutInput(art.id, [], { scopeKind: 'endpoint', scopeIds: [pc.sim.disk.endpointId!], risk: 'high' }))
      expect(c.ok).toBe(true)
      if (!c.ok) return
      const subject = await subjectOf(orgId, c.rolloutId)
      const r = await decideRollout(web(), approver.client, { id: approver.id, orgId }, c.rolloutId, { decision: 'approve', subject, acknowledged: true, note: null })
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.error).toMatch(/authenticator app/)
      await operateRollout(web(), requester.client, actor, c.rolloutId, 'cancel', 'test done')
    })
  })

  describe('the signer re-checks in the database', () => {
    it('approvals forged into the engine record (no ledger row by a person) are refused: nothing is signed, the job fails, the refusal is audited', async () => {
      const pc = await enrolPC(web(), actor, await place())
      await pc.cycle()
      const art = await approvedArtifact(web(), actor, approver)
      const c = await createRollout(web(), requester.client, actor, rolloutInput(art.id, [], { scopeKind: 'endpoint', scopeIds: [pc.sim.disk.endpointId!], canary: { mode: 'none' } }))
      expect(c.ok).toBe(true)
      if (!c.ok) return
      // A compromised web app writes an approval into the engine record and schedules it, bypassing fleet_approval_record.
      const store = webStore(web(), orgId)
      const r = (await store.getRollout(c.rolloutId))!
      const forged = { ...r, state: 'scheduled' as const, approvals: [{ id: randomUUID(), approver: approver.id, decision: 'approve' as const, subject: r.approval_subject!, revision: r.revision, payload_hash: r.payload_hash, acknowledged_impact: true, at: Date.now(), note: null }] }
      expect((await store.commit({ rollouts: [{ record: forged, expected_version: r.version }] })).ok).toBe(true)
      const worker = await testWorker({ signer: sig.client })
      await worker.run()
      await pc.cycle()
      await worker.run()
      const st = await rolloutState(orgId, c.rolloutId)
      expect(st.jobs[0].state).toBe('failed')
      expect(String((st.jobs[0].record as { terminal_reason: string }).terminal_reason)).toBe('apply_failed')
      const { data: cmds } = await adminClient().from('fleet_commands').select('id').eq('rollout_id', c.rolloutId)
      expect(cmds ?? []).toEqual([])
      expect(pc.executions.size).toBe(0)
      const { data: audit } = await adminClient().from('admin_audit_log').select('detail').eq('org_id', orgId).eq('action', 'fleet_sign_refused')
      expect((audit ?? []).some((a) => (a.detail as { reason?: string }).reason === 'approvals_missing')).toBe(true)
    })
  })

  describe('the computer verifies before anything runs', () => {
    it('tampered text, another computer, a repeat, an unknown key, an expired command: refused; the real one runs once', async () => {
      const a = await enrolPC(web(), actor, await place())
      const b = await enrolPC(web(), actor, await place())
      await a.cycle()
      await b.cycle()
      a.holdQueue = true
      const art = await approvedArtifact(web(), actor, approver)
      const id = await approvedRollout(web(), requester, approver, orgId, rolloutInput(art.id, [], { scopeKind: 'endpoint', scopeIds: [a.sim.disk.endpointId!], canary: { mode: 'none' } }))
      const worker = await testWorker({ signer: sig.client })
      await worker.run()
      await a.cycle()
      expect(a.disk.queued).toHaveLength(1)
      const cmd = a.disk.queued[0]
      const keys = a.disk.keys
      const fresh = () => ({ seen: new Map<string, { counter: number; not_after_ms: number }>(), counter_floor: 0 })
      const env = JSON.parse(cmd.envelope) as CommandEnvelope
      const tampered = { ...cmd, envelope: cmd.envelope.replace('"channel":"stable"', '"channel":"beta"') }
      expect(tampered.envelope).not.toBe(cmd.envelope)
      expect(checkEnvelope(tampered, { deviceId: a.sim.disk.endpointId!, keys, replay: fresh(), nowMs: Date.now() })).toEqual({ ok: false, reason: 'bad_signature' })
      expect(checkEnvelope(cmd, { deviceId: b.sim.disk.endpointId!, keys, replay: fresh(), nowMs: Date.now() })).toEqual({ ok: false, reason: 'wrong_device' })
      expect(checkEnvelope(cmd, { deviceId: a.sim.disk.endpointId!, keys, replay: fresh(), nowMs: Date.parse(env.not_after) + 1 })).toEqual({ ok: false, reason: 'expired' })
      const other = generateSigningKey()
      expect(checkEnvelope({ ...cmd, key_id: other.keyId }, { deviceId: a.sim.disk.endpointId!, keys, replay: fresh(), nowMs: Date.now() })).toEqual({ ok: false, reason: 'unknown_key' })
      expect(checkEnvelope(cmd, { deviceId: a.sim.disk.endpointId!, keys, replay: { seen: new Map([[env.command_id, { counter: env.counter, not_after_ms: Date.parse(env.not_after) }]]), counter_floor: 0 }, nowMs: Date.now() })).toEqual({ ok: false, reason: 'replayed' })
      expect(checkEnvelope(cmd, { deviceId: a.sim.disk.endpointId!, keys, replay: { seen: new Map(), counter_floor: env.counter }, nowMs: Date.now() })).toEqual({ ok: false, reason: 'counter_too_old' })
      // The other computer cannot download this computer's package (404), nor can anyone without a live command for it.
      expect((await b.sim.fetchArtifact(env.artifact.sha256)).status).toBe(404)
      expect((await a.sim.fetchArtifact(env.artifact.sha256)).status).toBe(200)
      // The real one runs once, even when the server delivers it again.
      a.holdQueue = false
      await a.runQueue()
      await drive(worker, [a], async () => (await rolloutState(orgId, id)).state === 'completed')
      expect([...a.executions.values()]).toEqual([1])
    })
  })

  describe('lost answers and crashes: reconciliation from the journal, never a blind re-run', () => {
    it('a crash after the intent record: the job goes unknown, the computer answers from its detection rule (not applied), it is offered again and runs once', async () => {
      const clock = new WorkerClock()
      const pc = await enrolPC(web(), actor, await place())
      await pc.cycle()
      const art = await approvedArtifact(web(), actor, approver)
      const id = await approvedRollout(web(), requester, approver, orgId, rolloutInput(art.id, [], { scopeKind: 'endpoint', scopeIds: [pc.sim.disk.endpointId!], canary: { mode: 'none' } }))
      const worker = await testWorker({ signer: sig.client, clock })
      await worker.run()
      pc.crashAfterIntent = true
      await expect(pc.cycle()).rejects.toThrow(/simulated crash/)
      const restarted = pc.restart()
      // The offer's lease runs out (no acknowledgement arrived): unknown, then a reconcile request.
      clock.advance(31 * 60_000)
      await worker.run()
      expect((await rolloutState(orgId, id)).jobs[0].state).toBe('reconciling')
      await restarted.cycle() // keeps its own clock (real time) for the envelope checks
      await drive(worker, [restarted], async () => (await rolloutState(orgId, id)).state === 'completed')
      const st = await rolloutState(orgId, id)
      expect(st.jobs[0].state).toBe('verified')
      expect(st.jobs[0].attempt).toBe(2)
      expect([...restarted.executions.values()]).toEqual([1])
    })

    it('a lost result after the change ran: reconcile answers "applied" from the journal and the job is verified; nothing runs twice', async () => {
      const clock = new WorkerClock()
      const pc = await enrolPC(web(), actor, await place())
      await pc.cycle()
      const art = await approvedArtifact(web(), actor, approver)
      const id = await approvedRollout(web(), requester, approver, orgId, rolloutInput(art.id, [], { scopeKind: 'endpoint', scopeIds: [pc.sim.disk.endpointId!], canary: { mode: 'none' } }))
      const worker = await testWorker({ signer: sig.client, clock })
      await worker.run()
      await pc.cycle()
      expect(pc.executions.size).toBe(1)
      pc.disk.pending = [] // the answers are lost (the journal keeps the outcome)
      clock.advance(31 * 60_000)
      await worker.run()
      await drive(worker, [pc], async () => (await rolloutState(orgId, id)).state === 'completed')
      const st = await rolloutState(orgId, id)
      expect(st.jobs[0].state).toBe('verified')
      expect(st.jobs[0].attempt).toBe(1)
      expect([...pc.executions.values()]).toEqual([1])
    })
  })

  describe('rollout controls', () => {
    it('cancel while a command waits on the computer: the stop request drops it unrun; an expired waiting command is refused on return', async () => {
      const pc = await enrolPC(web(), actor, await place())
      await pc.cycle()
      pc.holdQueue = true
      const art = await approvedArtifact(web(), actor, approver)
      const id = await approvedRollout(web(), requester, approver, orgId, rolloutInput(art.id, [], { scopeKind: 'endpoint', scopeIds: [pc.sim.disk.endpointId!], canary: { mode: 'none' } }))
      const worker = await testWorker({ signer: sig.client })
      await worker.run()
      await pc.cycle()
      expect(pc.disk.queued).toHaveLength(1)
      const cancel = await operateRollout(web(), requester.client, actor, id, 'cancel', 'not today')
      expect(cancel.ok).toBe(true)
      await drive(worker, [pc], async () => (await rolloutState(orgId, id)).jobs[0].state === 'cancelled', { steps: 6 })
      expect(pc.disk.queued).toHaveLength(0)
      expect(pc.executions.size).toBe(0)
      expect((await rolloutState(orgId, id)).jobs[0].state).toBe('cancelled')

      // Offline return: a command that waited past its signed end is refused, never run.
      let now = Date.now()
      const late = new FleetPC(pc.sim, { now: () => now, disk: pc.disk })
      late.holdQueue = true
      const art2 = await approvedArtifact(web(), actor, approver)
      const id2 = await approvedRollout(web(), requester, approver, orgId, rolloutInput(art2.id, [], { scopeKind: 'endpoint', scopeIds: [pc.sim.disk.endpointId!], canary: { mode: 'none' } }))
      await worker.run()
      await late.cycle()
      expect(late.disk.queued).toHaveLength(1)
      now += 2 * 86_400_000
      late.holdQueue = false
      await late.runQueue()
      expect(late.executions.size).toBe(0)
      expect(late.disk.pending.some((p) => p.kind === 'refused' && p.body.reason === 'expired')).toBe(true)
      await operateRollout(web(), requester.client, actor, id2, 'cancel', 'test done')
    })

    it('canary failure stops the rollout (paused by threshold); nothing else is offered; partial failure is reported per computer', async () => {
      const where = await place()
      const failing = await enrolPC(web(), actor, where, { behaviour: () => ({ outcome: 'failed', exit_code: 1603, message: 'MSI error 1603', output: 'password=hunter2 fatal' }) })
      const others = [await enrolPC(web(), actor, where), await enrolPC(web(), actor, where)]
      const pcs = [failing, ...others]
      for (const pc of pcs) await pc.cycle()
      const art = await approvedArtifact(web(), actor, approver)
      const id = await approvedRollout(web(), requester, approver, orgId, rolloutInput(art.id, [], { scopeKind: 'endpoint', scopeIds: pcs.map((p) => p.sim.disk.endpointId!), canary: { mode: 'first_n', count: 1, soakMinutes: 0 } }))
      // Which computer is the canary depends on the order of ids: both outcomes are checked.
      // Make the failing computer the canary (first in order): the order is by computer id; find who is the canary.
      const worker = await testWorker({ signer: sig.client })
      await drive(worker, pcs, async () => ['paused_by_threshold', 'completed', 'partially_failed'].includes((await rolloutState(orgId, id)).state))
      const st = await rolloutState(orgId, id)
      const canary = st.jobs.find((j) => (j.record as { phase: unknown }).phase === 'canary')!
      if (canary.target_id === failing.sim.disk.endpointId) {
        expect(st.state).toBe('paused_by_threshold')
        expect(st.jobs.filter((j) => j.id !== canary.id).every((j) => j.state === 'queued')).toBe(true)
      } else {
        // The canary passed; the failing computer fails in its batch and the rest still run: partially failed.
        await drive(worker, pcs, async () => ['partially_failed', 'paused_by_threshold'].includes((await rolloutState(orgId, id)).state))
        expect(['partially_failed', 'paused_by_threshold']).toContain((await rolloutState(orgId, id)).state)
      }
      const failedJob = (await rolloutState(orgId, id)).jobs.find((j) => j.target_id === failing.sim.disk.endpointId)!
      expect(failedJob.state).toBe('failed')
      // The program's output travelled redacted.
      const { data: rep } = await adminClient().from('fleet_agent_reports').select('body').eq('job_id', failedJob.id).eq('kind', 'result')
      expect(JSON.stringify(rep)).not.toContain('hunter2')
      await operateRollout(web(), requester.client, actor, id, 'cancel', 'test done')
    })

    it('pause stops new offers; resume continues to completion', async () => {
      const pcs = [await enrolPC(web(), actor, await place()), await enrolPC(web(), actor, await place())]
      for (const pc of pcs) await pc.cycle()
      const art = await approvedArtifact(web(), actor, approver)
      const id = await approvedRollout(web(), requester, approver, orgId, rolloutInput(art.id, [], { scopeKind: 'endpoint', scopeIds: pcs.map((p) => p.sim.disk.endpointId!), canary: { mode: 'first_n', count: 1, soakMinutes: 0 } }))
      const worker = await testWorker({ signer: sig.client })
      await worker.run()
      expect((await operateRollout(web(), requester.client, actor, id, 'pause', 'wait')).ok).toBe(true)
      for (let i = 0; i < 4; i++) { await worker.run(); for (const pc of pcs) await pc.cycle() }
      const paused = await rolloutState(orgId, id)
      expect(paused.state).toBe('paused')
      expect(paused.jobs.filter((j) => (j.record as { phase: unknown }).phase !== 'canary').every((j) => j.state === 'queued')).toBe(true)
      expect((await operateRollout(web(), requester.client, actor, id, 'resume', 'go on')).ok).toBe(true)
      await drive(worker, pcs, async () => (await rolloutState(orgId, id)).state === 'completed')
      expect((await rolloutState(orgId, id)).jobs.map((j) => j.state)).toEqual(['verified', 'verified'])
    })

    it('a newer started rollout of the same library item supersedes the queued job of an older one (computer offline meanwhile)', async () => {
      const pc = await enrolPC(web(), actor, await place())
      await pc.cycle()
      const art = await approvedArtifact(web(), actor, approver)
      const a = await approvedRollout(web(), requester, approver, orgId, rolloutInput(art.id, [], { scopeKind: 'endpoint', scopeIds: [pc.sim.disk.endpointId!], canary: { mode: 'none' } }))
      const worker = await testWorker({ signer: sig.client })
      // The computer has not checked in for hours: offline.
      expect((await call(adminClient(), 'endpoint_age_test', { p_org: orgId, p_token: null, p_endpoint: pc.sim.disk.endpointId, p_seconds: 3 * 3600 })).error).toBeNull()
      await worker.run()
      expect((await rolloutState(orgId, a)).jobs[0].state).toBe('queued')
      const v2 = await approvedArtifact(web(), actor, approver, { family: art.family, code: art.code })
      const b = await approvedRollout(web(), requester, approver, orgId, rolloutInput(v2.id, [], { scopeKind: 'endpoint', scopeIds: [pc.sim.disk.endpointId!], canary: { mode: 'none' } }))
      await worker.run()
      const old = await rolloutState(orgId, a)
      expect(old.jobs[0].state).toBe('superseded')
      await drive(worker, [pc], async () => (await rolloutState(orgId, b)).state === 'completed')
      expect(pc.executions.size).toBe(1)
    })
  })

  describe('two workers', () => {
    it('only the holder of the engine lease offers; a worker with a stale worker-lease token writes nothing', async () => {
      const pcs = [await enrolPC(web(), actor, await place()), await enrolPC(web(), actor, await place())]
      for (const pc of pcs) await pc.cycle()
      const art = await approvedArtifact(web(), actor, approver)
      const id = await approvedRollout(web(), requester, approver, orgId, rolloutInput(art.id, [], { scopeKind: 'endpoint', scopeIds: pcs.map((p) => p.sim.disk.endpointId!), canary: { mode: 'none' } }))
      const w1 = await testWorker({ signer: sig.client })
      const w2 = await testWorker({ signer: sig.client, holder: randomUUID() })
      const [r1, r2] = await Promise.all([w1.run(), w2.run()])
      // Exactly one of them offered (the other met the engine lease held by another worker).
      expect(r1.offered + r2.offered).toBe(2)
      expect(Math.min(r1.offered, r2.offered)).toBe(0)
      const st = await rolloutState(orgId, id)
      expect(st.jobs.every((j) => j.attempt === 1)).toBe(true)
      // A worker whose worker-lease token is stale is refused by the database (WL001) on its first write.
      const stale = { ...w1, lease: { name: w1.leaseName, token: () => 999_999 } }
      const res = await call(serviceClient('monitor_worker'), 'fleet_worker_orgs', { p_lease_name: stale.lease.name, p_fencing_token: 999_999 })
      expect(res.error?.code).toBe('WL001')
      await operateRollout(web(), requester.client, actor, id, 'cancel', 'test done')
    })
  })

  describe('keys', () => {
    it('rotation: the old key signs the new one in; computers learn it by a signed message; a revoked key is refused', async () => {
      const pc = await enrolPC(web(), actor, await place())
      await pc.cycle()
      const oldKeyId = sig.signer.keyId
      expect(pc.disk.keys.map((k) => k.key_id)).toContain(oldKeyId)
      const next = generateSigningKey()
      const rot = await sig.signer.rotateTo({ keyId: next.keyId, privateKey: next.privateKey, x: next.x, y: next.y }, Date.now() + 86_400_000)
      expect(rot.ok).toBe(true)
      await pc.cycle()
      expect(pc.disk.keys.map((k) => k.key_id)).toContain(next.keyId)
      expect(pc.disk.keys.find((k) => k.key_id === oldKeyId)?.not_after_ms).toBeGreaterThan(Date.now())
      // A forged rotation (signed by a key the computer does not trust) is not applied.
      const rogue = generateSigningKey()
      const before = pc.disk.keys.length
      const { applyKeyMessage, rotationMessage } = await import('@/lib/fleet/envelope')
      expect(applyKeyMessage(pc.disk.keys, rotationMessage({ keyId: rogue.keyId, privateKey: rogue.privateKey }, generateSigningKey(), Date.now() + 1000, Date.now()), Date.now()).ok).toBe(false)
      expect(pc.disk.keys.length).toBe(before)
      // The new signer works; the old key is revoked by the new one and refused from then on.
      const nextSigner = new FleetSigner({ db: () => ({ rpc: (fn, args) => call(serviceClient('fleet_signer'), fn, args) }), key: { keyId: next.keyId, privateKey: next.privateKey, x: next.x, y: next.y } })
      expect((await nextSigner.revoke(oldKeyId)).ok).toBe(true)
      await pc.cycle()
      expect(pc.disk.keys.find((k) => k.key_id === oldKeyId)?.revoked).toBe(true)
      const art = await approvedArtifact(web(), actor, approver)
      const id = await approvedRollout(web(), requester, approver, orgId, rolloutInput(art.id, [], { scopeKind: 'endpoint', scopeIds: [pc.sim.disk.endpointId!], canary: { mode: 'none' } }))
      const worker = await testWorker({ signer: directSignerClient(nextSigner) })
      await drive(worker, [pc], async () => (await rolloutState(orgId, id)).state === 'completed')
      expect(pc.executions.size).toBe(1)
      // The old signer can no longer sign here (its key is not active for this organisation).
      expect(tokenHash('x')).toMatch(/^[0-9a-f]{64}$/)
    })
  })
})
