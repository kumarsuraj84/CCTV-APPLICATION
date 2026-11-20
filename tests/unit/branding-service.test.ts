import { createHash, randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { bearerOf, checkinRequest, secretHash } from '@/lib/agent/protocol'
import { handleAsset, handleCheckin, type AgentDb, type AgentDeps } from '@/lib/agent/service'
import { publishProblem, type PublishInput } from '@/lib/branding/admin'
import { agentTooOldForBranding, brandingReport, deliveryStats, neededAssets, percentile, safeWallpaperPath, sanitiseBrandingReport, type DesiredBranding } from '@/lib/branding/protocol'

// W-1 brief item 2: the check-in carries the desired branding state out and the apply reports in; the asset route serves only the
// PC's own images. Without a database (a fake with the agent functions' answers): strict validation of the report, bounded sizes,
// the delivery hint, a failure that never fails the check-in, the asset route's refusals, and the editor's plain-word checks.

const ENDPOINT = randomUUID()
const SECRET = 'S'.repeat(20) + 'x'.repeat(23)
const SID = 'S-1-5-21-1111111111-2222222222-3333333333-1001'
const sid2 = 'S-1-5-21-1111111111-2222222222-3333333333-1002'
const VERSION = randomUUID()
const IMAGE = Buffer.from('a picture, really')
const IMAGE_SHA = createHash('sha256').update(IMAGE).digest('hex')
const desired: DesiredBranding = {
  version_id: VERSION, policy_id: randomUUID(), policy_version: 1, mode: 'default', published_at: '2026-11-20T10:00:00Z',
  wallpaper: { sha256: IMAGE_SHA, format: 'png', size_bytes: IMAGE.length, style: 'fill' }, screensaver: null, enforce: { max_attempts: 5, backoff_sec: 300 },
}

type Call = { fn: string; args: Record<string, unknown> }
function fakeDb(o: { desired?: unknown; desiredError?: boolean; hint?: number | null; asset?: Record<string, unknown>; auth?: boolean } = {}) {
  const calls: Call[] = []
  const db: AgentDb = {
    rpc: async (fn, args) => {
      calls.push({ fn, args })
      if (fn === 'agent_authenticate') return { data: { ok: o.auth ?? args.p_secret_hash === secretHash(SECRET) }, error: null }
      if (fn === 'agent_checkin') return { data: { ok: true, duplicate: false, telemetry: 'none', next_checkin_sec: 300, inventory_due: false, rotation_due: false }, error: null }
      if (fn === 'agent_branding_report') return { data: { ok: true, accepted: true, state: 'configuration_verified' }, error: null }
      if (fn === 'agent_branding_desired') {
        if (o.desiredError) return { data: null, error: { code: '57014' } }
        return { data: { ok: true, branding: o.desired === undefined ? desired : o.desired, checkin_hint_sec: o.hint === undefined ? 60 : o.hint }, error: null }
      }
      if (fn === 'agent_branding_asset') {
        if (o.auth === false) return { data: { ok: false }, error: null }
        return { data: o.asset ?? { ok: true, found: args.p_sha256 === IMAGE_SHA, format: 'png', size_bytes: IMAGE.length, data: IMAGE.toString('base64') }, error: null }
      }
      return { data: null, error: { code: '42883' } }
    },
  }
  return { db, calls }
}
const allow = { hit: async () => ({ allowed: true as const }) }
const deps = (db: AgentDb, o: Partial<AgentDeps> = {}) => {
  const logs: Record<string, unknown>[] = []
  return { d: { db: () => db, limiter: allow, log: (e: Record<string, unknown>) => logs.push(e), env: {}, ...o } as AgentDeps, logs }
}
const req = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`http://drishti.test${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) })
const auth = { Authorization: bearerOf(ENDPOINT, SECRET) }
const report = (sessions: unknown[] = []) => ({ version_id: VERSION, observed_at: '2026-11-20T10:00:05Z', endpoint: { state: 'staged' }, sessions })
const checkin = (extra: Record<string, unknown> = {}) => ({ protocol: 1, journal_id: randomUUID(), seq: 1, agent_version: '0.3.0', features: ['branding'], ...extra })
const session = { sid: SID, session_id: 2, session_kind: 'console', state: 'configuration_verified', observed_at: '2026-11-20T10:00:04Z',
  readback: { wallpaper_path: `C:\\ProgramData\\Drishti\\Agent\\assets\\${IMAGE_SHA}.png`, style: 'fill', saver: null, timeout_sec: 600, secure: false, active: false } }

describe('check-in: desired state out, apply reports in', () => {
  it('the answer carries the desired state; while a rollout is open the PC checks in at the delivery target', async () => {
    const { db, calls } = fakeDb()
    const res = await handleCheckin(req('/api/agent/checkin', checkin({ branding_report: report([session]) }), auth), deps(db).d)
    expect(res.status).toBe(200)
    const body = await res.json() as { branding: DesiredBranding; next_checkin_sec: number; commands: unknown[] }
    expect(body.branding).toEqual(desired)
    expect(body.next_checkin_sec).toBe(60)
    expect(body.commands).toEqual([])
    // The report goes in BEFORE the desired state is read (so a verification ends the rollout hint at once), both for this device only.
    expect(calls.map((c) => c.fn)).toEqual(['agent_authenticate', 'agent_checkin', 'agent_branding_report', 'agent_branding_desired'])
    for (const c of calls) expect(c.args.p_endpoint).toBe(ENDPOINT)
    expect(calls[2].args.p_report).toMatchObject({ version_id: VERSION, endpoint: { state: 'staged' }, sessions: [{ sid: SID, state: 'configuration_verified', readback: { wallpaper_path: `${IMAGE_SHA}.png` } }] })
  })

  it('no rollout open: the server\'s own interval; no policy: branding is null (the PC stops applying, nothing reverted)', async () => {
    const quiet = await handleCheckin(req('/api/agent/checkin', checkin(), auth), deps(fakeDb({ hint: null }).db).d)
    expect(await quiet.json()).toMatchObject({ next_checkin_sec: 300, branding: desired })
    const none = await handleCheckin(req('/api/agent/checkin', checkin(), auth), deps(fakeDb({ desired: null, hint: null }).db).d)
    expect(await none.json()).toMatchObject({ next_checkin_sec: 300, branding: null })
    // A hint below 60 s is never used.
    const low = await handleCheckin(req('/api/agent/checkin', checkin(), auth), deps(fakeDb({ hint: 5 }).db).d)
    expect((await low.json() as { next_checkin_sec: number }).next_checkin_sec).toBe(300)
  })

  it('a failure to read the desired state never fails the check-in: no branding field, the PC keeps its local cache', async () => {
    const { d, logs } = deps(fakeDb({ desiredError: true }).db)
    const res = await handleCheckin(req('/api/agent/checkin', checkin(), auth), d)
    expect(res.status).toBe(200)
    const body = await res.json() as Record<string, unknown>
    expect('branding' in body).toBe(false)
    expect(logs).toContainEqual(expect.objectContaining({ event: 'agent_branding_desired_failed', code: '57014' }))
  })

  it('C-1: a poison entry (an account NAME, an unknown state, a bad SID, a session id "x", an extra read-back field) is dropped; the check-in is accepted and the good entries are kept', async () => {
    const poison = [
      { ...session, sid: sid2, user_name: 'cashier1' }, { ...session, sid: sid2, state: 'done' }, { ...session, sid: 'cashier1' }, { ...session, sid: 'S-1-5-18' },
      { ...session, sid: sid2, session_id: 'x' }, { ...session, sid: sid2, readback: { ...session.readback, extra: 1 } },
    ]
    const { db, calls } = fakeDb()
    const { d, logs } = deps(db)
    const res = await handleCheckin(req('/api/agent/checkin', checkin({ branding_report: report([session, ...poison]) }), auth), d)
    expect(res.status).toBe(200)
    const sent = calls.find((c) => c.fn === 'agent_branding_report')!.args.p_report as { sessions: { sid: string }[] }
    expect(sent.sessions.map((s) => s.sid)).toEqual([SID])
    expect(logs).toContainEqual(expect.objectContaining({ event: 'agent_branding_report_refused', reason: 'entries', code: '6' }))
    expect(JSON.stringify(sent)).not.toMatch(/cashier1/)
  })

  it('C-1: a report whose envelope is wrong (unreal time, wrong endpoint state, not an object) is ignored; the check-in still counts', async () => {
    for (const b of [{ ...report(), observed_at: '2026-02-30T10:00:00Z' }, { ...report(), endpoint: { state: 'configuration_verified' } }, 'nonsense', 42, null]) {
      const { db, calls } = fakeDb()
      const res = await handleCheckin(req('/api/agent/checkin', checkin({ branding_report: b }), auth), deps(db).d)
      expect(res.status, JSON.stringify(b)).toBe(200)
      expect(calls.map((c) => c.fn)).toEqual(['agent_authenticate', 'agent_checkin', 'agent_branding_desired'])
    }
  })

  it('C-1 / I-4: an over-long or personal path is reduced to "other" before the check; a staged one to <sha256>.<ext>; a long reason is cut', async () => {
    const long = { ...session, sid: sid2, reason: 'r'.repeat(900), readback: { ...session.readback, wallpaper_path: `C:\\Users\\priya.sharma\\${'x'.repeat(700)}.jpg` } }
    const { report: r, dropped } = sanitiseBrandingReport(report([session, long]))
    expect(dropped).toBe(0)
    expect(r!.sessions!.map((s) => s.readback?.wallpaper_path)).toEqual([`${IMAGE_SHA}.png`, 'other'])
    expect(r!.sessions![1].reason).toHaveLength(500)
    expect(safeWallpaperPath(null)).toBeNull()
    // 65 good entries: the 65th is dropped (64 at most).
    expect(sanitiseBrandingReport(report(Array.from({ length: 65 }, () => session))).dropped).toBe(1)
    expect(brandingReport.safeParse(report([session])).success).toBe(true)
    expect(checkinRequest.safeParse(checkin({ branding_report: 'anything at all' })).success).toBe(true)
  })

  it('I-5: an agent that does not declare the branding feature (an E-1 agent) gets no desired state and no hint', async () => {
    const { db, calls } = fakeDb()
    const res = await handleCheckin(req('/api/agent/checkin', { protocol: 1, journal_id: randomUUID(), seq: 1, agent_version: '0.2.0' }, auth), deps(db).d)
    const body = await res.json() as Record<string, unknown>
    expect(res.status).toBe(200)
    expect('branding' in body).toBe(false)
    expect(body.next_checkin_sec).toBe(300)
    expect(calls.map((c) => c.fn)).toEqual(['agent_authenticate', 'agent_checkin'])
  })
  it('a stranger\'s report never reaches the database (authentication first)', async () => {
    const { db, calls } = fakeDb({ auth: false })
    const res = await handleCheckin(req('/api/agent/checkin', checkin({ branding_report: report([session]) }), auth), deps(db).d)
    expect(res.status).toBe(401)
    expect(calls.map((c) => c.fn)).toEqual(['agent_authenticate'])
  })
})

describe('asset route: only the PC\'s own images', () => {
  it('200 with exactly the bytes, their hash checked again; the hash and format in headers; never cached', async () => {
    const { db, calls } = fakeDb()
    const res = await handleAsset(req('/api/agent/asset', { protocol: 1, sha256: IMAGE_SHA }, auth), deps(db).d)
    expect(res.status).toBe(200)
    expect(Buffer.from(await res.arrayBuffer())).toEqual(IMAGE)
    expect(res.headers.get('x-drishti-sha256')).toBe(IMAGE_SHA)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('content-type')).toBe('application/octet-stream')
    // Review M-7: the device proves who it is before its download count is touched.
    expect(calls.map((c) => c.fn)).toEqual(['agent_authenticate', 'agent_branding_asset'])
    expect(calls[1]).toEqual({ fn: 'agent_branding_asset', args: { p_endpoint: ENDPOINT, p_secret_hash: secretHash(SECRET), p_sha256: IMAGE_SHA } })
  })

  it('another PC\'s image, a made-up hash: the same 404; a bad credential: 401; bytes that do not match: never sent', async () => {
    expect((await handleAsset(req('/api/agent/asset', { protocol: 1, sha256: 'c'.repeat(64) }, auth), deps(fakeDb().db).d)).status).toBe(404)
    expect((await handleAsset(req('/api/agent/asset', { protocol: 1, sha256: IMAGE_SHA }, auth), deps(fakeDb({ auth: false }).db).d)).status).toBe(401)
    expect((await handleAsset(req('/api/agent/asset', { protocol: 1, sha256: IMAGE_SHA }), deps(fakeDb().db).d)).status).toBe(401)
    const lying = fakeDb({ asset: { ok: true, found: true, format: 'png', data: Buffer.from('other bytes').toString('base64') } })
    expect((await handleAsset(req('/api/agent/asset', { protocol: 1, sha256: IMAGE_SHA }, auth), deps(lying.db).d)).status).toBe(503)
  })

  it('strict request: protocol and a 64-hex hash only; a path or an extra field is a 400 before any image is read', async () => {
    for (const b of [{ protocol: 1, sha256: '../../etc/passwd' }, { protocol: 1, sha256: IMAGE_SHA, path: 'x' }, { protocol: 2, sha256: IMAGE_SHA }, 'nonsense']) {
      const { db, calls } = fakeDb()
      expect((await handleAsset(req('/api/agent/asset', b, auth), deps(db).d)).status).toBe(400)
      expect(calls.map((c) => c.fn)).toEqual(['agent_authenticate'])
    }
  })

  it('M-7: a stranger never touches a device\'s download count; the per-device download limit answers 429 for the device itself', async () => {
    const counted: string[] = []
    const watch = { hit: async (name: string) => { counted.push(name); return { allowed: true as const } } }
    await handleAsset(req('/api/agent/asset', { protocol: 1, sha256: IMAGE_SHA }, auth), deps(fakeDb({ auth: false }).db, { limiter: watch as never }).d)
    expect(counted).not.toContain('agent_asset')
    const limiter = { hit: async (name: string) => (name === 'agent_asset' ? { allowed: false as const, reason: 'limited' as const, retryAfterSec: 60 } : { allowed: true as const }) }
    const res = await handleAsset(req('/api/agent/asset', { protocol: 1, sha256: IMAGE_SHA }, auth), deps(fakeDb().db, { limiter: limiter as never }).d)
    expect(res.status).toBe(429)
  })
})

describe('fix round 2 (re-review N-1, M-R3)', () => {
  it('N-1: the agent declares branding in the X-Drishti-Features header (no body field needed); without it, no desired state', async () => {
    const plain = { protocol: 1, journal_id: randomUUID(), seq: 1, agent_version: '0.3.0' }
    const { db, calls } = fakeDb()
    const res = await handleCheckin(req('/api/agent/checkin', plain, { ...auth, 'X-Drishti-Features': 'branding' }), deps(db).d)
    expect((await res.json() as { branding: unknown }).branding).toEqual(desired)
    expect(calls.map((c) => c.fn)).toContain('agent_branding_desired')
    const other = fakeDb()
    await handleCheckin(req('/api/agent/checkin', plain, { ...auth, 'X-Drishti-Features': 'something-else' }), deps(other.db).d)
    expect(other.calls.map((c) => c.fn)).not.toContain('agent_branding_desired')
  })

  it('M-R3: agent versions older than 0.3.0 are named too old for branding; newer or unknown ones are not', () => {
    expect(['0.2.0', '0.2.9', '0.1.5'].map(agentTooOldForBranding)).toEqual([true, true, true])
    expect(['0.3.0', '0.3.1', '1.0.0', null, 'dev'].map(agentTooOldForBranding)).toEqual([false, false, false, false, false])
  })
})

describe('asset route: bounded memory (fix round 1, review M-6)', () => {
  it('only N images are served at the same time; the next one answers 503 with Retry-After and is served once one finished', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => { release = r })
    const { db } = fakeDb()
    const slow: AgentDb = { rpc: async (fn, args) => { if (fn === 'agent_branding_asset') await gate; return db.rpc(fn, args) } }
    const d = deps(slow, { assetConcurrency: 2 }).d
    const ask = () => handleAsset(req('/api/agent/asset', { protocol: 1, sha256: IMAGE_SHA }, auth), d)
    const first = [ask(), ask()]
    await new Promise((r) => setTimeout(r, 20))
    const third = await ask()
    expect(third.status).toBe(503)
    expect(third.headers.get('retry-after')).toBe('15')
    release()
    expect((await Promise.all(first)).map((r) => r.status)).toEqual([200, 200])
    expect((await ask()).status).toBe(200)
  })
})

describe('the protocol helpers and the editor\'s checks', () => {
  it('the images a version needs: wallpaper first, the slideshow after, each hash once', () => {
    const d = { ...desired, screensaver: { saver: 'photos' as const, timeout_sec: 600, secure: true, slideshow: [{ sha256: 'b'.repeat(64), format: 'jpg' as const, size_bytes: 1 }, { sha256: IMAGE_SHA, format: 'png' as const, size_bytes: 1 }] } }
    expect(neededAssets(d).map((a) => a.sha256.slice(0, 2))).toEqual([IMAGE_SHA.slice(0, 2), 'bb'])
    expect(neededAssets(null)).toEqual([])
  })

  it('measured delivery: p50 / p95 of online endpoints only, from the time the version became desired', () => {
    expect(percentile([], 50)).toBeNull()
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3)
    expect(percentile(Array.from({ length: 100 }, (_, i) => i + 1), 95)).toBe(95)
    const at = (s: number) => new Date(Date.parse('2026-11-20T10:00:00Z') + s * 1000).toISOString()
    const rows = [
      { effective_at: at(0), online_at_publish: true, received_at: at(30), staged_at: at(35), verified_at: at(40) },
      { effective_at: at(0), online_at_publish: true, received_at: at(50), staged_at: at(60), verified_at: null },
      { effective_at: at(0), online_at_publish: false, received_at: at(86400), staged_at: at(86400), verified_at: at(86400) },
    ]
    expect(deliveryStats(rows)).toEqual({ count: 2, received: { p50: 30, p95: 50 }, staged: { p50: 35, p95: 60 }, verified: { p50: 40, p95: 40 }, verifiedCount: 1 })
  })

  it('the editor refuses in plain words before the database: no scope, no content, a custom .scr, a slideshow without pictures', () => {
    const ok: PublishInput = { policyId: null, name: 'Store wallpaper', scopeKind: 'location', scopeId: randomUUID(), mode: 'default', wallpaperAssetId: randomUUID(), style: 'fill', saver: null, timeoutSec: null, secure: null, slideshow: [], note: null }
    expect(publishProblem(ok)).toBeNull()
    expect(publishProblem({ ...ok, scopeId: null })).toMatch(/Choose the region, cluster, location or computer/)
    expect(publishProblem({ ...ok, wallpaperAssetId: null })).toMatch(/Choose a wallpaper, a screensaver, or both/)
    expect(publishProblem({ ...ok, saver: 'custom.scr' as never, timeoutSec: 600, secure: true })).toMatch(/custom \.scr is an executable package/)
    expect(publishProblem({ ...ok, saver: 'photos', timeoutSec: 600, secure: true, slideshow: [] })).toMatch(/1 to 10 images/)
    expect(publishProblem({ ...ok, saver: 'blank', timeoutSec: 30, secure: true })).toMatch(/1 to 120 minutes/)
    expect(publishProblem({ ...ok, name: '' })).toMatch(/Give the policy a name/)
    expect(publishProblem({ ...ok, scopeKind: 'organization', scopeId: null })).toBeNull()
  })
})
