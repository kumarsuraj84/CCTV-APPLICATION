import { readFileSync } from 'node:fs'
import path from 'node:path'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AGENT_PATHS, bodyLimitRefusal } from '@/lib/web/body-limit'

// E-1 brief item 3: the agent routes need no browser session but still get the security headers, and never accept a browser cookie as
// authentication: the proxy answers them without looking up any session and removes every cookie before the route sees the request.
// Their body limit is 256 KB (from the declared length, before anything is read; the route caps while reading too).

const m = vi.hoisted(() => ({ sessionLookups: 0 }))
vi.mock('@supabase/ssr', () => ({
  createServerClient: () => {
    m.sessionLookups++
    return { auth: { getUser: async () => ({ data: { user: null } }), getSession: async () => ({ data: { session: null } }) }, from: () => ({}) }
  },
}))
vi.mock('@/lib/streams/registry', () => ({ revokeMediaSessions: async () => true }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))
vi.mock('@/lib/auth/auth-events', () => ({ recordAuthEvent: async () => true }))

const { proxy } = await import('@/proxy')
const ROOT = path.resolve(__dirname, '../..')

beforeEach(() => {
  vi.stubEnv('VERIFIED_USER_SECRET', 'activity-test-key-'.padEnd(48, 'x'))
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'http://10.0.0.47:3212')
  m.sessionLookups = 0
})
afterEach(() => vi.unstubAllEnvs())

const post = (p: string, headers: Record<string, string> = {}) =>
  proxy(new NextRequest(new URL(p, 'http://10.0.0.47:3212'), { method: 'POST', headers: { host: '10.0.0.47:3212', 'content-type': 'application/json', 'content-length': '2', ...headers }, body: '{}' }))

describe('the proxy and the agent routes', () => {
  it('passes the agent routes (W-1: and the asset download) through without a session lookup and without any cookie; the policy header is on the answer', async () => {
    for (const p of ['/api/agent/enrol', '/api/agent/checkin', '/api/agent/asset']) {
      const res = await post(p, { cookie: 'sb-localhost-auth-token=stolen; drishti-activity=x', authorization: 'Bearer x.y' })
      expect(res.status, p).toBe(200)
      expect(res.headers.get('location')).toBeNull()
      expect(m.sessionLookups).toBe(0)
      const overridden = (res.headers.get('x-middleware-override-headers') ?? '').split(',')
      expect(overridden).not.toContain('cookie')
      expect(res.headers.get('x-middleware-request-cookie')).toBeNull()
      // The device credential is passed on untouched.
      expect(res.headers.get('x-middleware-request-authorization')).toBe('Bearer x.y')
      expect(res.headers.get('content-security-policy')).toContain("default-src 'none'")
    }
  })

  it('any other /api/agent path is not public: it needs a signed-in person like every other route', async () => {
    const res = await post('/api/agent/anything')
    expect(m.sessionLookups).toBe(1)
    expect([302, 303, 307, 401]).toContain(res.status)
    expect([...AGENT_PATHS].sort()).toEqual(['/api/agent/artifact', '/api/agent/asset', '/api/agent/checkin', '/api/agent/enrol'])
  })

  it('the agent body limit is 256 KB by the declared length; a body without a length is refused', () => {
    const h = (len: string | null, chunked = false) => {
      const x = new Headers()
      if (len !== null) x.set('content-length', len)
      if (chunked) x.set('transfer-encoding', 'chunked')
      return x
    }
    expect(bodyLimitRefusal('POST', '/api/agent/checkin', h(String(256 * 1024)))).toBeNull()
    expect(bodyLimitRefusal('POST', '/api/agent/checkin', h(String(256 * 1024 + 1)))).toEqual({ status: 413, message: 'The request is too large.' })
    expect(bodyLimitRefusal('POST', '/api/agent/enrol', h(null, true))?.status).toBe(411)
  })

  it('the route files export POST only, read no cookie and use the agent\'s own database role', () => {
    for (const f of ['app/api/agent/enrol/route.ts', 'app/api/agent/checkin/route.ts', 'app/api/agent/asset/route.ts']) {
      const src = readFileSync(path.join(ROOT, f), 'utf8')
      expect(src.match(/export async function (\w+)/g), f).toEqual(['export async function POST'])
      expect(src, f).not.toMatch(/cookies\(|createClient\(|createAdminClient|SERVICE_ROLE/)
      expect(src, f).toContain('createAgentClient()')
    }
    // The service never reads a cookie either.
    expect(readFileSync(path.join(ROOT, 'lib/agent/service.ts'), 'utf8')).not.toMatch(/get\(['"]cookie|cookies\(/i)
  })
})
