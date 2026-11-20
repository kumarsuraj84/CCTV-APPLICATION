import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createEnrolmentToken, revokeEndpoint } from '@/lib/agent/admin'
import { BrandingPC } from '@/lib/agent/branding-sim'
import { asAgentDb, handleAsset, handleCheckin, handleEnrol, type AgentDeps } from '@/lib/agent/service'
import { AgentSimulator, type Transport } from '@/lib/agent/simulator'
import { archiveAsset, effectivePreview, publishPolicy, setDeliveryTarget, uploadAsset, withdrawPolicy, type PublishInput } from '@/lib/branding/admin'
import { POLICY_VALUES } from '@/lib/branding/apply'
import { deliveryStats, type DesiredBranding } from '@/lib/branding/protocol'
import { deliveriesOf, listAssets, listPolicies, policyDetail, statusEndpoints, statusSessions } from '@/lib/branding/queries'
import { png } from '../helpers/images'
import { adminClient, atLocation, cleanupOrg, createCluster, createLocation, createOrg, createRegion, createUser, grant, ORG_SCOPE, type TestUser } from '../setup/fixtures'
import { rest, serviceClient, serviceKey } from '../setup/service-keys'

// W-1 (migration 20261021000055; docs/drishti/wallpaper-screensaver.md): wallpaper / screensaver policies as desired state, through
// the REAL route code (check-in, asset download) against the local database with the agent's own key, driven by the protocol simulator
// and the Windows-side stand-in (lib/agent/branding-sim.ts: many accounts known only by SID, console and remote sessions, locked
// sessions, future sign-ins, Group Policy values, a setting something else keeps changing). Synthetic data in test organisations only.

type Rpc = Parameters<ReturnType<typeof adminClient>['rpc']>[0]
const call = (c: ReturnType<typeof adminClient>, fn: string, args: object = {}) =>
  c.rpc(fn as Rpc, args as never) as unknown as PromiseLike<{ data: unknown; error: { code?: string; message: string } | null }>
const code = (r: { error: { code?: string } | null }) => r.error?.code ?? null

const allow = { hit: async () => ({ allowed: true as const }) }
const deps = (): AgentDeps => ({ db: () => asAgentDb(serviceClient('agent_service')), limiter: allow, env: {} })
const transport: Transport = async (path, init) => {
  const req = new Request(`http://drishti.test${path}`, init)
  return path === '/api/agent/enrol' ? handleEnrol(req, deps()) : path === '/api/agent/asset' ? handleAsset(req, deps()) : handleCheckin(req, deps())
}
const sid = (n: number) => `S-1-5-21-3623811015-3361044348-30300820-${1000 + n}`
const AAD = 'S-1-12-1-1234567890-1234567890-1234567890-1234567890'

describe('W-1: wallpaper and screensaver as desired state (database)', () => {
  let orgId: string
  let otherOrg: string
  let regionId: string
  let clusterId: string
  let loc1: string
  let loc2: string
  let loc3: string
  let admin: TestUser
  let actor: { id: string; orgId: string }
  let otherActor: { id: string; orgId: string }
  const web = () => serviceClient('app_web')
  const assets: Record<string, { id: string; sha: string }> = {}

  const enrol = async (location: string, a = actor, name = `W1-${randomUUID().slice(0, 6)}`) => {
    const t = await createEnrolmentToken(web(), a, { locationId: location, validHours: 1, label: 'w1' })
    if (!t.ok) throw new Error(t.error)
    const s = new AgentSimulator({ transport, computerName: name, agentVersion: '0.3.0' })
    expect((await s.enrol(t.token)).status).toBe(200)
    return s
  }
  const upload = async (key: string, seed: number, a = actor) => {
    const file = png(640, 480, { seed })
    const r = await uploadAsset(web(), a, { name: `W1 ${key}`, family: null, fileName: `${key}.png`, bytes: file })
    if (!r.ok) throw new Error(r.error)
    const row = (await adminClient().from('branding_assets').select('sha256').eq('id', r.id).single()).data!
    assets[key] = { id: r.id, sha: row.sha256 }
    return assets[key]
  }
  const policy = (o: Partial<PublishInput>): PublishInput => ({
    policyId: null, name: `W1 policy ${randomUUID().slice(0, 4)}`, scopeKind: 'organization', scopeId: null, mode: 'default', wallpaperAssetId: assets.org.id, style: 'fill',
    saver: null, timeoutSec: null, secure: null, slideshow: [], note: null, ...o,
  })
  const publish = async (o: Partial<PublishInput>, a = actor) => {
    const r = await publishPolicy(web(), a, policy(o))
    if (!r.ok) throw new Error(r.error)
    return r
  }
  const resolved = async (endpoint: string) => {
    const { data } = await call(adminClient(), 'branding_resolve_set', { p_org: orgId, p_endpoint: endpoint })
    return ((data ?? []) as { policy_id: string; version_id: string; scope_kind: string }[])[0] ?? null
  }
  const desiredOf = async (s: AgentSimulator) => {
    const r = await s.checkin()
    expect(r.at(-1)?.status).toBe(200)
    return (r.at(-1)!.body as { branding?: DesiredBranding | null; next_checkin_sec: number })
  }

  beforeAll(async () => {
    orgId = await createOrg()
    otherOrg = await createOrg()
    regionId = await createRegion(orgId)
    clusterId = await createCluster(orgId, regionId)
    loc1 = await createLocation(orgId, { clusterId })
    loc2 = await createLocation(orgId, { clusterId })
    loc3 = await createLocation(orgId)
    admin = await createUser(orgId, 'admin')
    await grant(orgId, admin.id, ['admin.inventory', 'it.inventory.view'], ORG_SCOPE)
    actor = { id: admin.id, orgId }
    const otherAdmin = await createUser(otherOrg, 'admin')
    await grant(otherOrg, otherAdmin.id, ['admin.inventory', 'it.inventory.view'], ORG_SCOPE)
    otherActor = { id: otherAdmin.id, orgId: otherOrg }
    for (const [k, seed] of [['org', 1], ['region', 2], ['cluster', 3], ['loc', 4], ['ep', 5], ['v2', 6], ['v3', 7], ['show', 8]] as const) await upload(k, seed)
  })
  afterAll(async () => {
    await cleanupOrg(orgId)
    await cleanupOrg(otherOrg)
  })

  describe('grants: the agent reads its own desired state and writes only its own results', () => {
    it('agent_service may execute exactly the seven agent functions; no other role may call the three branding ones; no agent path writes a policy', async () => {
      const rows = ((await call(adminClient(), 'function_privileges')).data ?? []) as { name: string; grantees: string[] }[]
      expect(rows.filter((f) => f.grantees.includes('agent_service')).map((f) => f.name).sort()).toEqual(
        ['agent_authenticate', 'agent_branding_asset', 'agent_branding_desired', 'agent_branding_report', 'agent_checkin', 'agent_enrol', 'agent_fleet_artifact', 'agent_fleet_exchange', 'agent_rotate'])
      for (const f of rows.filter((x) => x.name.startsWith('agent_branding'))) expect(f.grantees, f.name).toEqual(['agent_service'])
      for (const f of rows.filter((x) => ['branding_policy_publish', 'branding_policy_withdraw', 'branding_asset_create', 'branding_asset_archive', 'branding_settings_set', 'branding_effective_preview'].includes(x.name))) {
        expect(f.grantees.sort(), f.name).toEqual(['app_web', 'service_role'])
      }
      expect((await call(adminClient(), 'privilege_violations')).data).toEqual([])
      const agent = serviceClient('agent_service')
      for (const [fn, args] of [
        ['branding_policy_publish', { p_org: orgId, p_actor: admin.id, p_policy: null, p_name: 'x', p_scope_kind: 'organization', p_scope_id: orgId, p_mode: 'default', p_wallpaper: assets.org.id, p_style: 'fill', p_saver: null, p_timeout_sec: null, p_secure: null, p_slideshow: null }],
        ['branding_asset_create', { p_org: orgId, p_actor: admin.id, p_name: 'x', p_family: null, p_format: 'png', p_width: 1, p_height: 1, p_data_b64: 'AA==', p_sha256: '0'.repeat(64) }],
        ['branding_resolve_set', { p_org: orgId }],
        ['branding_status_endpoints', {}],
      ] as const) expect(code(await call(agent, fn, args)), fn).toMatch(/^(42501|PGRST202)$/)
      for (const r of ['branding_policies', 'branding_policy_versions', 'branding_assets', 'branding_asset_blobs', 'branding_endpoint_state', 'branding_session_state']) {
        expect((await rest(serviceKey('agent_service'), `/${r}?select=*&limit=1`)).status, r).toBeGreaterThanOrEqual(400)
        expect((await rest(serviceKey('agent_service'), `/${r}`, { method: 'POST', body: { org_id: orgId } })).status, r).toBeGreaterThanOrEqual(400)
      }
      for (const c of [serviceClient('app_web'), serviceClient('monitor_worker'), admin.client]) {
        expect(code(await call(c as never, 'agent_branding_desired', { p_endpoint: randomUUID(), p_secret_hash: '0'.repeat(64) }))).toBe('42501')
      }
    })

    it('nobody but the database and the service key reads the bytes; nobody writes any branding table directly', async () => {
      expect((await admin.client.from('branding_asset_blobs').select('asset_id').limit(1)).error?.code).toBe('42501')
      expect((await web().from('branding_asset_blobs').select('asset_id').limit(1)).error?.code).toBe('42501')
      for (const t of ['branding_policies', 'branding_policy_versions', 'branding_assets', 'branding_endpoint_state', 'branding_session_state', 'branding_settings']) {
        expect(code(await (admin.client.from(t as never) as unknown as { insert: (v: object) => PromiseLike<{ error: { code?: string } | null }> }).insert({ org_id: orgId })), t).toBe('42501')
        expect(code(await (web().from(t as never) as unknown as { insert: (v: object) => PromiseLike<{ error: { code?: string } | null }> }).insert({ org_id: orgId })), t).toBe('42501')
      }
    })
  })

  describe('precedence, archived scopes, supersession', () => {
    it('endpoint > location > cluster > region > organisation; withdrawing the more specific one hands it to the next', async () => {
      const e1 = await enrol(loc1)
      const e2 = await enrol(loc1)
      const e3 = await enrol(loc2)
      const e4 = await enrol(loc3)
      const pOrg = await publish({ scopeKind: 'organization', wallpaperAssetId: assets.org.id })
      const pReg = await publish({ scopeKind: 'region', scopeId: regionId, wallpaperAssetId: assets.region.id })
      const pClu = await publish({ scopeKind: 'cluster', scopeId: clusterId, wallpaperAssetId: assets.cluster.id })
      const pLoc = await publish({ scopeKind: 'location', scopeId: loc1, wallpaperAssetId: assets.loc.id })
      const pEp = await publish({ scopeKind: 'endpoint', scopeId: e1.disk.endpointId!, wallpaperAssetId: assets.ep.id })
      expect(await resolved(e1.disk.endpointId!)).toMatchObject({ policy_id: pEp.policyId, scope_kind: 'endpoint' })
      expect(await resolved(e2.disk.endpointId!)).toMatchObject({ policy_id: pLoc.policyId, scope_kind: 'location' })
      expect(await resolved(e3.disk.endpointId!)).toMatchObject({ policy_id: pClu.policyId, scope_kind: 'cluster' })
      expect(await resolved(e4.disk.endpointId!)).toMatchObject({ policy_id: pOrg.policyId, scope_kind: 'organization' }) // no cluster
      // The PC gets exactly its winner's picture.
      expect((await desiredOf(e2)).branding?.wallpaper?.sha256).toBe(assets.loc.sha)
      // Ties are impossible: a second active policy at exactly the same scope is refused.
      const dup = await publishPolicy(web(), actor, policy({ scopeKind: 'cluster', scopeId: clusterId }))
      expect(dup).toEqual({ ok: false, error: expect.stringMatching(/another active policy already applies at exactly this scope/i) })
      // Withdraw the location policy: e2 falls to the cluster; withdraw the cluster: to the region.
      expect(await withdrawPolicy(web(), actor, pLoc.policyId, 'no longer needed')).toEqual({ ok: true })
      expect(await resolved(e2.disk.endpointId!)).toMatchObject({ policy_id: pClu.policyId })
      expect(await withdrawPolicy(web(), actor, pClu.policyId, 'no longer needed')).toEqual({ ok: true })
      expect(await resolved(e2.disk.endpointId!)).toMatchObject({ policy_id: pReg.policyId })
      expect((await desiredOf(e2)).branding?.wallpaper?.sha256).toBe(assets.region.sha)
      // Audited: actor, scope, version, picture hash.
      const audit = (await adminClient().from('admin_audit_log').select('action, actor_id, detail').eq('org_id', orgId).in('action', ['branding_policy_published', 'branding_policy_withdrawn'])).data!
      expect(audit.filter((a) => a.action === 'branding_policy_published')).toContainEqual(expect.objectContaining({ actor_id: admin.id, detail: expect.objectContaining({ scope_kind: 'endpoint', scope_id: e1.disk.endpointId, version: 1, wallpaper_sha256: assets.ep.sha }) }))
      expect(audit.filter((a) => a.action === 'branding_policy_withdrawn')).toContainEqual(expect.objectContaining({ actor_id: admin.id, detail: expect.objectContaining({ scope_kind: 'location', scope_id: loc1, version: 1, wallpaper_sha256: assets.loc.sha, reason: 'no longer needed' }) }))
      // Clean slate for the next tests: withdraw the endpoint policy (the region and organisation ones stay).
      await withdrawPolicy(web(), actor, pEp.policyId, 'test done')
    })

    it('an archived location: its policy no longer applies, its PCs get nothing (their assets are archived with it), no policy can be made there', async () => {
      const locA = await createLocation(orgId, { clusterId })
      const e = await enrol(locA)
      const keep = await enrol(loc2)
      const p = await publish({ scopeKind: 'location', scopeId: locA, wallpaperAssetId: assets.loc.id })
      expect(await resolved(e.disk.endpointId!)).toMatchObject({ policy_id: p.policyId })
      // The audited archive of the location (it archives the location's assets, so the enrolled PC with them).
      expect((await call(web() as never, 'inventory_archive', { p_org: orgId, p_kind: 'location', p_id: locA, p_actor: admin.id })).error).toBeNull()
      expect(await resolved(e.disk.endpointId!)).toBeNull()
      expect((await e.checkin())[0].status).toBe(401)
      expect((await statusEndpoints(admin.client))!.map((r) => r.endpoint_id)).not.toContain(e.disk.endpointId)
      // The rest of the cluster is untouched: the region policy still applies there (the cluster policy was withdrawn above).
      expect(await resolved(keep.disk.endpointId!)).toMatchObject({ scope_kind: 'region' })
      const refused = await publishPolicy(web(), actor, policy({ scopeKind: 'location', scopeId: locA }))
      expect(refused).toEqual({ ok: false, error: expect.stringMatching(/not found or archived/i) })
      expect(await publishPolicy(web(), actor, policy({ policyId: p.policyId }))).toEqual({ ok: false, error: expect.stringMatching(/not found or archived/i) })
    })

    it('an offline PC that returns gets only the latest version; older pictures are no longer served to it', async () => {
      const e = await enrol(loc3)
      const p = await publish({ scopeKind: 'endpoint', scopeId: e.disk.endpointId!, wallpaperAssetId: assets.ep.id })
      const pc = new BrandingPC(e)
      await pc.cycle()
      expect(pc.desired?.policy_version).toBe(1)
      e.offline = true
      await publishPolicy(web(), actor, policy({ policyId: p.policyId, wallpaperAssetId: assets.v2.id }))
      const v3 = await publishPolicy(web(), actor, policy({ policyId: p.policyId, wallpaperAssetId: assets.v3.id, mode: 'enforced' }))
      if (!v3.ok) throw new Error(v3.error)
      expect(v3.version).toBe(3)
      // Offline cycles queue check-ins; nothing is received.
      await expect(pc.cycle()).resolves.toEqual([])
      e.offline = false
      await pc.cycle()
      expect(pc.desired).toMatchObject({ version_id: v3.versionId, policy_version: 3, mode: 'enforced' })
      expect([...pc.staged.keys()].sort()).toEqual([assets.ep.sha, assets.v3.sha].sort())
      expect((await e.fetchAsset(assets.v2.sha)).status).toBe(404) // version 2 was never desired for it after it came back
      expect((await e.fetchAsset(assets.ep.sha)).status).toBe(404) // version 1 is superseded
      expect((await e.fetchAsset(assets.v3.sha)).status).toBe(200)
      const deliveries = (await adminClient().from('branding_deliveries').select('version_id').eq('endpoint_id', e.disk.endpointId!)).data!
      expect(deliveries.map((d) => d.version_id).sort()).toEqual([pc.desired!.version_id, (await adminClient().from('branding_policy_versions').select('id').eq('policy_id', p.policyId).eq('version', 1).single()).data!.id].sort())
      // A late report about version 1 (an outbox replay) is ignored: superseded.
      const late = await call(serviceClient('agent_service'), 'agent_branding_report', {
        p_endpoint: e.disk.endpointId, p_secret_hash: (await import('@/lib/agent/protocol')).secretHash(e.disk.secret!),
        p_report: { version_id: deliveries.find((d) => d.version_id !== pc.desired!.version_id)!.version_id, observed_at: '2030-01-01T00:00:00Z', endpoint: { state: 'failed', reason: 'old' } },
      })
      expect(late.data).toEqual({ ok: true, accepted: false, reason: 'superseded' })
      // A published version never changes: no API role may write it (the trigger branding_immutable, DR055, also stops the owner).
      for (const c of [adminClient(), web()]) {
        expect(code(await c.from('branding_policy_versions').update({ mode: 'default' }).eq('id', v3.versionId))).toBe('42501')
        expect(code(await c.from('branding_assets').update({ sha256: 'f'.repeat(64) }).eq('id', assets.v3.id))).toBe('42501')
      }
    })
  })

  describe('every user, by SID: current sessions, locked sessions, future sign-ins', () => {
    it('two open sessions are verified in place; a locked one waits for its unlock; a user who signs in for the first time later gets it too', async () => {
      const e = await enrol(loc2)
      await publish({ scopeKind: 'endpoint', scopeId: e.disk.endpointId!, wallpaperAssetId: assets.ep.id, saver: 'blank', timeoutSec: 600, secure: true })
      const pc = new BrandingPC(e)
      pc.logon(sid(1), 1, 'console')
      pc.logon(sid(2), 2, 'rdp')
      pc.logon(AAD, 3, 'rdp')
      pc.lock(AAD)
      await pc.cycle() // receives, stages, starts the helper in each open session
      await pc.cycle() // reports
      const id = e.disk.endpointId!
      const rows = (await adminClient().from('branding_session_state').select('user_sid, session_id, session_kind, state').eq('endpoint_id', id)).data!
      expect(rows.sort((a, b) => a.user_sid.localeCompare(b.user_sid))).toEqual([
        { user_sid: sid(1), session_id: 1, session_kind: 'console', state: 'configuration_verified' },
        { user_sid: sid(2), session_id: 2, session_kind: 'rdp', state: 'configuration_verified' },
        { user_sid: AAD, session_id: 3, session_kind: 'rdp', state: 'waiting_for_login' },
      ].sort((a, b) => a.user_sid.localeCompare(b.user_sid)))
      expect(pc.users.get(AAD)?.reg.wallpaper_path).not.toMatch(assets.ep.sha) // never touched while locked
      expect((await adminClient().from('branding_endpoint_state').select('state').eq('endpoint_id', id).single()).data!.state).toBe('configuration_verified')
      pc.unlock(AAD)
      pc.logon(sid(7), 4, 'console') // a brand-new account: nobody knew its name or password
      await pc.cycle()
      const after = (await adminClient().from('branding_session_state').select('user_sid, state').eq('endpoint_id', id)).data!
      expect(after.every((r) => r.state === 'configuration_verified')).toBe(true)
      expect(after.map((r) => r.user_sid)).toContain(sid(7))
      // Only SIDs are stored: no account name anywhere in the rows.
      expect(JSON.stringify((await adminClient().from('branding_session_state').select('*').eq('endpoint_id', id)).data)).not.toMatch(/cashier|user_name|username|priya|Users\\\\|family|holiday/i)
      // Review I-4: a read-back path is stored only as the staged file name or 'other' (the simulated PCs start on C:\Users\priya.sharma\...).
      for (const r of (await adminClient().from('branding_session_state').select('readback').eq('endpoint_id', id)).data!) expect(['other', `${assets.ep.sha}.png`]).toContain((r.readback as { wallpaper_path: string }).wallpaper_path)
      // The helper ran only in sessions that could take it (the locked one was started again at its unlock).
      expect(pc.helperRuns.get(AAD)).toBe(2)
    })

    it('a read-back that does not match is never "verified", whatever the PC claims', async () => {
      const e = await enrol(loc2)
      await publish({ scopeKind: 'endpoint', scopeId: e.disk.endpointId!, wallpaperAssetId: assets.ep.id })
      const pc = new BrandingPC(e)
      pc.brokenWrites.add(sid(1)) // Windows did not take the write
      pc.logon(sid(1), 1)
      await pc.cycle()
      await pc.cycle()
      const row = (await adminClient().from('branding_session_state').select('state, reason').eq('endpoint_id', e.disk.endpointId!).eq('user_sid', sid(1)).single()).data!
      expect(row.state).toBe('applied_awaiting_verification')
      // A PC that CLAIMS verified with a read-back of another picture is stored as awaiting verification, with the reason.
      const lie = { version_id: pc.desired!.version_id, observed_at: new Date(Date.now() + 1000).toISOString().replace(/\.\d{3}Z$/, 'Z'), endpoint: { state: 'staged' as const },
        sessions: [{ sid: sid(2), session_id: 2, state: 'configuration_verified' as const, readback: { wallpaper_path: `C:\\x\\${assets.v2.sha}.png`, style: 'fill' as const } }] }
      expect((await e.checkin({ brandingReport: lie }))[0].status).toBe(200)
      const claimed = (await adminClient().from('branding_session_state').select('state, reason').eq('endpoint_id', e.disk.endpointId!).eq('user_sid', sid(2)).single()).data!
      expect(claimed).toEqual({ state: 'applied_awaiting_verification', reason: "The wallpaper read back in the session is not the policy's image." })
      expect((await adminClient().from('branding_endpoint_state').select('state, verified_at').eq('endpoint_id', e.disk.endpointId!).single()).data).toEqual({ state: 'applied_awaiting_verification', verified_at: null })
    })

    it('a Group Policy / MDM value that owns the wallpaper: policy_conflict, nothing written, never fought', async () => {
      const e = await enrol(loc2)
      await publish({ scopeKind: 'endpoint', scopeId: e.disk.endpointId!, wallpaperAssetId: assets.ep.id, mode: 'enforced' })
      const pc = new BrandingPC(e)
      pc.policyValues = [POLICY_VALUES.wallpaper[0]]
      pc.logon(sid(1), 1)
      const before = { ...pc.users.get(sid(1))!.reg }
      await pc.cycle()
      for (let i = 0; i < 3; i++) pc.runHelper(sid(1))
      await pc.cycle()
      expect(pc.users.get(sid(1))!.reg).toEqual(before)
      const row = (await adminClient().from('branding_session_state').select('state, reason, attempts').eq('endpoint_id', e.disk.endpointId!).single()).data!
      expect(row).toMatchObject({ state: 'policy_conflict', attempts: 0 })
      expect(row.reason).toContain('Policies\\System\\Wallpaper')
      expect((await adminClient().from('branding_endpoint_state').select('state').eq('endpoint_id', e.disk.endpointId!).single()).data!.state).toBe('policy_conflict')
    })

    it('default mode applies once and only reports a later change; enforced re-applies with back-off and stops after 5 tries', async () => {
      let clock = Date.now()
      const now = () => clock
      // default
      const d = await enrol(loc2)
      await publish({ scopeKind: 'endpoint', scopeId: d.disk.endpointId!, wallpaperAssetId: assets.ep.id, mode: 'default' })
      const pd = new BrandingPC(d, { now })
      pd.logon(sid(1), 1)
      await pd.cycle()
      pd.userChangesWallpaper(sid(1))
      pd.runHelper(sid(1))
      await pd.cycle()
      expect(pd.users.get(sid(1))!.reg.wallpaper_path).toBe('C:\\Users\\priya.sharma\\Pictures\\holiday.jpg') // not fought
      // Review I-1: drift is reported with the CURRENT read-back and is NOT "verified" (the counts never call it verified).
      expect((await adminClient().from('branding_session_state').select('state, drift, readback').eq('endpoint_id', d.disk.endpointId!).single()).data)
        .toMatchObject({ state: 'applied_awaiting_verification', drift: true, readback: { wallpaper_path: 'other' } })
      expect((await adminClient().from('branding_endpoint_state').select('state').eq('endpoint_id', d.disk.endpointId!).single()).data!.state).toBe('applied_awaiting_verification')
      // enforced, against something that keeps resetting it
      const f = await enrol(loc2)
      await publish({ scopeKind: 'endpoint', scopeId: f.disk.endpointId!, wallpaperAssetId: assets.ep.id, mode: 'enforced' })
      const pf = new BrandingPC(f, { now })
      pf.fightBack.add(sid(1))
      pf.logon(sid(1), 1)
      await pf.cycle()
      expect(pf.users.get(sid(1))!.result?.attempts).toBe(1)
      pf.runHelper(sid(1)) // too early: back-off
      expect(pf.users.get(sid(1))!.result).toMatchObject({ state: 'applied_awaiting_verification', attempts: 1 })
      for (let i = 0; i < 10; i++) {
        clock += 3600_000 * 4
        pf.runHelper(sid(1))
      }
      expect(pf.users.get(sid(1))!.result).toMatchObject({ state: 'policy_conflict', attempts: 5 })
      await pf.cycle()
      expect((await adminClient().from('branding_session_state').select('state, attempts, reason').eq('endpoint_id', f.disk.endpointId!).single()).data)
        .toEqual({ state: 'policy_conflict', attempts: 5, reason: 'Something else keeps changing this setting: stopped after 5 tries.' })
    })
  })

  describe('isolation: a PC sees only its own policy and images, and reports only for itself', () => {
    it('another PC\'s image (same organisation or another one) is 404; another endpoint id with its own secret is 401', async () => {
      const mine = await enrol(loc1)
      const theirs = await enrol(loc2)
      await publish({ scopeKind: 'endpoint', scopeId: theirs.disk.endpointId!, wallpaperAssetId: assets.v2.id })
      const otherLoc = await createLocation(otherOrg)
      const foreignAsset = await uploadAsset(web(), otherActor, { name: 'other', family: null, fileName: 'o.png', bytes: png(640, 480, { seed: 99 }) })
      if (!foreignAsset.ok) throw new Error(foreignAsset.error)
      const foreign = await enrol(otherLoc, otherActor)
      await publishPolicy(web(), otherActor, policy({ scopeKind: 'organization', wallpaperAssetId: foreignAsset.id }))
      const foreignSha = (await adminClient().from('branding_assets').select('sha256').eq('id', foreignAsset.id).single()).data!.sha256
      expect((await foreign.fetchAsset(foreignSha)).status).toBe(200)
      expect((await mine.fetchAsset(foreignSha)).status).toBe(404)
      expect((await mine.fetchAsset(assets.v2.sha)).status).toBe(404) // theirs
      expect((await mine.fetchAsset('0'.repeat(64))).status).toBe(404)
      // Its desired state never names another PC's policy.
      expect((await desiredOf(mine)).branding?.wallpaper?.sha256).not.toBe(assets.v2.sha)
      // Reporting "for" another endpoint: the credential is bound to the endpoint id, so this is a refused credential.
      const spoof = new AgentSimulator({ transport, disk: { ...mine.crash(), endpointId: theirs.disk.endpointId!, outbox: [] } })
      expect((await spoof.checkin())[0].status).toBe(401)
      // A revoked PC gets nothing at all.
      await revokeEndpoint(web(), actor, mine.disk.endpointId!, 'test revocation')
      expect((await mine.fetchAsset(assets.region.sha)).status).toBe(401)
    })
  })

  describe('people: viewing is scope-checked as the person; managing needs an administrator with admin.inventory', () => {
    it('a camera-only person sees no branding at all; a viewer of one location sees only its computers; an administrator sees all', async () => {
      const camera = await createUser(orgId, 'user')
      await grant(orgId, camera.id, ['cctv.live', 'cctv.playback'], ORG_SCOPE)
      const viewer = await createUser(orgId, 'user')
      await grant(orgId, viewer.id, ['it.monitoring.view'], atLocation(loc1))
      expect(await listPolicies(camera.client)).toEqual([])
      expect(await listAssets(camera.client)).toEqual([])
      expect(await statusEndpoints(camera.client)).toEqual([])
      expect(await statusSessions(camera.client)).toEqual([])
      const all = (await statusEndpoints(admin.client))!
      const mineOnly = (await statusEndpoints(viewer.client))!
      expect(all.length).toBeGreaterThan(mineOnly.length)
      expect(mineOnly.length).toBeGreaterThan(0)
      const loc1Ids = new Set((await adminClient().from('assets').select('id').eq('location_id', loc1)).data!.map((a) => a.id))
      for (const r of mineOnly) expect(loc1Ids.has(r.endpoint_id)).toBe(true)
      for (const r of (await statusSessions(viewer.client))!) expect(loc1Ids.has(r.endpoint_id)).toBe(true)
      expect((await viewer.client.from('branding_session_state').select('endpoint_id')).data!.every((r) => loc1Ids.has(r.endpoint_id))).toBe(true)
      expect((await listPolicies(viewer.client)).length).toBeGreaterThan(0) // metadata: the IT view
      expect(await policyDetail(camera.client, (await listPolicies(admin.client))[0].id)).toBeNull()
    })

    it('publishing, withdrawing, uploading, archiving, the target and the preview are refused for a non-administrator, an administrator without admin.inventory, and another organisation', async () => {
      const viewer = await createUser(orgId, 'user')
      await grant(orgId, viewer.id, ['it.inventory.view', 'it.monitoring.view'], ORG_SCOPE)
      const plainAdmin = await createUser(orgId, 'admin')
      await grant(orgId, plainAdmin.id, ['it.inventory.view'], ORG_SCOPE)
      const someP = (await listPolicies(admin.client)).find((p) => p.status === 'active')!
      for (const who of [{ id: viewer.id, orgId }, { id: plainAdmin.id, orgId }, otherActor]) {
        const a = who.orgId === orgId ? who : { id: who.id, orgId }
        expect(await publishPolicy(web(), a, policy({ scopeKind: 'location', scopeId: loc2 }))).toEqual({ ok: false, error: 'You are not allowed to do this.' })
        expect(await withdrawPolicy(web(), a, someP.id, 'not mine')).toEqual({ ok: false, error: 'You are not allowed to do this.' })
        expect(await uploadAsset(web(), a, { name: 'x', family: null, fileName: 'x.png', bytes: png(640, 480, { seed: 50 }) })).toEqual({ ok: false, error: 'You are not allowed to do this.' })
        expect(await archiveAsset(web(), a, assets.show.id)).toEqual({ ok: false, error: 'You are not allowed to do this.' })
        expect(await setDeliveryTarget(web(), a, 120)).toEqual({ ok: false, error: 'You are not allowed to do this.' })
        expect(await effectivePreview(web(), a, 'organization', null)).toEqual({ ok: false, error: 'You are not allowed to do this.' })
      }
      // Signed-in people cannot call the administration functions themselves at all.
      expect(code(await call(admin.client as never, 'branding_policy_withdraw', { p_org: orgId, p_actor: admin.id, p_policy: someP.id, p_reason: 'direct' }))).toBe('42501')
      // The web app must name an acting person.
      expect(code(await call(web() as never, 'branding_settings_set', { p_org: orgId, p_actor: null, p_target_sec: 60 }))).toBe('42501')
      // Another organisation's administrator cannot reach this organisation's scope even with its own organisation id.
      expect(await publishPolicy(web(), otherActor, policy({ scopeKind: 'location', scopeId: loc1 }))).toEqual({ ok: false, error: expect.stringMatching(/not found or archived/i) })
    })

    it('uploads: the bytes are checked by the database too; the same picture twice is stored once; an image in use cannot be archived', async () => {
      const bad = await call(web() as never, 'branding_asset_create', { p_org: orgId, p_actor: admin.id, p_name: 'x', p_family: null, p_format: 'png', p_width: 640, p_height: 480, p_data_b64: Buffer.from('abc').toString('base64'), p_sha256: '0'.repeat(64) })
      expect(code(bad)).toBe('22023')
      const again = await uploadAsset(web(), actor, { name: 'again', family: null, fileName: 'again.png', bytes: png(640, 480, { seed: 1 }) })
      expect(again).toMatchObject({ ok: true, duplicate: true, id: assets.org.id })
      const polyglot = await uploadAsset(web(), actor, { name: 'p', family: null, fileName: 'p.png', bytes: Buffer.concat([png(640, 480, { seed: 70 }), Buffer.from('PK\x03\x04zip', 'latin1')]) })
      expect(polyglot).toEqual({ ok: false, error: expect.stringMatching(/extra data after the end/) })
      const v2 = await uploadAsset(web(), actor, { name: 'W1 org', family: assets.org.id, fileName: 'org2.png', bytes: png(640, 480, { seed: 71 }) })
      expect(v2).toMatchObject({ ok: true, version: 2, duplicate: false })
      expect(await archiveAsset(web(), actor, assets.region.id)).toEqual({ ok: false, error: expect.stringMatching(/An active policy uses this image/) })
      expect(await archiveAsset(web(), actor, assets.show.id)).toEqual({ ok: true })
      expect(await publishPolicy(web(), actor, policy({ scopeKind: 'location', scopeId: loc2, wallpaperAssetId: assets.show.id }))).toEqual({ ok: false, error: expect.stringMatching(/not found or archived/) })
      const audit = (await adminClient().from('admin_audit_log').select('action').eq('org_id', orgId).in('action', ['branding_asset_uploaded', 'branding_asset_archived'])).data!
      expect(new Set(audit.map((a) => a.action))).toEqual(new Set(['branding_asset_uploaded', 'branding_asset_archived']))
    })

    it('the effective preview: which computers a scope reaches and which policy wins on each', async () => {
      const r = await effectivePreview(web(), actor, 'cluster', clusterId)
      if (!r.ok) throw new Error(r.error)
      expect(r.rows.length).toBeGreaterThan(3)
      // Endpoint policies win over a cluster policy; the region policy does not.
      for (const row of r.rows) expect(row.wins).toBe(row.current_scope_kind !== 'endpoint' && row.current_scope_kind !== 'location')
    })
  })

  describe('delivery target and measurement', () => {
    it('while a rollout is open the PC checks in at the target; the first check-in, staging and verification are measured', async () => {
      expect(await setDeliveryTarget(web(), actor, 90)).toEqual({ ok: true })
      const e = await enrol(loc3)
      // A new PC receives the organisation's version: its rollout is open (not settled) until it reports, then its own interval again.
      expect((await desiredOf(e)).next_checkin_sec).toBe(90)
      const idle = new BrandingPC(e)
      await idle.cycle() // staged; nobody signed in
      expect((await idle.cycle()).at(-1)!.body).toMatchObject({ next_checkin_sec: 300 }) // reported waiting_for_login: settled
      const p = await publish({ scopeKind: 'endpoint', scopeId: e.disk.endpointId!, wallpaperAssetId: assets.ep.id })
      const pc = new BrandingPC(e)
      pc.logon(sid(3), 1)
      const first = await pc.cycle()
      expect((first.at(-1)!.body as { next_checkin_sec: number }).next_checkin_sec).toBe(90)
      const second = await pc.cycle() // reports verified
      expect((second.at(-1)!.body as { next_checkin_sec: number }).next_checkin_sec).toBe(300) // rollout closed for this PC
      const rows = await deliveriesOf(admin.client, [p.versionId])
      expect(rows).toHaveLength(1)
      expect(rows[0].online_at_publish).toBe(true)
      expect(rows[0].staged_at).not.toBeNull()
      expect(rows[0].verified_at).not.toBeNull()
      const stats = deliveryStats(rows)
      expect(stats.count).toBe(1)
      expect(stats.received.p95!).toBeLessThan(60)
      expect(await setDeliveryTarget(web(), actor, 30)).toEqual({ ok: false, error: 'The target is 60 to 3600 seconds.' })
    })
  })

  describe('review fix round 1', () => {
    it('C-1: a poison entry written by a user on the PC is dropped, the check-in that carried it is accepted, and the next check-in succeeds', async () => {
      const e = await enrol(loc2)
      await publish({ scopeKind: 'endpoint', scopeId: e.disk.endpointId!, wallpaperAssetId: assets.ep.id })
      const pc = new BrandingPC(e)
      pc.logon(sid(1), 1)
      await pc.cycle()
      const good = pc.report()!
      // What a cashier could put into results\: a session id that is not a number, an extra read-back field, a 600-character path.
      const poison = { ...good, sessions: [...good.sessions!, { sid: sid(2), session_id: 'x', state: 'staged', observed_at: good.observed_at },
        { sid: sid(3), state: 'configuration_verified', observed_at: good.observed_at, readback: { wallpaper_path: `C:\\Users\\cashier\\${'x'.repeat(600)}.jpg`, extra: 1 } }] }
      const first = await e.checkin({ brandingReport: poison })
      expect(first.map((r) => r.status)).toEqual([200])
      const rows = (await adminClient().from('branding_session_state').select('user_sid').eq('endpoint_id', e.disk.endpointId!)).data!
      expect(rows.map((r) => r.user_sid)).toEqual([sid(1)])
      // An envelope that is not valid at all: still accepted (the report is ignored), and the PC goes on checking in.
      expect((await e.checkin({ brandingReport: { version_id: 'nonsense' } })).map((r) => r.status)).toEqual([200])
      expect((await pc.cycle()).map((r) => r.status)).toEqual([200])
      expect(e.disk.outbox).toEqual([])
    })

    it('I-2: enforced mode re-applies a user\'s change again and again when each one verifies; only 5 applies within 24 hours stop it', async () => {
      let clock = Date.now()
      const e = await enrol(loc2)
      await publish({ scopeKind: 'endpoint', scopeId: e.disk.endpointId!, wallpaperAssetId: assets.ep.id, mode: 'enforced' })
      const pc = new BrandingPC(e, { now: () => clock })
      pc.logon(sid(1), 1)
      await pc.cycle()
      for (let i = 0; i < 8; i++) {
        clock += 25 * 3600_000 // a change every 25 hours
        pc.userChangesWallpaper(sid(1))
        pc.runHelper(sid(1))
        expect(pc.users.get(sid(1))!.result, `change ${i + 1}`).toMatchObject({ state: 'configuration_verified', attempts: 0 })
      }
      for (let i = 0; i < 5; i++) {
        clock += 3600_000 // now every hour
        pc.userChangesWallpaper(sid(1))
        pc.runHelper(sid(1))
      }
      expect(pc.users.get(sid(1))!.result).toMatchObject({ state: 'policy_conflict' })
    })

    it('I-3: a withdrawal elsewhere never shifts the measurement; the withdrawal of a more specific policy over THIS computer does', async () => {
      const orgPolicy = (await adminClient().from('branding_policies').select('current_version_id').eq('org_id', orgId).eq('scope_kind', 'organization').eq('status', 'active').single()).data!
      const orgVersion = (await adminClient().from('branding_policy_versions').select('id, published_at').eq('id', orgPolicy.current_version_id!).single()).data!
      const unrelated = await enrol(loc1)
      const pu = await publish({ scopeKind: 'endpoint', scopeId: unrelated.disk.endpointId!, wallpaperAssetId: assets.ep.id })
      await withdrawPolicy(web(), actor, pu.policyId, 'unrelated')
      const e = await enrol(loc3)
      await desiredOf(e)
      const d1 = (await adminClient().from('branding_deliveries').select('effective_at').eq('endpoint_id', e.disk.endpointId!).eq('version_id', orgVersion.id).single()).data!
      expect(Date.parse(d1.effective_at)).toBe(Date.parse(orgVersion.published_at))
      const g = await enrol(loc3)
      const pg = await publish({ scopeKind: 'endpoint', scopeId: g.disk.endpointId!, wallpaperAssetId: assets.ep.id })
      await withdrawPolicy(web(), actor, pg.policyId, 'related')
      const withdrawnAt = (await adminClient().from('branding_policies').select('withdrawn_at').eq('id', pg.policyId).single()).data!.withdrawn_at!
      await desiredOf(g)
      const d2 = (await adminClient().from('branding_deliveries').select('effective_at').eq('endpoint_id', g.disk.endpointId!).eq('version_id', orgVersion.id).single()).data!
      expect(Date.parse(d2.effective_at)).toBe(Date.parse(withdrawnAt))
    })

    it('I-5: an E-1 agent (no branding feature) gets no desired state, no state row and no hint; a signed-out account ages out to waiting_for_login', async () => {
      const t = await createEnrolmentToken(web(), actor, { locationId: loc3, validHours: 1, label: 'e1' })
      if (!t.ok) throw new Error(t.error)
      const old = new AgentSimulator({ transport, computerName: 'W1-E1-AGENT', agentVersion: '0.2.0', features: [] })
      expect((await old.enrol(t.token)).status).toBe(200)
      const r = await old.checkin()
      expect(r[0].status).toBe(200)
      expect('branding' in (r[0].body as object)).toBe(false)
      expect((r[0].body as { next_checkin_sec: number }).next_checkin_sec).toBe(300)
      expect((await adminClient().from('branding_endpoint_state').select('state').eq('endpoint_id', old.disk.endpointId!)).data).toEqual([])
      // Ageing out (the same rule as the PowerShell agent): a shift user who left in back-off no longer holds the PC "awaiting".
      let clock = Date.now()
      const e = await enrol(loc2)
      await publish({ scopeKind: 'endpoint', scopeId: e.disk.endpointId!, wallpaperAssetId: assets.ep.id, mode: 'enforced' })
      const pc = new BrandingPC(e, { now: () => clock })
      pc.brokenWrites.add(sid(4))
      pc.logon(sid(4), 1)
      await pc.cycle()
      pc.signOut(sid(4))
      await pc.cycle()
      expect((await adminClient().from('branding_endpoint_state').select('state').eq('endpoint_id', e.disk.endpointId!).single()).data!.state).toBe('applied_awaiting_verification')
      clock += 13 * 3600_000
      await pc.cycle()
      expect((await adminClient().from('branding_session_state').select('state').eq('endpoint_id', e.disk.endpointId!).single()).data!.state).toBe('waiting_for_login')
      expect((await adminClient().from('branding_endpoint_state').select('state').eq('endpoint_id', e.disk.endpointId!).single()).data!.state).toBe('waiting_for_login')
    })

    it('M-3, M-12: an archived picture uploaded again is named as archived; a withdrawal audit carries the slideshow hashes', async () => {
      const again = await uploadAsset(web(), actor, { name: 'again', family: null, fileName: 'show.png', bytes: png(640, 480, { seed: 8 }) })
      expect(again).toEqual({ ok: false, error: expect.stringMatching(/already in the library as "W1 show", but archived/) })
      const e = await enrol(loc2)
      const p = await publish({ scopeKind: 'endpoint', scopeId: e.disk.endpointId!, wallpaperAssetId: null, style: null, saver: 'photos', timeoutSec: 600, secure: true, slideshow: [assets.v2.id, assets.v3.id] })
      await withdrawPolicy(web(), actor, p.policyId, 'audit check')
      const row = (await adminClient().from('admin_audit_log').select('detail').eq('org_id', orgId).eq('action', 'branding_policy_withdrawn').eq('entity_id', p.policyId).single()).data!
      expect((row.detail as { slideshow_sha256: string[] }).slideshow_sha256.sort()).toEqual([assets.v2.sha, assets.v3.sha].sort())
    })
  })

  describe('review fix round 2', () => {
    it('M-R3: an E-1 agent in scope is named "too old for branding" on the board, not just "waiting"', async () => {
      const t = await createEnrolmentToken(web(), actor, { locationId: loc3, validHours: 1, label: 'e1' })
      if (!t.ok) throw new Error(t.error)
      const old = new AgentSimulator({ transport, computerName: 'W1-E1-OLD', agentVersion: '0.2.0', features: [] })
      expect((await old.enrol(t.token)).status).toBe(200)
      await old.checkin()
      const row = (await statusEndpoints(admin.client, { endpoint: old.disk.endpointId! }))![0]
      expect(row.state).toBe('waiting_for_device')
      expect(row.reason).toMatch(/version 0\.2\.0\) is too old for wallpaper and screensaver/)
    })

    it('M-R4: a busy image server leaves the PC downloading (rollout still open), and it stages at the next check-in; a drifted account does not keep the rollout open', async () => {
      const e = await enrol(loc2)
      await publish({ scopeKind: 'endpoint', scopeId: e.disk.endpointId!, wallpaperAssetId: assets.ep.id, mode: 'default' })
      const busy: Transport = async (path, init) => {
        const req = new Request(`http://drishti.test${path}`, init)
        return path === '/api/agent/asset' ? handleAsset(req, { ...deps(), assetConcurrency: 0 }) : transport(path, init)
      }
      const viaBusy = new AgentSimulator({ transport: busy, disk: e.crash() })
      const pc = new BrandingPC(viaBusy)
      pc.logon(sid(1), 1)
      await pc.cycle()
      expect(pc.endpoint).toMatchObject({ state: 'downloading' })
      const second = await pc.cycle() // reports downloading: still unsettled, so the hint stays
      expect((second.at(-1)!.body as { next_checkin_sec: number }).next_checkin_sec).toBeLessThan(300)
      // The server is free again: the same PC (same disk) stages and verifies.
      const free = new BrandingPC(new AgentSimulator({ transport, disk: viaBusy.crash() }))
      free.users = pc.users
      await free.cycle()
      expect(free.endpoint.state).toBe('staged')
      await free.cycle()
      expect((await adminClient().from('branding_endpoint_state').select('state').eq('endpoint_id', e.disk.endpointId!).single()).data!.state).toBe('configuration_verified')
      // Default mode, the user changes it: drift only; the answer goes back to the regular interval.
      free.userChangesWallpaper(sid(1))
      free.runHelper(sid(1))
      const after = await free.cycle()
      expect((await adminClient().from('branding_session_state').select('state, drift').eq('endpoint_id', e.disk.endpointId!).single()).data).toEqual({ state: 'applied_awaiting_verification', drift: true })
      expect((after.at(-1)!.body as { next_checkin_sec: number }).next_checkin_sec).toBe(300)
    })
  })

  describe('E-1 re-review N-4', () => {
    it('a revoked credential presented again is audited at most once a day, with how often it came', async () => {
      const e = await enrol(loc3)
      await revokeEndpoint(web(), actor, e.disk.endpointId!, 'left installed')
      for (let i = 0; i < 4; i++) expect((await e.checkin())[0].status).toBe(401)
      const rows = (await adminClient().from('admin_audit_log').select('detail').eq('org_id', orgId).eq('action', 'endpoint_revoked_credential_presented').eq('entity_id', e.disk.endpointId!)).data!
      expect(rows).toHaveLength(1)
      expect(rows[0].detail).toMatchObject({ presented_since_last_row: 1, endpoint_state: 'revoked' })
      const cred = (await adminClient().from('endpoint_credentials').select('revoked_presented_count').eq('endpoint_id', e.disk.endpointId!).single()).data!
      expect(cred.revoked_presented_count).toBe(3)
    })
  })
})
