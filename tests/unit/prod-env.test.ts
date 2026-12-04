import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
    const ds = dataServiceSettings({ jwtSecret: JWT, dbHost: '10.0.0.205', dbPort: 5432, dbName: 'ckdrishti', dbCaFile: 'D:\\Drishti\\config\\db-ca.crt', publicUrl: 'https://drishti.example.test' })
    const rest = parse(ds.files['postgrest.env'])
    const auth = parse(ds.files['auth.env'])
    expect(rest.PGRST_JWT_SECRET).toBe(JWT)
    expect(auth.GOTRUE_JWT_SECRET).toBe(JWT)
    expect(rest.PGRST_SERVER_HOST).toBe('127.0.0.1')
    expect(auth.GOTRUE_API_HOST).toBe('127.0.0.1')
    expect(rest.PGRST_SERVER_PORT).toBe(String(DATA_SERVICE_PORTS.rest))
    expect(auth.GOTRUE_API_PORT).toBe(String(DATA_SERVICE_PORTS.auth))
    // DW-2 security round: TLS with the server's certificate and name checked against the CA file (verify-full).
    const tls = '?sslmode=verify-full&sslrootcert=D%3A%5CDrishti%5Cconfig%5Cdb-ca.crt'
    expect(rest.PGRST_DB_URI).toMatch(/^postgres:\/\/authenticator:[A-Za-z0-9_-]{43}@10\.0\.0\.205:5432\/ckdrishti\?/)
    expect(rest.PGRST_DB_URI.endsWith(tls)).toBe(true)
    expect(auth.GOTRUE_DB_DATABASE_URL).toMatch(/^postgres:\/\/drishti_auth:[A-Za-z0-9_-]{43}@10\.0\.0\.205:5432\/ckdrishti\?/)
    expect(auth.GOTRUE_DB_DATABASE_URL.endsWith(tls)).toBe(true)
    // Security fix round 3 (R2-N1): auth.env holds only the runtime login drishti_auth (never the migrator), and never turns on Auth's
    // index worker (it would create indexes on auth.users at start-up, which needs ownership).
    expect(ds.files['auth.env']).not.toMatch(/GOTRUE_INDEX_WORKER/)
    expect(ds.files['auth.env']).not.toMatch(/drishti_auth_migrator|drishti_auth_owner/)
    expect(Object.values(auth).filter((v) => /^postgres(ql)?:\/\//.test(String(v)))).toEqual([auth.GOTRUE_DB_DATABASE_URL])
    expect(decodeURIComponent(new URL(rest.PGRST_DB_URI).searchParams.get('sslrootcert') ?? '')).toBe('D:\\Drishti\\config\\db-ca.crt')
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
    expect(dataServiceSettings({ dbHost: '127.0.0.1' }).jwtSecret.length).toBeGreaterThanOrEqual(43)
    expect(() => dataServiceSettings({ dbHost: '127.0.0.1', dbName: 'ck; drop' })).toThrow()
    expect(() => dataServiceSettings({ dbHost: 'a b' })).toThrow()
    // A database server that is not this machine needs the CA file; this machine (loopback) may go without TLS.
    expect(() => dataServiceSettings({ dbHost: '10.0.0.205' })).toThrow(/CA file .*verify-full/)
    expect(() => dataServiceSettings({})).toThrow(/--db-ca-file/)
    expect(parse(dataServiceSettings({ dbHost: 'localhost' }).files['postgrest.env']).PGRST_DB_URI).not.toContain('sslmode')
    expect(() => dataServiceSettings({ dbHost: '10.0.0.205', dbCaFile: 'db-ca.crt' })).toThrow(/full path/)
    expect(() => dataServiceSettings({ dbHost: '10.0.0.205', dbCaFile: 'D:\\ca&sslmode=disable.crt' })).toThrow(/full path/)
  })

  it('the app files filled with them pass the production start-up check', async () => {
    const { dataServiceSettings } = await import('@/scripts/lib/prod-env.mjs')
    const ds = dataServiceSettings({ jwtSecret: JWT, dbHost: '127.0.0.1', publicUrl: 'https://drishti.example.test' })
    const files = productionEnvFiles({ jwtSecret: JWT, set: ds.set })
    const web = parse(files['web.env'])
    expect(web.SUPABASE_SERVICE_ROLE_KEY).toBe(ds.set.SUPABASE_SERVICE_ROLE_KEY)
    expect(web.NEXT_PUBLIC_APP_URL).toBe('https://drishti.example.test')
    expect(startupProblems('web', web).problems).toEqual([])
    expect(startupProblems('worker', parse(files['worker.env'])).problems).toEqual([])
    expect(startupProblems('gateway', parse(files['gateway.env'])).problems).toEqual([])
  })

  it('the script writes six files with --data-services, prints names only, and never overwrites', () => {
    const out = run('--production', '--data-services', '--out-dir', dir, '--db-host', '10.0.0.205', '--db-name', 'ckdrishti', '--db-ca-file', 'D:/Drishti/config/db-ca.crt', '--public-url', 'https://drishti.example.test')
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
    run('--production', '--data-services', '--out-dir', dir, '--db-host', '10.0.0.205', '--db-name', 'ckdrishti', '--db-ca-file', 'D:/Drishti/config/db-ca.crt', '--public-url', 'https://drishti.example.test')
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
    // Re-review RR1-N2: indentation and spaces around = are accepted (and kept); a missing or doubled line is refused.
    const spaced = after.replace(/^NEXT_PUBLIC_SUPABASE_ANON_KEY=/m, '  NEXT_PUBLIC_SUPABASE_ANON_KEY = ').replace(/^SUPABASE_SERVICE_ROLE_KEY=/m, '\tSUPABASE_SERVICE_ROLE_KEY\t=')
    const r2 = rotateApiKeysText({ webEnv: spaced, jwtSecret: secret, now: Math.floor(Date.now() / 1000) + 5 })
    expect(r2.text).toMatch(/^ {2}NEXT_PUBLIC_SUPABASE_ANON_KEY =eyJ/m)
    expect(r2.text).toMatch(/^\tSUPABASE_SERVICE_ROLE_KEY\t=eyJ/m)
    expect(envValue(r2.text, 'SUPABASE_SERVICE_ROLE_KEY')).not.toBe(envValue(spaced, 'SUPABASE_SERVICE_ROLE_KEY'))
    expect(envValue(r2.text, 'NEXT_PUBLIC_SUPABASE_ANON_KEY')).not.toBe(envValue(spaced, 'NEXT_PUBLIC_SUPABASE_ANON_KEY'))
    const doubled = after + `SUPABASE_SERVICE_ROLE_KEY=${now.SUPABASE_SERVICE_ROLE_KEY}\r\n`
    expect(() => rotateApiKeysText({ webEnv: doubled, jwtSecret: secret })).toThrow(/SUPABASE_SERVICE_ROLE_KEY is found 2 times in web.env: nothing was changed/)
    // The rename: no temporary file is left in the configuration folder, and the rules of web.env were copied onto the new file.
    expect(readdirSync(dir).filter((f) => /tmp|gen-secrets/.test(f))).toEqual([])
    if (process.platform === 'win32') expect(readFileSync(record, 'utf8')).toMatch(/"copyAcl":"[^"]*web\.env\.tmp-\d+","from":"[^"]*web\.env"/)
    // Without postgrest.env the script refuses and changes nothing.
    rmSync(path.join(dir, 'postgrest.env'))
    expect(() => run('--rotate-service-keys', '--config-dir', dir)).toThrow()
    expect(readFileSync(webFile, 'utf8')).toBe(after)
  })
  it('fix round 2 (RR2-N2): setDbCaFileText adds sslmode=verify-full and sslrootcert, keeps the login and other settings, refuses bad input', async () => {
    const { setDbCaFileText, envValue } = await import('@/scripts/lib/prod-env.mjs')
    const ca = 'D:/Drishti/config/db-ca.crt'
    const plain = '# c\r\nPGRST_DB_URI=postgres://authenticator:p%40ss@10.0.0.205:5432/ckdrishti\r\nPGRST_X=1\r\n'
    const r = setDbCaFileText(plain, 'PGRST_DB_URI', ca)
    expect(r.changed).toBe(true)
    expect(envValue(r.text, 'PGRST_DB_URI')).toBe(`postgres://authenticator:p%40ss@10.0.0.205:5432/ckdrishti?sslmode=verify-full&sslrootcert=${encodeURIComponent(ca)}`)
    expect(r.text.replace(/^PGRST_DB_URI=.*$/m, '')).toBe(plain.replace(/^PGRST_DB_URI=.*$/m, ''))
    // An earlier sslmode / sslrootcert is replaced; other parameters are kept.
    const old = 'GOTRUE_DB_DATABASE_URL=postgres://a:b@h/d?application_name=x&sslmode=prefer&SSLROOTCERT=C%3A%2Fold.crt\n'
    const r2 = setDbCaFileText(old, 'GOTRUE_DB_DATABASE_URL', ca)
    expect(envValue(r2.text, 'GOTRUE_DB_DATABASE_URL')).toBe(`postgres://a:b@h/d?application_name=x&sslmode=verify-full&sslrootcert=${encodeURIComponent(ca)}`)
    // Running it again changes nothing.
    expect(setDbCaFileText(r2.text, 'GOTRUE_DB_DATABASE_URL', ca)).toEqual({ text: r2.text, changed: false })
    expect(() => setDbCaFileText(plain, 'PGRST_DB_URI', 'relative/ca.crt')).toThrow(/full path/)
    expect(() => setDbCaFileText(plain, 'PGRST_DB_URI', 'D:/a?b.crt')).toThrow(/full path/)
    expect(() => setDbCaFileText('A=1\n', 'PGRST_DB_URI', ca)).toThrow(/not found as a KEY=value line/)
    expect(() => setDbCaFileText(plain + 'PGRST_DB_URI=postgres://x@h/d\r\n', 'PGRST_DB_URI', ca)).toThrow(/found 2 times/)
    expect(() => setDbCaFileText('PGRST_DB_URI=http://h/d\n', 'PGRST_DB_URI', ca)).toThrow(/not a postgres:\/\/ address/)
  })
  it('fix round 2 (RR2-N2): --set-db-ca-file rewrites both addresses atomically, names only, nothing changed on refusal', () => {
    run('--production', '--data-services', '--out-dir', dir, '--db-host', '10.0.0.205', '--db-name', 'ckdrishti', '--db-ca-file', 'D:/old/db-ca.crt', '--public-url', 'https://drishti.example.test')
    const pg = path.join(dir, 'postgrest.env')
    const auth = path.join(dir, 'auth.env')
    const ca = path.join(dir, 'db-ca.crt')
    // An install made before the security round: the two addresses without TLS settings.
    for (const f of [pg, auth]) writeFileSync(f, readFileSync(f, 'utf8').replace(/^((?:PGRST_DB_URI|GOTRUE_DB_DATABASE_URL)=[^?\r\n]*)\?[^\r\n]*$/gm, '$1'))
    const pgBefore = readFileSync(pg, 'utf8')
    const authBefore = readFileSync(auth, 'utf8')
    const pgUri = parse(pgBefore).PGRST_DB_URI
    const authUri = parse(authBefore).GOTRUE_DB_DATABASE_URL
    const secrets = [pgUri, authUri].map((u) => decodeURIComponent(new URL(u).password)).filter(Boolean)
    expect(secrets.length).toBe(2)
    // A missing CA file is refused; nothing changes.
    expect(() => run('--set-db-ca-file', ca, '--config-dir', dir)).toThrow()
    writeFileSync(ca, 'test CA\n')
    const dry = run('--set-db-ca-file', ca, '--config-dir', dir, '--dry-run')
    expect(dry).toMatch(/Dry run \(nothing written\): would set sslmode=verify-full .* in PGRST_DB_URI \(postgrest.env\) and GOTRUE_DB_DATABASE_URL \(auth.env\)/)
    expect(readFileSync(pg, 'utf8')).toBe(pgBefore)
    expect(readFileSync(auth, 'utf8')).toBe(authBefore)
    // Fix round 3 (RR3-N2): the second replace fails (auth.env read-only, so the rename onto it is refused): postgrest.env, replaced
    // already, is put back, and the message says so; no temporary file is left.
    if (process.platform === 'win32') {
      chmodSync(auth, 0o444)
      try {
        let err = ''
        try {
          run('--set-db-ca-file', ca, '--config-dir', dir)
        } catch (e) {
          err = String((e as { stderr?: string }).stderr ?? e)
        }
        expect(err.replace(/\s+/g, ' ')).toMatch(/auth\.env could not be replaced .*it is unchanged\. postgrest\.env was replaced already and has been put back as it was\. neither file is changed\./)
        for (const s of secrets) expect(err).not.toContain(s)
        expect(readFileSync(pg, 'utf8')).toBe(pgBefore)
        expect(readFileSync(auth, 'utf8')).toBe(authBefore)
        expect(readdirSync(dir).filter((f) => /tmp|gen-secrets/.test(f))).toEqual([])
      } finally {
        chmodSync(auth, 0o644)
      }
    }
    const out = run('--set-db-ca-file', ca, '--config-dir', dir)
    expect(out).toMatch(/^Set sslmode=verify-full and sslrootcert=/m)
    for (const s of secrets) {
      expect(out).not.toContain(s)
      expect(dry).not.toContain(s)
    }
    const pgAfter = parse(readFileSync(pg, 'utf8')).PGRST_DB_URI
    const authAfter = parse(readFileSync(auth, 'utf8')).GOTRUE_DB_DATABASE_URL
    for (const [before, after] of [[pgUri, pgAfter], [authUri, authAfter]]) {
      const u = new URL(after)
      expect(u.searchParams.get('sslmode')).toBe('verify-full')
      expect(u.searchParams.get('sslrootcert')).toBe(ca)
      expect(after.startsWith(before.split('?')[0])).toBe(true)
    }
    // Every other line is unchanged.
    expect(readFileSync(pg, 'utf8').replace(/^PGRST_DB_URI=.*$/m, '')).toBe(pgBefore.replace(/^PGRST_DB_URI=.*$/m, ''))
    expect(readFileSync(auth, 'utf8').replace(/^GOTRUE_DB_DATABASE_URL=.*$/m, '')).toBe(authBefore.replace(/^GOTRUE_DB_DATABASE_URL=.*$/m, ''))
    expect(readdirSync(dir).filter((f) => /tmp|gen-secrets/.test(f))).toEqual([])
    if (process.platform === 'win32') {
      const rec = readFileSync(record, 'utf8')
      expect(rec).toMatch(/"copyAcl":"[^"]*postgrest\.env\.tmp-\d+","from":"[^"]*postgrest\.env"/)
      expect(rec).toMatch(/"copyAcl":"[^"]*auth\.env\.tmp-\d+","from":"[^"]*auth\.env"/)
    }
    // A second run: already so.
    expect(run('--set-db-ca-file', ca, '--config-dir', dir)).toMatch(/\[already so\]/)
    // Without auth.env: refused, postgrest.env unchanged.
    const pgNow = readFileSync(pg, 'utf8')
    rmSync(auth)
    expect(() => run('--set-db-ca-file', ca, '--config-dir', dir)).toThrow()
    expect(readFileSync(pg, 'utf8')).toBe(pgNow)
  })
})
