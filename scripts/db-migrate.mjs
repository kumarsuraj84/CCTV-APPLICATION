// DW-1: applies the pending migrations of a release to a PLAIN PostgreSQL database (no Supabase CLI), as the database owner, and records
// each one in supabase_migrations.schema_migrations exactly as the Supabase CLI does (version, name, the statements). Used by
// deploy/windows/update.ps1 and restore.ps1 with MigrationMode 'Runner' (docs/drishti/runbooks/windows-services.md).
//
//   node scripts/db-migrate.mjs --psql "C:\Program Files\PostgreSQL\17\bin\psql.exe" [--dir supabase\migrations] [--dry-run]
//
// The connection comes from the environment only (PGHOST, PGPORT, PGUSER, PGDATABASE, PGPASSWORD): never a password on a command line.
// Refuses, before anything changes: a login that is not the database's owner; a version the database applied that has no file (a
// gap); a file older than the newest applied one that is not applied (out of order); an applied file whose statements changed; two
// files with one version. Each file runs as one transaction with its record (the file's own BEGIN ... COMMIT, or one around it); the
// first failure stops the run (the files before it stay applied and recorded). --dry-run reads the database and prints the plan only.
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyScript, BOOKKEEPING_SQL, planMigrations } from './lib/migration-runner.mjs'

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

const who = query("SELECT pg_catalog.json_build_object('user', current_user, 'owner', pg_catalog.pg_get_userbyid(d.datdba), 'db', current_database(), 'version', pg_catalog.current_setting('server_version'), 'table', pg_catalog.to_regclass('supabase_migrations.schema_migrations') IS NOT NULL) FROM pg_catalog.pg_database d WHERE d.datname = current_database()")
const info = JSON.parse(who)
say('info', `database ${info.db} (PostgreSQL ${info.version}), signed in as ${info.user}; owner ${info.owner}`)
if (info.user !== info.owner) fail(`the migrations are applied by the database owner (${info.owner}), not ${info.user}: set PGUSER to the owner. Nothing was changed.`)
const applied = info.table
  ? JSON.parse(query("SELECT coalesce(pg_catalog.json_agg(pg_catalog.json_build_object('version', m.version, 'name', m.name, 'statements', m.statements) ORDER BY m.version), '[]') FROM supabase_migrations.schema_migrations m"))
  : []
const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort().map((name) => ({ name, text: readFileSync(path.join(dir, name), 'utf8') }))
const plan = planMigrations(files, applied)
say('info', `${plan.applied} migration(s) applied, level ${plan.level ?? 'none'}; ${files.length} file(s) in ${dir}`)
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
  n++
  say('ok', `${m.file} applied and recorded (${Date.now() - t0} ms)`)
}
say('ok', `${n} migration(s) applied; level ${plan.pending[plan.pending.length - 1].version}`)
