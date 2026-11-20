import { createHash, randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { bearerOf, secretHash, type CheckinResponse } from '@/lib/agent/protocol'
import { handleArtifact, handleCheckin, handleEnrol, type AgentDb, type AgentDeps } from '@/lib/agent/service'

// F-1: the agent routes' fleet part, without a database (a fake with the agent functions' answers): only an agent that declares the
// fleet feature exchanges reports and gets signed commands; a bad report never fails the check-in; a failed exchange never fails it
// either; busy computers check in every minute; the enrolment answer carries the signing keys; the package route serves only after
// the device proved itself, re-checks the hash, and answers 404 for anything that is not one of its own live commands.

const ENDPOINT = randomUUID()
const SECRET = 'S'.repeat(20) + 'x'.repeat(23)
const PKG = Buffer.from('synthetic package')
const PKG_SHA = createHash('sha256').update(PKG).digest('hex')
const KEYS = [{ key_id: 'k-aaaaaaaaaaaaaaaaaaaaaaaa', x: 'x'.repeat(43), y: 'y'.repeat(43), status: 'active', not_after: null }]

type Call = { fn: string; args: Record<string, unknown> }
function fakeDb(o: { exchangeError?: boolean; busy?: boolean; artifact?: Record<string, unknown> } = {}) {
  const calls: Call[] = []
  const db: AgentDb = {
    rpc: async (fn, args) => {
      calls.push({ fn, args })
      if (fn === 'agent_authenticate') return { data: { ok: args.p_secret_hash === secretHash(SECRET) }, error: null }
      if (fn === 'agent_enrol') return { data: { ok: true, endpoint_id: ENDPOINT, next_checkin_sec: 300 }, error: null }
      if (fn === 'agent_checkin') return { data: { ok: true, duplicate: false, telemetry: 'none', next_checkin_sec: 300, inventory_due: false, rotation_due: false }, error: null }
      if (fn === 'agent_fleet_exchange') {
        if (o.exchangeError) return { data: null, error: { code: '57014' } }
        return {
          data: {
            ok: true, acked: (args.p_reports as { report_id: string }[]).map((r) => r.report_id),
            commands: [{ command_id: randomUUID(), key_id: KEYS[0].key_id, envelope: '{}', signature: 'a'.repeat(86) }], withdrawn: [], requests: [],
            keys: args.p_has_keys ? null : KEYS, key_messages: [], busy: o.busy ?? false,
          },
          error: null,
        }
      }
      if (fn === 'agent_fleet_artifact') return { data: o.artifact ?? { ok: true, found: args.p_sha256 === PKG_SHA, data: PKG.toString('base64') }, error: null }
      return { data: null, error: { code: '42883' } }
    },
  }
  return { db, calls }
}
const allow = { hit: async () => ({ allowed: true as const }) }
const deps = (db: AgentDb): AgentDeps => ({ db: () => db, limiter: allow, env: {} })
const req = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`http://drishti.test${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
const auth = { Authorization: bearerOf(ENDPOINT, SECRET) }
const checkin = (extra: Record<string, unknown> = {}) => ({ protocol: 1, journal_id: randomUUID(), seq: 1, agent_version: '0.4.0', ...extra })
const report = { report_id: 'result:abc:12345678', job_id: 'j1', kind: 'result', body: { outcome: 'applied', exit_code: 0 } }

describe('check-in: the fleet part', () => {
  it('an agent without the fleet feature gets no commands and nothing is exchanged', async () => {
    const { db, calls } = fakeDb()
    const res = await handleCheckin(req('/api/agent/checkin', checkin(), { ...auth, 'X-Drishti-Features': 'branding' }), deps(db))
    const body = (await res.json()) as CheckinResponse
    expect(res.status).toBe(200)
    expect(body.commands).toEqual([])
    expect(body.fleet).toBeUndefined()
    expect(calls.map((c) => c.fn)).not.toContain('agent_fleet_exchange')
  })

  it('a fleet agent sends its checked reports and gets signed commands, acknowledgements and (bootstrap) keys; busy means every minute', async () => {
    const { db, calls } = fakeDb({ busy: true })
    const res = await handleCheckin(req('/api/agent/checkin', checkin({ fleet: { has_keys: false, key_ids: [], reports: [report, { report_id: 'x', kind: 'bogus' }] } }), { ...auth, 'X-Drishti-Features': 'branding,fleet' }), deps(db))
    const body = (await res.json()) as CheckinResponse
    expect(res.status).toBe(200)
    const ex = calls.find((c) => c.fn === 'agent_fleet_exchange')!
    expect(ex.args.p_reports).toEqual([report])
    expect(ex.args.p_has_keys).toBe(false)
    expect(body.commands).toHaveLength(1)
    expect(body.fleet?.acked).toEqual(['result:abc:12345678'])
    expect(body.fleet?.keys).toEqual(KEYS)
    expect(body.next_checkin_sec).toBe(60)
  })

  it('a malformed fleet part or a failed exchange never fails the check-in', async () => {
    const { db } = fakeDb({ exchangeError: true })
    for (const fleet of ['nonsense', 42, { reports: 'no' }, { has_keys: true, reports: [{}] }]) {
      const res = await handleCheckin(req('/api/agent/checkin', checkin({ fleet }), { ...auth, 'X-Drishti-Features': 'fleet' }), deps(db))
      expect(res.status, JSON.stringify(fleet)).toBe(200)
      const body = (await res.json()) as CheckinResponse
      expect(body.commands).toEqual([])
    }
  })

  it('the enrolment answer carries the signing keys of the organisation', async () => {
    const { db } = fakeDb()
    const res = await handleEnrol(req('/api/agent/enrol', { protocol: 1, token: `dke1_${'a'.repeat(43)}`, computer_name: 'PC-1', agent_version: '0.4.0' }), deps(db))
    expect(res.status).toBe(200)
    expect(((await res.json()) as { signing_keys?: unknown }).signing_keys).toEqual(KEYS)
  })
})

describe('package download (/api/agent/artifact)', () => {
  it('only for the device, only its own live commands (404 otherwise), the hash checked again', async () => {
    const { db, calls } = fakeDb()
    expect((await handleArtifact(req('/api/agent/artifact', { protocol: 1, sha256: PKG_SHA }), deps(db))).status).toBe(401)
    expect((await handleArtifact(req('/api/agent/artifact', { protocol: 1, sha256: PKG_SHA }, { Authorization: bearerOf(ENDPOINT, 'W'.repeat(43)) }), deps(db))).status).toBe(401)
    expect(calls.filter((c) => c.fn === 'agent_fleet_artifact')).toHaveLength(0)
    const ok = await handleArtifact(req('/api/agent/artifact', { protocol: 1, sha256: PKG_SHA }, auth), deps(db))
    expect(ok.status).toBe(200)
    expect(Buffer.from(await ok.arrayBuffer())).toEqual(PKG)
    expect(ok.headers.get('x-drishti-sha256')).toBe(PKG_SHA)
    expect((await handleArtifact(req('/api/agent/artifact', { protocol: 1, sha256: 'b'.repeat(64) }, auth), deps(db))).status).toBe(404)
    expect((await handleArtifact(req('/api/agent/artifact', { protocol: 1, sha256: 'not-a-hash' }, auth), deps(db))).status).toBe(400)
    const tampered = fakeDb({ artifact: { ok: true, found: true, data: Buffer.from('other bytes').toString('base64') } })
    expect((await handleArtifact(req('/api/agent/artifact', { protocol: 1, sha256: PKG_SHA }, auth), deps(tampered.db))).status).toBe(503)
  })
})
