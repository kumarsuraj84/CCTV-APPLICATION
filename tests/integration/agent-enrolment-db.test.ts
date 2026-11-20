import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createEnrolmentToken, requestRotation, revokeEndpoint, revokeEnrolmentToken } from '@/lib/agent/admin'
import { bearerOf, documentHash, newEnrolmentToken, secretHash, tokenHash } from '@/lib/agent/protocol'
import { asAgentDb, handleCheckin, handleEnrol, type AgentDeps } from '@/lib/agent/service'
import { AgentSimulator, sampleDocument, type Transport } from '@/lib/agent/simulator'
import { saveAsset } from '@/lib/inventory/assets'
import { endpointDetail, listEndpoints } from '@/lib/queries/endpoints'
import {
  adminClient, atLocation, cleanupOrg, createLocation, createOrg, createSite, createUser, grant, ORG_SCOPE, type TestUser,
} from '../setup/fixtures'
import { rest, serviceClient, serviceKey } from '../setup/service-keys'

// E-1 (migration 20261021000053; docs/drishti/agent-enrolment.md): enrolment, device identity and authenticated check-in, through the
// REAL route code (lib/agent/service.ts) against the local database with the agent's own key (role agent_service), driven by the
// protocol simulator. Synthetic data in a test organisation only.

type Rpc = Parameters<ReturnType<typeof adminClient>['rpc']>[0]
const call = (c: ReturnType<typeof adminClient>, fn: string, args: object = {}) =>
  c.rpc(fn as Rpc, args as never) as unknown as PromiseLike<{ data: unknown; error: { code?: string; message: string } | null }>
const code = (r: { error: { code?: string } | null }) => r.error?.code ?? null

const logs: Record<string, unknown>[] = []
const allow = { hit: async () => ({ allowed: true as const }) }
const deps = (): AgentDeps => ({ db: () => asAgentDb(serviceClient('agent_service')), limiter: allow, log: (e) => logs.push(e), env: { TRUSTED_PROXY_HOPS: '1' } })
const transport: Transport = async (path, init) => {
  const req = new Request(`http://drishti.test${path}`, { ...init, headers: { ...init.headers, 'x-forwarded-for': '198.51.100.7' } })
  return path === '/api/agent/enrol' ? handleEnrol(req, deps()) : handleCheckin(req, deps())
}
const sim = (o: { name?: string } = {}) => new AgentSimulator({ transport, computerName: o.name ?? `SIM-${randomUUID().slice(0, 6)}` })
const REFUSED = { error: 'Enrolment refused.' }
const UNAUTHORISED = { error: 'Not authorised.' }

describe('E-1: endpoint enrolment and check-in (database)', () => {
  let orgId: string
  let otherOrg: string
  let locationId: string
  let otherLocation: string
  let locationCode: string
  let admin: TestUser
  let actor: { id: string; orgId: string }
  const web = () => serviceClient('app_web')
  const secrets: string[] = []

  const token = async (o: { location?: string | null; hours?: number } = {}) => {
    const r = await createEnrolmentToken(web(), actor, { locationId: o.location === undefined ? locationId : o.location, validHours: o.hours ?? 72, label: 'test' })
    if (!r.ok) throw new Error(r.error)
    secrets.push(r.token)
    return r
  }
  const enrolled = async (name?: string) => {
    const s = sim({ name })
    const t = await token()
    const r = await s.enrol(t.token)
    expect(r.status).toBe(200)
    secrets.push(s.disk.secret!)
    return s
  }

  beforeAll(async () => {
    orgId = await createOrg()
    otherOrg = await createOrg()
    locationCode = `E1${randomUUID().slice(0, 4).toUpperCase()}`
    locationId = await createLocation(orgId, { code: locationCode })
    otherLocation = await createLocation(orgId)
    admin = await createUser(orgId, 'admin')
    await grant(orgId, admin.id, ['admin.inventory', 'it.inventory.view'], ORG_SCOPE)
    actor = { id: admin.id, orgId }
  })
  afterAll(async () => {
    await cleanupOrg(orgId)
    await cleanupOrg(otherOrg)
  })

  describe('the role agent_service', () => {
    // W-1: plus the three branding functions (desired state, its own images, its own results): tests/integration/branding-db.test.ts.
    it('may execute exactly the agent functions (four of E-1, three of W-1), and they are executable by nobody else', async () => {
      const { data, error } = await call(adminClient(), 'function_privileges')
      expect(error).toBeNull()
      const rows = (data ?? []) as { name: string; grantees: string[] }[]
      expect(rows.filter((f) => f.grantees.includes('agent_service')).map((f) => f.name).sort()).toEqual(['agent_authenticate', 'agent_branding_asset', 'agent_branding_desired', 'agent_branding_report', 'agent_checkin', 'agent_enrol', 'agent_fleet_artifact', 'agent_fleet_exchange', 'agent_rotate'])
      for (const f of rows.filter((x) => x.name.startsWith('agent_'))) {
        expect(f.grantees.filter((g) => g !== 'agent_service'), f.name).toEqual([])
      }
      expect((await call(adminClient(), 'privilege_violations')).data).toEqual([])
    })

    it('reads and writes no table or view at all (there is no approval, command or job table, and it could reach none)', async () => {
      const key = serviceKey('agent_service')
      const description = await rest(process.env.SUPABASE_SERVICE_ROLE_KEY!, '/')
      const relations = Object.keys((description.body as { definitions?: Record<string, unknown> }).definitions ?? {})
      expect(relations.length).toBeGreaterThan(40)
      // F-1 added the approval, command and job tables; agent_service reaches none of them (the loop below reads every relation, these
      // included, and the fleet write attempts follow).
      expect(relations.filter((r) => /approval|command|job/i.test(r)).sort()).toEqual(['fleet_approvals', 'fleet_commands', 'fleet_jobs'])
      for (const r of ['fleet_rollouts', 'fleet_jobs', 'fleet_approvals', 'fleet_commands', 'fleet_artifacts', 'fleet_agent_reports']) {
        const write = await rest(key, `/${r}`, { method: 'POST', body: { org_id: orgId } })
        expect(write.status, `write ${r}`).toBeGreaterThanOrEqual(400)
      }
      for (const r of relations) {
        const read = await rest(key, `/${r}?select=*&limit=1`)
        expect(read.status, `read ${r}`).toBeGreaterThanOrEqual(400)
      }
      for (const r of ['endpoints', 'endpoint_credentials', 'endpoint_enrolment_tokens', 'endpoint_checkins', 'endpoint_telemetry', 'admin_audit_log', 'assets']) {
        const write = await rest(key, `/${r}`, { method: 'POST', body: { org_id: orgId } })
        expect(write.status, `write ${r}`).toBeGreaterThanOrEqual(400)
      }
      // Its API description lists nothing it could use but its own functions.
      const own = await rest(key, '/')
      const paths = Object.keys((own.body as { paths?: Record<string, unknown> }).paths ?? {}).filter((p) => p !== '/')
      expect(paths.sort()).toEqual(['/rpc/agent_authenticate', '/rpc/agent_branding_asset', '/rpc/agent_branding_desired', '/rpc/agent_branding_report', '/rpc/agent_checkin', '/rpc/agent_enrol', '/rpc/agent_fleet_artifact', '/rpc/agent_fleet_exchange', '/rpc/agent_rotate'])
    })

    it('calls no other function: limiter, administration, credentials, video, diagnostics are all refused', async () => {
      const agent = serviceClient('agent_service')
      for (const [fn, args] of [
        ['rate_limit_hit', { p_key: 'x', p_limit: 1, p_window_sec: 60 }],
        ['endpoint_token_create', { p_org: orgId, p_actor: admin.id, p_token_hash: '0'.repeat(64) }],
        ['endpoint_revoke', { p_org: orgId, p_actor: admin.id, p_endpoint: randomUUID(), p_reason: 'nope' }],
        ['endpoint_tokens_list', { p_org: orgId, p_actor: admin.id }],
        ['agent_auth', { p_endpoint: randomUUID(), p_secret_hash: '0'.repeat(64) }],
        ['recorder_credential_read', { p_recorder: randomUUID(), p_purpose: 'monitoring' }],
        ['media_session_open', { p_sid: randomUUID(), p_user: randomUUID(), p_camera: randomUUID(), p_kind: 'live', p_stream: 'x' }],
        ['privilege_violations', {}],
        ['endpoint_age_test', { p_org: orgId, p_token: null, p_endpoint: null, p_seconds: 1 }],
      ] as const) {
        expect(code(await call(agent, fn, args)), fn).toMatch(/^(42501|PGRST202)$/)
      }
    })

    it('no other role may call the agent functions (signed-in people, the web app, the worker, the gateway)', async () => {
      const person = await createUser(orgId, 'user')
      for (const c of [person.client, serviceClient('app_web'), serviceClient('monitor_worker'), serviceClient('video_gateway'), serviceClient('media_service')]) {
        expect(code(await call(c as never, 'agent_authenticate', { p_endpoint: randomUUID(), p_secret_hash: '0'.repeat(64) }))).toBe('42501')
        expect(code(await call(c as never, 'agent_enrol', { p_token_hash: '0'.repeat(64), p_secret_hash: '0'.repeat(64), p_computer_name: 'x', p_agent_version: '1' }))).toBe('42501')
      }
    })
  })

  describe('enrolment', () => {
    it('happy path: one token enrols one PC at the token\'s location as a windows_pc asset; only hashes are stored; audited', async () => {
      const t = await token()
      const s = sim({ name: 'E1-HAPPY' })
      const r = await s.enrol(t.token, { locationCode })
      expect(r.status).toBe(200)
      const body = r.body as { endpoint_id: string; secret: string; credential_generation: number; next_checkin_sec: number; environment: string }
      secrets.push(body.secret)
      expect(body.credential_generation).toBe(1)
      expect(body.secret).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(body.environment).toBe('development')
      const db = adminClient()
      const asset = (await db.from('assets').select('type, location_id, name, management_mode, org_id').eq('id', body.endpoint_id).single()).data!
      expect(asset).toEqual({ type: 'windows_pc', location_id: locationId, name: 'E1-HAPPY', management_mode: 'agent', org_id: orgId })
      const cred = (await db.from('endpoint_credentials').select('generation, status, secret_hash').eq('endpoint_id', body.endpoint_id)).data!
      expect(cred).toEqual([{ generation: 1, status: 'active', secret_hash: secretHash(body.secret) }])
      const tok = (await db.from('endpoint_enrolment_tokens').select('token_hash, used_by_endpoint, used_at').eq('token_hash', tokenHash(t.token)).single()).data!
      expect(tok.used_by_endpoint).toBe(body.endpoint_id)
      const stored = JSON.stringify([asset, cred, tok, (await db.from('endpoints').select('*').eq('asset_id', body.endpoint_id).single()).data])
      expect(stored).not.toContain(body.secret)
      expect(stored).not.toContain(t.token)
      const audit = (await db.from('admin_audit_log').select('action, actor_id, detail').eq('org_id', orgId).in('action', ['endpoint_enrolment_token_created', 'endpoint_enrolled'])).data!
      expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['endpoint_enrolment_token_created', 'endpoint_enrolled']))
      expect(JSON.stringify(audit)).not.toContain(t.token)
    })

    it('every refusal (unknown, reused, revoked, expired, wrong location, archived location, malformed) is the same generic 403', async () => {
      const s = sim()
      // unknown
      expect(await s.enrol(newEnrolmentToken())).toEqual({ status: 403, body: REFUSED })
      // reused
      const used = await token()
      expect((await sim().enrol(used.token)).status).toBe(200)
      expect(await sim().enrol(used.token)).toEqual({ status: 403, body: REFUSED })
      // revoked
      const revoked = await token()
      const id = (await adminClient().from('endpoint_enrolment_tokens').select('id').eq('token_hash', tokenHash(revoked.token)).single()).data!.id
      expect(await revokeEnrolmentToken(web(), actor, id)).toEqual({ ok: true })
      expect(await sim().enrol(revoked.token)).toEqual({ status: 403, body: REFUSED })
      // expired: a 72-hour token, four days later
      const old = await token({ hours: 72 })
      const oldId = (await adminClient().from('endpoint_enrolment_tokens').select('id').eq('token_hash', tokenHash(old.token)).single()).data!.id
      expect((await call(adminClient(), 'endpoint_age_test', { p_org: orgId, p_token: oldId, p_endpoint: null, p_seconds: 4 * 86400 })).error).toBeNull()
      expect(await sim().enrol(old.token)).toEqual({ status: 403, body: REFUSED })
      // wrong scope: a location code that is not the token's
      const scoped = await token()
      expect(await sim().enrol(scoped.token, { locationCode: 'NOTTHIS' })).toEqual({ status: 403, body: REFUSED })
      // ... and the token was not used up by the refusal: the right one still enrols
      expect((await sim().enrol(scoped.token, { locationCode })).status).toBe(200)
      // archived location
      const gone = await createLocation(orgId)
      const t = await token({ location: gone })
      expect((await call(adminClient(), 'inventory_archive', { p_org: orgId, p_kind: 'location', p_id: gone, p_actor: null })).error).toBeNull()
      expect(await sim().enrol(t.token)).toEqual({ status: 403, body: { error: 'Enrolment refused.' } })
      // malformed: not even a token
      expect((await sim().enrol('dke1_short')).status).toBe(400)
      const reasons = (await adminClient().from('admin_audit_log').select('detail').eq('org_id', orgId).eq('action', 'endpoint_enrolment_refused')).data!.map((a) => (a.detail as { reason: string }).reason)
      expect(reasons).toEqual(expect.arrayContaining(['used', 'revoked', 'expired', 'wrong_location', 'location_archived']))
    })

    it('a token can be made only by an administrator with admin.inventory for the whole organisation; never for another organisation\'s location', async () => {
      const operator = await createUser(orgId, 'operator')
      await grant(orgId, operator.id, ['it.inventory.view', 'it.monitoring.view'], ORG_SCOPE)
      const plainAdmin = await createUser(orgId, 'admin') // the role without admin.inventory
      for (const who of [operator.id, plainAdmin.id]) {
        const r = await call(web(), 'endpoint_token_create', { p_org: orgId, p_actor: who, p_token_hash: tokenHash(newEnrolmentToken()), p_location: locationId, p_valid_hours: 1 })
        expect(code(r), who).toBe('42501')
      }
      const foreign = await createLocation(otherOrg)
      expect(code(await call(web(), 'endpoint_token_create', { p_org: orgId, p_actor: admin.id, p_token_hash: tokenHash(newEnrolmentToken()), p_location: foreign, p_valid_hours: 1 }))).toBe('P0002')
      // At most 7 days.
      expect(code(await call(web(), 'endpoint_token_create', { p_org: orgId, p_actor: admin.id, p_token_hash: tokenHash(newEnrolmentToken()), p_valid_hours: 169 }))).toBe('22023')
      // Signed-in people cannot reach the token or credential tables at all.
      for (const t of ['endpoint_enrolment_tokens', 'endpoint_credentials']) {
        const r = await admin.client.from(t as never).select('*')
        expect(r.error?.code, t).toBe('42501')
      }
    })
  })

  describe('check-in', () => {
    it('authenticated check-in with an inventory: stored, latest per section, shared inventory updated, commands empty', async () => {
      const s = await enrolled('E1-INV')
      const [r] = await s.checkin({ doc: sampleDocument({ kind: 'inventory', name: 'E1-INV' }), kind: 'inventory' })
      expect(r.status).toBe(200)
      const body = r.body as Record<string, unknown>
      expect(body).toMatchObject({ accepted: true, duplicate: false, telemetry: 'stored', inventory_due: false, commands: [], next_checkin_sec: 300 })
      expect(body.rotation).toBeUndefined()
      const db = adminClient()
      const e = (await db.from('endpoints').select('latest, os_caption, form_factor, last_checkin_at, last_inventory_at').eq('asset_id', s.disk.endpointId!).single()).data!
      expect(e.os_caption).toBe('Microsoft Windows 11 Pro')
      expect(Object.keys(e.latest as object).sort()).toEqual(['collection', 'hardware', 'host', 'metrics', 'network', 'os', 'security', 'services', 'software', 'updates'])
      expect((e.latest as Record<string, { items: { section: string }[] }>).host.items.map((i) => i.section)).toEqual(['host', 'host.serial_number'])
      const asset = (await db.from('assets').select('vendor, model, mac, last_inventory_at').eq('id', s.disk.endpointId!).single()).data!
      expect(asset).toMatchObject({ vendor: 'Example Maker', model: 'Model 1', mac: '00-11-22-33-44-55' })
      expect(asset.last_inventory_at).not.toBeNull()
    })

    it('a wrong secret, an unknown endpoint and a malformed or missing credential get the same 401; a cookie is no credential', async () => {
      const s = await enrolled()
      const body = JSON.stringify({ protocol: 1, journal_id: randomUUID(), seq: 1, agent_version: '0.2.0' })
      const send = (headers: Record<string, string>) => transport('/api/agent/checkin', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body })
      const wrong = 'A'.repeat(43)
      for (const h of <Record<string, string>[]>[
        { Authorization: bearerOf(s.disk.endpointId!, wrong) },
        { Authorization: bearerOf(randomUUID(), s.disk.secret!) },
        { Authorization: `Bearer ${s.disk.endpointId}` },
        { Authorization: `Basic ${Buffer.from('a:b').toString('base64')}` },
        { Cookie: `sb-access-token=${s.disk.secret}` },
        {},
      ]) {
        const res = await send(h)
        expect(res.status, JSON.stringify(Object.keys(h))).toBe(401)
        expect(await res.json()).toEqual(UNAUTHORISED)
      }
    })

    it('replay and idempotency: the same check-in again stores nothing; the same document in a new check-in is not stored twice', async () => {
      const s = await enrolled()
      const doc = sampleDocument({ kind: 'health' })
      await s.checkin({ doc, kind: 'health' })
      const db = adminClient()
      const counts = async () => ({
        checkins: (await db.from('endpoint_checkins').select('id', { count: 'exact', head: true }).eq('endpoint_id', s.disk.endpointId!)).count,
        telemetry: (await db.from('endpoint_telemetry').select('id', { count: 'exact', head: true }).eq('endpoint_id', s.disk.endpointId!)).count,
      })
      expect(await counts()).toEqual({ checkins: 1, telemetry: 1 })
      // A crash after sending but before the outbox entry was removed: the restarted agent sends the same entry again.
      const text = JSON.stringify(doc)
      const replayBody = JSON.stringify({ protocol: 1, journal_id: s.disk.journalId, seq: 1, agent_version: '0.2.0', telemetry: { kind: 'health', sha256: documentHash(text), document: text } })
      const again = await s.send(replayBody)
      expect(again.status).toBe(200)
      expect(again.body).toMatchObject({ duplicate: true, telemetry: 'none' })
      expect(await counts()).toEqual({ checkins: 1, telemetry: 1 })
      // The same document under a new sequence number (journal replay that renumbered): a check-in, but the document is not stored again.
      const [r] = await s.checkin({ doc, kind: 'health' })
      expect(r.body).toMatchObject({ duplicate: false, telemetry: 'duplicate' })
      expect(await counts()).toEqual({ checkins: 2, telemetry: 1 })
    })

    it('a crash: the restarted agent (same disk) replays its outbox in order; nothing is stored twice', async () => {
      const s = await enrolled()
      s.offline = true
      for (let i = 0; i < 3; i++) s.queue({ doc: sampleDocument({ kind: 'health', collectedAt: Date.now() - (3 - i) * 60_000, cpu: 10 + i }), kind: 'health' })
      const disk = s.crash()
      const restarted = new AgentSimulator({ transport, disk })
      const sent = await restarted.flush()
      expect(sent.map((x) => [x.seq, x.status])).toEqual([[1, 200], [2, 200], [3, 200]])
      // Crash again with the last entry "unsent" on disk: it is sent again and recognised.
      const second = new AgentSimulator({ transport, disk: { ...restarted.crash(), outbox: disk.outbox.slice(2) } })
      expect((await second.flush())[0].body).toMatchObject({ duplicate: true })
      const n = (await adminClient().from('endpoint_telemetry').select('id', { count: 'exact', head: true }).eq('endpoint_id', s.disk.endpointId!)).count
      expect(n).toBe(3)
    })

    it('offline return: old documents arriving late never overwrite newer ones; the history keeps them all', async () => {
      const s = await enrolled()
      const t0 = Date.now() - 3600_000
      // The newest first (a check-in made after the PC came back), then the outbox of older ones.
      await s.checkin({ doc: sampleDocument({ kind: 'health', collectedAt: t0 + 50 * 60_000, cpu: 90 }), kind: 'health' })
      s.offline = true
      for (const m of [10, 20, 30]) s.queue({ doc: sampleDocument({ kind: 'health', collectedAt: t0 + m * 60_000, cpu: m }), kind: 'health' })
      s.offline = false
      const sent = await s.flush()
      expect(sent.map((x) => (x.body as { telemetry: string }).telemetry)).toEqual(['stored', 'stored', 'stored'])
      const e = (await adminClient().from('endpoints').select('latest').eq('asset_id', s.disk.endpointId!).single()).data!
      expect((e.latest as { metrics: { value: { cpu_pct: number } } }).metrics.value.cpu_pct).toBe(90)
      const hist = (await adminClient().from('endpoint_telemetry').select('collected_at').eq('endpoint_id', s.disk.endpointId!).order('collected_at')).data!
      expect(hist).toHaveLength(4)
    })

    it('schema refusal: a document that does not match the schema, or its hash, is refused (400) and nothing is stored', async () => {
      const s = await enrolled()
      const bad = [
        { ...sampleDocument(), extra_field: 1 },
        { ...sampleDocument(), metrics: { cpu_pct: 150 } },
        { ...sampleDocument(), schema_version: '2.0' },
        { ...sampleDocument(), collected_at: 'yesterday' },
      ]
      for (const doc of bad) {
        const [r] = await s.checkin({ doc: doc as never, kind: 'health' })
        expect(r.status).toBe(400)
        expect(r.body).toEqual({ error: 'The request is not valid.' })
      }
      const text = JSON.stringify(sampleDocument())
      const wrongHash = JSON.stringify({ protocol: 1, journal_id: s.disk.journalId, seq: 99, agent_version: '0.2.0', telemetry: { kind: 'health', sha256: '0'.repeat(64), document: text } })
      expect((await s.send(wrongHash)).status).toBe(400)
      const n = (await adminClient().from('endpoint_telemetry').select('id', { count: 'exact', head: true }).eq('endpoint_id', s.disk.endpointId!)).count
      expect(n).toBe(0)
      // The log names the paths of the problem, never a value.
      const refused = logs.filter((l) => l.event === 'agent_telemetry_refused')
      expect(refused.length).toBeGreaterThan(0)
      expect(JSON.stringify(refused)).not.toContain('SIM-PC')
    })
  })

  describe('rotation and revocation', () => {
    it('rotation with a grace window: the old secret keeps working until the new one is used; an unreceived one is replaced', async () => {
      const s = await enrolled()
      const gen1 = s.disk.secret!
      expect(await requestRotation(web(), actor, s.disk.endpointId!)).toEqual({ ok: true })
      const [r1] = await s.checkin()
      const rot1 = (r1.body as { rotation?: { secret: string; generation: number } }).rotation
      expect(rot1?.generation).toBe(2)
      secrets.push(rot1!.secret)
      // The answer was lost: the device keeps using generation 1 (inside its grace window) and is offered a new one again.
      const lost = new AgentSimulator({ transport, disk: { ...s.crash(), secret: gen1, generation: 1, outbox: [] } })
      const [r2] = await lost.checkin()
      expect(r2.status).toBe(200)
      const rot2 = (r2.body as { rotation?: { secret: string; generation: number } }).rotation
      expect(rot2?.generation).toBe(3)
      secrets.push(rot2!.secret)
      // Generation 2 was never received: revoked. Generation 3 works and ends generation 1's grace at once.
      const g2 = new AgentSimulator({ transport, disk: { ...lost.crash(), secret: rot1!.secret, outbox: [] } })
      expect((await g2.checkin())[0].status).toBe(401)
      expect((await lost.checkin())[0].status).toBe(200) // lost now holds generation 3
      const g1 = new AgentSimulator({ transport, disk: { ...lost.crash(), secret: gen1, outbox: [] } })
      expect((await g1.checkin())[0].status).toBe(401)
      const creds = (await adminClient().from('endpoint_credentials').select('generation, status, revoke_reason').eq('endpoint_id', s.disk.endpointId!).order('generation')).data!
      expect(creds).toEqual([
        { generation: 1, status: 'revoked', revoke_reason: 'superseded' },
        { generation: 2, status: 'revoked', revoke_reason: 'not_confirmed' },
        { generation: 3, status: 'active', revoke_reason: null },
      ])
    })

    it('the grace window ends after 24 hours', async () => {
      const s = await enrolled()
      const gen1 = s.disk.secret!
      await requestRotation(web(), actor, s.disk.endpointId!)
      await s.checkin() // gets generation 2 (and keeps it)
      expect(s.disk.generation).toBe(2)
      await call(adminClient(), 'endpoint_age_test', { p_org: orgId, p_token: null, p_endpoint: s.disk.endpointId, p_seconds: 25 * 3600 })
      const old = new AgentSimulator({ transport, disk: { ...s.crash(), secret: gen1, outbox: [] } })
      // Generation 2 has not been used yet, so generation 1 is still "retired"; its grace has ended: refused.
      expect((await old.checkin())[0].status).toBe(401)
    })

    it('revocation counts from the very next request (no cache), and the asset and history stay', async () => {
      const s = await enrolled()
      expect((await s.checkin())[0].status).toBe(200)
      expect(await revokeEndpoint(web(), actor, s.disk.endpointId!, 'test: lost laptop')).toEqual({ ok: true })
      // The very next request, at once: refused (the brief's bound is 1 s; nothing is cached).
      const at = Date.now()
      const [r] = await s.checkin()
      expect(r.status).toBe(401)
      expect(Date.now() - at).toBeLessThan(1000)
      const asset = (await adminClient().from('assets').select('id, archived_at').eq('id', s.disk.endpointId!).single()).data!
      expect(asset.archived_at).toBeNull()
      expect((await adminClient().from('endpoint_checkins').select('id').eq('endpoint_id', s.disk.endpointId!)).data!.length).toBe(1)
      // Revoking twice says so; a non-administrator cannot revoke.
      expect((await revokeEndpoint(web(), actor, s.disk.endpointId!, 'again')).ok).toBe(false)
      const operator = await createUser(orgId, 'operator')
      expect(code(await call(web(), 'endpoint_revoke', { p_org: orgId, p_actor: operator.id, p_endpoint: s.disk.endpointId, p_reason: 'nope nope' }))).toBe('42501')
      expect(code(await call(web(), 'endpoint_request_rotation', { p_org: orgId, p_actor: operator.id, p_endpoint: s.disk.endpointId }))).toBe('42501')
    })
  })

  describe('who sees endpoints (row-level security as the person)', () => {
    it('the IT view of the location sees it; camera-only people, people of another location and other organisations see nothing', async () => {
      const s = await enrolled('E1-RLS')
      await s.checkin({ doc: sampleDocument({ kind: 'inventory' }), kind: 'inventory' })
      const site = await createSite(orgId, { cameras: 1 })
      const camera = await createUser(orgId, 'user')
      await grant(orgId, camera.id, ['cctv.live', 'cctv.playback'], ORG_SCOPE)
      const here = await createUser(orgId, 'user')
      await grant(orgId, here.id, 'it.inventory.view', atLocation(locationId))
      const elsewhere = await createUser(orgId, 'user')
      await grant(orgId, elsewhere.id, ['it.inventory.view', 'it.monitoring.view'], atLocation(otherLocation))
      const stranger = await createUser(otherOrg, 'user')
      await grant(otherOrg, stranger.id, ['it.inventory.view', 'it.monitoring.view'], ORG_SCOPE)
      const sees = async (u: TestUser) => ({
        endpoints: ((await u.client.from('endpoints').select('asset_id').eq('asset_id', s.disk.endpointId!)).data ?? []).length,
        checkins: ((await u.client.from('endpoint_checkins').select('id').eq('endpoint_id', s.disk.endpointId!)).data ?? []).length,
        telemetry: ((await u.client.from('endpoint_telemetry').select('id').eq('endpoint_id', s.disk.endpointId!)).data ?? []).length,
      })
      expect(await sees(here)).toEqual({ endpoints: 1, checkins: 1, telemetry: 1 })
      for (const u of [camera, elsewhere, stranger]) expect(await sees(u)).toEqual({ endpoints: 0, checkins: 0, telemetry: 0 })
      // The screens' own reads (lib/queries/endpoints.ts), as these people.
      const listed = await listEndpoints(here.client)
      const mine = listed.find((r) => r.asset_id === s.disk.endpointId)
      expect(mine).toMatchObject({ state: 'active', form_factor: 'desktop', assets: { name: 'E1-RLS', location_id: locationId, locations: { code: locationCode } } })
      const detail = await endpointDetail(here.client, s.disk.endpointId!)
      expect(detail?.checkins).toHaveLength(1)
      expect(Object.keys(detail!.endpoint.latest as object)).toContain('host')
      expect(await endpointDetail(camera.client, s.disk.endpointId!)).toBeNull()
      expect(await listEndpoints(camera.client)).toEqual([])
      expect(site.locationId).toBeTruthy()
    })
  })

  describe('review fix round 1', () => {
    it('M-1: two simultaneous enrolments with one token: exactly one succeeds and one endpoint exists', async () => {
      const t = await token()
      const [a, b] = await Promise.all([sim({ name: 'E1-RACE-A' }).enrol(t.token), sim({ name: 'E1-RACE-B' }).enrol(t.token)])
      expect([a.status, b.status].sort()).toEqual([200, 403])
      const ok = (a.status === 200 ? a : b).body as { endpoint_id: string; secret: string }
      secrets.push(ok.secret)
      const rows = (await adminClient().from('endpoint_enrolment_tokens').select('used_by_endpoint').eq('token_hash', tokenHash(t.token))).data!
      expect(rows).toEqual([{ used_by_endpoint: ok.endpoint_id }])
      const made = (await adminClient().from('assets').select('id').eq('org_id', orgId).in('name', ['E1-RACE-A', 'E1-RACE-B'])).data!
      expect(made).toHaveLength(1)
    })

    it('I-1: a 2,000-application inventory is sent without its application list (reason kept) and never blocks the outbox', async () => {
      const s = await enrolled('E1-BIG')
      const big = sampleDocument({ kind: 'inventory', name: 'E1-BIG' })
      big.software = Array.from({ length: 2000 }, (_, i) => ({ name: `Application with a long descriptive product name number ${i} "edition" <x64> & more`.slice(0, 120), version: `${i}.0.0.1`, publisher: 'Example Publisher Corporation', install_date: '2026-10-01', scope: 'machine' as const }))
      expect(JSON.stringify(big).length).toBeGreaterThan(256 * 1024)
      // Unfitted (an agent without the fix): the server refuses it as too large, and the simulator drops it as the agent now does.
      const [raw] = await s.checkin({ doc: big, kind: 'inventory', noFit: true })
      expect(raw.status).toBe(413)
      expect(s.disk.outbox).toEqual([])
      // Fitted (the agent and the simulator): accepted; the application list is unavailable, with the reason.
      const [fit] = await s.checkin({ doc: big, kind: 'inventory' })
      expect(fit.status).toBe(200)
      expect(fit.body).toMatchObject({ telemetry: 'stored', inventory_due: false })
      const e = (await adminClient().from('endpoints').select('latest').eq('asset_id', s.disk.endpointId!).single()).data!
      const sw = (e.latest as { software: { value: unknown; items: { section: string; status: string; reason: string }[] } }).software
      expect(sw.value).toBeNull()
      expect(sw.items).toEqual([{ section: 'software', status: 'unavailable', reason: 'The application list (2000 entries) was too large to send; it is left out of this inventory.' }])
    })

    it('I-1 / M-3: a time that matches the pattern but is no real date (2026-02-30) is refused as 400, never 503', async () => {
      const s = await enrolled()
      const [r] = await s.checkin({ doc: { ...sampleDocument({ kind: 'health' }), collected_at: '2026-02-30T00:00:00Z' }, kind: 'health' })
      expect(r.status).toBe(400)
      // The database itself would raise 22008 for it (the route maps that to 400 too: tests/unit/agent-service.test.ts).
      const direct = await call(serviceClient('agent_service') as never, 'agent_checkin', {
        p_endpoint: s.disk.endpointId, p_secret_hash: secretHash(s.disk.secret!), p_journal: randomUUID(), p_seq: 1, p_agent_version: '0.2.0',
        p_kind: 'health', p_doc: { collected_at: '2026-02-30T00:00:00Z' }, p_doc_sha256: '1'.repeat(64), p_doc_size: 40,
      })
      expect(code(direct)).toMatch(/^2200[78]$/)
    })

    it('I-3: an enrolled PC keeps its type and management mode through the Assets screen and any direct write', async () => {
      const s = await enrolled('E1-ASSET')
      const id = s.disk.endpointId!
      // The Assets screen's save (lib/inventory/assets.ts) with the form's first type option and an empty management mode.
      const r = await saveAsset({ admin: web(), rls: admin.client }, { id: admin.id, orgId, role: 'admin' }, {
        id, name: 'E1-ASSET', type: 'server', locationId, criticality: 'high', managementMode: '', lifecycleState: 'active',
      })
      expect(r.ok).toBe(true)
      const row = (await adminClient().from('assets').select('type, management_mode, criticality').eq('id', id).single()).data!
      expect(row).toEqual({ type: 'windows_pc', management_mode: 'agent', criticality: 'high' })
      // A direct write by the web app's role or the service key is refused by the database (DR053).
      for (const c of [web(), adminClient()]) {
        expect(code(await c.from('assets').update({ type: 'server' }).eq('id', id))).toBe('DR053')
        expect(code(await c.from('assets').update({ management_mode: 'manual' }).eq('id', id))).toBe('DR053')
      }
      expect(code(await web().from('assets').insert({ org_id: orgId, location_id: locationId, type: 'windows_pc' as never, name: 'fake PC' }))).toBe('DR053')
      const server = (await adminClient().from('assets').insert({ org_id: orgId, location_id: locationId, type: 'server', name: 'E1-SRV' }).select('id').single()).data!
      expect(code(await web().from('assets').update({ type: 'windows_pc' as never }).eq('id', server.id))).toBe('DR053')
      // It still checks in, and it stays off the Device Dashboard.
      expect((await s.checkin())[0].status).toBe(200)
    })

    // W-1 (E-1 re-review N-4): once a DAY per credential now, with a count (tests/integration/branding-db.test.ts, N-4).
    it('M-2: a revoked or superseded credential presented again is audited (once a day), and still refused', async () => {
      const s = await enrolled()
      const old = s.disk.secret!
      await requestRotation(web(), actor, s.disk.endpointId!)
      await s.checkin() // gets generation 2
      await s.checkin() // uses it: generation 1 is superseded
      const copy = new AgentSimulator({ transport, disk: { ...s.crash(), secret: old, outbox: [] } })
      expect((await copy.checkin())[0].status).toBe(401)
      expect((await copy.checkin())[0].status).toBe(401)
      const rows = (await adminClient().from('admin_audit_log').select('detail').eq('org_id', orgId).eq('action', 'endpoint_revoked_credential_presented').eq('entity_id', s.disk.endpointId!)).data!
      expect(rows).toHaveLength(1)
      expect(rows[0].detail).toMatchObject({ generation: 1, status: 'revoked', revoke_reason: 'superseded', endpoint_state: 'active', presented_since_last_row: 1 })
    })
  })

  it('no secret or token ever appears in a log entry or a refusal', () => {
    const text = JSON.stringify(logs)
    expect(secrets.length).toBeGreaterThan(5)
    for (const s of secrets) expect(text).not.toContain(s)
    expect(text).not.toContain('198.51.100.7')
  })
})
