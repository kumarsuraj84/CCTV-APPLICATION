import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { AGENT_BODY_LIMIT, AGENT_SEND_LIMIT, bearerOf, bodyBytesOf, documentHash, fitDocument, newEnrolmentToken, parseBearer, secretHash, tokenHash } from '@/lib/agent/protocol'
import { handleCheckin, handleEnrol, type AgentDb, type AgentDeps } from '@/lib/agent/service'
import { sampleDocument } from '@/lib/agent/simulator'
import { createSharedLimiter, LIMITS } from '@/lib/rate-limit-shared'
import { memoryLimiterStore } from '../helpers/limiter-store'

// E-1 brief items 3 and 4: the agent routes' own rules, without a database (a fake with the agent functions' answers): uniform
// errors, the 256 KB cap, authentication before the body is read, the per-device, per-address and failed-credential limits of the
// shared limiter, strict telemetry validation, rotation shown once, the reserved empty `commands`, and nothing secret in a log line.

const ENDPOINT = randomUUID()
const SECRET = 'S'.repeat(20) + 'x'.repeat(23)
type Call = { fn: string; args: Record<string, unknown> }

function fakeDb(o: { auth?: boolean; checkin?: Record<string, unknown>; rotate?: Record<string, unknown>; enrol?: Record<string, unknown>; error?: { code: string } } = {}) {
  const calls: Call[] = []
  const db: AgentDb = {
    rpc: async (fn, args) => {
      calls.push({ fn, args })
      if (o.error) return { data: null, error: o.error }
      if (fn === 'agent_enrol') return { data: o.enrol ?? { ok: true, endpoint_id: ENDPOINT, next_checkin_sec: 300 }, error: null }
      if (fn === 'agent_authenticate') return { data: { ok: o.auth ?? args.p_secret_hash === secretHash(SECRET), generation: 1 }, error: null }
      if (fn === 'agent_checkin') return { data: o.checkin ?? { ok: true, duplicate: false, telemetry: args.p_doc ? 'stored' : 'none', next_checkin_sec: 300, inventory_due: false, rotation_due: false }, error: null }
      if (fn === 'agent_rotate') return { data: o.rotate ?? { ok: true, rotated: true, generation: 2 }, error: null }
      return { data: null, error: { code: '42883' } }
    },
  }
  return { db, calls }
}

const allow = { hit: async () => ({ allowed: true as const }) }
function deps(db: AgentDb, o: Partial<AgentDeps> = {}) {
  const logs: Record<string, unknown>[] = []
  return { d: { db: () => db, limiter: allow, log: (e: Record<string, unknown>) => logs.push(e), env: {}, ...o } as AgentDeps, logs }
}
const req = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`http://drishti.test${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) })
const checkinBody = (o: { seq?: number; doc?: unknown } = {}) => {
  const text = o.doc === undefined ? undefined : JSON.stringify(o.doc)
  return { protocol: 1, journal_id: randomUUID(), seq: o.seq ?? 1, agent_version: '0.2.0', ...(text ? { telemetry: { kind: 'health', sha256: documentHash(text), document: text } } : {}) }
}
const auth = { Authorization: bearerOf(ENDPOINT, SECRET) }

describe('the protocol helpers', () => {
  it('parses only a well-formed bearer credential, never anything else', () => {
    expect(parseBearer(bearerOf(ENDPOINT, SECRET))).toEqual({ endpointId: ENDPOINT, secret: SECRET })
    for (const bad of [null, '', `Basic ${SECRET}`, `Bearer ${ENDPOINT}`, `Bearer ${ENDPOINT}.short`, `Bearer not-a-uuid.${SECRET}`, `Bearer ${ENDPOINT}.${SECRET}x`, 'x'.repeat(500)]) {
      expect(parseBearer(bad), String(bad)).toBeNull()
    }
  })
  it('hashes are domain-separated SHA-256 hex, different for a token and a secret of the same text', () => {
    const t = newEnrolmentToken()
    expect(t).toMatch(/^dke1_[A-Za-z0-9_-]{43}$/)
    expect(tokenHash(t)).toMatch(/^[0-9a-f]{64}$/)
    expect(secretHash('a')).not.toBe(tokenHash('a'))
  })
})

describe('enrolment route', () => {
  it('answers the device\'s identity and a new 256-bit secret once; only hashes go to the database', async () => {
    const { db, calls } = fakeDb()
    const { d, logs } = deps(db)
    const token = newEnrolmentToken()
    const res = await handleEnrol(req('/api/agent/enrol', { protocol: 1, token, computer_name: 'PC-1', agent_version: '0.2.0' }), d)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const body = await res.json() as { endpoint_id: string; secret: string; credential_generation: number }
    expect(body.endpoint_id).toBe(ENDPOINT)
    expect(body.secret).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(calls[0].args.p_token_hash).toBe(tokenHash(token))
    expect(calls[0].args.p_secret_hash).toBe(secretHash(body.secret))
    expect(JSON.stringify(calls)).not.toContain(token)
    expect(JSON.stringify(calls)).not.toContain(body.secret)
    expect(JSON.stringify(logs)).not.toContain(body.secret)
    expect(JSON.stringify(logs)).not.toContain(token)
  })

  it('every database refusal is the same 403; a database failure is 503; bad requests are 400/413/415', async () => {
    const refused = await handleEnrol(req('/api/agent/enrol', { protocol: 1, token: newEnrolmentToken(), computer_name: 'PC', agent_version: '1' }), deps(fakeDb({ enrol: { ok: false } }).db).d)
    expect([refused.status, await refused.json()]).toEqual([403, { error: 'Enrolment refused.' }])
    const down = await handleEnrol(req('/api/agent/enrol', { protocol: 1, token: newEnrolmentToken(), computer_name: 'PC', agent_version: '1' }), deps(fakeDb({ error: { code: '08006' } }).db).d)
    expect(down.status).toBe(503)
    expect(await down.json()).toEqual({ error: 'Try again later.' })
    const { db } = fakeDb()
    for (const [body, status] of [
      ['{not json', 400], [{ protocol: 2, token: newEnrolmentToken(), computer_name: 'PC', agent_version: '1' }, 400],
      [{ protocol: 1, token: 'guess', computer_name: 'PC', agent_version: '1' }, 400],
      [{ protocol: 1, token: newEnrolmentToken(), computer_name: 'PC', agent_version: '1', extra: true }, 400],
    ] as const) {
      expect((await handleEnrol(req('/api/agent/enrol', body), deps(db).d)).status, JSON.stringify(body)).toBe(status)
    }
    const text = await handleEnrol(new Request('http://drishti.test/api/agent/enrol', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' }), deps(db).d)
    expect(text.status).toBe(415)
    const big = await handleEnrol(req('/api/agent/enrol', 'x'.repeat(AGENT_BODY_LIMIT + 1)), deps(db).d)
    expect(big.status).toBe(413)
  })

  it('is limited per known client address; the limiter being unreachable refuses (fail closed)', async () => {
    const limiter = createSharedLimiter(memoryLimiterStore())
    const { db } = fakeDb({ enrol: { ok: false } })
    const env = { TRUSTED_PROXY_HOPS: '1' }
    const body = () => ({ protocol: 1, token: newEnrolmentToken(), computer_name: 'PC', agent_version: '1' })
    const statuses: number[] = []
    for (let i = 0; i < LIMITS.agent_enrol.limit + 2; i++) {
      statuses.push((await handleEnrol(req('/api/agent/enrol', body(), { 'x-forwarded-for': '203.0.113.9' }), { ...deps(db).d, limiter, env })).status)
    }
    expect(statuses.filter((s) => s === 403)).toHaveLength(LIMITS.agent_enrol.limit)
    expect(statuses.slice(-2)).toEqual([429, 429])
    // Another address is not affected.
    expect((await handleEnrol(req('/api/agent/enrol', body(), { 'x-forwarded-for': '203.0.113.10' }), { ...deps(db).d, limiter, env })).status).toBe(403)
    const down = { hit: async () => ({ allowed: false as const, reason: 'unavailable' as const, retryAfterSec: 30 }) }
    const r = await handleEnrol(req('/api/agent/enrol', body(), { 'x-forwarded-for': '203.0.113.11' }), { ...deps(db).d, limiter: down, env })
    expect(r.status).toBe(503)
    expect(r.headers.get('retry-after')).toBe('30')
  })
})

describe('check-in route', () => {
  it('a missing or wrong credential is 401 before the body is read; a cookie is never a credential', async () => {
    const { db, calls } = fakeDb()
    let read = false
    const noAuth = new Request('http://drishti.test/api/agent/checkin', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: `sb-access-token=${SECRET}` }, body: '{}' })
    // Whether the route touches the body at all.
    Object.defineProperty(noAuth, 'body', { get() { read = true; return null } })
    const r = await handleCheckin(noAuth, deps(db).d)
    expect([r.status, await r.json()]).toEqual([401, { error: 'Not authorised.' }])
    expect(read).toBe(false)
    expect(calls).toEqual([])
    const wrong = await handleCheckin(req('/api/agent/checkin', checkinBody(), { Authorization: bearerOf(ENDPOINT, 'W'.repeat(43)) }), deps(db).d)
    expect([wrong.status, await wrong.json()]).toEqual([401, { error: 'Not authorised.' }])
    expect(calls.map((c) => c.fn)).toEqual(['agent_authenticate'])
  })

  it('accepts a valid check-in: commands are always empty, nothing is cached, the next interval is bounded', async () => {
    const { db, calls } = fakeDb({ checkin: { ok: true, duplicate: false, telemetry: 'stored', next_checkin_sec: 5, inventory_due: true, rotation_due: false } })
    const res = await handleCheckin(req('/api/agent/checkin', checkinBody({ doc: sampleDocument({ kind: 'health' }) }), auth), deps(db).d)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const body = await res.json()
    expect(body).toMatchObject({ protocol: 1, accepted: true, telemetry: 'stored', next_checkin_sec: 60, inventory_due: true, commands: [] })
    expect(body.rotation).toBeUndefined()
    const c = calls.find((x) => x.fn === 'agent_checkin')!
    expect(c.args.p_kind).toBe('health')
    expect(c.args.p_doc_sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(typeof c.args.p_doc).toBe('object')
  })

  it('refuses a document that is not valid against the schema or does not match its hash, and stores nothing', async () => {
    for (const make of [
      () => checkinBody({ doc: { ...sampleDocument(), metrics: { cpu_pct: 200 } } }),
      () => checkinBody({ doc: { ...sampleDocument(), unknown_section: {} } }),
      () => ({ ...checkinBody({ doc: sampleDocument() }), telemetry: { kind: 'health', sha256: '0'.repeat(64), document: JSON.stringify(sampleDocument()) } }),
      () => ({ ...checkinBody(), telemetry: { kind: 'health', sha256: documentHash('{nope'), document: '{nope' } }),
      () => ({ ...checkinBody(), seq: 0 }),
      () => ({ ...checkinBody(), commands: [{ run: 'anything' }] }),
    ]) {
      const { db, calls } = fakeDb()
      const res = await handleCheckin(req('/api/agent/checkin', make(), auth), deps(db).d)
      expect([res.status, await res.json()]).toEqual([400, { error: 'The request is not valid.' }])
      expect(calls.map((c) => c.fn)).toEqual(['agent_authenticate'])
    }
  })

  it('a body over 256 KB is refused (413) without being read past the limit', async () => {
    const { db } = fakeDb()
    const res = await handleCheckin(req('/api/agent/checkin', 'x'.repeat(AGENT_BODY_LIMIT + 10), auth), deps(db).d)
    expect(res.status).toBe(413)
  })

  it('a due rotation answers a new secret ONCE (only its hash goes to the database); a failed rotation keeps the check-in', async () => {
    const { db, calls } = fakeDb({ checkin: { ok: true, duplicate: false, telemetry: 'none', next_checkin_sec: 300, inventory_due: false, rotation_due: true } })
    const { d, logs } = deps(db)
    const body = await (await handleCheckin(req('/api/agent/checkin', checkinBody(), auth), d)).json()
    expect(body.rotation.generation).toBe(2)
    expect(body.rotation.secret).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const rot = calls.find((c) => c.fn === 'agent_rotate')!
    expect(rot.args.p_new_hash).toBe(secretHash(body.rotation.secret))
    expect(rot.args.p_secret_hash).toBe(secretHash(SECRET))
    expect(JSON.stringify(calls)).not.toContain(body.rotation.secret)
    expect(JSON.stringify(logs)).not.toContain(body.rotation.secret)
    expect(JSON.stringify(logs)).not.toContain(SECRET)
    const failing: AgentDb = { rpc: async (fn, args) => (fn === 'agent_rotate' ? { data: null, error: { code: '40001' } } : db.rpc(fn, args)) }
    const kept = await handleCheckin(req('/api/agent/checkin', checkinBody(), auth), deps(failing).d)
    expect(kept.status).toBe(200)
    expect((await kept.json()).rotation).toBeUndefined()
  })

  it('a database failure is 503, a refused argument 400, a revocation between the two calls 401 — all fixed sentences', async () => {
    const base = fakeDb()
    const respond = (code: string | null, data: unknown = null): AgentDb => ({
      rpc: async (fn, args) => (fn === 'agent_checkin' ? { data, error: code ? { code, message: 'relation "x" at 10.1.2.3 password=hunter2' } : null } : base.db.rpc(fn, args)),
    })
    for (const [db, status] of [[respond('08006'), 503], [respond('22023'), 400], [respond(null, { ok: false }), 401]] as const) {
      const res = await handleCheckin(req('/api/agent/checkin', checkinBody(), auth), deps(db).d)
      const text = await res.text()
      expect(res.status).toBe(status)
      expect(text).not.toMatch(/hunter2|10\.1\.2\.3|relation/)
    }
  })

  it('per-device, per-address and failed-credential limits answer 429 with Retry-After', async () => {
    const env = { TRUSTED_PROXY_HOPS: '1' }
    // Per device: LIMITS.agent_checkin an hour.
    const limiter = createSharedLimiter(memoryLimiterStore())
    const { db } = fakeDb()
    let last: Response | null = null
    for (let i = 0; i <= LIMITS.agent_checkin.limit; i++) last = await handleCheckin(req('/api/agent/checkin', checkinBody({ seq: i + 1 }), { ...auth, 'x-forwarded-for': `198.51.100.${i % 200}` }), { ...deps(db).d, limiter, env })
    expect(last!.status).toBe(429)
    expect(Number(last!.headers.get('retry-after'))).toBeGreaterThan(0)
    // Failed credentials from one address.
    const l2 = createSharedLimiter(memoryLimiterStore())
    const statuses: number[] = []
    for (let i = 0; i <= LIMITS.agent_auth_failed.limit; i++) {
      statuses.push((await handleCheckin(req('/api/agent/checkin', checkinBody(), { Authorization: bearerOf(randomUUID(), 'W'.repeat(43)), 'x-forwarded-for': '192.0.2.44' }), { ...deps(db).d, limiter: l2, env })).status)
    }
    expect(statuses.at(-1)).toBe(429)
    expect(statuses.slice(0, -1).every((s) => s === 401)).toBe(true)
    // Per address over all its agents.
    const l3 = createSharedLimiter(memoryLimiterStore())
    let s3 = 0
    let n = 0
    for (let i = 0; i <= LIMITS.agent_address.limit && s3 !== 429; i++) {
      n = i + 1
      // A different (valid) device each time: only the address count can stop them.
      s3 = (await handleCheckin(req('/api/agent/checkin', checkinBody(), { Authorization: bearerOf(randomUUID(), SECRET), 'x-forwarded-for': '192.0.2.99' }), { ...deps(db).d, limiter: l3, env })).status
    }
    expect(s3).toBe(429)
    expect(n).toBe(LIMITS.agent_address.limit + 1)
  })
})

describe('review fix round 1', () => {
  it('I-4: thousands of junk enrolments without a known address never block a real one (no global count)', async () => {
    const limiter = createSharedLimiter(memoryLimiterStore())
    const { db } = fakeDb()
    for (let i = 0; i < 1500; i++) await handleEnrol(req('/api/agent/enrol', '{}'), { ...deps(db).d, limiter })
    const real = await handleEnrol(req('/api/agent/enrol', { protocol: 1, token: newEnrolmentToken(), computer_name: 'PC', agent_version: '1' }), { ...deps(db).d, limiter })
    expect(real.status).toBe(200)
    expect(Object.keys(LIMITS)).not.toContain('agent_enrol_all')
  })

  it('I-1 / M-3: a date the database cannot read is a 400 (never retried), from the schema and from the database answer', async () => {
    for (const bad of ['2026-02-30T00:00:00Z', '2026-10-22T25:00:00Z']) {
      const { db, calls } = fakeDb()
      const res = await handleCheckin(req('/api/agent/checkin', checkinBody({ doc: { ...sampleDocument(), collected_at: bad } }), auth), deps(db).d)
      expect(res.status, bad).toBe(400)
      expect(calls.map((c) => c.fn)).toEqual(['agent_authenticate'])
    }
    for (const code of ['22007', '22008']) {
      const base = fakeDb()
      const db: AgentDb = { rpc: async (fn, args) => (fn === 'agent_checkin' ? { data: null, error: { code } } : base.db.rpc(fn, args)) }
      expect((await handleCheckin(req('/api/agent/checkin', checkinBody(), auth), deps(db).d)).status, code).toBe(400)
    }
  })

  it('M-9: a document called a full inventory must carry the inventory sections', async () => {
    const { db } = fakeDb()
    const health = sampleDocument({ kind: 'health' })
    const text = JSON.stringify(health)
    const body = { ...checkinBody(), telemetry: { kind: 'inventory', sha256: documentHash(text), document: text } }
    expect((await handleCheckin(req('/api/agent/checkin', body, auth), deps(db).d)).status).toBe(400)
    const inv = JSON.stringify({ ...sampleDocument({ kind: 'inventory' }), software: null })
    const ok = { ...checkinBody(), telemetry: { kind: 'inventory', sha256: documentHash(inv), document: inv } }
    expect((await handleCheckin(req('/api/agent/checkin', ok, auth), deps(db).d)).status).toBe(200)
  })

  it('I-1: fitDocument leaves out the application list, then the hotfixes, then the whole document, saying why', () => {
    const big = sampleDocument({ kind: 'inventory' })
    big.software = Array.from({ length: 2000 }, (_, i) => ({ name: `App "${i}" <x64> & ${'n'.repeat(80)}` }))
    const r = fitDocument(big as never)
    expect(r.trimmed).toEqual(['software'])
    expect(bodyBytesOf(JSON.stringify(r.doc))).toBeLessThanOrEqual(AGENT_SEND_LIMIT)
    expect((r.doc as { collection: { items: { section: string }[] } }).collection.items.filter((i) => i.section === 'software')).toHaveLength(1)
    expect(fitDocument(sampleDocument() as never).trimmed).toEqual([])
    expect(fitDocument({ ...big, software: null, extra: 'x'.repeat(300_000) } as never).doc).toBeNull()
    expect(AGENT_SEND_LIMIT).toBeLessThan(AGENT_BODY_LIMIT)
  })
})
