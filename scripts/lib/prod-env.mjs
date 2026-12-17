// P5.4 (brief item 3): the production env skeleton of the four Windows services, one file each with only that service's lines
// (deploy/production.env.example is the annotated template of the same lines). Generated values come from gen-secrets-core.mjs (43
// characters of base64url per secret, one database key per service role); the values shared between services are generated once.
// Nothing here prints or writes: scripts/gen-secrets.mjs --production does, to a folder outside the repository.
import { createHmac, randomBytes } from 'node:crypto'
import path from 'node:path'
import { valueFor } from './gen-secrets-core.mjs'
import { HTTP_LAN_ENV, isHttpLanAddress } from './http-lan.mjs'
import { peekClaims, signApiKey } from './service-jwt.mjs'

const COMMON = [
  ['DRISHTI_ENV', 'production'], ['NODE_ENV', 'production'], ['TZ', 'Asia/Kolkata'],
  ['NEXT_PUBLIC_SUPABASE_URL', ''], ['SUPABASE_URL', ''],
]

/**
 * Each file: [key, default] lines; a default of `null` means "generated" (a secret or a database key). Comments explain the lines the
 * operator fills. The Windows service of each file (deploy/windows/drishti-services.ps1) reads only its own file.
 */
export const PRODUCTION_FILES = {
  'web.env': {
    title: 'Web app (service DrishtiWeb, account NT SERVICE\\DrishtiWeb)',
    lines: [
      ...COMMON,
      ['# The full service key, for GoTrue\'s user administration only (the project\'s service_role key).', undefined],
      ['SUPABASE_SERVICE_ROLE_KEY', ''], ['SUPABASE_APP_WEB_KEY', null], ['SUPABASE_MEDIA_SERVICE_KEY', null], ['SUPABASE_AGENT_SERVICE_KEY', null], ['NEXT_PUBLIC_SUPABASE_ANON_KEY', ''],
      ['# The one https address people open (runbook-tls.md); the gateway on the same address: NEXT_PUBLIC_STREAM_GATEWAY_URL=/', undefined],
      ['NEXT_PUBLIC_APP_URL', ''], ['NEXT_PUBLIC_STREAM_GATEWAY_URL', '/'],
      ['# Temporary plain http on the OFFICE network only (gen-secrets --allow-http-lan; docs/drishti/runbook-tls.md). Leave empty for https.', undefined],
      ['DRISHTI_ALLOW_HTTP_LAN', ''],
      ['# The Health and Monitoring pages ask the gateway on this computer, never through the TLS proxy (P5.4 fix round 5).', undefined],
      ['GATEWAY_HEALTH_URL', 'http://127.0.0.1:3412'],
      ['STREAM_TOKEN_SECRET', null], ['ACCESS_PREVIEW_SECRET', null], ['MERGE_CONFIRM_SECRET', null], ['VERIFIED_USER_SECRET', null],
      ['CRON_SECRET', null], ['SYSTEM_LOG_INGEST_SECRET', null],
      ['GO2RTC_URL', 'http://127.0.0.1:1984'], ['GO2RTC_API_USERNAME', null], ['GO2RTC_API_PASSWORD', null],
      ['TRUSTED_PROXY_HOPS', '1'], ['OUTBOUND_TARGET_ALLOWLIST', ''], ['DEMO_VIDEO', ''],
      ['# The Next.js standalone server listens on this computer only (Caddy is the one listener on the network).', undefined],
      ['PORT', '3212'], ['HOSTNAME', '127.0.0.1'],
      ['# The data folder and the backup folder (BackupDir of drishti.config.psd1): the Health page reports the free space of both disks.', undefined],
      ['DRISHTI_DATA_DIR', 'C:\\Drishti\\data'], ['DRISHTI_BACKUP_DIR', 'D:\\DrishtiBackups'],
    ],
  },
  'worker.env': {
    title: 'Monitoring worker (service DrishtiWorker, account NT SERVICE\\DrishtiWorker). Its own key only; NOT the service key.',
    lines: [
      ...COMMON, ['SUPABASE_MONITOR_WORKER_KEY', null], ['WORKER_SECRET', null],
      ['# F-1: the signer service on this computer (its own service and env file: docs/drishti/signer-runbook.md). Copy SIGNER_SECRET into the signer file.', undefined],
      ['SIGNER_URL', 'http://127.0.0.1:3512'], ['SIGNER_SECRET', null],
    ],
  },
  'gateway.env': {
    title: 'Video gateway (service DrishtiGateway, account NT SERVICE\\DrishtiGateway). Its own key only; NOT the service key.',
    lines: [
      ...COMMON, ['SUPABASE_VIDEO_GATEWAY_KEY', null], ['STREAM_TOKEN_SECRET', null],
      ['GATEWAY_PORT', '3412'], ['GATEWAY_HOST', '127.0.0.1'],
      ['# Behind the TLS proxy every video socket comes from 127.0.0.1: believe the one hop Caddy adds (the per-address limits, P5.5).', undefined],
      ['TRUSTED_PROXY_HOPS', '1'],
      ['# The web app address(es) people open, comma separated (the same as NEXT_PUBLIC_APP_URL behind Caddy).', undefined],
      ['GATEWAY_ALLOWED_ORIGINS', ''],
      ['GO2RTC_URL', 'http://127.0.0.1:1984'], ['GO2RTC_API_USERNAME', null], ['GO2RTC_API_PASSWORD', null],
    ],
  },
  'go2rtc.env': {
    title: 'go2rtc (service DrishtiGo2rtc, account NT SERVICE\\DrishtiGo2rtc): its API login, read by deploy/windows/go2rtc.windows.yaml.',
    lines: [['GO2RTC_API_USERNAME', null], ['GO2RTC_API_PASSWORD', null]],
  },
}

/** Whether `target` is `dir` or below it (case-insensitive on Windows, where D:\X and d:\x are the same folder). */
export function insideDir(target, dir) {
  const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p))
  const rel = path.relative(norm(dir), norm(target))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/**
 * The text of each file. `jwtSecret`: the project's JWT secret, for the four database keys; without it their lines stay empty (fill
 * them later with `node scripts/gen-secrets.mjs --file <file> --jwt-secret-env NAME --only=KEY`).
 * DW-2: `set` gives values for lines that would otherwise be empty or generated (the API keys and addresses of a self-run data API,
 * dataServiceSettings below).
 * @param {{ jwtSecret?: string, lifetimeSec?: number, set?: Record<string, string> }} [o]
 * @returns {Record<string, string>}
 */
export function productionEnvFiles(o = {}) {
  const set = o.set ?? {}
  /** @type {Map<string, string>} */
  const generated = new Map()
  const value = (key) => {
    if (!generated.has(key)) {
      let v = ''
      if (/_KEY$/.test(key) && key.startsWith('SUPABASE_')) v = o.jwtSecret ? valueFor(key, { jwtSecret: o.jwtSecret, lifetimeSec: o.lifetimeSec }) : ''
      else v = valueFor(key)
      generated.set(key, v)
    }
    return generated.get(key)
  }
  /** @type {Record<string, string>} */
  const out = {}
  for (const [name, spec] of Object.entries(PRODUCTION_FILES)) {
    const lines = [
      `# CityKart Drishti production environment: ${spec.title}`,
      '# Made by scripts/gen-secrets.mjs --production. Keep it private: readable by this service\'s account and the Administrators only',
      '# (icacls, docs/drishti/runbooks/windows-services.md). Never commit it. Rotation: docs/drishti/runbooks/secret-rotation.md.',
    ]
    for (const [key, def] of spec.lines) {
      if (def === undefined) lines.push(key)
      else if (Object.prototype.hasOwnProperty.call(set, key)) lines.push(`${key}=${set[key]}`)
      else lines.push(`${key}=${def === null ? value(key) : def}`)
    }
    out[name] = lines.join('\r\n') + '\r\n'
  }
  return out
}

/**
 * DW-2: the ports of the self-run data services on the app server (loopback only). The API site of the existing Caddy (deploy/windows/
 * caddy/drishti.caddy) listens on `api` and routes /auth/v1/* to Auth and /rest/v1/* to PostgREST, as Kong does in a Supabase stack.
 */
export const DATA_SERVICE_PORTS = { api: 3220, rest: 3221, auth: 3222 }

const enc = encodeURIComponent

/**
 * DW-2: the settings of a self-run PostgREST and Supabase Auth (Drishti's own PostgreSQL server, no Supabase stack). Returns the two
 * env files of the Windows services DrishtiPostgrest and DrishtiAuth, the values to put into web.env, worker.env and gateway.env (`set`:
 * the API address, the anon and service_role keys), and the names of the two database logins whose passwords the DBA must set to the
 * generated ones (the values stay in the files: nothing is printed). The JWT secret is generated unless given (`jwtSecret`).
 * Mirrors the settings proved in docs/drishti/winpg-proof.md (sign-in, two-step codes, the integration suite).
 * DW-2 security round (TLS): with `dbCaFile` (the CA file that signed the database server's certificate, on the app server) both
 * addresses carry sslmode=verify-full and sslrootcert=<it>: the services check the server's certificate and name. A database server
 * that is not this machine (not 127.0.0.1, ::1 or localhost) is refused without it: the logins' passwords would cross the network.
 * @param {{ jwtSecret?: string, dbHost?: string, dbCaFile?: string, dbPort?: number|string, dbName?: string, publicUrl?: string, lifetimeSec?: number,
 *   authenticatorPassword?: string, authPassword?: string, ports?: { api: number, rest: number, auth: number },
 *   webPort?: number|string, allowHttpLan?: boolean }} [o]
 */
export function dataServiceSettings(o = {}) {
  const jwtSecret = o.jwtSecret ?? randomBytes(48).toString('base64url')
  if (jwtSecret.length < 32) throw new Error('The JWT secret must be at least 32 characters.')
  const ports = o.ports ?? DATA_SERVICE_PORTS
  const host = o.dbHost ?? '10.0.0.205'
  const port = String(o.dbPort ?? 5432)
  const db = o.dbName ?? 'ckdrishti'
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(db)) throw new Error('The database name must be a plain lower-case name.')
  if (!/^[A-Za-z0-9.-]+$/.test(host) || !/^\d{1,5}$/.test(port)) throw new Error('The database host and port must be plain values.')
  const caFile = o.dbCaFile ?? ''
  if (caFile && !/^(?:[A-Za-z]:[\\/]|\/)[^\r\n"'%?#&=]+$/.test(caFile)) throw new Error('The database CA file must be a full path (no quotes, %, ?, #, & or =).')
  if (!caFile && !['127.0.0.1', '::1', 'localhost'].includes(host.toLowerCase())) {
    throw new Error(`The database server ${host} is not this machine: the CA file of its certificate is needed (--db-ca-file), so the services connect with TLS and check the server (sslmode=verify-full).`)
  }
  const tls = caFile ? `?sslmode=verify-full&sslrootcert=${enc(caFile)}` : ''
  const restPw = o.authenticatorPassword ?? randomBytes(32).toString('base64url')
  const authPw = o.authPassword ?? randomBytes(32).toString('base64url')
  const api = `http://127.0.0.1:${ports.api}`
  const publicUrl = o.publicUrl ?? ''
  const webPort = o.webPort === undefined ? undefined : String(o.webPort)
  if (webPort !== undefined && !(/^\d{1,5}$/.test(webPort) && Number(webPort) >= 1024 && Number(webPort) <= 65535)) throw new Error('The web port must be a number from 1024 to 65535.')
  if (publicUrl && !/^https:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/.test(publicUrl) && !(o.allowHttpLan && isHttpLanAddress(publicUrl))) {
    throw new Error('The public address must be https (https://drishti.citykart.example); plain http is accepted only with --allow-http-lan and a private IPv4 address such as http://10.0.1.98:3214.')
  }
  if (o.allowHttpLan && !isHttpLanAddress(publicUrl)) throw new Error('--allow-http-lan needs --public-url http://<private IPv4 address>[:port] (10.x, 172.16-31.x or 192.168.x).')
  const head = (title) => [
    `# CityKart Drishti production environment: ${title}`,
    '# Made by scripts/gen-secrets.mjs --production --data-services. Keep it private: readable by this service\'s account and the',
    '# Administrators only (drishti-services.ps1 -Action Install). Never commit it. The database login\'s password in the address below must',
    '# be set on the database server by the DBA (docs/drishti/runbooks/install-citykart.md).',
  ]
  const rest = [
    ...head('data API (service DrishtiPostgrest, account NT SERVICE\\DrishtiPostgrest; PostgREST reads only these variables)'),
    `PGRST_DB_URI=postgres://authenticator:${enc(restPw)}@${host}:${port}/${db}${tls}`,
    'PGRST_DB_SCHEMAS=public', 'PGRST_DB_ANON_ROLE=anon', 'PGRST_DB_EXTRA_SEARCH_PATH=public,extensions', 'PGRST_DB_MAX_ROWS=1000',
    `PGRST_JWT_SECRET=${jwtSecret}`,
    '# Loopback only: the API site of Caddy (127.0.0.1) is the only caller.',
    'PGRST_SERVER_HOST=127.0.0.1', `PGRST_SERVER_PORT=${ports.rest}`, 'PGRST_LOG_LEVEL=error',
  ]
  const auth = [
    ...head('sign-in service (service DrishtiAuth, account NT SERVICE\\DrishtiAuth; Supabase Auth, Windows build)'),
    'GOTRUE_API_HOST=127.0.0.1', `GOTRUE_API_PORT=${ports.auth}`, `API_EXTERNAL_URL=${api}/auth/v1`,
    'GOTRUE_DB_DRIVER=postgres',
    `GOTRUE_DB_DATABASE_URL=postgres://drishti_auth:${enc(authPw)}@${host}:${port}/${db}${tls}`,
    'GOTRUE_DB_NAMESPACE=auth', 'DB_NAMESPACE=auth', 'GOTRUE_DB_MAX_POOL_SIZE=10',
    '# The address people open (NEXT_PUBLIC_APP_URL of web.env): fill it; Auth refuses to start without it.',
    `GOTRUE_SITE_URL=${publicUrl}`, `GOTRUE_URI_ALLOW_LIST=${publicUrl}`,
    '# Accounts are made by an administrator only (no sign-up, no e-mail or phone sign-in links; the app sends no mail).',
    'GOTRUE_DISABLE_SIGNUP=true', 'GOTRUE_EXTERNAL_EMAIL_ENABLED=true', 'GOTRUE_EXTERNAL_PHONE_ENABLED=false',
    'GOTRUE_EXTERNAL_ANONYMOUS_USERS_ENABLED=false', 'GOTRUE_MAILER_AUTOCONFIRM=true', 'GOTRUE_SMTP_ADMIN_EMAIL=drishti-admin@invalid.example',
    `GOTRUE_JWT_SECRET=${jwtSecret}`, 'GOTRUE_JWT_EXP=3600', 'GOTRUE_JWT_AUD=authenticated', 'GOTRUE_JWT_DEFAULT_GROUP_NAME=authenticated',
    'GOTRUE_JWT_ADMIN_ROLES=service_role', `GOTRUE_JWT_ISSUER=${api}/auth/v1`,
    '# Two-step codes (TOTP) only.',
    'GOTRUE_MFA_MAX_ENROLLED_FACTORS=1', 'GOTRUE_MFA_TOTP_ENROLL_ENABLED=true', 'GOTRUE_MFA_TOTP_VERIFY_ENABLED=true',
    'GOTRUE_MFA_PHONE_ENROLL_ENABLED=false', 'GOTRUE_MFA_PHONE_VERIFY_ENABLED=false', 'GOTRUE_MFA_WEB_AUTHN_ENROLL_ENABLED=false', 'GOTRUE_MFA_WEB_AUTHN_VERIFY_ENABLED=false',
    'GOTRUE_PASSWORD_MIN_LENGTH=10', 'GOTRUE_PASSWORD_REQUIRED_CHARACTERS=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ:0123456789',
    'GOTRUE_SECURITY_REFRESH_TOKEN_ROTATION_ENABLED=true', 'GOTRUE_SECURITY_REFRESH_TOKEN_REUSE_INTERVAL=10', 'GOTRUE_SECURITY_MANUAL_LINKING_ENABLED=false',
    'GOTRUE_SESSIONS_TIMEBOX=12h', 'GOTRUE_SESSIONS_INACTIVITY_TIMEOUT=8h',
    'GOTRUE_RATE_LIMIT_TOKEN_REFRESH=150', 'GOTRUE_RATE_LIMIT_VERIFY=30', 'GOTRUE_RATE_LIMIT_OTP=30', 'GOTRUE_RATE_LIMIT_EMAIL_SENT=360000', 'GOTRUE_RATE_LIMIT_ANONYMOUS_USERS=30',
    'GOTRUE_LOG_LEVEL=info',
  ]
  return {
    files: { 'postgrest.env': rest.join('\r\n') + '\r\n', 'auth.env': auth.join('\r\n') + '\r\n' },
    jwtSecret,
    set: {
      NEXT_PUBLIC_SUPABASE_URL: api, SUPABASE_URL: api,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: signApiKey(jwtSecret, 'anon', { lifetimeSec: o.lifetimeSec }),
      SUPABASE_SERVICE_ROLE_KEY: signApiKey(jwtSecret, 'service_role', { lifetimeSec: o.lifetimeSec }),
      ...(publicUrl ? { NEXT_PUBLIC_APP_URL: publicUrl, GATEWAY_ALLOWED_ORIGINS: publicUrl } : {}),
      ...(webPort ? { PORT: webPort } : {}),
      ...(o.allowHttpLan ? { [HTTP_LAN_ENV]: '1' } : {}),
    },
    logins: ['authenticator', 'drishti_auth'],
  }
}

/**
 * DW-2 fix round 1 (R5): the env lines that hold the two API keys of a self-run data API (anon and service_role), and where they are
 * (web.env only: the gateway and the worker use their own per-service keys).
 */
export const API_KEY_LINES = { anon: 'NEXT_PUBLIC_SUPABASE_ANON_KEY', service_role: 'SUPABASE_SERVICE_ROLE_KEY' }

/** The value of one `KEY=value` line of an env text (quotes removed), or undefined. */
export function envValue(text, key) {
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line)
    if (m && m[1] === key) return m[2].trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1')
  }
  return undefined
}

/**
 * DW-2 fix round 1 (R5): new anon and service_role keys signed with the EXISTING JWT secret (PostgREST and Auth keep theirs, so the
 * sessions and every other key stay valid), put into the text of web.env in place of the old ones. Pure: nothing is read or written.
 * Refuses when a line is missing or the old key was not signed with this secret (a web.env of another installation).
 * @param {{ webEnv: string, jwtSecret: string, now?: number, lifetimeSec?: number }} o
 * @returns {{ text: string, expires: Record<string, number> }}
 */
export function rotateApiKeysText(o) {
  if (typeof o.jwtSecret !== 'string' || o.jwtSecret.length < 32) throw new Error('The JWT secret (PGRST_JWT_SECRET of postgrest.env) is missing or shorter than 32 characters.')
  let text = String(o.webEnv)
  /** @type {Record<string, number>} */
  const expires = {}
  for (const [role, key] of Object.entries(API_KEY_LINES)) {
    const old = envValue(text, key)
    if (!old) throw new Error(`${key} is missing or empty in web.env: nothing was changed.`)
    const parts = old.split('.')
    const claims = peekClaims(old)
    const sig = parts.length === 3 ? createHmac('sha256', o.jwtSecret).update(`${parts[0]}.${parts[1]}`).digest('base64url') : ''
    if (!claims || claims.role !== role || sig !== parts[2]) throw new Error(`${key} in web.env is not a ${role} key signed with this JWT secret: nothing was changed (is it the same installation?).`)
    const fresh = signApiKey(o.jwtSecret, role, { now: o.now, lifetimeSec: o.lifetimeSec })
    expires[key] = /** @type {number} */ (peekClaims(fresh)?.exp)
    // Re-review RR1-N2: String.raw keeps \s a whitespace class (a plain template turned it into the letter s, so nothing matched and
    // the old key was silently kept). Indentation and spaces around = are accepted, as envValue reads them; the line must be found
    // exactly once and must read back as the new key, or nothing is changed.
    const re = new RegExp(String.raw`^([ \t]*${key}[ \t]*=)[^\r\n]*$`, 'gm')
    const found = text.match(re)?.length ?? 0
    if (found !== 1) throw new Error(`${key} is ${found === 0 ? 'not found as a KEY=value line' : `found ${found} times`} in web.env: nothing was changed.`)
    text = text.replace(re, (_m, head) => `${head}${fresh}`)
    if (envValue(text, key) !== fresh) throw new Error(`${key} could not be replaced in web.env: nothing was changed.`)
  }
  return { text, expires }
}

/** The data-service addresses gen-secrets --set-db-ca-file rewrites (file name -> key). */
export const DB_ADDRESS_KEYS = /** @type {const} */ ({ 'postgrest.env': 'PGRST_DB_URI', 'auth.env': 'GOTRUE_DB_DATABASE_URL' })

/**
 * DW-2 fix round 2 (re-review 2, RR2-N2): an install made before the security round has data-service addresses without TLS settings
 * (PostgREST and Supabase Auth then default to sslmode=prefer). Returns the env text with the address of `key` given
 * sslmode=verify-full&sslrootcert=<caFile> (any earlier sslmode / sslrootcert removed; every other setting, the login and its password
 * kept as they are). The line must be found exactly once; nothing in the message is a secret.
 * @param {string} text @param {string} key @param {string} caFile
 * @returns {{ text: string, changed: boolean }}
 */
export function setDbCaFileText(text, key, caFile) {
  if (!/^(?:[A-Za-z]:[\\/]|\/)[^\r\n"'%?#&=]+$/.test(String(caFile))) throw new Error('The database CA file must be a full path (no quotes, %, ?, #, & or =).')
  const re = new RegExp(String.raw`^([ \t]*${key}[ \t]*=)([^\r\n]*)$`, 'gm')
  const found = String(text).match(re)?.length ?? 0
  if (found !== 1) throw new Error(`${key} is ${found === 0 ? 'not found as a KEY=value line' : `found ${found} times`}: nothing was changed.`)
  const old = envValue(text, key) ?? ''
  const m = /^(postgres(?:ql)?:\/\/[^?#\s]+)(?:\?([^#\s]*))?$/.exec(old)
  if (!m) throw new Error(`${key} is not a postgres:// address: nothing was changed.`)
  const keep = (m[2] ?? '').split('&').filter((kv) => kv && !/^(?:sslmode|sslrootcert)=/i.test(kv))
  const fresh = `${m[1]}?${[...keep, 'sslmode=verify-full', `sslrootcert=${enc(caFile)}`].join('&')}`
  const out = String(text).replace(re, (_m, head) => `${head}${fresh}`)
  if (envValue(out, key) !== fresh) throw new Error(`${key} could not be rewritten: nothing was changed.`)
  return { text: out, changed: fresh !== old }
}
