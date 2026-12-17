// Generates the secrets and per-service database keys of CityKart Drishti (P2-6) into an env file. NEVER prints a value: only the
// names of what was added, kept or rotated. Never overwrites a value that is already set unless --rotate says so.
//
//   node scripts/gen-secrets.mjs                         add what is missing to .env.local (local stack: the JWT secret comes from
//                                                        `supabase status`)
//   node scripts/gen-secrets.mjs --file <path>           another env file (for example a production one, outside the repository)
//   node scripts/gen-secrets.mjs --jwt-secret-env NAME   read the project JWT secret from environment variable NAME instead of the
//                                                        local stack (production: the hosted project's JWT secret)
//   node scripts/gen-secrets.mjs --rotate                replace every generated value (not the plain settings)
//   node scripts/gen-secrets.mjs --rotate=A,B            replace only these keys
//   node scripts/gen-secrets.mjs --only=A,B              look only at these keys
//   node scripts/gen-secrets.mjs --dry-run               say what would change, write nothing
//   node scripts/gen-secrets.mjs --production --out-dir C:\Drishti\config [--jwt-secret-env NAME]
//                                                        P5.4: the production skeleton, one file per Windows service (web.env,
//                                                        worker.env, gateway.env, go2rtc.env), outside the repository only, never over
//                                                        an existing file
//   node scripts/gen-secrets.mjs --production --data-services --out-dir <folder> [--db-host H] [--db-port P] [--db-name N] [--db-ca-file F]
//                                                        [--public-url https://...] [--jwt-secret-env NAME]
//                                                        [--web-port N] [--allow-http-lan]   (--web-port: the web app's own port on 127.0.0.1;
//                                                        --allow-http-lan: TEMPORARY plain http on the office network, needs
//                                                        --public-url http://<private IPv4>[:port]; docs/drishti/runbook-tls.md)
//                                                        DW-2: a plain PostgreSQL server without the Supabase stack: also
//                                                        postgrest.env and auth.env for the services DrishtiPostgrest and DrishtiAuth,
//                                                        a JWT secret (generated unless --jwt-secret-env), the anon and service_role
//                                                        keys and the API address filled into the other files, and new passwords for
//                                                        the logins authenticator and drishti_auth (inside the files only: the DBA sets
//                                                        them on the database server; install-citykart.md)
//   node scripts/gen-secrets.mjs --rotate-service-keys --config-dir <folder> [--dry-run]
//                                                        DW-2 fix round 1: new anon and service_role keys under the existing JWT
//                                                        secret, in web.env (names and expiry dates printed only; then update.ps1)
//   node scripts/gen-secrets.mjs --set-db-ca-file <CA file> --config-dir <folder> [--dry-run]
//                                                        DW-2 fix round 2: an existing install's database addresses in postgrest.env
//                                                        and auth.env get sslmode=verify-full and sslrootcert=<CA file> (atomic,
//                                                        names only printed; then restart DrishtiPostgrest and DrishtiAuth)
//
// After writing: restart the processes that read the changed keys (docs/drishti/runbooks/secret-rotation.md says which).
import { execSync } from 'node:child_process'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEnvOutput } from './lib/env-output.mjs'
import { isHttpLanAddress } from './lib/http-lan.mjs'
import { ALL_KEYS, plan, render, SERVICE_KEYS, valueFor } from './lib/gen-secrets-core.mjs'
import { dataServiceSettings, DB_ADDRESS_KEYS, envValue, insideDir, PRODUCTION_FILES, productionEnvFiles, rotateApiKeysText, setDbCaFileText } from './lib/prod-env.mjs'
import { copyAcl, lockPath, lockedWorkDir, mkdirLocked, windowsAcl } from './lib/win-acl.mjs'

const args = process.argv.slice(2)
const flag = (name) => args.find((a) => a === `--${name}` || a.startsWith(`--${name}=`))
const valueOf = (name) => {
  const i = args.indexOf(`--${name}`)
  if (i >= 0) return args[i + 1]
  const eq = flag(name)
  return eq && eq.includes('=') ? eq.slice(eq.indexOf('=') + 1) : undefined
}
const fail = (message) => {
  console.error(message)
  process.exit(1)
}
const list = (v) => new Set(String(v).split(',').map((s) => s.trim()).filter(Boolean))

// Re-review RR1-N2 / RR2-N2: a file of the locked configuration folder replaced atomically. The new text goes into a temporary file in a
// locked folder INSIDE that folder (the same volume, so the rename is atomic; locked before a secret goes in), which then takes the
// file's own access rules (the service account's read right) and replaces it by a rename: the file is at every moment either the old or
// the new one, never half written. A file that changed meanwhile is refused; the result is read back. Never prints a value.
// Fix round 3 (re-review 3, RR3-N2): it throws (the caller says what changed), so its temporary folder is always removed.
const replaceLockedFile = (dir, file, before, text) => {
  const name = path.basename(file)
  const work = lockedWorkDir(dir)
  try {
    const tmp = path.join(work.dir, `${name}.tmp-${process.pid}`)
    writeFileSync(tmp, '', { mode: 0o600, flag: 'wx' })
    lockPath(tmp)
    copyAcl(file, tmp)
    writeFileSync(tmp, text, { mode: 0o600 })
    if (readFileSync(file, 'utf8') !== before) throw new Error(`${name} changed while the new text was made; it was not replaced. Run it again.`)
    try {
      renameSync(tmp, file)
    } catch (e) {
      throw new Error(`${name} could not be replaced (${e instanceof Error ? e.message : e}); it is unchanged.`)
    }
    if (readFileSync(file, 'utf8') !== text) throw new Error(`${name} did not read back as written: look at it (the previous one is in the configuration backup).`)
  } finally {
    work.done()
  }
}

// DW-2 fix round 2 (re-review 2, RR2-N2): --set-db-ca-file <CA file> --config-dir <folder>: an install made before the security round
// gets sslmode=verify-full&sslrootcert=<CA file> in the database addresses of postgrest.env (PGRST_DB_URI) and auth.env
// (GOTRUE_DB_DATABASE_URL); logins, passwords and other settings are kept. Both are computed first (nothing changes if either is
// missing or malformed), then each file is replaced atomically. Names only are printed. Then restart DrishtiPostgrest and DrishtiAuth.
if (args.includes('--set-db-ca-file')) {
  const caFile = valueOf('set-db-ca-file')
  const dirArg = valueOf('config-dir')
  if (!caFile || caFile.startsWith('--')) fail('--set-db-ca-file needs the CA file (a full path, the same as Database.CaFile), for example --set-db-ca-file D:\\Drishti\\config\\db-ca.crt.')
  if (!dirArg) fail('--set-db-ca-file needs --config-dir <folder> (the folder of postgrest.env and auth.env).')
  if (!existsSync(caFile)) fail(`${caFile} does not exist: nothing was changed (the services could not check the server with it).`)
  const dir = path.resolve(dirArg)
  const jobs = []
  for (const [name, key] of Object.entries(DB_ADDRESS_KEYS)) {
    const file = path.join(dir, name)
    if (!existsSync(file)) fail(`${file} is missing: nothing was changed.`)
    const before = readFileSync(file, 'utf8')
    try {
      jobs.push({ name, key, file, before, ...setDbCaFileText(before, key, caFile) })
    } catch (e) {
      fail(`${name}: ${e instanceof Error ? e.message : e}`)
    }
  }
  const what = jobs.map((j) => `${j.key} (${j.name})${j.changed ? '' : ' [already so]'}`).join(' and ')
  if (args.includes('--dry-run')) {
    console.log(`Dry run (nothing written): would set sslmode=verify-full and sslrootcert=${caFile} in ${what}.`)
    process.exit(0)
  }
  // Fix round 3 (re-review 3, RR3-N2): each file is replaced atomically; when a later one fails, the ones already replaced are put back
  // (the same atomic replace, from the text read before), so the two addresses never disagree. What could not be put back is named.
  const replaced = []
  for (const j of jobs) {
    if (!j.changed) continue
    try {
      replaceLockedFile(dir, j.file, j.before, j.text)
      replaced.push(j)
    } catch (e) {
      const back = []
      const notBack = []
      for (const d of replaced.reverse()) {
        try {
          replaceLockedFile(dir, d.file, d.text, d.before)
          back.push(d.name)
        } catch (e2) {
          notBack.push(`${d.name} (${e2 instanceof Error ? e2.message : e2})`)
        }
      }
      const said = [`${e instanceof Error ? e.message : e}`.replace(/\.$/, '')]
      if (back.length) said.push(`${back.join(' and ')} was replaced already and has been put back as it was`)
      if (notBack.length) said.push(`CHANGED and could not be put back: ${notBack.join('; ')}: it now has sslmode=verify-full and sslrootcert, the other file not; run this again once the cause is fixed`)
      else said.push('neither file is changed')
      fail(`${said.join('. ')}.`)
    }
  }
  console.log(`Set sslmode=verify-full and sslrootcert=${caFile} in ${what}.`)
  console.log('Next: restart DrishtiPostgrest and DrishtiAuth (drishti-services.ps1 -Action Restart), then -Action Audit (install-citykart.md section 5a).')
  process.exit(0)
}

// DW-2 fix round 1 (R5): --rotate-service-keys --config-dir <folder>: new anon and service_role keys (one year) signed with the
// existing JWT secret (PGRST_JWT_SECRET of postgrest.env), written into web.env in place of the old ones. Everything is computed first;
// the new text goes into a locked temporary file inside the configuration folder, takes web.env's access rules and replaces web.env by an
// atomic rename (re-review RR1-N2); nothing changes if a key line is missing. Names and expiry dates only are printed. Then: update.ps1 (the anon key is built into the pages), which
// restarts the services (secret-rotation.md).
if (args.includes('--rotate-service-keys')) {
  const dirArg = valueOf('config-dir')
  if (!dirArg) fail('--rotate-service-keys needs --config-dir <folder> (the folder of web.env and postgrest.env, for example C:\\Drishti\\config).')
  const dir = path.resolve(dirArg)
  const webFile = path.join(dir, 'web.env')
  const restFile = path.join(dir, 'postgrest.env')
  for (const f of [webFile, restFile]) if (!existsSync(f)) fail(`${f} is missing: nothing was changed (the keys of a self-run data API live in web.env, signed with the secret of postgrest.env).`)
  const before = readFileSync(webFile, 'utf8')
  let result
  try {
    result = rotateApiKeysText({ webEnv: before, jwtSecret: envValue(readFileSync(restFile, 'utf8'), 'PGRST_JWT_SECRET') ?? '' })
  } catch (e) {
    fail(String(e instanceof Error ? e.message : e))
  }
  const when = Object.entries(result.expires).map(([k, exp]) => `${k} (valid until ${new Date(exp * 1000).toISOString().slice(0, 10)})`)
  if (args.includes('--dry-run')) {
    console.log(`Dry run (nothing written): would replace ${when.join(' and ')} in ${webFile}.`)
    process.exit(0)
  }
  // Re-review RR1-N2: written atomically (replaceLockedFile).
  try {
    replaceLockedFile(dir, webFile, before, result.text)
  } catch (e) {
    fail(String(e instanceof Error ? e.message : e))
  }
  console.log(`Replaced ${when.join(' and ')} in ${webFile}.`)
  console.log('Next: run deploy\\windows\\update.ps1 with the running release (the anon key is built into the pages); it rebuilds and restarts the')
  console.log('services, which then use the new keys (docs/drishti/runbooks/secret-rotation.md, "API keys of a self-run data API").')
  process.exit(0)
}

// P5.4: --production --out-dir <folder> writes the production skeleton, one file per Windows service (web.env, worker.env,
// gateway.env, go2rtc.env), to a folder OUTSIDE the repository, never over an existing file. Names only are printed.
if (args.includes('--production')) {
  const outDir = valueOf('out-dir')
  if (!outDir) fail('--production needs --out-dir <folder> (outside the repository, for example C:\\Drishti\\config).')
  const target = path.resolve(outDir)
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  if (insideDir(target, repo)) fail('The production env files must not be written inside the repository: choose a folder outside it (for example C:\\Drishti\\config).')
  const dataServices = args.includes('--data-services')
  const names = [...Object.keys(PRODUCTION_FILES), ...(dataServices ? ['postgrest.env', 'auth.env'] : [])]
  const existing = names.filter((f) => existsSync(path.join(target, f)))
  if (existing.length) fail(`Not written: ${existing.join(', ')} already exist in that folder (nothing is overwritten; edit them, or rotate single values with --file <file> --rotate=NAME).`)
  const envName = valueOf('jwt-secret-env')
  let jwtSecret = envName ? process.env[envName] : undefined
  if (envName && (typeof jwtSecret !== 'string' || jwtSecret.length < 32)) fail(`Environment variable ${envName} does not hold a JWT secret of 32 characters or more.`)
  let files
  if (dataServices) {
    const publicUrl = valueOf('public-url')
    const allowHttpLan = args.includes('--allow-http-lan')
    if (publicUrl !== undefined && !/^https:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/.test(publicUrl) && !(allowHttpLan && isHttpLanAddress(publicUrl))) fail('--public-url must be the https address people open, for example https://drishti.citykart.example (no path). Plain http is accepted only with --allow-http-lan and a private IPv4 address such as http://10.0.1.98:3214.')
    if (allowHttpLan && !isHttpLanAddress(publicUrl)) fail('--allow-http-lan needs --public-url http://<private IPv4 address>[:port] (10.x, 172.16-31.x or 192.168.x).')
    let ds
    try {
      ds = dataServiceSettings({ jwtSecret, dbHost: valueOf('db-host'), dbPort: valueOf('db-port'), dbName: valueOf('db-name'), dbCaFile: valueOf('db-ca-file'), publicUrl, webPort: valueOf('web-port'), allowHttpLan })
    } catch (e) {
      fail(String(e instanceof Error ? e.message : e))
    }
    jwtSecret = ds.jwtSecret
    files = { ...productionEnvFiles({ jwtSecret, set: ds.set }), ...ds.files }
  } else files = productionEnvFiles({ jwtSecret })
  if (args.includes('--dry-run')) {
    console.log(`Dry run (nothing written): would write ${Object.keys(files).join(', ')} to ${target}.`)
    process.exit(0)
  }
  // Review I-7: a folder made here is locked at once; each file is created EMPTY, locked, and only then given its secrets.
  // Review 2 N-3: every folder made here is locked as soon as it exists, C:Drishti itself included (not only the last one).
  if (!existsSync(target)) mkdirLocked(target)
  // Re-review M-new-5: an existing folder may not be locked: the temporary copies are made in a locked folder of their own.
  const work = lockedWorkDir(target)
  try {
    for (const [name, text] of Object.entries(files)) {
      const tmp = path.join(work.dir, `${name}.tmp-${process.pid}`)
      writeFileSync(tmp, '', { mode: 0o600, flag: 'wx' })
      lockPath(tmp)
      writeFileSync(tmp, text, { mode: 0o600 })
      renameSync(tmp, path.join(target, name))
    }
  } finally {
    work.done()
  }
  console.log(`Wrote ${Object.keys(files).join(', ')} to ${target} (each readable by SYSTEM and the Administrators only, until the install grants its service).`)
  if (!jwtSecret) console.log('The database keys are empty: run again per file with --file <file> --jwt-secret-env NAME --only=<KEY> (prints names only).')
  if (dataServices) {
    console.log('postgrest.env and auth.env hold new passwords for the database logins authenticator and drishti_auth: the DBA sets them on the')
    console.log('database server (\\password authenticator, \\password drishti_auth), copied from the address lines of those files (install-citykart.md).')
    console.log('The API address and the anon and service_role keys are filled in; check NEXT_PUBLIC_APP_URL, GATEWAY_ALLOWED_ORIGINS and GOTRUE_SITE_URL,')
  } else console.log('Fill the addresses (NEXT_PUBLIC_SUPABASE_URL, SUPABASE_URL, NEXT_PUBLIC_APP_URL, GATEWAY_ALLOWED_ORIGINS) and the project keys in web.env,')
  console.log('then run deploy\\windows\\drishti-services.ps1 -Action Install (or -Action RepairAcl): it gives each service read access to its own file.')
  process.exit(0)
}

const file = path.resolve(valueOf('file') ?? '.env.local')
const rotateFlag = flag('rotate')
const rotate = rotateFlag === undefined ? false : rotateFlag.includes('=') ? list(rotateFlag.slice(rotateFlag.indexOf('=') + 1)) : true
const only = flag('only') ? list(valueOf('only')) : undefined
const dryRun = args.includes('--dry-run')
for (const k of [...(rotate instanceof Set ? rotate : []), ...(only ?? [])]) if (!ALL_KEYS.includes(k)) fail(`Unknown key: ${k}`)

const before = existsSync(file) ? readFileSync(file, 'utf8') : ''
const steps = plan(before, { rotate, only })
const writing = steps.filter((s) => s.action !== 'keep')

let jwtSecret
if (writing.some((s) => SERVICE_KEYS.includes(s.key))) {
  const envName = valueOf('jwt-secret-env')
  if (envName) jwtSecret = process.env[envName]
  else {
    try {
      jwtSecret = parseEnvOutput(execSync('npx supabase status -o env', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })).JWT_SECRET
    } catch {
      jwtSecret = undefined
    }
  }
  if (typeof jwtSecret !== 'string' || jwtSecret.length < 32) {
    fail('The project JWT secret is needed for the service keys: start the local stack (npm run db:start) or pass --jwt-secret-env NAME.')
  }
}

const values = Object.fromEntries(writing.map((s) => [s.key, valueFor(s.key, { jwtSecret })]))
const say = (action) => steps.filter((s) => s.action === action).map((s) => s.key)
const added = say('add')
const rotated = say('rotate')
const kept = say('keep')
if (dryRun) {
  console.log(`Dry run for ${path.basename(file)} (nothing written).`)
} else if (writing.length > 0) {
  // Review I-7: the temporary copy is locked before the secrets go in. A file that exists is then rewritten IN PLACE (on Windows), so
  // its ACL (the service account's read right) is kept: a rename would give it the temporary file's ACL instead. The temporary copy,
  // complete, is removed afterwards (it is the recovery copy if the in-place write were interrupted).
  // Re-review M-new-5: the temporary copy is made in a locked folder of its own (the file's folder may not be locked).
  const work = lockedWorkDir(path.dirname(file))
  try {
    const tmp = path.join(work.dir, `${path.basename(file)}.tmp-${process.pid}`)
    const text = render(before, steps, values)
    writeFileSync(tmp, '', { mode: 0o600, flag: 'wx' })
    lockPath(tmp)
    writeFileSync(tmp, text, { mode: 0o600 })
    if (windowsAcl && existsSync(file)) {
      writeFileSync(file, text)
      rmSync(tmp, { force: true })
    } else renameSync(tmp, file)
  } finally {
    work.done()
  }
  console.log(`Wrote ${path.basename(file)}.`)
} else {
  console.log(`${path.basename(file)} already has every key; nothing written.`)
}
if (added.length) console.log(`Added: ${added.join(', ')}`)
if (rotated.length) console.log(`Rotated: ${rotated.join(', ')}`)
if (kept.length) console.log(`Kept (already set; use --rotate=NAME to replace): ${kept.join(', ')}`)
if (writing.length) console.log('Restart the processes that read these keys (docs/drishti/runbooks/secret-rotation.md).')
