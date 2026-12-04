// DW-1 part 1: the migration runner for a plain PostgreSQL server (scripts/db-migrate.mjs, scripts/lib/migration-runner.mjs). The pure
// parts on made-up data and on the repository's own migrations; the program itself only up to its refusals before any connection
// (no database, no psql: nothing is written or run besides node with the repository's script). The runner against real databases is
// in docs/drishti/winpg-proof.md section 11 (the throwaway PostgreSQL 17 cluster and disposable databases of the dev stack).
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { applyScript, BOOKKEEPING_SQL, hasOwnTransaction, ownerProblem, planMigrations, requiresProblem, splitStatements, statementsHash, transactionProblem } from '@/scripts/lib/migration-runner.mjs'

type Planned = { version: string; name: string; file: string; statements: string[] }
type Plan = { pending: Planned[]; applied: number; level: string | null; problems: string[]; acceptedEdits: { version: string; file: string; sha256: string; why: string; requires: string | null }[] }
const split = splitStatements as (sql: string) => string[]
const plan = planMigrations as (files: { name: string; text: string }[], applied: { version: string; name?: string; statements: string[] | null }[], accepted?: Record<string, { sha256: string; fileSha256?: string; why: string; requires?: string }[]>) => Plan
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

describe('fix round 1: the owner, the transaction shape, CASE in BEGIN ATOMIC, the reviewed earlier texts', () => {
  const file = (version: string, name: string, text = 'BEGIN;\nSELECT 1;\nCOMMIT;\n') => ({ name: `${version}_${name}.sql`, text })

  it('R1: the migration login must be the owner of public.organizations (the database owner only before it exists)', () => {
    const owner = ownerProblem as (i: { user: string; owner: string; objectOwner: string | null }) => string | null
    expect(owner({ user: 'ckdrishti_owner', owner: 'postgres', objectOwner: 'ckdrishti_owner' })).toBeNull()
    expect(owner({ user: 'postgres', owner: 'postgres', objectOwner: 'ckdrishti_owner' })).toMatch(/owner of the application's objects \(ckdrishti_owner, the owner of public\.organizations\), not postgres: set PGUSER to ckdrishti_owner \(the database itself is owned by postgres/)
    expect(owner({ user: 'ckdrishti_owner', owner: 'ckdrishti_owner', objectOwner: null })).toBeNull()
    expect(owner({ user: 'someone', owner: 'ckdrishti_owner', objectOwner: null })).toMatch(/without public\.organizations is migrated by its owner \(ckdrishti_owner\), not someone/)
  })

  it('R5: a pending file must be one BEGIN first and one COMMIT last, or have no transaction control; anything else is refused', () => {
    const tx = transactionProblem as (s: string[]) => string | null
    expect(tx(split('BEGIN;\nSELECT 1;\nCOMMIT;'))).toBeNull()
    expect(tx(split('SELECT 1;\nSELECT 2;'))).toBeNull()
    expect(tx(split('START TRANSACTION;\nSELECT 1;\nEND;'))).toBeNull()
    for (const bad of ['BEGIN;\nSELECT 1;', 'BEGIN;\nSELECT 1;\nCOMMIT;\nBEGIN;\nSELECT 2;\nCOMMIT;', 'SELECT 1;\nCOMMIT;', 'BEGIN;\nSAVEPOINT a;\nSELECT 1;\nCOMMIT;', 'BEGIN;\nSELECT 1;\nROLLBACK;', 'SELECT 0;\nBEGIN;\nSELECT 1;\nCOMMIT;']) {
      expect(tx(split(bad)), bad).toMatch(/is not one BEGIN as the first statement and one COMMIT as the last/)
    }
    const p = plan([file('20260101000001', 'one'), file('20260101000002', 'open', 'BEGIN;\nCREATE TABLE t (x int);\n')], [])
    expect(p.pending).toEqual([])
    expect(p.problems.join('\n')).toMatch(/20260101000002_open\.sql: its transaction control is not one BEGIN/)
    expect(() => script({ version: '20260101000002', name: 'open', file: '20260101000002_open.sql', statements: split('BEGIN;\nSELECT 1;') })).toThrow(/transaction control/)
  })

  it('R5: CASE inside BEGIN ATOMIC is one level more (as psqlscan counts it), and such a file is refused', () => {
    const body = 'CREATE FUNCTION f(x int) RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT CASE WHEN x > 0 THEN 1 ELSE 0 END; SELECT 2; END;\nSELECT 3;'
    expect(split(body)).toEqual(['CREATE FUNCTION f(x int) RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT CASE WHEN x > 0 THEN 1 ELSE 0 END; SELECT 2; END', 'SELECT 3'])
    const p = plan([file('20260101000001', 'atomic', `BEGIN;\n${body}\nCOMMIT;`)], [])
    expect(p.pending).toEqual([])
    expect(p.problems.join('\n')).toMatch(/20260101000001_atomic\.sql: a CASE inside a BEGIN ATOMIC body: not supported/)
    // Without CASE it is accepted.
    expect(plan([file('20260101000001', 'atomic', 'BEGIN;\nCREATE FUNCTION g() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; END;\nCOMMIT;')], []).problems).toEqual([])
  })

  it('R2/N1: an accepted edit needs BOTH the recorded earlier text and the reviewed file text; anything else is still refused', () => {
    const hash = statementsHash as (s: string[]) => string
    const old = split('BEGIN;\nSELECT 1; -- old comment\nCOMMIT;')
    const nowText = 'BEGIN;\nSELECT 1; -- new comment\nCOMMIT;'
    const now = hash(split(nowText))
    const recorded = [{ version: '20260101000001', name: 'one', statements: old }]
    const files = [file('20260101000001', 'one', nowText), file('20260101000002', 'two')]
    expect(plan(files, recorded).problems.join('\n')).toMatch(/changed since it was applied/)
    const entry = { sha256: hash(old), fileSha256: now, why: 'comment only' }
    const ok = plan(files, recorded, { '20260101000001': [entry] })
    expect(ok.problems).toEqual([])
    expect(ok.acceptedEdits).toEqual([{ version: '20260101000001', file: '20260101000001_one.sql', sha256: hash(old), why: 'comment only', requires: null }])
    expect(ok.pending.map((m) => m.version)).toEqual(['20260101000002'])
    // A condition the database must meet travels with the accepted edit (scripts/db-migrate.mjs evaluates it, read only).
    const req = "pg_catalog.to_regprocedure('public.f()') IS NOT NULL"
    expect(plan(files, recorded, { '20260101000001': [{ ...entry, requires: req }] }).acceptedEdits[0].requires).toBe(req)
    // N1: the file edited after the review (a later, unreviewed change) is "changed" again, although the recorded text is listed.
    const edited = [file('20260101000001', 'one', 'BEGIN;\nSELECT 1; -- new comment\nGRANT ALL ON t TO PUBLIC;\nCOMMIT;'), file('20260101000002', 'two')]
    const refused = plan(edited, recorded, { '20260101000001': [entry] })
    expect(refused.problems.join('\n')).toMatch(/20260101000001_one\.sql: changed since its accepted edit was reviewed/)
    expect(refused.pending).toEqual([])
    expect(refused.acceptedEdits).toEqual([])
    // An entry without the file pin, or a bare fingerprint string, is not enough.
    expect(plan(files, recorded, { '20260101000001': [{ sha256: hash(old), why: 'x' } as never] }).problems.join('\n')).toMatch(/changed since its accepted edit was reviewed/)
    expect(plan(files, recorded, { '20260101000001': [hash(old) as never] }).problems.join('\n')).toMatch(/changed since it was applied/)
    // A listed fingerprint of another version, or of another text, does not count.
    expect(plan(files, recorded, { '20260101000002': [entry] }).problems.join('\n')).toMatch(/changed since it was applied/)
    expect(plan(files, recorded, { '20260101000001': [{ ...entry, sha256: hash(split('SELECT 9;')) }] }).problems.join('\n')).toMatch(/changed since it was applied/)
    // The fingerprint ignores line endings and is stable.
    expect(hash(['a\r\nb', 'c'])).toBe(hash(['a\nb', 'c']))
    expect(hash(['ab', 'c'])).not.toBe(hash(['a', 'bc']))
  })

  it('N4: the runner itself refuses a requires condition that is not one read-only expression', () => {
    const problem = requiresProblem as (t: unknown) => string | null
    const hash = statementsHash as (s: string[]) => string
    expect(problem(undefined)).toBeNull()
    expect(problem("pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure('public.f(uuid, text[])')) LIKE '%x y%' AND pg_catalog.to_regclass('public.t') IS NOT NULL")).toBeNull()
    for (const bad of [
      'true); COMMIT; DROP TABLE public.t; SELECT (true',
      'true; SELECT 1',
      "pg_catalog.to_regclass(E'a\\x3b') IS NULL",
      'pg_catalog.to_regclass($$a$$) IS NULL',
      'true -- comment',
      'true /* comment */',
      '"public".x IS NULL',
      '(SELECT count(*) FROM public.t) > 0',
      "pg_catalog.pg_read_file('x') IS NULL",
      "pg_catalog.set_config('role', 'postgres', true) IS NULL",
      'public.f() IS NULL',
      'nextval(1) IS NULL',
      "(pg_catalog.to_regclass('t') IS NULL",
      "pg_catalog.to_regclass('t')) IS NULL (",
      "'unterminated",
      '',
      42,
    ]) expect(problem(bad), String(bad)).toBeTruthy()
    // A listed entry with such a condition is refused by the plan, before anything is sent to the database.
    const old = split('SELECT 1; -- a')
    const files = [file('20260101000001', 'one', 'SELECT 1; -- b')]
    const p = plan(files, [{ version: '20260101000001', statements: old }], {
      '20260101000001': [{ sha256: hash(old), fileSha256: hash(split('SELECT 1; -- b')), why: 'x', requires: 'true; DROP TABLE t' }],
    })
    expect(p.problems.join('\n')).toMatch(/its entry in migration-accepted-edits\.json is refused: requires may not contain ';'/)
    expect(p.acceptedEdits).toEqual([])
  })

  it('R2/N1: the committed list pins every entry to the file on disk now, and every condition passes the runner', () => {
    const list = JSON.parse(readFileSync(path.join(ROOT, 'scripts', 'lib', 'migration-accepted-edits.json'), 'utf8')).accepted as Record<string, { file: string; sha256: string; fileSha256: string; why: string; requires?: string }[]>
    const names = readdirSync(MIG)
    expect(Object.keys(list).length).toBeGreaterThanOrEqual(26)
    for (const [v, entries] of Object.entries(list)) {
      const f = names.find((n) => n.startsWith(`${v}_`))
      expect(f, v).toBeTruthy()
      // A migration listed here cannot be edited without a new review of its entry: this fails in development first.
      const now = (statementsHash as (s: string[]) => string)(split(readFileSync(path.join(MIG, f!), 'utf8')))
      for (const e of entries) {
        expect(e.sha256, v).toMatch(/^[0-9a-f]{64}$/)
        expect(e.fileSha256, `${v}: fileSha256 must be the file now (edited after its review? review the entry again)`).toBe(now)
        expect(e.why.length, v).toBeGreaterThan(20)
        expect(e.file).toBe(f)
        expect(e.sha256, v).not.toBe(now)
        expect((requiresProblem as (t: unknown) => string | null)(e.requires), v).toBeNull()
      }
    }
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

// Fix round 3 (re-review 2, N6), security review 1 (SEC-5): the DBA's check.sql runs as a superuser, so outside the bodies of its
// temporary SECURITY DEFINER functions (owned by the application owner) it may reach only pg_catalog and pg_temp objects. This reads
// the script as text. It catches the usual forms (quoted identifiers, comma joins, DO blocks with any dollar tag, a second search_path,
// SET/RESET ROLE, psql \connect and \i); check.sql's own runtime guards (owner checks before each call, the definers) are the real
// defence. The scanner is the security reviewer's (dwsec-review.md SEC-5), unchanged except for the types.
function superuserPartProblems(raw: string): string[] {
  const bad: string[] = []
  let code = raw.replace(/\r\n/g, '\n').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ')
  // only the bodies of the owner-owned pg_temp.drishti_* definers are skipped; their headers stay
  const defs = /(CREATE FUNCTION pg_temp\.drishti_\w+\(\)[^$]*?SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS )\$\$[\s\S]*?\$\$/g
  code = code.replace(defs, '$1 BODY')
  // every other dollar-quoted text (DO blocks, tagged or not) is code run as the superuser: unwrap, do not drop
  code = code.replace(/\$([A-Za-z_]*)\$([\s\S]*?)\$\1\$/g, ' $2 ')
  code = code.replace(/(?<!:):(?:'[A-Za-z_]+'|"[A-Za-z_]+"|\{\?[A-Za-z_]+\}|[A-Za-z_]+\b)(?!:)/g, ' VAR ') // psql variables, not ::casts
    .replace(/[Ee]?'(?:[^']|'')*'/g, ' LIT ')
    .replace(/"((?:[^"]|"")+)"/g, (_, s: string) => s.replace(/""/g, '"').toLowerCase()) // fold quoted identifiers
  const aliases = new Set<string>()
  for (const m of code.matchAll(/(?:\bfrom|\bjoin|,)(?=\s+(?:lateral\s+)?[\w.]+\s*(?:\([^()]*(?:\([^()]*\)[^()]*)*\))?\s+(?:as\s+)?([a-z_]\w*))/gi)) aliases.add(m[1].toLowerCase())
  for (const m of code.matchAll(/(?:\bwith|,)\s*([a-z_]\w*)\s*(?:\([^)]*\))?\s+as\s*\(/gi)) aliases.add(m[1].toLowerCase())
  for (const k of ['on', 'where', 'join', 'left', 'cross', 'inner', 'group', 'order', 'union', 'limit', 'select']) aliases.delete(k)
  for (const s of ['public', 'vault', 'auth', 'extensions', 'supabase_migrations']) if (aliases.has(s)) bad.push(`alias named like a schema: ${s}`)
  for (const m of code.matchAll(/\b([a-z_]\w*)\s*\.\s*([a-z_]\w*)/gi)) { // ANY qualified name, not only after FROM/JOIN/...
    const q = m[1].toLowerCase()
    if (!['pg_catalog', 'pg_temp'].includes(q) && !aliases.has(q)) bad.push(`qualified ${m[0]}`)
  }
  const paths = (code.match(/\bsearch_path\b/gi) ?? []).length
  if (paths !== 1 + [...raw.matchAll(defs)].length) bad.push(`search_path appears ${paths} times`) // the SET LOCAL + one per definer
  if (/\b(set|reset)\s+(local\s+|session\s+)?(role|session\s+authorization)\b/i.test(code)) bad.push('SET/RESET ROLE or SESSION AUTHORIZATION')
  if (/^\s*\\(c|connect|i|ir|include|include_relative|o|out|copy|setenv)\b|^\s*\\!/mi.test(code)) bad.push('psql \\connect, \\i, \\!, \\o, \\copy or \\setenv')
  return bad
}

describe('deploy/windows/postgres/check.sql: the superuser part reaches only pg_catalog and pg_temp', () => {
  const raw = readFileSync(path.join(ROOT, 'deploy', 'windows', 'postgres', 'check.sql'), 'utf8').replace(/\r\n/g, '\n')
  // For the ordering test: without comments, dollar-quoted bodies and string literals, in that order.
  const code = raw
    .replace(/--[^\n]*/g, ' ')
    .replace(/\$\$[\s\S]*?\$\$/g, ' BODY ')
    .replace(/'(?:[^']|'')*'/g, ' LIT ')

  it('search_path is pg_catalog, pg_temp before the first statement that reads anything, and event triggers are checked before any DDL', () => {
    const begin = code.indexOf('BEGIN;')
    const setPath = code.indexOf('SET LOCAL search_path = pg_catalog, pg_temp;')
    const evt = code.indexOf('pg_catalog.pg_event_trigger')
    const evtSetting = code.search(/pg_catalog\.current_setting\(\s*LIT\s*,\s*true\s*\)/)
    const firstDdl = code.search(/\b(CREATE|ALTER|DROP|GRANT|REVOKE)\b/)
    expect(begin).toBeGreaterThanOrEqual(0)
    expect(setPath).toBeGreaterThan(begin)
    expect(code.slice(begin + 6, setPath).trim()).toBe('')
    expect(evt).toBeGreaterThan(setPath)
    expect(evtSetting).toBeGreaterThan(setPath)
    expect(firstDdl).toBeGreaterThan(Math.max(evt, evtSetting))
    // SEC-4: any event trigger (enabled or not) and, on PostgreSQL 17+, event_triggers not off stop the script.
    expect(raw).toContain("current_setting('event_triggers', true)")
    expect(raw).not.toMatch(/evtenabled\s*<>\s*'D'/)
  })

  it('the superuser part has no qualified name outside pg_catalog and pg_temp, one search_path, no role switch, no \\connect (the reviewer\'s scanner)', () => {
    expect(superuserPartProblems(raw)).toEqual([])
    // The three reads of application objects are inside the definer bodies, and each body's function is given to the owner.
    for (const body of ['vault._decrypt', 'public.privilege_violations()', 'supabase_migrations.schema_migrations']) expect(raw).toContain(body)
    for (const fn of ['drishti_vault_read', 'drishti_pv_count', 'drishti_level_read']) {
      expect(raw).toMatch(new RegExp(`CREATE FUNCTION pg_temp\\.${fn}\\(\\)[^$]*SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS \\$\\$`))
      expect(raw).toContain(`ALTER FUNCTION pg_temp.${fn}() OWNER TO :"owner";`)
    }
  })

  // SEC-5: each evasion of the earlier scanner, inserted right after SET LOCAL search_path, is caught.
  const at = 'SET LOCAL search_path = pg_catalog, pg_temp;\n'
  const evasions: [string, string, RegExp][] = [
    ['(a) quoted identifiers', 'SELECT count(*) FROM "public"."recorders";\n', /qualified public\s*\.\s*recorders/],
    ['(b) a comma join', 'SELECT count(*) FROM pg_catalog.pg_class c, public.recorders x;\n', /qualified public\.recorders/],
    ['(c) a DO block', 'DO $$ BEGIN PERFORM public.privilege_violations(); END $$;\n', /qualified public\.privilege_violations/],
    ['(d) a second search_path', 'SET LOCAL search_path = public, pg_catalog;\n', /search_path appears/],
    ['(e) a $x$-tagged DO block', 'DO $x$ BEGIN PERFORM 1 FROM vault.secrets; END $x$;\n', /qualified vault\.secrets/],
    ['(f) RESET ROLE', 'RESET ROLE;\n', /SET\/RESET ROLE/],
    ['(g) psql \\connect', '\\connect ckdrishti\n', /psql \\connect/],
    ['(h) an alias named like a schema', 'SELECT vault.relname FROM pg_catalog.pg_class vault;\n', /alias named like a schema: vault/],
  ]
  for (const [name, insert, expected] of evasions) {
    it(`flags ${name}`, () => {
      expect(raw).toContain(at)
      const problems = superuserPartProblems(raw.replace(at, at + insert))
      expect(problems.join('\n')).toMatch(expected)
    })
  }
})

// Security re-review 1, R1-N1: the key holder's functions name pg_temp explicitly and LAST in their search_path, so a caller's
// temporary type (a domain named bytea, text, uuid ...) can never shadow a built-in one; search_path = '' searched pg_temp FIRST.
describe('deploy/windows/postgres/vault.sql: every function has search_path = pg_catalog, pg_temp', () => {
  const raw = readFileSync(path.join(ROOT, 'deploy', 'windows', 'postgres', 'vault.sql'), 'utf8').replace(/\r\n/g, '\n')
  const code = raw.replace(/--[^\n]*/g, ' ')
  it('each CREATE FUNCTION (the dynamic one in rotate_key included) sets it, and none sets search_path = empty', () => {
    const creates = [...code.matchAll(/CREATE OR REPLACE FUNCTION vault\.\w+\([^)]*\)[\s\S]*?\bAS\b/g)].map((m) => m[0])
    expect(creates.length).toBeGreaterThanOrEqual(12)
    for (const c of creates) expect(c, c.slice(0, 60)).toMatch(/SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS$/)
    expect(code).not.toMatch(/search_path\s*=\s*''/)
    expect(code).not.toMatch(/search_path = %L/)
  })
})

// Security re-review 2 (R2-N1, R2-N2, R2-N3): the DBA files' static shape. The behaviour is proved on a throwaway cluster with
// Supabase Auth really started (docs/drishti/winpg-proof.md section 17).
describe('deploy/windows/postgres: Supabase Auth ownership, check 26 path, backup login (security re-review 2)', () => {
  const read = (f: string) => readFileSync(path.join(ROOT, 'deploy', 'windows', 'postgres', f), 'utf8').replace(/\r\n/g, '\n')
  const code = (f: string) => read(f).replace(/--[^\n]*/g, ' ')
  it('R2-N1: bootstrap.sql (superuser) makes drishti_auth_owner, the migrator and schema auth; the guard covers them', () => {
    const b = code('bootstrap.sql')
    expect(b).toMatch(/CREATE ROLE drishti_auth_owner NOLOGIN/)
    expect(b).toMatch(/CREATE ROLE drishti_auth_migrator NOLOGIN/)
    expect(b).toMatch(/GRANT drishti_auth_owner TO drishti_auth_migrator WITH INHERIT TRUE, SET TRUE, ADMIN FALSE/)
    expect(b).toMatch(/ALTER ROLE drishti_auth_migrator SET role = drishti_auth_owner/)
    expect(b).toMatch(/CREATE SCHEMA IF NOT EXISTS auth AUTHORIZATION drishti_auth_owner/)
    expect(b).toMatch(/rolname IN \('drishti_backup_reader', :'backup', 'drishti_auth_owner', 'drishti_auth_migrator', 'drishti_auth'\) AND m\.admin_option AND NOT u\.rolsuper/)
    // the guard runs before \connect (the roles are server-wide)
    expect(b.indexOf('drishti_reader_taken')).toBeLessThan(b.indexOf('\\connect'))
  })
  it('R2-N1: bootstrap-owner.sql no longer gives schema auth to drishti_auth nor lets the owner act as it; the old B2 file refuses', () => {
    const o = code('bootstrap-owner.sql')
    expect(o).not.toMatch(/AUTHORIZATION drishti_auth\b/)
    expect(o).not.toMatch(/GRANT drishti_auth TO/)
    expect(code('bootstrap-owner-after-auth.sql')).toMatch(/RAISE EXCEPTION 'bootstrap-owner-after-auth\.sql is replaced by auth-ownership\.sql/)
    expect(code('bootstrap-owner-after-auth.sql')).not.toMatch(/SET ROLE|GRANT/)
  })
  it('R2-N1: auth-ownership.sql moves ownership to drishti_auth_owner and gives the runtime login DML only, in one transaction', () => {
    const a = code('auth-ownership.sql')
    expect(a).toMatch(/SET search_path = pg_catalog, pg_temp;/)
    expect(a.indexOf('drishti_evt_on')).toBeLessThan(a.indexOf('BEGIN;'))
    expect(a).toMatch(/ALTER SCHEMA auth OWNER TO drishti_auth_owner/)
    expect(a).toMatch(/GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA auth TO drishti_auth;/)
    expect(a).not.toMatch(/(TRIGGER|REFERENCES|TRUNCATE|CREATE)[^;]*TO drishti_auth\b/)
    expect(a).not.toMatch(/GRANT ALL/)
    expect(a.indexOf('BEGIN;')).toBeLessThan(a.indexOf('ALTER SCHEMA auth OWNER'))
    expect(a.indexOf('COMMIT;')).toBeGreaterThan(a.lastIndexOf('ALTER DEFAULT PRIVILEGES'))
  })
  it('R2-N1: check.sql 70 to 75 (owner role, migrator, ownership, the runtime login, triggers, pinned function bodies)', () => {
    const c = read('check.sql')
    for (const n of [70, 71, 72, 73, 74, 75]) expect(c).toMatch(new RegExp(`SELECT ${n}, '`))
    for (const f of ['auth.email()', 'auth.jwt()', 'auth.role()', 'auth.uid()']) expect(c).toMatch(new RegExp(`\\('${f.replace(/[.()]/g, '\\$&')}', '[0-9a-f]{32}'\\)`))
    expect(c).toMatch(/pg_catalog\.md5\(pg_catalog\.replace\(p\.prosrc, pg_catalog\.chr\(13\), ''\)\)/)
    expect(c).toMatch(/g\.tgname = 'drishti_users_role_check' AND c\.relname = 'users'/)
  })
  it('R2-N2: check 26 accepts exactly search_path = pg_catalog, pg_temp (no pattern ending in pg_temp)', () => {
    const c = read('check.sql')
    expect(c).toMatch(/AND NOT coalesce\('search_path=pg_catalog, pg_temp' = ANY \(p\.proconfig\), false\);/)
    expect(c).not.toMatch(/\^search_path=\.\*pg_temp\$/)
  })
  it('R2-N3: bootstrap.sql makes the backup login NOLOGIN; backup-login.sql refuses one a non-superuser administers; check 44 sees members and ADMIN', () => {
    expect(code('bootstrap.sql')).toMatch(/CREATE ROLE %I NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS', :'backup'\)/)
    const bl = code('backup-login.sql')
    expect(bl).toMatch(/WHERE m\.roleid = \(SELECT oid FROM pg_catalog\.pg_roles WHERE rolname = :'backup'\) AND m\.admin_option AND NOT u\.rolsuper \\gset/)
    // the refusal comes before the first change (CREATE ROLE / ALTER ROLE / GRANT / REVOKE)
    const firstChange = Math.min(...['CREATE ROLE', 'ALTER ROLE', 'GRANT ', 'REVOKE '].map((k) => bl.indexOf(k)).filter((i) => i >= 0))
    expect(bl.indexOf('\\if :drishti_login_taken')).toBeLessThan(firstChange)
    expect(bl).toMatch(/OR g\.rolname = :'backup' \\gexec/)
    expect(code('check.sql')).toMatch(/bk_bad AS \(/)
  })
})

// Security re-review 3 (R3-N1 and its notes): the DBA files' static shape. Proved on a throwaway cluster with Supabase Auth really
// migrated and started (docs/drishti/winpg-proof.md section 18).
describe('deploy/windows/postgres: drishti_auth made by the superuser, migrator NOLOGIN, role postgres (security re-review 3)', () => {
  const read = (f: string) => readFileSync(path.join(ROOT, 'deploy', 'windows', 'postgres', f), 'utf8').replace(/\r\n/g, '\n')
  const code = (f: string) => read(f).replace(/--[^\n]*/g, ' ')
  it('R3-N1: bootstrap.sql (superuser) makes drishti_auth with its settings; bootstrap-owner.sql no longer makes or alters it', () => {
    const b = code('bootstrap.sql')
    expect(b).toMatch(/CREATE ROLE drishti_auth LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS/)
    expect(b).toMatch(/ALTER ROLE drishti_auth SET search_path = auth;/)
    expect(b).toMatch(/REVOKE drishti_auth FROM/)
    // the refusal (and its conversion hint) comes before the first ALTER ROLE
    expect(b.indexOf('drishti_reader_taken')).toBeLessThan(b.indexOf('ALTER ROLE drishti_auth '))
    const o = code('bootstrap-owner.sql')
    expect(o).not.toMatch(/\('drishti_auth',/)
    expect(o).not.toMatch(/ALTER ROLE drishti_auth\b/)
    expect(o).not.toMatch(/GRANT drishti_auth\b/)
    expect(o).toMatch(/\('authenticator', 'LOGIN NOINHERIT'\)/)
  })
  it('R3-N1: check 23 refuses any SET membership of the owner; check 73 reports members and non-superuser ADMIN of drishti_auth', () => {
    const c = read('check.sql')
    expect(c).toMatch(/WHERE m\.inherit_option OR m\.set_option\) THEN 'FAIL' ELSE 'ok' END,/)
    expect(c).not.toMatch(/g\.rolname <> 'drishti_auth'/)
    expect(c).toMatch(/'has member ' \|\| u\.rolname/)
    expect(c).toMatch(/WHERE NOT \(u\.rolsuper AND m\.admin_option AND NOT m\.set_option AND NOT m\.inherit_option\)/)
  })
  it('the migrator is NOLOGIN except during a migrate: auth-ownership.sql switches it off, check 71 warns on LOGIN', () => {
    const a = code('auth-ownership.sql')
    expect(a).toMatch(/ALTER ROLE drishti_auth_migrator NOLOGIN;/)
    expect(a.indexOf('ALTER ROLE drishti_auth_migrator NOLOGIN')).toBeLessThan(a.indexOf('COMMIT;'))
    expect(a).toMatch(/'drishti_auth_owner', 'drishti_auth_migrator', 'drishti_auth'\)/)
    expect(read('check.sql')).toMatch(/THEN CASE WHEN \(SELECT x\.rolcanlogin FROM amig x\) THEN 'warn' ELSE 'ok' END ELSE 'FAIL' END,/)
  })
  it('check 74 also reports constraints, defaults, index expressions and policies on Auth tables calling non-pg_catalog functions', () => {
    const c = read('check.sql')
    for (const k of ['pg_constraint', 'pg_attrdef', 'pg_policy']) expect(c).toMatch(new RegExp(`d\\.classid = 'pg_catalog\\.${k}'::pg_catalog\\.regclass`))
    expect(c).toMatch(/c\.relkind IN \('i', 'I'\) AND n\.nspname = 'auth'/)
    expect(c).toMatch(/FROM auth_call x JOIN pg_catalog\.pg_proc p ON p\.oid = x\.fn JOIN pg_catalog\.pg_namespace pn ON pn\.oid = p\.pronamespace\n\s*WHERE pn\.nspname <> 'pg_catalog'\)/)
  })
  it('role postgres: bootstrap.sql makes it NOLOGIN with no attribute when absent; check 76', () => {
    expect(code('bootstrap.sql')).toMatch(/CREATE ROLE postgres NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'\n\s*WHERE NOT EXISTS \(SELECT 1 FROM pg_catalog\.pg_roles WHERE rolname = 'postgres'\) \\gexec/)
    const c = read('check.sql')
    expect(c).toMatch(/SELECT 76, '/)
    expect(c).toMatch(/WHEN \(SELECT x\.rolsuper FROM r x WHERE x\.rolname = 'postgres'\) THEN 'ok'/)
  })
})

// Security re-review 4 (R4-N1, R4-N2): proved on the throwaway cluster (docs/drishti/winpg-proof.md section 19).
describe('deploy/windows/postgres: Auth role settings reset, check 74 through operators and domains (security re-review 4)', () => {
  const read = (f: string) => readFileSync(path.join(ROOT, 'deploy', 'windows', 'postgres', f), 'utf8').replace(/\r\n/g, '\n')
  const code = (f: string) => read(f).replace(/--[^\n]*/g, ' ')
  it('R4-N1: bootstrap.sql resets every per-role setting of the three Auth roles, after the guard and before setting its own', () => {
    const b = code('bootstrap.sql')
    for (const r of ['drishti_auth_owner', 'drishti_auth_migrator', 'drishti_auth']) expect(b).toMatch(new RegExp(`ALTER ROLE ${r} RESET ALL;`))
    expect(b).toMatch(/format\('ALTER ROLE %I IN DATABASE %I RESET ALL', u\.rolname, b\.datname\)/)
    expect(b.indexOf('drishti_reader_taken')).toBeLessThan(b.indexOf('ALTER ROLE drishti_auth RESET ALL'))
    expect(b.indexOf('ALTER ROLE drishti_auth RESET ALL')).toBeLessThan(b.indexOf('ALTER ROLE drishti_auth SET search_path = auth'))
  })
  it('R4-N1: check 77 fails on any setting of the three roles but bootstrap.sql role-wide ones', () => {
    const c = read('check.sql')
    expect(c).toMatch(/SELECT 77, '/)
    expect(c).toMatch(/WHEN 'drishti_auth' THEN ARRAY\['idle_in_transaction_session_timeout=60000', 'search_path=auth'\]/)
    expect(c).toMatch(/WHEN 'drishti_auth_migrator' THEN ARRAY\['role=drishti_auth_owner', 'search_path=auth'\] END, false\)\)/)
  })
  it('R4-N2: check 74 follows operators to their function and covers the domains Auth columns use; no repeated label', () => {
    const c = read('check.sql')
    expect(c).toMatch(/^WITH RECURSIVE$/m)
    expect(c).toMatch(/auth_dom \(oid\) AS \(/)
    expect(c).toMatch(/op\.oprcode::pg_catalog\.oid/)
    expect(c).toMatch(/k\.contypid IN \(SELECT oid FROM pg_temp\.drishti_auth_dom\)/)
    expect(c).not.toMatch(/THEN 'constraint ' WHEN/)
  })
})
