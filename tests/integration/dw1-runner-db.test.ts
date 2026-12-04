// DW-1 fix round 1 (review DW1-R1, DW1-R2), local Supabase stack only, against the database directly (127.0.0.1:55322, the local
// stack's own password) with the PostgreSQL client of this computer (DRISHTI_PSQL, else PostgreSQL 17's default folder; skipped when
// there is none).
//  - R1: on a DISPOSABLE database (created and dropped here) whose owner (postgres) differs from the owner of public.organizations,
//    public.db_owner_role() (20261021000004's definition, read from the file) names the objects' owner, and scripts/db-migrate.mjs
//    refuses the database's owner as the migration login, before anything changes.
//  - R2: the dev database's own migration records (read only) plan cleanly with scripts/lib/migration-accepted-edits.json: nothing
//    refused, every reviewed earlier text reported as an accepted edit, nothing pending.
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { planMigrations } from '@/scripts/lib/migration-runner.mjs'

const ROOT = path.resolve(__dirname, '../..')
const PSQL = process.env.DRISHTI_PSQL || 'C:\\Program Files\\PostgreSQL\\17\\bin\\psql.exe'
const have = existsSync(PSQL)
const env = { ...process.env, PGHOST: '127.0.0.1', PGPORT: '55322', PGUSER: 'postgres', PGPASSWORD: 'postgres', PGCLIENTENCODING: 'UTF8' }
const psql = (db: string, sql: string) => {
  const r = spawnSync(PSQL, ['-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-d', db, '-f', '-'], { input: sql, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (r.status !== 0) throw new Error(`psql failed: ${r.stderr}`)
  return r.stdout.trim()
}
const db = `dw1_owner_${randomBytes(4).toString('hex')}`

describe.skipIf(!have)('DW-1 fix round 1: the owner of the objects, and the reviewed earlier texts (local stack)', () => {
  beforeAll(() => {
    psql('postgres', `CREATE DATABASE ${db};`)
    // The function as migration 0004 defines it now (read from the file, so the test follows the migration).
    const m4 = readFileSync(path.join(ROOT, 'supabase', 'migrations', '20261021000004_hardening.sql'), 'utf8')
    const fn = /CREATE OR REPLACE FUNCTION public\.db_owner_role\(\)[\s\S]*?\n\$\$;/.exec(m4)![0]
    psql(db, `GRANT CREATE ON SCHEMA public TO authenticated;\nCREATE TABLE public.organizations (id int);\n${fn}\n`)
  })
  afterAll(() => {
    psql('postgres', `DROP DATABASE IF EXISTS ${db} WITH (FORCE);`)
  })

  const runner = (args: string[]) => {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'db-migrate.mjs'), '--psql', PSQL, ...args], { env: { ...env, PGDATABASE: db }, encoding: 'utf8', timeout: 60_000 })
    return { status: r.status, out: `${r.stdout}${r.stderr}` }
  }

  it('R1: db_owner_role() is the owner of public.organizations, not the database owner; the runner follows it', () => {
    expect(psql(db, 'SELECT public.db_owner_role();')).toBe('postgres')
    // The database's owner (postgres) is the migration login while it also owns the objects: the plan is read (dry run).
    const ok = runner(['--dry-run'])
    expect(ok.status, ok.out).toBe(0)
    expect(ok.out).toMatch(/application owner postgres, database owner postgres/)
    // The objects change hands: the database owner is no longer what counts.
    psql(db, 'ALTER TABLE public.organizations OWNER TO authenticated;')
    expect(psql(db, "SELECT public.db_owner_role() || '|' || pg_catalog.pg_get_userbyid(d.datdba) FROM pg_catalog.pg_database d WHERE d.datname = current_database();")).toBe('authenticated|postgres')
    const refused = runner(['--dry-run'])
    expect(refused.status).toBe(1)
    expect(refused.out).toMatch(/applied by the owner of the application's objects \(authenticated, the owner of public\.organizations\), not postgres/)
    expect(refused.out).toMatch(/the database itself is owned by postgres; that is not what counts/)
    expect(refused.out).toMatch(/Nothing was changed/)
    expect(psql(db, "SELECT pg_catalog.to_regclass('supabase_migrations.schema_migrations') IS NULL;")).toBe('t')
  })

  it("R2: the dev database's records plan cleanly with the reviewed earlier texts (read only)", () => {
    const applied = JSON.parse(psql('postgres', "SELECT coalesce(pg_catalog.json_agg(pg_catalog.json_build_object('version', version, 'name', name, 'statements', statements) ORDER BY version), '[]') FROM supabase_migrations.schema_migrations;"))
    const dir = path.join(ROOT, 'supabase', 'migrations')
    const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).map((name) => ({ name, text: readFileSync(path.join(dir, name), 'utf8') }))
    const accepted = JSON.parse(readFileSync(path.join(ROOT, 'scripts', 'lib', 'migration-accepted-edits.json'), 'utf8')).accepted
    const without = planMigrations(files, applied)
    expect(without.problems.length).toBeGreaterThan(0) // the trap of review R2, without the list
    const p = planMigrations(files, applied, accepted)
    expect(p.problems).toEqual([])
    expect(p.pending).toEqual([])
    const listed = Object.keys(accepted).filter((v) => applied.some((a: { version: string }) => a.version === v))
    expect(p.acceptedEdits.map((a: { version: string }) => a.version).sort()).toEqual(listed.sort())
    // The earlier texts that lack code the files now create carry a condition (schema diff, winpg-proof section 12): the dev database
    // meets each one (the code was applied by hand); the disposable database, which has none of it, meets none.
    const withReq = p.acceptedEdits.filter((a: { requires: string | null }) => a.requires)
    expect(withReq.map((a: { version: string }) => a.version).sort()).toEqual(['20261021000017', '20261021000019', '20261021000034'])
    for (const a of withReq) {
      const q = `BEGIN READ ONLY;\nSELECT coalesce((${a.requires})::boolean, false);\nROLLBACK;\n`
      expect(psql('postgres', q), a.file).toBe('t')
      expect(psql(db, q), a.file).toBe('f')
    }
  })
})
