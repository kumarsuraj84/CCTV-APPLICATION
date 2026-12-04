// DW-1: applies the pending migrations of a release to a PLAIN PostgreSQL database (no Supabase CLI), as the database owner, and records
// each one in supabase_migrations.schema_migrations exactly as the Supabase CLI does (version, name, the statements). Used by
// deploy/windows/update.ps1 and restore.ps1 with MigrationMode 'Runner' (docs/drishti/runbooks/windows-services.md).
//
//   node scripts/db-migrate.mjs --psql "C:\Program Files\PostgreSQL\17\bin\psql.exe" [--dir supabase\migrations] [--dry-run]
//
// The connection comes from the environment only (PGHOST, PGPORT, PGUSER, PGDATABASE, PGPASSWORD): never a password on a command line.
// Refuses, before anything changes: a login that is not the application's owner (the owner of public.organizations; before migration
// 0001, the database's owner); a version the database applied that has no file (a gap); a file older than the newest applied one that
// is not applied (out of order); an applied file whose statements changed, unless that recorded text is listed as a reviewed earlier
// version in scripts/lib/migration-accepted-edits.json (reported as an "accepted edit"); two files with one version; a pending file whose
// transaction control is not one BEGIN first and one COMMIT last. Each file runs as one transaction with its record (the file's own
// BEGIN ... COMMIT, or one around it), and the record is read back afterwards; the first failure stops the run (the files before it
// stay applied and recorded). --dry-run reads the database and prints the plan only (exit code 1 when it would refuse).
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyScript, BOOKKEEPING_SQL, ownerProblem, planMigrations, requiresProblem } from './lib/migration-runner.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const value = (name) => {
  const i = argv.indexOf(name)
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null
}
const dry = flag('--dry-run') || flag('--whatif')
const dir = path.resolve(value('--dir') ?? path.join(here, '..', 'supabase', 'migrations'))
const psqlExe = value('--psql') ?? process.env.DRISHTI_PSQL ?? ''
const say = (kind, text) => console.log(`[${kind}] ${text}`)
const fail = (text) => {
  say('fail', text)
  process.exit(1)
}

if (!psqlExe || !existsSync(psqlExe)) fail(`psql was not found: give its full path with --psql (the PostgreSQL client's bin folder), got '${psqlExe}'. Nothing was changed.`)
if (!existsSync(dir)) fail(`the migrations folder ${dir} does not exist. Nothing was changed.`)
for (const k of ['PGHOST', 'PGUSER', 'PGDATABASE']) if (!process.env[k]) fail(`${k} is not set (the connection comes from PGHOST, PGPORT, PGUSER, PGDATABASE and PGPASSWORD). Nothing was changed.`)

const env = { ...process.env, PGCLIENTENCODING: 'UTF8', PGAPPNAME: 'drishti-db-migrate' }
function psql(args, input) {
  const r = spawnSync(psqlExe, ['-X', '-q', '-v', 'ON_ERROR_STOP=1', ...args], { env, input, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, windowsHide: true })
  if (r.error) throw r.error
  return r
}
function query(sql) {
  const r = psql(['-At', '-c', sql])
  if (r.status !== 0) fail(`the database did not answer: ${(r.stderr || '').trim()}`)
  return r.stdout.replace(/\r?\n$/, '')
}

// The reviewed earlier texts of applied files (fix round 1, R2): kept next to the runner, changed only with a review.
const acceptedPath = path.join(here, 'lib', 'migration-accepted-edits.json')
let accepted = {}
try {
  accepted = JSON.parse(readFileSync(acceptedPath, 'utf8')).accepted ?? {}
} catch (e) {
  fail(`${acceptedPath} cannot be read (${e.message}). Nothing was changed.`)
}

const who = query("SELECT pg_catalog.json_build_object('user', current_user, 'owner', pg_catalog.pg_get_userbyid(d.datdba), 'objectOwner', (SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c WHERE c.oid = pg_catalog.to_regclass('public.organizations')), 'db', current_database(), 'version', pg_catalog.current_setting('server_version'), 'table', pg_catalog.to_regclass('supabase_migrations.schema_migrations') IS NOT NULL) FROM pg_catalog.pg_database d WHERE d.datname = current_database()")
const info = JSON.parse(who)
say('info', `database ${info.db} (PostgreSQL ${info.version}), signed in as ${info.user}; application owner ${info.objectOwner ?? '(no public.organizations yet)'}, database owner ${info.owner}`)
const notOwner = ownerProblem(info)
if (notOwner) fail(`${notOwner}. Nothing was changed.`)
const applied = info.table
  ? JSON.parse(query("SELECT coalesce(pg_catalog.json_agg(pg_catalog.json_build_object('version', m.version, 'name', m.name, 'statements', m.statements) ORDER BY m.version), '[]') FROM supabase_migrations.schema_migrations m"))
  : []
const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort().map((name) => ({ name, text: readFileSync(path.join(dir, name), 'utf8') }))
const plan = planMigrations(files, applied, accepted)
say('info', `${plan.applied} migration(s) applied, level ${plan.level ?? 'none'}; ${files.length} file(s) in ${dir}`)
for (const a of plan.acceptedEdits) {
  say('info', `accepted edit: ${a.file} (the database recorded a reviewed earlier text, sha256 ${a.sha256.slice(0, 12)}...; ${a.why || 'see migration-accepted-edits.json'})`)
  // The earlier text lacks something the file now creates: the database must have it anyway (applied by hand), checked read-only.
  // Fix round 2 (N4): planMigrations has already refused a condition that is not one read-only expression (requiresProblem); it is
  // checked again here, and the session is made read-only by its own command before the condition is sent.
  if (a.requires) {
    const bad = requiresProblem(a.requires)
    if (bad) fail(`${a.file}: ${bad}. Nothing was changed.`)
    const r = psql(['-At', '-c', 'SET default_transaction_read_only = on', '-c', `SELECT coalesce((${a.requires})::boolean, false)::text`])
    const got = r.status === 0 ? r.stdout.trim() : `error: ${(r.stderr || '').trim()}`
    if (got !== 'true') plan.problems.push(`${a.file}: the database recorded a reviewed earlier text but does not have what the file adds since then (the condition in migration-accepted-edits.json is not met: ${got || 'no answer'}); apply that part by hand after a review, or restore from a database that has it`)
  }
}
if (plan.problems.length) {
  for (const p of plan.problems) say('fail', p)
  fail(`refused: ${plan.problems.length} problem(s) above. Nothing was changed.`)
}
if (!plan.pending.length) {
  say('ok', 'nothing to apply: the database is at the level of this release')
  process.exit(0)
}
for (const m of plan.pending) say(dry ? 'plan' : 'info', `${dry ? 'would apply' : 'pending'}: ${m.file} (${m.statements.length} statements)`)
if (dry) {
  say('plan', `dry run: ${plan.pending.length} migration(s) would be applied as ${info.user} and recorded in supabase_migrations.schema_migrations; nothing was changed`)
  process.exit(0)
}

if (!info.table) {
  const r = psql(['-c', BOOKKEEPING_SQL])
  if (r.status !== 0) fail(`supabase_migrations.schema_migrations could not be created: ${(r.stderr || '').trim()}`)
  say('ok', 'created supabase_migrations.schema_migrations')
}
let n = 0
for (const m of plan.pending) {
  const t0 = Date.now()
  const r = psql(['-f', '-'], applyScript(m))
  if (r.status !== 0) {
    const errs = (r.stderr || '').split(/\r?\n/).filter((l) => /ERROR|FATAL|DETAIL|HINT|CONTEXT|LINE/.test(l)).slice(0, 12)
    for (const l of errs) say('fail', l.trim())
    fail(`${m.file} failed and was rolled back; ${n} migration(s) before it were applied and recorded. Nothing after it was run.`)
  }
  // Fix round 1 (R5): read the record back in a new session; a transaction that never committed leaves none.
  const back = query(`SELECT count(*) FROM supabase_migrations.schema_migrations WHERE version = '${m.version}'`)
  if (back.trim() !== '1') fail(`${m.file}: psql finished but the database has no record of it (the transaction did not commit); ${n} migration(s) before it were applied and recorded.`)
  n++
  say('ok', `${m.file} applied and recorded (${Date.now() - t0} ms)`)
}
say('ok', `${n} migration(s) applied; level ${plan.pending[plan.pending.length - 1].version}`)
