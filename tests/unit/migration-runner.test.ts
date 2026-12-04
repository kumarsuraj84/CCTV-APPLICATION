// DW-1 part 1: the migration runner for a plain PostgreSQL server (scripts/db-migrate.mjs, scripts/lib/migration-runner.mjs). The pure
// parts on made-up data and on the repository's own migrations; the program itself only up to its refusals before any connection
// (no database, no psql: nothing is written or run besides node with the repository's script). The runner against real databases is
// in docs/drishti/winpg-proof.md section 11 (the throwaway PostgreSQL 17 cluster and disposable databases of the dev stack).
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { applyScript, BOOKKEEPING_SQL, hasOwnTransaction, planMigrations, splitStatements } from '@/scripts/lib/migration-runner.mjs'

type Planned = { version: string; name: string; file: string; statements: string[] }
type Plan = { pending: Planned[]; applied: number; level: string | null; problems: string[] }
const split = splitStatements as (sql: string) => string[]
const plan = planMigrations as (files: { name: string; text: string }[], applied: { version: string; name?: string; statements: string[] | null }[]) => Plan
const script = applyScript as (m: Planned) => string

const ROOT = path.resolve(__dirname, '../..')
const MIG = path.join(ROOT, 'supabase', 'migrations')

describe('splitStatements: as the Supabase CLI records a file', () => {
  it('a semicolon ends a statement only outside strings, identifiers, comments and dollar-quoted bodies', () => {
    const sql = [
      '-- head comment; with a semicolon',
      'BEGIN;',
      "INSERT INTO t VALUES ('a;b', 'it''s; fine', E'x\\';y');",
      'SELECT "odd;name" FROM x; /* block; /* nested; */ still; */ SELECT 2;',
      'CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS $$ BEGIN RETURN 1; END $$;',
      'CREATE FUNCTION g() RETURNS text LANGUAGE sql AS $body$ SELECT $$x;y$$ $body$;',
      'CREATE FUNCTION h() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END;',
      'SELECT a$b FROM c;',
      ';;',
      'COMMIT;',
      '-- trailing comment',
    ].join('\n')
    expect(split(sql)).toEqual([
      '-- head comment; with a semicolon\nBEGIN',
      "INSERT INTO t VALUES ('a;b', 'it''s; fine', E'x\\';y')",
      'SELECT "odd;name" FROM x',
      '/* block; /* nested; */ still; */ SELECT 2',
      'CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS $$ BEGIN RETURN 1; END $$',
      'CREATE FUNCTION g() RETURNS text LANGUAGE sql AS $body$ SELECT $$x;y$$ $body$',
      'CREATE FUNCTION h() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END',
      'SELECT a$b FROM c',
      'COMMIT',
      '-- trailing comment',
    ])
  })

  it('every migration of the repository splits into statements that end where a semicolon closes them', () => {
    for (const f of readdirSync(MIG).filter((x) => x.endsWith('.sql'))) {
      const st = split(readFileSync(path.join(MIG, f), 'utf8'))
      expect(st.length, f).toBeGreaterThan(1)
      for (const s of st) expect(s, f).toBe(s.trim())
    }
  })
})

describe('planMigrations: refuses before anything changes', () => {
  const file = (version: string, name: string, text = 'BEGIN;\nSELECT 1;\nCOMMIT;\n') => ({ name: `${version}_${name}.sql`, text })
  const applied = (version: string, name: string, text = 'BEGIN;\nSELECT 1;\nCOMMIT;\n') => ({ version, name, statements: split(text) })
  const F = [file('20260101000001', 'one'), file('20260101000002', 'two'), file('20260101000003', 'three')]

  it('an empty database: every file pending, in order', () => {
    const p = plan([...F].reverse(), [])
    expect(p.problems).toEqual([])
    expect(p.level).toBeNull()
    expect(p.pending.map((m) => m.file)).toEqual(F.map((f) => f.name))
    expect(p.pending[0]).toMatchObject({ version: '20260101000001', name: 'one', statements: ['BEGIN', 'SELECT 1', 'COMMIT'] })
  })

  it('applied files are skipped; the newer ones are pending', () => {
    const p = plan(F, [applied('20260101000001', 'one')])
    expect(p.problems).toEqual([])
    expect(p.applied).toBe(1)
    expect(p.level).toBe('20260101000001')
    expect(p.pending.map((m) => m.version)).toEqual(['20260101000002', '20260101000003'])
  })

  it('a gap (applied without a file), out of order, a changed file, a bad name and a duplicate version are refused, nothing pending', () => {
    const gap = plan(F.slice(1), [applied('20260101000001', 'one')])
    expect(gap.pending).toEqual([])
    expect(gap.problems.join('\n')).toMatch(/version 20260101000001 \(one\) is applied in the database but has no file here \(a gap/)
    const order = plan(F, [applied('20260101000001', 'one'), applied('20260101000003', 'three')])
    expect(order.pending).toEqual([])
    expect(order.problems.join('\n')).toMatch(/20260101000002_two\.sql: older than the newest applied version 20260101000003 but not applied \(out of order\)/)
    const changed = plan([file('20260101000001', 'one', 'BEGIN;\nSELECT 2;\nCOMMIT;\n'), ...F.slice(1)], [applied('20260101000001', 'one')])
    expect(changed.pending).toEqual([])
    expect(changed.problems.join('\n')).toMatch(/20260101000001_one\.sql: changed since it was applied \(statement 2 of 3 differs/)
    // Line endings alone are not a change (a Windows checkout has CRLF; the database may hold LF).
    const crlf = plan([file('20260101000001', 'one', '-- c\r\nBEGIN;\r\nSELECT\r\n 1;\r\nCOMMIT;\r\n'), ...F.slice(1)], [applied('20260101000001', 'one', '-- c\nBEGIN;\nSELECT\n 1;\nCOMMIT;\n')])
    expect(crlf).toMatchObject({ problems: [] })
    expect(crlf.pending.map((x) => x.version)).toEqual(['20260101000002', '20260101000003'])
    const unknown = plan(F, [{ version: '20260101000001', name: 'one', statements: null }])
    expect(unknown.problems.join('\n')).toMatch(/recorded no statements/)
    const names = plan([...F, { name: '2026_bad.sql', text: '' }, file('20260101000003', 'again')], [])
    expect(names.pending).toEqual([])
    expect(names.problems.join('\n')).toMatch(/2026_bad\.sql: not a migration file name/)
    expect(names.problems.join('\n')).toMatch(/20260101000003_again\.sql: version 20260101000003 is used by 20260101000003_three\.sql too/)
  })

  it("the repository's migrations: unique versions, valid names, all pending on an empty database", () => {
    const files = readdirSync(MIG).map((name) => ({ name, text: readFileSync(path.join(MIG, name), 'utf8') }))
    const p = plan(files, [])
    expect(p.problems).toEqual([])
    expect(p.pending.length).toBe(files.filter((f) => f.name.endsWith('.sql')).length)
    // Re-planning with what the runner would record: nothing left, nothing refused.
    const again = plan(files, p.pending.map((m) => ({ version: m.version, name: m.name, statements: m.statements })))
    expect(again).toMatchObject({ pending: [], problems: [] })
  })
})

describe('applyScript: one transaction per file, with its record', () => {
  const m = (text: string): Planned => ({ version: '20260101000009', name: 'nine', file: '20260101000009_nine.sql', statements: split(text) })

  it("a file with its own BEGIN ... COMMIT: the record just before its COMMIT, the statements as recorded", () => {
    const s = script(m('-- c\nBEGIN;\nSELECT 1; -- tail\nCOMMIT;\n'))
    expect(s.indexOf('INSERT INTO supabase_migrations.schema_migrations')).toBeLessThan(s.lastIndexOf('COMMIT'))
    expect(s.startsWith('-- c\nBEGIN\n;\nSELECT 1\n;\n')).toBe(true)
    // A statement ending in a line comment is closed on its own line.
    expect(script(m('BEGIN;\nSELECT 1 -- note\n;\nCOMMIT;'))).toContain('SELECT 1 -- note\n;')
    expect(s).toContain("ARRAY(SELECT pg_catalog.json_array_elements_text($m0$[\"-- c\\nBEGIN\",\"SELECT 1\",\"-- tail\\nCOMMIT\"]$m0$::json))")
  })

  it('a file without its own transaction is wrapped in one with its record; a dollar tag that the text uses is avoided', () => {
    const s = script(m('ALTER TYPE t ADD VALUE \'x\';\nSELECT \'$m0$\';'))
    expect(hasOwnTransaction(split("ALTER TYPE t ADD VALUE 'x';"))).toBe(false)
    expect(s.startsWith('BEGIN\n;\n')).toBe(true)
    expect(s.trimEnd().endsWith('COMMIT\n;')).toBe(true)
    expect(s).toContain('$m1$20260101000009$m1$')
  })

  it('the bookkeeping table is the Supabase CLI one (version, statements, name)', () => {
    expect(BOOKKEEPING_SQL).toMatch(/CREATE TABLE IF NOT EXISTS supabase_migrations\.schema_migrations \(version text NOT NULL PRIMARY KEY\)/)
    expect(BOOKKEEPING_SQL).toMatch(/ADD COLUMN IF NOT EXISTS statements text\[\]/)
    expect(BOOKKEEPING_SQL).toMatch(/ADD COLUMN IF NOT EXISTS name text/)
  })
})

describe('scripts/db-migrate.mjs refuses before connecting', () => {
  const run = (args: string[], env: Record<string, string | undefined> = {}) => {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'db-migrate.mjs'), ...args], {
      encoding: 'utf8', timeout: 30_000, env: { ...process.env, PGHOST: '', PGUSER: '', PGDATABASE: '', PGPASSWORD: '', DRISHTI_PSQL: '', ...env },
    })
    return { status: r.status, out: `${r.stdout}${r.stderr}` }
  }
  it('without psql, without a connection, or with a folder that does not exist: exit 1, nothing changed', () => {
    const noPsql = run(['--dry-run'])
    expect(noPsql.status).toBe(1)
    expect(noPsql.out).toMatch(/psql was not found: give its full path with --psql/)
    const psql = process.execPath // an existing file stands in for psql; nothing reaches it
    const noConn = run(['--psql', psql, '--dry-run'])
    expect(noConn.status).toBe(1)
    expect(noConn.out).toMatch(/PGHOST is not set/)
    const noDir = run(['--psql', psql, '--dir', path.join(ROOT, 'no-such-folder')], { PGHOST: '127.0.0.1', PGUSER: 'x', PGDATABASE: 'y' })
    expect(noDir.status).toBe(1)
    expect(noDir.out).toMatch(/the migrations folder .*no-such-folder does not exist/)
  })
})
