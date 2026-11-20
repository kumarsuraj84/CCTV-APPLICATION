import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FleetPC } from '@/lib/fleet/agent-sim'
import { confirmRollout, createRollout, decideRollout, decideSigningKey, operateRollout, previewTargets, rolloutConfirmation, webStore, type Actor } from '@/lib/fleet/admin'
import { canonicalize } from '@/lib/jobs/canonical'
import { checkEnvelope, COMMAND_DOMAIN, generateSigningKey, revocationMessage, rotationMessage, signText, type CommandEnvelope } from '@/lib/fleet/envelope'
import { FleetSigner } from '@/lib/fleet/signer-core'
import { directSignerClient } from '@/lib/fleet/signer-http'
import { analyseEvents } from '@/lib/jobs/testing'
import { adminClient, atLocation, cleanupOrg, createLocation, createOrg, createUser, grant, ORG_SCOPE, type TestUser } from '../setup/fixtures'
import { serviceClient } from '../setup/service-keys'
import {
  aal2Client, approvedArtifact, approvedRollout, call, confirmKey, drive, enrolPC, ownerSql, fakeMsi, iso, msiDefinition, productCode, releaseWorker, rolloutInput, rolloutState, subjectOf, testSigner, testWorker, WorkerClock,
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
    // Fix round 2 (N-1): the signer only proposes; an administrator confirms the key as the person (aal2).
    await confirmKey(approver, orgId, sig.key.keyId)
  })
  afterAll(async () => {
    await cleanupOrg(orgId)
  })

  it('happy path: library -> review -> rollout -> approval -> canary -> batches; signed, verified on each computer, executed once, audited', async () => {
    const pcs = [await enrolPC(web(), actor, await place()), await enrolPC(web(), actor, await place()), await enrolPC(web(), actor, await place())]
    for (const pc of pcs) await pc.cycle() // keys -> fleet ready
    const art = await approvedArtifact(web(), requester, orgId, approver)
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
        if (['fleet_approval_record', 'fleet_artifact_review', 'fleet_target_preview', 'fleet_may_operate', 'fleet_rollout_claim', 'fleet_upload_ticket', 'fleet_key_decide', 'fleet_rollout_confirmation'].includes(f.name)) expect(f.grantees, f.name).toEqual(['authenticated'])
        if (f.name === 'fleet_key_owner_restore') expect(f.grantees, f.name).toEqual([])
        // Review M-3: the worker's fenced functions are the worker's alone.
        if (f.name.startsWith('fleet_worker_')) expect(f.grantees, f.name).toEqual(['monitor_worker'])
        if (f.name === 'fleet_store_lease') expect(f.grantees, f.name).toEqual(['service_role'])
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
          ['fleet_artifact_create', { p_org: orgId, p_ticket: randomUUID(), p_family: null, p_name: 'x', p_description: null, p_action: 'script.run', p_package_type: 'none', p_file_name: null, p_data_b64: null, p_sha256: '0'.repeat(64), p_risk: 'high', p_definition: {}, p_definition_sha256: '0'.repeat(64) }],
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
      const art = await approvedArtifact(web(), requester, orgId, approver)
      // A library version is never reviewed by its author.
      const { reviewArtifact, uploadArtifact } = await import('@/lib/fleet/admin')
      const up = await uploadArtifact(web(), requester.client, { orgId, family: null, name: 'own review', description: null, action: 'software.install', risk: 'medium', file: { name: 'p.msi', bytes: fakeMsi() }, definitionJson: msiDefinition(productCode()), rollbackFamily: null })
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

    // Review I-2: one administrator with the web app's key names someone else as the author, then approves "someone else's" change.
    it('authorship comes from the signed-in person: a rollout or upload attributed by the web app to someone else cannot be approved or recorded', async () => {
      const pc = await enrolPC(web(), actor, await place())
      await pc.cycle()
      const art = await approvedArtifact(web(), requester, orgId, approver)
      // The web app (its key) writes a rollout naming approver2 as author and requester; the requester then tries to approve it.
      const forged = await createRollout(web(), requester.client, { id: approver2.id, orgId }, rolloutInput(art.id, [], { scopeKind: 'endpoint', scopeIds: [pc.sim.disk.endpointId!] }))
      expect(forged.ok).toBe(false)
      if (!forged.ok) expect(forged.error).toMatch(/only the person who wrote this version/i)
      const { data: rows } = await adminClient().from('fleet_rollouts').select('id, record').eq('ns', `org:${orgId}`).order('seq', { ascending: false }).limit(1)
      const r = rows![0] as unknown as { id: string; record: { approval_subject: string; plan: { requested_by: string }; state: string } }
      expect([r.record.plan.requested_by, r.record.state]).toEqual([approver2.id, 'pending_approval'])
      const self = await decideRollout(web(), requester.client, actor, r.id, { decision: 'approve', subject: r.record.approval_subject, acknowledged: true, note: null })
      expect(self.ok).toBe(false)
      if (!self.ok) expect(self.error).toMatch(/has not confirmed this version/)
      // Nobody else can approve it either until the named requester confirms it as themselves; the signer refuses it too.
      const other = await decideRollout(web(), approver.client, { id: approver.id, orgId }, r.id, { decision: 'approve', subject: r.record.approval_subject, acknowledged: true, note: null })
      expect(other.ok).toBe(false)
      const { data: ledger } = await adminClient().from('fleet_approvals').select('id').eq('rollout_id', r.id)
      expect(ledger ?? []).toEqual([])
      // Library: the upload is recorded under the person who asked for the ticket, never a value the web app passes.
      const bytes = fakeMsi()
      const sha = (await import('node:crypto')).createHash('sha256').update(bytes).digest('hex')
      const def = JSON.parse(msiDefinition(productCode()))
      const { definitionHash, checkDefinition } = await import('@/lib/fleet/library')
      const d = checkDefinition('software.install', 'msi', def)
      if (!d.ok) throw new Error('definition')
      const create = (ticket: unknown, hash = sha) => call(web(), 'fleet_artifact_create', {
        p_org: orgId, p_ticket: ticket, p_family: null, p_name: 'forged author', p_description: null, p_action: 'software.install', p_package_type: 'msi',
        p_file_name: 'p.msi', p_data_b64: bytes.toString('base64'), p_sha256: hash, p_risk: 'medium', p_definition: d.value, p_definition_sha256: definitionHash(d.value),
      })
      expect((await create(randomUUID())).error?.code).toBe('42501')
      const ticket = await call(requester.client, 'fleet_upload_ticket', { p_action: 'software.install', p_sha256: sha })
      expect(ticket.error).toBeNull()
      expect((await create(ticket.data, 'e'.repeat(64))).error?.code).toBe('42501') // the ticket names another package
      const made = await create(ticket.data)
      expect(made.error).toBeNull()
      expect((await create(ticket.data)).error?.code).toBe('42501') // used once only
      const { data: row } = await adminClient().from('fleet_artifacts').select('created_by').eq('id', (made.data as { id: string }).id).single()
      expect(row?.created_by).toBe(requester.id)
      // A person without the organisation-wide capability gets no ticket.
      expect((await call(locAdmin.client, 'fleet_upload_ticket', { p_action: 'software.install', p_sha256: sha })).error?.code).toBe('42501')
      // Re-review 2 P-2: a rollout its requester never confirmed can still be cancelled by an administrator who may operate it; audited.
      const cancelled = await operateRollout(web(), approver2.client, { id: approver2.id, orgId }, r.id, 'cancel', 'nobody confirmed this version')
      expect(cancelled).toEqual({ ok: true, state: 'cancelled' })
      const { data: cancelAudit } = await adminClient().from('admin_audit_log').select('detail').eq('org_id', orgId).eq('action', 'fleet_rollout_cancelled')
      expect((cancelAudit ?? []).some((x) => (x.detail as { rollout_id?: string }).rollout_id === r.id)).toBe(true)
    })

    it('a high-risk change needs a session confirmed with the authenticator app and two approvers', async () => {
      const pc = await enrolPC(web(), actor, await place())
      await pc.cycle()
      // Review M-2: a high-risk library version is reviewed only in a session confirmed with the authenticator app.
      await expect(approvedArtifact(web(), requester, orgId, approver, { risk: 'high' })).rejects.toThrow(/authenticator app/)
      const art = await approvedArtifact(web(), requester, orgId, approver)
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
      const art = await approvedArtifact(web(), requester, orgId, approver)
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
      const art = await approvedArtifact(web(), requester, orgId, approver)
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
      const art = await approvedArtifact(web(), requester, orgId, approver)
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
      const art = await approvedArtifact(web(), requester, orgId, approver)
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

  // Review I-3: an installer that hung and was ended may have changed something. Reconcile never says "not applied" for it, so the job
  // is never offered again and never ends as "failed, attempts exhausted": it stays unknown until a person settles it.
  describe('a run that timed out', () => {
    it('lost result after a timed-out run: reconcile answers unknown from the detection rule; nothing re-runs; a person must decide', async () => {
      const clock = new WorkerClock()
      const timedOut = () => ({ outcome: 'unknown' as const, exit_code: -1, message: 'timed out after 600 s (ended)' })
      const pc = await enrolPC(web(), actor, await place(), { behaviour: timedOut })
      await pc.cycle()
      const art = await approvedArtifact(web(), requester, orgId, approver)
      const id = await approvedRollout(web(), requester, approver, orgId, rolloutInput(art.id, [], { scopeKind: 'endpoint', scopeIds: [pc.sim.disk.endpointId!], canary: { mode: 'none' }, maxAttempts: 3, expiresAt: iso(Date.now() + 20 * 86_400_000) }))
      const worker = await testWorker({ signer: sig.client, clock })
      await worker.run()
      await pc.cycle()
      expect([...pc.executions.values()]).toEqual([1])
      pc.disk.pending = [] // the acknowledgement and the result are lost; the journal says "done, unknown"
      const seen = new Set<string>()
      for (let i = 0; i < 24; i++) {
        clock.advance(6 * 3_600_000)
        await worker.run()
        await pc.cycle()
        const j = (await rolloutState(orgId, id)).jobs[0]
        seen.add(j.state)
        if ((j.record as { needs_manual: boolean }).needs_manual && j.state === 'unknown') break
      }
      const job = (await rolloutState(orgId, id)).jobs[0]
      expect([job.state, (job.record as { needs_manual: boolean }).needs_manual], JSON.stringify([...seen])).toEqual(['unknown', true])
      expect(job.attempt).toBe(1)
      expect(seen.has('failed')).toBe(false)
      expect([...pc.executions.values()]).toEqual([1])
      const { data: rec } = await adminClient().from('fleet_agent_reports').select('body').eq('job_id', job.id).eq('kind', 'reconcile')
      expect((rec ?? []).map((r) => (r.body as { state: string }).state).every((s) => s === 'unknown')).toBe(true)
      expect((rec ?? []).length).toBeGreaterThan(0)
      await operateRollout(web(), requester.client, actor, id, 'cancel', 'test done')
    })
  })

  describe('rollout controls', () => {
    it('cancel while a command waits on the computer: the stop request drops it unrun; an expired waiting command is refused on return', async () => {
      const pc = await enrolPC(web(), actor, await place())
      await pc.cycle()
      pc.holdQueue = true
      const art = await approvedArtifact(web(), requester, orgId, approver)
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
      const art2 = await approvedArtifact(web(), requester, orgId, approver)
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
      const art = await approvedArtifact(web(), requester, orgId, approver)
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
      const art = await approvedArtifact(web(), requester, orgId, approver)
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
      const art = await approvedArtifact(web(), requester, orgId, approver)
      const a = await approvedRollout(web(), requester, approver, orgId, rolloutInput(art.id, [], { scopeKind: 'endpoint', scopeIds: [pc.sim.disk.endpointId!], canary: { mode: 'none' } }))
      const worker = await testWorker({ signer: sig.client })
      // The computer has not checked in for hours: offline.
      expect((await call(adminClient(), 'endpoint_age_test', { p_org: orgId, p_token: null, p_endpoint: pc.sim.disk.endpointId, p_seconds: 3 * 3600 })).error).toBeNull()
      await worker.run()
      expect((await rolloutState(orgId, a)).jobs[0].state).toBe('queued')
      const v2 = await approvedArtifact(web(), requester, orgId, approver, { family: art.family, code: art.code })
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
      const art = await approvedArtifact(web(), requester, orgId, approver)
      const id = await approvedRollout(web(), requester, approver, orgId, rolloutInput(art.id, [], { scopeKind: 'endpoint', scopeIds: pcs.map((p) => p.sim.disk.endpointId!), canary: { mode: 'none' } }))
      const w1 = await testWorker({ signer: sig.client })
      const w2 = await testWorker({ signer: sig.client, holder: randomUUID() })
      const [r1, r2] = await Promise.all([w1.run(), w2.run()])
      // Exactly one of them offered (the other met the engine lease held by another worker).
      expect(r1.offered + r2.offered).toBe(2)
      expect(Math.min(r1.offered, r2.offered)).toBe(0)
      const st = await rolloutState(orgId, id)
      expect(st.jobs.every((j) => j.attempt === 1)).toBe(true)
      await operateRollout(web(), requester.client, actor, id, 'cancel', 'test done')
    })

    // Review I-6: worker A reads, loses its worker lease to B (A gave it up, B took it), then tries every kind of fenced write.
    it('a worker that lost its worker lease between reading and writing is refused (WL001) on every write and changes nothing', async () => {
      const pc = await enrolPC(web(), actor, await place())
      await pc.cycle()
      const art = await approvedArtifact(web(), requester, orgId, approver)
      const id = await approvedRollout(web(), requester, approver, orgId, rolloutInput(art.id, [], { scopeKind: 'endpoint', scopeIds: [pc.sim.disk.endpointId!], canary: { mode: 'none' } }))
      const a = await testWorker({ signer: sig.client, holder: randomUUID() })
      // A reads (fenced read with its valid token): the job and its version.
      const read = await call(serviceClient('monitor_worker'), 'fleet_worker_store', { p_lease_name: a.leaseName, p_fencing_token: a.token, p_ns: `org:${orgId}`, p_org: orgId, p_op: 'rollout', p_arg: { id } })
      expect(read.error).toBeNull()
      const ro = read.data as { id: string; version: number; state: string }
      expect(ro.state).toBe('scheduled')
      const before = (await adminClient().from('fleet_rollouts').select('version, state, record').eq('ns', `org:${orgId}`).eq('id', id).single()).data
      // A loses the lease; B takes the same lease (a higher token).
      await releaseWorker({ leaseName: a.leaseName, holder: a.holder, token: a.token })
      // B is the process that holds the engine's offering lease of this organisation (if any), so it may offer at once.
      const { data: eng } = await adminClient().from('fleet_engine_leases').select('holder, until_ms').eq('ns', `org:${orgId}`).eq('name', 'offering').maybeSingle()
      const engHolder = eng && Number(eng.until_ms) > Date.now() ? String(eng.holder) : undefined
      const b = await testWorker({ signer: sig.client, holder: engHolder, leaseName: a.leaseName })
      expect(b.token).toBeGreaterThan(a.token)
      const fenced = (fn: string, args: Record<string, unknown>) => call(serviceClient('monitor_worker'), fn, { p_lease_name: a.leaseName, p_fencing_token: a.token, ...args })
      // A's commit of what it read (a cancelled job), its report write, its request write, its offer lease: all refused.
      const commit = await fenced('fleet_worker_store', { p_ns: `org:${orgId}`, p_org: orgId, p_op: 'commit', p_arg: { rollouts: [{ record: { ...ro, state: 'cancelled' }, expected_version: ro.version }] } })
      expect(commit.error?.code).toBe('WL001')
      expect((await fenced('fleet_worker_reports_done', { p_org: orgId, p_done: [] })).error?.code).toBe('WL001')
      expect((await fenced('fleet_worker_request_open', { p_org: orgId, p_job: 'none', p_kind: 'reconcile', p_token: 'stale-worker-token', p_idempotency_key: 'k' })).error?.code).toBe('WL001')
      expect((await fenced('fleet_worker_store', { p_ns: `org:${orgId}`, p_org: orgId, p_op: 'lease', p_arg: { name: 'offering', holder: a.holder, now: Date.now(), ttl: 60_000 } })).error?.code).toBe('WL001')
      // A's whole cycle stops at its first fenced call; nothing changed.
      await expect(a.run()).rejects.toThrow(/WL001/)
      const after = (await adminClient().from('fleet_rollouts').select('version, state, record').eq('ns', `org:${orgId}`).eq('id', id).single()).data
      expect(after).toEqual(before)
      const { data: jobsNow } = await adminClient().from('fleet_jobs').select('id').eq('ns', `org:${orgId}`).eq('rollout_id', id)
      expect(jobsNow ?? []).toEqual([])
      // B, holding the lease now, drives the rollout to completion.
      await drive(b, [pc], async () => (await rolloutState(orgId, id)).state === 'completed')
      expect([...pc.executions.values()]).toEqual([1])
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
      await confirmKey(approver, orgId, next.keyId)
      await pc.cycle()
      expect(pc.disk.keys.map((k) => k.key_id)).toContain(next.keyId)
      expect(pc.disk.keys.find((k) => k.key_id === oldKeyId)?.not_after_ms).toBeGreaterThan(Date.now())
      // A forged rotation (signed by a key the computer does not trust) is not applied.
      const rogue = generateSigningKey()
      const before = pc.disk.keys.length
      const { applyKeyMessage, rotationMessage } = await import('@/lib/fleet/envelope')
      expect(applyKeyMessage(pc.disk.keys, rotationMessage({ keyId: rogue.keyId, privateKey: rogue.privateKey, generation: 1 }, generateSigningKey(), Date.now() + 1000, Date.now()), Date.now()).ok).toBe(false)
      expect(pc.disk.keys.length).toBe(before)
      // The new signer works; the old key is revoked by the new one and refused from then on.
      const nextSigner = new FleetSigner({ db: () => ({ rpc: (fn, args) => call(serviceClient('fleet_signer'), fn, args) }), key: { keyId: next.keyId, privateKey: next.privateKey, x: next.x, y: next.y } })
      expect((await nextSigner.revoke(oldKeyId)).ok).toBe(true)
      await pc.cycle()
      expect(pc.disk.keys.find((k) => k.key_id === oldKeyId)?.revoked).toBe(true)
      const art = await approvedArtifact(web(), requester, orgId, approver)
      const id = await approvedRollout(web(), requester, approver, orgId, rolloutInput(art.id, [], { scopeKind: 'endpoint', scopeIds: [pc.sim.disk.endpointId!], canary: { mode: 'none' } }))
      const worker = await testWorker({ signer: directSignerClient(nextSigner) })
      await drive(worker, [pc], async () => (await rolloutState(orgId, id)).state === 'completed')
      expect(pc.executions.size).toBe(1)
      // Review I-6: the old signer really tries to sign an offered job and is refused by the database (key_not_active)...
      const art2 = await approvedArtifact(web(), requester, orgId, approver)
      const id2 = await approvedRollout(web(), requester, approver, orgId, rolloutInput(art2.id, [], { scopeKind: 'endpoint', scopeIds: [pc.sim.disk.endpointId!], canary: { mode: 'none' } }))
      const answers: { ok: boolean; reason?: string }[] = []
      const spy = { health: () => sig.client.health(), sign: async (r: Parameters<typeof sig.client.sign>[0]) => { const x = await sig.client.sign(r); answers.push(x); return x } }
      const oldWorker = await testWorker({ signer: spy })
      const rep = await oldWorker.run()
      expect(rep.offered).toBe(1)
      expect(answers).toEqual([{ ok: false, reason: 'key_not_active', retry: true }])
      const { data: oldCmds } = await adminClient().from('fleet_commands').select('id').eq('rollout_id', id2)
      expect(oldCmds ?? []).toEqual([])
      // ... and a command signed with the revoked key reaches nothing on the computer: it is refused as revoked_key.
      const envText = JSON.stringify({ v: 1, type: 'command', command_id: randomUUID(), key_id: oldKeyId, device_id: pc.sim.disk.endpointId })
      const forged = { command_id: JSON.parse(envText).command_id as string, key_id: oldKeyId, envelope: envText, signature: signText(COMMAND_DOMAIN, envText, sig.key.privateKey) }
      expect(checkEnvelope(forged, { deviceId: pc.sim.disk.endpointId!, keys: pc.disk.keys, replay: { seen: new Map(), counter_floor: 0 }, nowMs: Date.now() })).toEqual({ ok: false, reason: 'revoked_key' })
      await operateRollout(web(), requester.client, actor, id2, 'cancel', 'test done')
    })

    // Review I-1: the database takes a key message only from the ACTIVE key, and a revocation only of an OLDER key.
    it('a retiring key can neither revoke the newer key nor rotate in another; a rotation must be the next generation', async () => {
      const org = await createOrg()
      try {
        const keyAdmin = await createUser(org, 'admin')
        await grant(org, keyAdmin.id, FLEET, ORG_SCOPE)
        const k1 = generateSigningKey()
        const k2 = generateSigningKey()
        const k3 = generateSigningKey()
        const db = { rpc: (fn: string, args: Record<string, unknown>) => call(serviceClient('fleet_signer'), fn, args) }
        const s1 = new FleetSigner({ db: () => db, key: { keyId: k1.keyId, privateKey: k1.privateKey, x: k1.x, y: k1.y } })
        expect((await s1.publish(org)).ok).toBe(true)
        await confirmKey(keyAdmin, org, k1.keyId)
        expect((await s1.rotateTo({ keyId: k2.keyId, privateKey: k2.privateKey, x: k2.x, y: k2.y }, Date.now() + 86_400_000)).ok).toBe(true)
        await confirmKey(keyAdmin, org, k2.keyId)
        const keys = async () => ((await adminClient().from('fleet_signing_keys').select('key_id, status, generation').eq('org_id', org)).data ?? []).map((k) => [k.key_id === k1.keyId ? 'k1' : k.key_id === k2.keyId ? 'k2' : 'k3', k.status, k.generation]).sort()
        expect(await keys()).toEqual([['k1', 'retiring', 1], ['k2', 'active', 2]])
        // K1 (retiring) revokes K2: refused.
        const rev = revocationMessage(k2.keyId, k1, Date.now())
        expect((await call(serviceClient('fleet_signer'), 'fleet_signer_key_revoke', { p_org: org, p_key_id: k2.keyId, p_message: { envelope: rev.envelope, signature: rev.signature, signed_by: rev.signed_by } })).error?.code).toBe('42501')
        // K1 rotates to K3: refused (K1 is not the active key); the signer finds nothing to rotate.
        const rot = rotationMessage({ ...k1, generation: 2 }, k3, Date.now() + 86_400_000, Date.now())
        expect((await call(serviceClient('fleet_signer'), 'fleet_signer_key_publish', { p_org: org, p_key_id: k3.keyId, p_x: k3.x, p_y: k3.y, p_rotation: { envelope: rot.envelope, signature: rot.signature, signed_by: rot.signed_by }, p_old_not_after: new Date(Date.now() + 86_400_000).toISOString() })).error?.code).toBe('42501')
        expect(await s1.rotateTo({ keyId: k3.keyId, privateKey: k3.privateKey, x: k3.x, y: k3.y }, Date.now() + 86_400_000)).toEqual({ ok: true, rotated: 0 })
        // K2 introducing K3 with a skipped generation: refused; K2 revoking K1 (older): accepted.
        const skip = rotationMessage({ ...k2, generation: 4 }, k3, Date.now() + 86_400_000, Date.now())
        expect((await call(serviceClient('fleet_signer'), 'fleet_signer_key_publish', { p_org: org, p_key_id: k3.keyId, p_x: k3.x, p_y: k3.y, p_rotation: { envelope: skip.envelope, signature: skip.signature, signed_by: skip.signed_by }, p_old_not_after: new Date(Date.now() + 86_400_000).toISOString() })).error?.code).toBe('42501')
        const s2 = new FleetSigner({ db: () => db, key: { keyId: k2.keyId, privateKey: k2.privateKey, x: k2.x, y: k2.y } })
        expect(await s2.revoke(k1.keyId)).toEqual({ ok: true, revoked: 1 })
        // A compromise rotation K2 -> K3 revokes K2 in the same step.
        expect((await s2.rotateTo({ keyId: k3.keyId, privateKey: k3.privateKey, x: k3.x, y: k3.y }, Date.now() + 86_400_000, { revokeOld: true })).ok).toBe(true)
        await confirmKey(keyAdmin, org, k3.keyId)
        expect(await keys()).toEqual([['k1', 'revoked', 1], ['k2', 'revoked', 2], ['k3', 'active', 3]])
      } finally {
        await cleanupOrg(org)
      }
    })
  })

  // F-1 fix round 2 (re-review 1): each test below fails on 0059.
  describe('signing keys need an administrator (re-review N-1, N-2)', () => {
    let org: string
    let keyAdmin: TestUser
    let orgActor: Actor
    let where: string
    const signerDb = { rpc: (fn: string, args: Record<string, unknown>) => call(serviceClient('fleet_signer'), fn, args) }
    const keyRows = async () => ((await adminClient().from('fleet_signing_keys').select('key_id, status, generation, withdrawn_at').eq('org_id', org).order('generation')).data ?? []) as { key_id: string; status: string; generation: number; withdrawn_at: string | null }[]
    beforeAll(async () => {
      org = await createOrg()
      keyAdmin = await createUser(org, 'admin')
      await grant(org, keyAdmin.id, [...FLEET, 'admin.inventory', 'it.inventory.view'], ORG_SCOPE)
      orgActor = { id: keyAdmin.id, orgId: org }
      where = await createLocation(org)
    })
    afterAll(async () => {
      await cleanupOrg(org)
    })

    it('the signer\'s database identity alone cannot revoke or replace the active key, nor plant a key new computers trust; a forged proposal is refused and rejected', async () => {
      const k1 = generateSigningKey()
      const s1 = new FleetSigner({ db: () => signerDb, key: { keyId: k1.keyId, privateKey: k1.privateKey, x: k1.x, y: k1.y } })
      expect((await s1.publish(org)).ok).toBe(true)
      // A proposed first key signs nothing and reaches no computer until it is confirmed.
      expect((await keyRows()).map((k) => k.status)).toEqual(['pending'])
      const early = await enrolPC(web(), orgActor, where)
      expect(early.disk.keys).toEqual([])
      // Deciding needs the person in an MFA session: not the signer, not a password-only session.
      expect((await call(serviceClient('fleet_signer'), 'fleet_key_decide', { p_key_id: k1.keyId, p_decision: 'confirm' })).error?.code).toMatch(/^(42501|PGRST202)$/)
      expect((await call(keyAdmin.client, 'fleet_key_decide', { p_key_id: k1.keyId, p_decision: 'confirm' })).error?.message).toMatch(/authenticator app/)
      await confirmKey(keyAdmin, org, k1.keyId)
      // The attack of N-1: with ONLY the signer's database key, a "compromise rotation" to the attacker's key with a junk signature.
      const evil = generateSigningKey()
      const text = canonicalize({ v: 1, type: 'key_rotation', new_key: { key_id: evil.keyId, x: evil.x, y: evil.y, generation: 2 }, old_key_id: k1.keyId,
        old_key_not_after: new Date(Date.now() + 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z'), revoke_old: true, issued_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'), nonce: 'x' })
      const forged = await call(serviceClient('fleet_signer'), 'fleet_signer_key_publish', {
        p_org: org, p_key_id: evil.keyId, p_x: evil.x, p_y: evil.y, p_rotation: { envelope: text, signature: 'A'.repeat(86), signed_by: k1.keyId },
        p_old_not_after: new Date(Date.now() + 86_400_000).toISOString(),
      })
      expect(forged.error).toBeNull()
      // Nothing changed for the real key: still active and signing; the forged key is only a proposal.
      expect((await keyRows()).map((k) => [k.key_id === k1.keyId ? 'k1' : 'evil', k.status])).toEqual([['k1', 'active'], ['evil', 'pending']])
      // The signer's identity cannot revoke the active key either (the forged key is not active; the active key is never a target).
      const rev = revocationMessage(k1.keyId, { keyId: evil.keyId, privateKey: evil.privateKey }, Date.now())
      expect((await call(serviceClient('fleet_signer'), 'fleet_signer_key_revoke', { p_org: org, p_key_id: k1.keyId, p_message: { envelope: rev.envelope, signature: rev.signature, signed_by: rev.signed_by } })).error?.code).toBe('42501')
      // A newly enrolled computer trusts the real key only; the forged rotation is never delivered.
      const fresh = await enrolPC(web(), orgActor, where)
      expect(fresh.disk.keys.map((k) => k.key_id)).toEqual([k1.keyId])
      await fresh.cycle()
      expect(fresh.disk.keys.map((k) => k.key_id)).toEqual([k1.keyId])
      // The administrator cannot confirm it (its signature does not verify with the active key) and rejects it.
      const tryConfirm = await decideSigningKey(aal2Client(keyAdmin), org, evil.keyId, 'confirm')
      expect(tryConfirm.ok).toBe(false)
      if (!tryConfirm.ok) expect(tryConfirm.error).toMatch(/does not verify/)
      expect((await decideSigningKey(aal2Client(keyAdmin), org, evil.keyId, 'reject')).ok).toBe(true)
      expect((await keyRows()).map((k) => k.status)).toEqual(['active', 'rejected'])
      const { data: audit } = await adminClient().from('admin_audit_log').select('action').eq('org_id', org).in('action', ['fleet_signing_key_confirmed', 'fleet_signing_key_rejected'])
      expect((audit ?? []).map((a) => a.action).sort()).toEqual(['fleet_signing_key_confirmed', 'fleet_signing_key_rejected'])
    })

    it('a computer that missed rotations catches up through the whole confirmed chain, also after a later compromise rotation; the owner restore is the owner\'s alone', async () => {
      const org2 = await createOrg()
      try {
        const adm2 = await createUser(org2, 'admin')
        await grant(org2, adm2.id, [...FLEET, 'admin.inventory', 'it.inventory.view'], ORG_SCOPE)
        const loc2 = await createLocation(org2)
        const a = generateSigningKey()
        const b = generateSigningKey()
        const c = generateSigningKey()
        const sa = new FleetSigner({ db: () => signerDb, key: { keyId: a.keyId, privateKey: a.privateKey, x: a.x, y: a.y } })
        expect((await sa.publish(org2)).ok).toBe(true)
        await confirmKey(adm2, org2, a.keyId)
        const off = await enrolPC(web(), { id: adm2.id, orgId: org2 }, loc2)
        await off.cycle()
        expect(off.disk.keys.map((k) => k.key_id)).toEqual([a.keyId])
        // The computer is off while A -> B (normal) and B -> C (compromise: B revoked) happen.
        expect((await sa.rotateTo({ keyId: b.keyId, privateKey: b.privateKey, x: b.x, y: b.y }, Date.now() + 86_400_000)).ok).toBe(true)
        await confirmKey(adm2, org2, b.keyId)
        const sb = new FleetSigner({ db: () => signerDb, key: { keyId: b.keyId, privateKey: b.privateKey, x: b.x, y: b.y } })
        expect((await sb.rotateTo({ keyId: c.keyId, privateKey: c.privateKey, x: c.x, y: c.y }, Date.now() + 86_400_000, { revokeOld: true })).ok).toBe(true)
        await confirmKey(adm2, org2, c.keyId)
        // Back on: the whole chain arrives (A -> B although B is revoked now, then B -> C revoking B).
        await off.cycle()
        const held = Object.fromEntries(off.disk.keys.map((k) => [k.key_id === a.keyId ? 'a' : k.key_id === b.keyId ? 'b' : 'c', { gen: k.generation, revoked: k.revoked, retiring: k.not_after_ms !== null }]))
        expect(held).toEqual({ a: { gen: 1, revoked: false, retiring: true }, b: { gen: 2, revoked: true, retiring: false }, c: { gen: 3, revoked: false, retiring: false } })
        // A command signed by C passes the key and signature checks there (the made-up body is then refused as malformed).
        const body = JSON.stringify({ v: 1, type: 'command', command_id: 'c-x', key_id: c.keyId })
        expect(checkEnvelope({ command_id: 'c-x', key_id: c.keyId, envelope: body, signature: signText(COMMAND_DOMAIN, body, c.privateKey) }, { deviceId: 'x', keys: off.disk.keys, replay: { seen: new Map(), counter_floor: 0 }, nowMs: Date.now() })).toEqual({ ok: false, reason: 'malformed' })
        // Break-glass: no API role may call the owner's restore; the owner (psql as postgres) restores B and withdraws C.
        expect((await call(adminClient(), 'fleet_key_owner_restore', { p_org: org2, p_key_id: b.keyId, p_reason: 'not allowed here' })).error?.code).toMatch(/^(42501|PGRST202)$/)
        expect((await call(aal2Client(adm2), 'fleet_key_owner_restore', { p_org: org2, p_key_id: b.keyId, p_reason: 'not allowed here' })).error?.code).toMatch(/^(42501|PGRST202)$/)
        const restored = await ownerSql(`SELECT public.fleet_key_owner_restore('${org2}'::uuid, '${b.keyId}', 'integration test of the break-glass path');`)
        expect(restored.code, restored.err).toBe(0)
        const rows = ((await adminClient().from('fleet_signing_keys').select('key_id, status, withdrawn_at').eq('org_id', org2)).data ?? []) as { key_id: string; status: string; withdrawn_at: string | null }[]
        expect(rows.find((k) => k.key_id === b.keyId)?.status).toBe('active')
        expect(rows.find((k) => k.key_id === c.keyId)).toMatchObject({ status: 'revoked' })
        expect(rows.find((k) => k.key_id === c.keyId)?.withdrawn_at).not.toBeNull()
      } finally {
        await cleanupOrg(org2)
      }
    })
  })

  // F-1 fix round 2 (re-review N-3): a confirmation that fails after submit leaves a visible, audited, retryable state.
  it('a failed requester confirmation: the creation is audited, the rollout says it waits for the requester, who confirms again; then it can be approved', async () => {
    const pc = await enrolPC(web(), actor, await place())
    await pc.cycle()
    const art = await approvedArtifact(web(), requester, orgId, approver)
    // The requester's own client, with the confirmation call failing once (a transient error after submit).
    const flaky = new Proxy(requester.client, {
      get(t, p) {
        if (p === 'rpc') return (fn: string, args: object) => (fn === 'fleet_rollout_claim' ? Promise.resolve({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }) : (t.rpc as (f: string, a: object) => unknown)(fn, args))
        return Reflect.get(t, p)
      },
    })
    const c = await createRollout(web(), flaky, actor, rolloutInput(art.id, [], { scopeKind: 'endpoint', scopeIds: [pc.sim.disk.endpointId!] }))
    expect(c.ok).toBe(false)
    if (c.ok) return
    expect(c.error).toMatch(/created, but your confirmation of it did not go through/)
    const id = c.rolloutId!
    const { data: created } = await adminClient().from('admin_audit_log').select('detail').eq('org_id', orgId).eq('action', 'fleet_rollout_created')
    expect((created ?? []).some((a) => (a.detail as { rollout_id?: string }).rollout_id === id)).toBe(true)
    // Visible to every fleet viewer; nobody can approve yet.
    expect(await rolloutConfirmation(approver.client, id)).toMatchObject({ requested_by: requester.id, confirmed: false })
    const subject = await subjectOf(orgId, id)
    expect((await decideRollout(web(), approver.client, { id: approver.id, orgId }, id, { decision: 'approve', subject, acknowledged: true, note: null })).ok).toBe(false)
    // Someone else cannot confirm it for the requester; the requester can, and it is audited.
    expect((await confirmRollout(approver.client, id)).ok).toBe(false)
    expect((await confirmRollout(requester.client, id)).ok).toBe(true)
    expect(await rolloutConfirmation(approver.client, id)).toMatchObject({ confirmed: true })
    const { data: conf } = await adminClient().from('admin_audit_log').select('detail').eq('org_id', orgId).eq('action', 'fleet_rollout_confirmed')
    expect((conf ?? []).some((a) => (a.detail as { rollout_id?: string }).rollout_id === id)).toBe(true)
    const d = await decideRollout(web(), approver.client, { id: approver.id, orgId }, id, { decision: 'approve', subject, acknowledged: true, note: null })
    expect(d.ok).toBe(true)
    await operateRollout(web(), requester.client, actor, id, 'cancel', 'test done')
  })

})
