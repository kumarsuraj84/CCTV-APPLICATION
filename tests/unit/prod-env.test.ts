import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { insideDir, PRODUCTION_FILES, productionEnvFiles } from '@/scripts/lib/prod-env.mjs'
import { peekClaims } from '@/scripts/lib/service-jwt.mjs'
import { startupProblems } from '@/lib/startup-checks'

// P5.4 brief item 3: `node scripts/gen-secrets.mjs --production --out-dir <folder>` writes the production env skeleton — one file per
// Windows service (web.env, worker.env, gateway.env, go2rtc.env) with only that service's lines — to a folder the operator chooses,
// never inside the repository, never over an existing file, and prints names only. Shared values (the video token secret of the web
// app and the gateway, go2rtc's login) are the same in every file; everything else is one value per purpose.

const SCRIPT = path.resolve(__dirname, '../../scripts/gen-secrets.mjs')
const REPO = path.resolve(__dirname, '../..')
const JWT = 'test-only-jwt-secret-that-is-long-enough-for-hs256'
let dir: string
let record: string
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'drishti-prod-env-'))
  record = path.join(dir, 'acl-record.jsonl')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const parse = (text: string) => Object.fromEntries(text.split(/\r?\n/).filter((l) => /^[A-Z0-9_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
const run = (...args: string[]) =>
  execFileSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { ...process.env, GEN_TEST_JWT: JWT, DRISHTI_ACL_RECORD: record }, stdio: ['ignore', 'pipe', 'pipe'] })

describe('production env skeleton (P5.4)', () => {
  it('one file per service, each with only its own lines; shared values equal, the others distinct', () => {
    const files = productionEnvFiles({ jwtSecret: JWT })
    expect(Object.keys(files).sort()).toEqual(['gateway.env', 'go2rtc.env', 'web.env', 'worker.env'])
    const web = parse(files['web.env'])
    const worker = parse(files['worker.env'])
    const gateway = parse(files['gateway.env'])
    const go2rtc = parse(files['go2rtc.env'])
    for (const f of [web, worker, gateway]) expect(f.DRISHTI_ENV).toBe('production')
    // Only the web app holds the full service key line (left for the operator: it comes from the project, not from here).
    expect('SUPABASE_SERVICE_ROLE_KEY' in web).toBe(true)
    expect(web.SUPABASE_SERVICE_ROLE_KEY).toBe('')
    for (const f of [worker, gateway, go2rtc]) expect('SUPABASE_SERVICE_ROLE_KEY' in f).toBe(false)
    // Each process its own database key, for its own role.
    expect(peekClaims(web.SUPABASE_APP_WEB_KEY)?.role).toBe('app_web')
    expect(peekClaims(web.SUPABASE_MEDIA_SERVICE_KEY)?.role).toBe('media_service')
    expect(peekClaims(worker.SUPABASE_MONITOR_WORKER_KEY)?.role).toBe('monitor_worker')
    expect(peekClaims(gateway.SUPABASE_VIDEO_GATEWAY_KEY)?.role).toBe('video_gateway')
    expect('SUPABASE_MONITOR_WORKER_KEY' in web || 'SUPABASE_APP_WEB_KEY' in gateway || 'SUPABASE_VIDEO_GATEWAY_KEY' in worker).toBe(false)
    // Shared values are the same; go2rtc gets its login and nothing else.
    expect(gateway.STREAM_TOKEN_SECRET).toBe(web.STREAM_TOKEN_SECRET)
    expect(gateway.GO2RTC_API_PASSWORD).toBe(web.GO2RTC_API_PASSWORD)
    expect(go2rtc).toEqual({ GO2RTC_API_USERNAME: 'drishti', GO2RTC_API_PASSWORD: web.GO2RTC_API_PASSWORD })
    // Loopback binding of the services behind the one https address (runbook-tls.md).
    expect(web.HOSTNAME).toBe('127.0.0.1')
    expect(web.PORT).toBe('3212')
    expect(gateway.GATEWAY_HOST).toBe('127.0.0.1')
    // P5.4 fix round 3 (P5.5): the gateway believes one proxy hop (Caddy) for its per-address limits, as the web app does.
    expect(gateway.TRUSTED_PROXY_HOPS).toBe('1')
    expect(web.TRUSTED_PROXY_HOPS).toBe('1')
    // P5.4 fix round 5 (final-fix-Y review R5): the server asks the gateway on this computer, never through the TLS proxy.
    expect(web.GATEWAY_HEALTH_URL).toBe('http://127.0.0.1:3412')
    expect(readFileSync(path.resolve(__dirname, '../../deploy/production.env.example'), 'utf8')).toMatch(/^GATEWAY_HEALTH_URL=http:\/\/127\.0\.0\.1:3412$/m)
    const example = readFileSync(path.resolve(__dirname, '../../deploy/production.env.example'), 'utf8')
    expect(example.slice(example.indexOf('# ── Gateway'))).toMatch(/^TRUSTED_PROXY_HOPS=1$/m)
    const secrets = Object.entries(web).filter(([k]) => /SECRET$|PASSWORD$/.test(k)).map(([, v]) => v)
    expect(new Set(secrets).size).toBe(secrets.length)
  })

  it('what it writes passes the production start-up check once the operator has filled the addresses', () => {
    const files = productionEnvFiles({ jwtSecret: JWT })
    const fill = { NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_SERVICE_ROLE_KEY: 'x', NEXT_PUBLIC_APP_URL: 'https://drishti.example.test', GATEWAY_ALLOWED_ORIGINS: 'https://drishti.example.test' }
    expect(startupProblems('web', { ...parse(files['web.env']), ...fill }).problems).toEqual([])
    expect(startupProblems('worker', { ...parse(files['worker.env']), ...fill, SUPABASE_SERVICE_ROLE_KEY: '' }).problems).toEqual([])
    expect(startupProblems('gateway', { ...parse(files['gateway.env']), ...fill, SUPABASE_SERVICE_ROLE_KEY: '' }).problems).toEqual([])
  })

  it('without the project JWT secret the database key lines stay empty (and say so)', () => {
    const web = parse(productionEnvFiles({})['web.env'])
    expect(web.SUPABASE_APP_WEB_KEY).toBe('')
    expect(web.STREAM_TOKEN_SECRET.length).toBeGreaterThanOrEqual(43)
  })

  it('PRODUCTION_FILES names exactly the four services', () => {
    expect(Object.keys(PRODUCTION_FILES).sort()).toEqual(['gateway.env', 'go2rtc.env', 'web.env', 'worker.env'])
  })

  it('insideDir: the repository and anything under it is inside; a sibling or another drive is not', () => {
    expect(insideDir(REPO, REPO)).toBe(true)
    expect(insideDir(path.join(REPO, 'deploy', 'x'), REPO)).toBe(true)
    expect(insideDir(path.join(REPO, '..', 'elsewhere'), REPO)).toBe(false)
    expect(insideDir(dir, REPO)).toBe(false)
  })

  it('the script writes the four files to the chosen folder, prints names only, and never overwrites', () => {
    const out = run('--production', '--out-dir', dir, '--jwt-secret-env', 'GEN_TEST_JWT')
    for (const f of ['web.env', 'worker.env', 'gateway.env', 'go2rtc.env']) expect(existsSync(path.join(dir, f)), f).toBe(true)
    const web = parse(readFileSync(path.join(dir, 'web.env'), 'utf8'))
    for (const [k, v] of Object.entries(web)) if (v.length >= 16) expect(out, k).not.toContain(v)
    expect(out).toContain('web.env')
    expect(out).toMatch(/-Action Install/)
    // Never over an existing file.
    writeFileSync(path.join(dir, 'worker.env'), 'MINE=1\n')
    expect(() => run('--production', '--out-dir', dir, '--jwt-secret-env', 'GEN_TEST_JWT')).toThrow()
    expect(readFileSync(path.join(dir, 'worker.env'), 'utf8')).toBe('MINE=1\n')
  })

  // P5.4 fix round 3 (the owner's antivirus): here the locks are recorded, not made (DRISHTI_ACL_RECORD, honoured under the temp
  // folder only); the real access lists (no inherited entry, no Users, a rotation keeping the file's rules, the locked work folder) are
  // checked by tests/windows-lab/prod-env.lab.test.ts on the server.
  it.skipIf(process.platform !== 'win32')('Windows: every folder made for the env files is locked at once, top down, and every file before its secret', () => {
    const top = path.join(dir, 'Drishti')
    const out = path.join(top, 'nested', 'config')
    run('--production', '--out-dir', out, '--jwt-secret-env', 'GEN_TEST_JWT')
    const locks = readFileSync(record, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l) as { lock: string; folder: boolean })
    expect(locks.slice(0, 3)).toEqual([top, path.join(top, 'nested'), out].map((p) => ({ lock: p, folder: true })))
    for (const f of ['web.env', 'worker.env', 'gateway.env', 'go2rtc.env']) expect(locks.some((l) => !l.folder && path.basename(l.lock).startsWith(f)), f).toBe(true)
  })

  it('the recording is refused outside the temporary folder, so it can never leave a real env file open', async () => {
    const { lockPath } = await import('@/scripts/lib/win-acl.mjs')
    const before = process.env.DRISHTI_ACL_RECORD
    process.env.DRISHTI_ACL_RECORD = record
    try {
      if (process.platform === 'win32') expect(() => lockPath(path.join(REPO, 'deploy', 'x.env'))).toThrow(/temporary folder only/)
      else expect(lockPath(path.join(REPO, 'deploy', 'x.env'))).toBeUndefined()
    } finally {
      if (before === undefined) delete process.env.DRISHTI_ACL_RECORD
      else process.env.DRISHTI_ACL_RECORD = before
    }
  })

  // Re-review M-new-7: elevation from the token's integrity level (whoami /groups), not from `net session`.
  it('isElevated reads the high mandatory level from whoami /groups', async () => {
    const { isElevated } = await import('@/scripts/lib/win-acl.mjs')
    expect(isElevated('"Mandatory Label\\High Mandatory Level","Label","S-1-16-12288",""')).toBe(true)
    expect(isElevated('"Mandatory Label\\System Mandatory Level","Label","S-1-16-16384",""')).toBe(true)
    expect(isElevated('"Mandatory Label\\Medium Mandatory Level","Label","S-1-16-8192",""\r\n"BUILTIN\\Administrators","Alias","S-1-5-32-544","Group used for deny only"')).toBe(false)
    expect(isElevated('')).toBe(false)
  })

  it('the script refuses a folder inside the repository, writing nothing', () => {
    const target = path.join(REPO, 'deploy', 'p54-should-not-exist')
    expect(() => run('--production', '--out-dir', target)).toThrow()
    expect(existsSync(target)).toBe(false)
    expect(() => run('--production')).toThrow() // --out-dir is required
  })
})

// DW-2: a plain PostgreSQL server without the Supabase stack: --data-services adds postgrest.env and auth.env (the services
// DrishtiPostgrest and DrishtiAuth), one JWT secret shared by PostgREST, Auth and every key, the anon and service_role keys and the
// loopback API address filled into the app's files, and new passwords for the two database logins (inside the files only).
describe('data services (DW-2)', () => {
  it('dataServiceSettings: the two env files, the keys and addresses, loopback only, one JWT secret', async () => {
    const { dataServiceSettings, DATA_SERVICE_PORTS } = await import('@/scripts/lib/prod-env.mjs')
    const ds = dataServiceSettings({ jwtSecret: JWT, dbHost: '10.0.0.205', dbPort: 5432, dbName: 'ckdrishti', publicUrl: 'https://drishti.example.test' })
    const rest = parse(ds.files['postgrest.env'])
    const auth = parse(ds.files['auth.env'])
    expect(rest.PGRST_JWT_SECRET).toBe(JWT)
    expect(auth.GOTRUE_JWT_SECRET).toBe(JWT)
    expect(rest.PGRST_SERVER_HOST).toBe('127.0.0.1')
    expect(auth.GOTRUE_API_HOST).toBe('127.0.0.1')
    expect(rest.PGRST_SERVER_PORT).toBe(String(DATA_SERVICE_PORTS.rest))
    expect(auth.GOTRUE_API_PORT).toBe(String(DATA_SERVICE_PORTS.auth))
    expect(rest.PGRST_DB_URI).toMatch(/^postgres:\/\/authenticator:[A-Za-z0-9_-]{43}@10\.0\.0\.205:5432\/ckdrishti$/)
    expect(auth.GOTRUE_DB_DATABASE_URL).toMatch(/^postgres:\/\/drishti_auth:[A-Za-z0-9_-]{43}@10\.0\.0\.205:5432\/ckdrishti$/)
    expect(rest.PGRST_DB_URI.split(':')[2]).not.toBe(auth.GOTRUE_DB_DATABASE_URL.split(':')[2])
    expect(auth.GOTRUE_SITE_URL).toBe('https://drishti.example.test')
    expect(auth.GOTRUE_DISABLE_SIGNUP).toBe('true')
    expect(auth.GOTRUE_MFA_TOTP_VERIFY_ENABLED).toBe('true')
    expect(ds.set.SUPABASE_URL).toBe(`http://127.0.0.1:${DATA_SERVICE_PORTS.api}`)
    expect(ds.set.NEXT_PUBLIC_SUPABASE_URL).toBe(ds.set.SUPABASE_URL)
    expect(peekClaims(ds.set.NEXT_PUBLIC_SUPABASE_ANON_KEY)?.role).toBe('anon')
    expect(peekClaims(ds.set.SUPABASE_SERVICE_ROLE_KEY)?.role).toBe('service_role')
    expect(ds.logins).toEqual(['authenticator', 'drishti_auth'])
    // A generated JWT secret when none is given; plain values only for the host, port and name.
    expect(dataServiceSettings({}).jwtSecret.length).toBeGreaterThanOrEqual(43)
    expect(() => dataServiceSettings({ dbName: 'ck; drop' })).toThrow()
    expect(() => dataServiceSettings({ dbHost: 'a b' })).toThrow()
  })

  it('the app files filled with them pass the production start-up check', async () => {
    const { dataServiceSettings } = await import('@/scripts/lib/prod-env.mjs')
    const ds = dataServiceSettings({ jwtSecret: JWT, publicUrl: 'https://drishti.example.test' })
    const files = productionEnvFiles({ jwtSecret: JWT, set: ds.set })
    const web = parse(files['web.env'])
    expect(web.SUPABASE_SERVICE_ROLE_KEY).toBe(ds.set.SUPABASE_SERVICE_ROLE_KEY)
    expect(web.NEXT_PUBLIC_APP_URL).toBe('https://drishti.example.test')
    expect(startupProblems('web', web).problems).toEqual([])
    expect(startupProblems('worker', parse(files['worker.env'])).problems).toEqual([])
    expect(startupProblems('gateway', parse(files['gateway.env'])).problems).toEqual([])
  })

  it('the script writes six files with --data-services, prints names only, and never overwrites', () => {
    const out = run('--production', '--data-services', '--out-dir', dir, '--db-host', '10.0.0.205', '--db-name', 'ckdrishti', '--public-url', 'https://drishti.example.test')
    for (const f of ['web.env', 'worker.env', 'gateway.env', 'go2rtc.env', 'postgrest.env', 'auth.env']) expect(existsSync(path.join(dir, f)), f).toBe(true)
    for (const f of ['web.env', 'postgrest.env', 'auth.env']) {
      for (const [k, v] of Object.entries(parse(readFileSync(path.join(dir, f), 'utf8')))) if (/SECRET|_KEY$|PASSWORD|_URI$|DATABASE_URL/.test(k) && v) expect(out, `${f} ${k}`).not.toContain(v)
    }
    const rest = parse(readFileSync(path.join(dir, 'postgrest.env'), 'utf8'))
    const web = parse(readFileSync(path.join(dir, 'web.env'), 'utf8'))
    expect(peekClaims(web.SUPABASE_APP_WEB_KEY)?.role).toBe('app_web')
    expect(rest.PGRST_JWT_SECRET.length).toBeGreaterThanOrEqual(43)
    expect(out).toMatch(/authenticator and drishti_auth/)
    expect(() => run('--production', '--data-services', '--out-dir', dir)).toThrow()
    expect(() => run('--production', '--data-services', '--out-dir', path.join(dir, 'x'), '--public-url', 'http://plain.example')).toThrow()
  })
  it('fix round 1 (R5): --rotate-service-keys: new anon and service_role keys under the same JWT secret, in place, names and dates only', async () => {
    const { rotateApiKeysText, envValue } = await import('@/scripts/lib/prod-env.mjs')
    run('--production', '--data-services', '--out-dir', dir, '--db-host', '10.0.0.205', '--db-name', 'ckdrishti', '--public-url', 'https://drishti.example.test')
    const webFile = path.join(dir, 'web.env')
    const before = readFileSync(webFile, 'utf8')
    const old = parse(before)
    const secret = parse(readFileSync(path.join(dir, 'postgrest.env'), 'utf8')).PGRST_JWT_SECRET
    // A dry run writes nothing.
    const dry = run('--rotate-service-keys', '--config-dir', dir, '--dry-run')
    expect(dry).toMatch(/Dry run \(nothing written\): would replace NEXT_PUBLIC_SUPABASE_ANON_KEY \(valid until \d{4}-\d{2}-\d{2}\) and SUPABASE_SERVICE_ROLE_KEY/)
    expect(readFileSync(webFile, 'utf8')).toBe(before)
    const out = run('--rotate-service-keys', '--config-dir', dir)
    const after = readFileSync(webFile, 'utf8')
    const now = parse(after)
    for (const k of ['NEXT_PUBLIC_SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY']) {
      expect(now[k]).not.toBe(old[k])
      expect(out).not.toContain(now[k])
      expect(out).not.toContain(old[k])
      expect(out).toContain(k)
    }
    expect(peekClaims(now.NEXT_PUBLIC_SUPABASE_ANON_KEY)?.role).toBe('anon')
    expect(peekClaims(now.SUPABASE_SERVICE_ROLE_KEY)?.role).toBe('service_role')
    const exp = peekClaims(now.SUPABASE_SERVICE_ROLE_KEY)?.exp as number
    expect(exp - Math.floor(Date.now() / 1000)).toBeGreaterThan(364 * 24 * 3600)
    // Every other line is unchanged (the per-service keys, the secrets, the comments, the line ends).
    expect(after.split('\r\n').filter((l) => !/^(NEXT_PUBLIC_SUPABASE_ANON_KEY|SUPABASE_SERVICE_ROLE_KEY)=/.test(l))).toEqual(before.split('\r\n').filter((l) => !/^(NEXT_PUBLIC_SUPABASE_ANON_KEY|SUPABASE_SERVICE_ROLE_KEY)=/.test(l)))
    expect(out).not.toContain(secret)
    // The pure part: refused for a key signed with another secret, or a missing line; nothing is returned to write then.
    expect(() => rotateApiKeysText({ webEnv: after, jwtSecret: 'another-secret-that-is-long-enough-1234567' })).toThrow(/not a anon key signed with this JWT secret|not a service_role key/)
    expect(() => rotateApiKeysText({ webEnv: 'A=1\r\n', jwtSecret: secret })).toThrow(/NEXT_PUBLIC_SUPABASE_ANON_KEY is missing or empty/)
    expect(() => rotateApiKeysText({ webEnv: after, jwtSecret: 'short' })).toThrow(/PGRST_JWT_SECRET/)
    expect(envValue('X="q"\nY=2', 'X')).toBe('q')
    // Without postgrest.env the script refuses and changes nothing.
    rmSync(path.join(dir, 'postgrest.env'))
    expect(() => run('--rotate-service-keys', '--config-dir', dir)).toThrow()
    expect(readFileSync(webFile, 'utf8')).toBe(after)
  })
})
