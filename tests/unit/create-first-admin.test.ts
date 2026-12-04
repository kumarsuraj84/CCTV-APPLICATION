import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// DW-2 fix round 1 (review DW2-R7): scripts/create-first-admin.mjs claims the first super administrator in the database first
// (first_owner_claim, migration 20261021000070) and completes a run that stopped half way when it is run again. Here the API site is a
// small fake of PostgREST and Auth on 127.0.0.1 (no database, nothing else contacted): the claim, the user, the profile and the grants
// are kept in memory, and a grant can be made to fail once.

const SCRIPT = path.resolve(__dirname, '../../scripts/create-first-admin.mjs')
const run = promisify(execFile)

type State = {
  claimed: string | null
  ownerExistsBefore: boolean
  orgs: { id: string; name: string; slug: string }[]
  users: { id: string; email: string; password: string }[]
  profiles: { id: string; org_id: string; email: string; role: string; must_reset_password: boolean }[]
  grants: Set<string>
  failGrantOnce: boolean
  calls: string[]
}
let state: State
const fresh = (): State => ({ claimed: null, ownerExistsBefore: false, orgs: [], users: [], profiles: [], grants: new Set(), failGrantOnce: false, calls: [] })

let server: Server
let dir: string
let envFile: string

const body = (req: IncomingMessage) => new Promise<string>((resolve) => {
  let b = ''
  req.on('data', (c) => (b += c))
  req.on('end', () => resolve(b))
})
const send = (res: ServerResponse, status: number, value?: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(value === undefined ? '' : JSON.stringify(value))
}
/** PostgREST answers an object for Accept: application/vnd.pgrst.object+json, else an array. */
const rows = (req: IncomingMessage, res: ServerResponse, list: unknown[]) => {
  if (String(req.headers.accept ?? '').includes('vnd.pgrst.object')) {
    if (list.length !== 1) return send(res, 406, { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' })
    return send(res, 200, list[0])
  }
  return send(res, 200, list)
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://x')
  const text = await body(req)
  const json = text ? JSON.parse(text) : null
  state.calls.push(`${req.method} ${url.pathname}`)
  const p = url.pathname
  if (p === '/rest/v1/profiles' && req.method === 'GET') {
    const role = url.searchParams.get('role')?.replace(/^eq\./, '')
    const id = url.searchParams.get('id')?.replace(/^eq\./, '')
    let list = state.profiles.filter((x) => (!role || x.role === role) && (!id || x.id === id))
    if (role === 'platform_owner' && state.ownerExistsBefore) list = [...list, { id: 'someone-else', org_id: 'o', email: 'other@example.test', role: 'platform_owner', must_reset_password: false }]
    return rows(req, res, list)
  }
  if (p === '/rest/v1/profiles' && req.method === 'POST') {
    state.profiles.push({ ...json, must_reset_password: json.must_reset_password === true })
    return send(res, 201)
  }
  if (p === '/rest/v1/organizations' && req.method === 'GET') {
    const slug = url.searchParams.get('slug')?.replace(/^eq\./, '')
    return rows(req, res, state.orgs.filter((o) => o.slug === slug))
  }
  if (p === '/rest/v1/organizations' && req.method === 'POST') {
    const o = { id: `org-${state.orgs.length + 1}`, name: json.name, slug: json.slug }
    state.orgs.push(o)
    return rows(req, res, [o])
  }
  if (p === '/rest/v1/rpc/first_owner_claim') {
    const email = String(json.p_email).toLowerCase()
    if (state.claimed) return send(res, 200, state.claimed === email ? 'resume' : 'taken')
    if (state.ownerExistsBefore || state.profiles.some((x) => x.role === 'platform_owner')) return send(res, 200, 'exists')
    state.claimed = email
    return send(res, 200, 'claimed')
  }
  if (p === '/rest/v1/rpc/grant_access') {
    if (state.failGrantOnce) {
      state.failGrantOnce = false
      return send(res, 500, { code: 'XX000', message: 'simulated grant failure' })
    }
    let added = 0
    for (const g of json.p_grants as { capability: string }[]) if (!state.grants.has(g.capability)) { state.grants.add(g.capability); added++ }
    return send(res, 200, { added })
  }
  if (p === '/rest/v1/rpc/grant_platform_owner_all') {
    const had = state.grants.has('*all*')
    state.grants.add('*all*')
    return send(res, 200, had ? 0 : 7)
  }
  if (p === '/auth/v1/admin/users' && req.method === 'GET') return send(res, 200, { users: state.users.map(({ id, email }) => ({ id, email })), aud: 'authenticated' })
  if (p === '/auth/v1/admin/users' && req.method === 'POST') {
    const u = { id: `00000000-0000-4000-8000-00000000000${state.users.length + 1}`, email: json.email, password: json.password }
    state.users.push(u)
    return send(res, 200, { id: u.id, email: u.email })
  }
  const m = /^\/auth\/v1\/admin\/users\/([^/]+)$/.exec(p)
  if (m && req.method === 'PUT') {
    const u = state.users.find((x) => x.id === m[1])
    if (!u) return send(res, 404, { msg: 'not found' })
    if (json.password) u.password = json.password
    return send(res, 200, { id: u.id, email: u.email })
  }
  return send(res, 404, { message: `no route ${req.method} ${p}` })
}

beforeAll(async () => {
  server = createServer((req, res) => void handle(req, res))
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  dir = mkdtempSync(path.join(os.tmpdir(), 'drishti-first-admin-'))
  envFile = path.join(dir, 'web.env')
  writeFileSync(envFile, `SUPABASE_URL=http://127.0.0.1:${(server.address() as AddressInfo).port}\nSUPABASE_SERVICE_ROLE_KEY=not-a-real-key\n`)
})
afterAll(async () => {
  await new Promise((r) => server.close(r))
  rmSync(dir, { recursive: true, force: true })
})

const admin = async (email = 'it.admin@example.test', extra: string[] = []) => {
  try {
    const r = await run(process.execPath, [SCRIPT, '--env-file', envFile, '--email', email, '--name', 'IT Admin', ...extra], { encoding: 'utf8', timeout: 30_000 })
    return { code: 0, out: `${r.stdout}${r.stderr}` }
  } catch (e) {
    const x = e as { code?: number; stdout?: string; stderr?: string }
    return { code: x.code ?? 1, out: `${x.stdout ?? ''}${x.stderr ?? ''}` }
  }
}

describe('create-first-admin (DW-2 fix round 1, R7)', () => {
  it('a run that stops at the grants is completed by running it again; a third run says it is complete; the dry run writes nothing', async () => {
    state = fresh()
    const dry = await admin('it.admin@example.test', ['--dry-run'])
    expect(dry.code, dry.out).toBe(0)
    expect(dry.out).toMatch(/Dry run \(nothing written\): would claim the first super administrator for it\.admin@example\.test/)
    expect(state.claimed).toBeNull()
    expect(state.calls.filter((c) => c.startsWith('POST') || c.startsWith('PUT'))).toEqual([])

    state.failGrantOnce = true
    const first = await admin()
    expect(first.code).toBe(1)
    expect(first.out).toMatch(/the access could not be granted: simulated grant failure\. Run the same command again: it completes what is missing\./)
    expect(state.claimed).toBe('it.admin@example.test')
    expect(state.users).toHaveLength(1)
    expect(state.profiles).toHaveLength(1)
    const firstPassword = state.users[0].password

    const second = await admin()
    expect(second.code, second.out).toBe(0)
    expect(second.out).toMatch(/Completing the setup of it\.admin@example\.test/)
    expect(second.out).toMatch(/a new one-time password is set/)
    expect(second.out).toMatch(/Super administrator completed: it\.admin@example\.test \(00000000-0000-4000-8000-000000000001\)/)
    expect(state.users).toHaveLength(1) // the same user, not a second one
    expect(state.profiles).toHaveLength(1)
    expect(state.orgs).toHaveLength(1)
    expect(state.users[0].password).not.toBe(firstPassword) // the first one-time password was never handed over
    expect(state.grants.has('admin.users') && state.grants.has('*all*')).toBe(true)

    // The person has chosen their own password: a re-run changes nothing and never resets it.
    state.profiles[0].must_reset_password = false
    const own = state.users[0].password
    const third = await admin()
    expect(third.code, third.out).toBe(0)
    expect(third.out).toMatch(/Already complete: it\.admin@example\.test \(00000000-0000-4000-8000-000000000001\) is the super administrator of CityKart with every right/)
    expect(state.users[0].password).toBe(own)
    expect(state.calls.filter((c) => c.startsWith('PUT')).length).toBe(1)
  })

  it('another address after a claim, or an existing super administrator, is refused with nothing changed', async () => {
    state = fresh()
    expect((await admin('first@example.test')).code).toBe(0)
    const users = state.users.length
    const other = await admin('second@example.test')
    expect(other.code).toBe(1)
    expect(other.out).toMatch(/A super administrator exists already|claimed for another e-mail address/)
    expect(state.users).toHaveLength(users)

    state = fresh()
    state.ownerExistsBefore = true
    const exists = await admin('new@example.test')
    expect(exists.code).toBe(1)
    expect(exists.out).toMatch(/A super administrator exists already: make further administrators in the app/)
    expect(state.calls.filter((c) => c.startsWith('POST') || c.startsWith('PUT'))).toEqual([])
  })

  it('a claim taken by another address (an earlier run that stopped before its profile) is refused by the database answer', async () => {
    state = fresh()
    state.claimed = 'first@example.test'
    const r = await admin('second@example.test')
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/The first super administrator was claimed for another e-mail address/)
    expect(state.users).toHaveLength(0)
  })
})
