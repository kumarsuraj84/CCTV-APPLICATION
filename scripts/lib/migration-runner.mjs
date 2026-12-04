// DW-1: the migration runner for plain PostgreSQL (no Supabase CLI), the pure parts: how a migration file is split into statements
// (exactly as the Supabase CLI records them in supabase_migrations.schema_migrations.statements), and which files are pending, given
// what the database has applied. Nothing here touches a database or a file; scripts/db-migrate.mjs does that.

import { createHash } from 'node:crypto'

export const MIGRATION_FILE = /^(\d{14})_(.+)\.sql$/

/**
 * Splits SQL into statements the way the Supabase CLI does (its parser follows psqlscan.l): a semicolon ends a statement unless it is
 * inside a quoted string or identifier, a dollar-quoted body, a comment or a BEGIN ATOMIC ... END body. Each statement is trimmed and
 * keeps its leading comments; the semicolon itself is not kept; empty statements are dropped. Inside BEGIN ATOMIC, CASE also opens a level
 * that END closes (as psqlscan.l counts it); `info.atomicCase` is set when that happens: the runner refuses such a file (fix round 1,
 * R5), because whether the Supabase CLI's own parser splits it the same way is not proven.
 */
export function splitStatements(sql, info = {}) {
  const out = []
  let start = 0
  let i = 0
  const n = sql.length
  let atomicDepth = 0
  const push = (end) => {
    const s = sql.slice(start, end).trim()
    if (s) out.push(s)
  }
  const isWord = (c) => /[A-Za-z0-9_$]/.test(c ?? '')
  while (i < n) {
    const c = sql[i]
    if (c === '-' && sql[i + 1] === '-') {
      const e = sql.indexOf('\n', i + 2)
      i = e < 0 ? n : e + 1
      continue
    }
    if (c === '/' && sql[i + 1] === '*') {
      let depth = 1
      i += 2
      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') { depth++; i += 2 } else if (sql[i] === '*' && sql[i + 1] === '/') { depth--; i += 2 } else i++
      }
      continue
    }
    if (c === "'" || c === '"') {
      // E'...' strings: a backslash escapes the next character.
      const escapes = c === "'" && (sql[i - 1] === 'E' || sql[i - 1] === 'e') && !isWord(sql[i - 2])
      i++
      while (i < n) {
        if (escapes && sql[i] === '\\') { i += 2; continue }
        if (sql[i] === c) {
          if (sql[i + 1] === c) { i += 2; continue }
          break
        }
        i++
      }
      i++
      continue
    }
    if (c === '$' && !isWord(sql[i - 1])) {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i, i + 64))
      if (m) {
        const tag = m[0]
        const e = sql.indexOf(tag, i + tag.length)
        i = e < 0 ? n : e + tag.length
        continue
      }
    }
    if ((c === 'B' || c === 'b') && !isWord(sql[i - 1]) && /^begin\s+atomic\b/i.test(sql.slice(i, i + 32))) {
      atomicDepth++
      i += 5
      continue
    }
    if (atomicDepth > 0 && (c === 'C' || c === 'c') && !isWord(sql[i - 1]) && /^case\b/i.test(sql.slice(i, i + 5))) {
      atomicDepth++
      info.atomicCase = true
      i += 4
      continue
    }
    if (atomicDepth > 0 && (c === 'E' || c === 'e') && !isWord(sql[i - 1]) && /^end\b/i.test(sql.slice(i, i + 4))) {
      atomicDepth--
      i += 3
      continue
    }
    if (c === ';' && atomicDepth === 0) {
      push(i)
      start = i + 1
    }
    i++
  }
  push(n)
  return out
}

/** The statement without its leading comments, for recognising BEGIN / COMMIT. */
function code(statement) {
  return statement.replace(/^(\s*(--[^\n]*(\n|$)|\/\*[\s\S]*?\*\/))*\s*/, '')
}

const TX_CONTROL = /^(begin|start\s+transaction|commit|end|rollback|abort|savepoint|release|prepare\s+transaction)\b/i

/** True when the file controls its own transaction (BEGIN ... COMMIT); otherwise the runner wraps it in one. */
export function hasOwnTransaction(statements) {
  return statements.some((s) => TX_CONTROL.test(code(s)))
}

/**
 * Fix round 1 (R5): a file either has no transaction control at all (the runner wraps it in one transaction) or exactly a first
 * BEGIN (or START TRANSACTION) and a last COMMIT (or END) and nothing else of the kind. Anything else could leave the file uncommitted
 * while psql still exits 0, or commit part of it before a later failure. Returns the problem, or null.
 */
export function transactionProblem(statements) {
  const ctl = statements.map((s, k) => ({ k, c: code(s).trim() })).filter((x) => TX_CONTROL.test(x.c))
  if (!ctl.length) return null
  const first = ctl[0]
  const last = ctl[ctl.length - 1]
  const ok = ctl.length === 2 && first.k === 0 && /^(begin|start\s+transaction)(\s+(transaction|work))?$/i.test(first.c) &&
    last.k === statements.length - 1 && /^(commit|end)(\s+(transaction|work))?$/i.test(last.c)
  if (ok) return null
  return `its transaction control is not one BEGIN as the first statement and one COMMIT as the last (found: ${ctl.map((x) => `statement ${x.k + 1} "${x.c.split(/\s+/).slice(0, 2).join(' ')}"`).join(', ')}); a file must be applied as one transaction`
}

/**
 * The fingerprint of a file's statements as a database recorded them (fix round 1, R2): SHA-256 (hex) of the statements, line endings
 * as LF, each followed by a NUL. scripts/lib/migration-accepted-edits.json lists, per version, the fingerprints of earlier texts that
 * were reviewed and accepted as equivalent to the file now.
 */
export function statementsHash(statements) {
  const h = createHash('sha256')
  for (const s of statements) h.update(`${s.replace(/\r\n/g, '\n')}\u0000`, 'utf8')
  return h.digest('hex')
}

// The catalog functions a "requires" condition may call (fix round 2, N4): all read only, schema-qualified.
const REQUIRES_FUNCTIONS = new Set(['pg_catalog.pg_get_functiondef', 'pg_catalog.pg_get_viewdef', 'pg_catalog.to_regprocedure', 'pg_catalog.to_regproc',
  'pg_catalog.to_regclass', 'pg_catalog.to_regnamespace', 'pg_catalog.strpos'])
const REQUIRES_WORDS = new Set(['and', 'or', 'not', 'like', 'is', 'null', 'true', 'false'])

/**
 * Why a "requires" condition of migration-accepted-edits.json is refused, or null when it is acceptable (or absent). It must be ONE
 * read-only boolean expression: string literals, the catalog functions above, AND / OR / NOT / LIKE / IS [NOT] NULL / = / <>, and
 * brackets; no ';', no '\', no '$' (dollar quoting), no comments, no quoted identifiers, nothing else. Enforced by the runner at run
 * time, before the condition is sent to the database (and the condition then runs in a read-only transaction).
 */
export function requiresProblem(text) {
  if (text === undefined || text === null) return null
  if (typeof text !== 'string' || !text.trim() || text.length > 4000) return 'requires must be a non-empty text of at most 4000 characters'
  if (/[;\\$"]|--|\/\*/.test(text)) return "requires may not contain ';', '\\', '$', '\"' or a comment"
  // String literals out ('' inside one is a quote); an unterminated literal leaves a quote behind and is refused below.
  const rest = text.replace(/'(?:[^']|'')*'/g, ' ')
  if (!/^[A-Za-z0-9_.(),=<>\s]*$/.test(rest)) return 'requires may contain only string literals, the listed catalog functions, AND, OR, NOT, LIKE, IS NULL, =, <> and brackets'
  let depth = 0
  for (const ch of rest) {
    if (ch === '(') depth++
    if (ch === ')' && --depth < 0) return 'requires has unbalanced brackets'
  }
  if (depth !== 0) return 'requires has unbalanced brackets'
  for (const m of rest.matchAll(/([A-Za-z_][A-Za-z0-9_.]*)\s*(\()?/g)) {
    const word = m[1].toLowerCase()
    if (m[2]) {
      if (!REQUIRES_FUNCTIONS.has(word)) return `requires may not call ${m[1]} (allowed: ${[...REQUIRES_FUNCTIONS].join(', ')})`
    } else if (!REQUIRES_WORDS.has(word)) return `requires may not contain ${m[1]} (only AND, OR, NOT, LIKE, IS, NULL, TRUE, FALSE besides the catalog functions)`
  }
  return null
}

/**
 * Fix round 1 (R1): migrations are applied by the application's owner, the owner of public.organizations (public.db_owner_role());
 * before migration 0001 exists, the database's owner. info: { user, objectOwner (null when there is no public.organizations), owner
 * (datdba) }. Returns the refusal, or null.
 */
export function ownerProblem(info) {
  const expected = info.objectOwner ?? info.owner
  if (info.user === expected) return null
  return info.objectOwner
    ? `the migrations are applied by the owner of the application's objects (${info.objectOwner}, the owner of public.organizations), not ${info.user}: set PGUSER to ${info.objectOwner}${info.owner !== info.objectOwner ? ` (the database itself is owned by ${info.owner}; that is not what counts)` : ''}`
    : `a database without public.organizations is migrated by its owner (${info.owner}), not ${info.user}: set PGUSER to the owner`
}

/**
 * Which files to apply. accepted: the parsed migration-accepted-edits.json ({ <version>: [{ sha256, why }] }). files: [{ name, text }] (the migrations folder); applied: [{ version, name, statements }] (the database's
 * supabase_migrations.schema_migrations). Returns { pending: [{ version, name, file, statements }], applied: number, level, problems }.
 * Refused (problems, nothing pending): a file name that is not <14 digits>_<name>.sql, two files with one version, a version the
 * database applied that has no file (a gap), a file older than the newest applied version that is not applied (out of order), and an
 * applied file whose statements are no longer those the database recorded (a changed file).
 */
export function planMigrations(files, applied, accepted = {}) {
  const problems = []
  const acceptedEdits = []
  const sameText = (x, y) => typeof y === 'string' && x.replace(/\r\n/g, '\n') === y.replace(/\r\n/g, '\n')
  const byVersion = new Map()
  for (const f of files) {
    if (!f.name.endsWith('.sql')) continue
    const m = MIGRATION_FILE.exec(f.name)
    if (!m) {
      problems.push(`${f.name}: not a migration file name (<14 digits>_<name>.sql)`)
      continue
    }
    if (byVersion.has(m[1])) problems.push(`${f.name}: version ${m[1]} is used by ${byVersion.get(m[1]).file} too`)
    else {
      const info = {}
      byVersion.set(m[1], { version: m[1], name: m[2], file: f.name, statements: splitStatements(f.text, info), atomicCase: !!info.atomicCase })
    }
  }
  const done = [...applied].sort((a, b) => (a.version < b.version ? -1 : a.version > b.version ? 1 : 0))
  const level = done.length ? done[done.length - 1].version : null
  for (const a of done) {
    const f = byVersion.get(a.version)
    if (!f) {
      problems.push(`version ${a.version} (${a.name ?? 'no name'}) is applied in the database but has no file here (a gap: wrong release, or a file was removed)`)
      continue
    }
    const st = a.statements ?? null
    if (st === null) problems.push(`${f.file}: the database recorded no statements for it (applied by another tool?); compare by hand`)
    // Line endings do not count: a Windows checkout (core.autocrlf) has CRLF where the database may have recorded LF, or the reverse.
    else if (st.length !== f.statements.length || st.some((s, k) => !sameText(s, f.statements[k]))) {
      // Fix round 1 (R2): a recorded text listed as a reviewed, equivalent earlier version of this file is accepted (and reported).
      const list = Array.isArray(accepted[a.version]) ? accepted[a.version] : []
      const hash = statementsHash(st)
      // Fix round 2 (N1): an entry pins BOTH texts: the earlier one the database recorded (sha256) and the file it was reviewed against
      // (fileSha256). A file edited after that review is "changed" again until the entry is reviewed anew.
      const entry = list.find((x) => x && typeof x === 'object' && x.sha256 === hash)
      if (entry && entry.fileSha256 !== statementsHash(f.statements)) {
        problems.push(`${f.file}: changed since its accepted edit was reviewed (the database recorded a listed earlier text, but the file is no longer the text that entry was reviewed against: fileSha256 in migration-accepted-edits.json)`)
        continue
      }
      const reqProblem = entry ? requiresProblem(entry.requires) : null
      if (reqProblem) {
        problems.push(`${f.file}: its entry in migration-accepted-edits.json is refused: ${reqProblem}`)
        continue
      }
      if (entry) {
        // requires: a reviewed, read-only SQL condition (boolean) that the database must meet, because the earlier text lacks something
        // the file now creates; scripts/db-migrate.mjs evaluates it and refuses when it is not true (fix round 1, schema diff).
        acceptedEdits.push({ version: a.version, file: f.file, sha256: hash, why: entry.why ?? '', requires: entry.requires ?? null })
        continue
      }
      const k = st.findIndex((s, j) => !sameText(s, f.statements[j]))
      problems.push(`${f.file}: changed since it was applied (statement ${k < 0 ? Math.min(st.length, f.statements.length) + 1 : k + 1} of ${f.statements.length} differs from what the database recorded)`)
    }
  }
  const appliedSet = new Set(done.map((a) => a.version))
  const pending = [...byVersion.values()].filter((f) => !appliedSet.has(f.version)).sort((a, b) => (a.version < b.version ? -1 : 1))
  for (const p of pending) {
    if (level && p.version < level) problems.push(`${p.file}: older than the newest applied version ${level} but not applied (out of order)`)
    const tx = transactionProblem(p.statements)
    if (tx) problems.push(`${p.file}: ${tx}`)
    if (p.atomicCase) problems.push(`${p.file}: a CASE inside a BEGIN ATOMIC body: not supported by this runner (how the Supabase CLI splits it is not proven); write the function body with AS $$ ... $$`)
  }
  const plain = (m) => ({ version: m.version, name: m.name, file: m.file, statements: m.statements })
  return { pending: problems.length ? [] : pending.map(plain), applied: done.length, level, problems, acceptedEdits }
}

/** A dollar-quote tag that does not occur in any of the texts. */
export function dollarTag(texts, seed = 'm') {
  for (let k = 0; ; k++) {
    const tag = `$${seed}${k}$`
    if (!texts.some((t) => t.includes(tag))) return tag
  }
}

/**
 * The psql input that applies one migration and records it, as one unit. It runs the split statements themselves (what the Supabase
 * CLI sends and records), each closed on a line of its own (a statement may end in a line comment). The record goes just before the
 * file's own final COMMIT; a file without its own transaction is wrapped in one BEGIN ... COMMIT with its record (the CLI also runs a
 * file as one transaction). Any other shape of transaction control is refused (transactionProblem).
 */
export function applyScript(m) {
  const json = JSON.stringify(m.statements)
  const tag = dollarTag([json, m.version, m.name])
  const record = `INSERT INTO supabase_migrations.schema_migrations (version, name, statements) VALUES (${tag}${m.version}${tag}, ${tag}${m.name}${tag}, ARRAY(SELECT pg_catalog.json_array_elements_text(${tag}${json}${tag}::json)))\n;`
  const run = (list) => list.map((s) => `${s}\n;`).join('\n')
  const st = m.statements
  if (!hasOwnTransaction(st)) return `BEGIN\n;\n${run(st)}\n${record}\nCOMMIT\n;\n`
  const tx = transactionProblem(st)
  if (tx) throw new Error(`${m.file ?? m.version}: ${tx}`)
  return `${run(st.slice(0, -1))}\n${record}\n${run(st.slice(-1))}\n`
}

/** The bookkeeping table, created as the Supabase CLI creates it (when missing). */
export const BOOKKEEPING_SQL = [
  'CREATE SCHEMA IF NOT EXISTS supabase_migrations;',
  'CREATE TABLE IF NOT EXISTS supabase_migrations.schema_migrations (version text NOT NULL PRIMARY KEY);',
  'ALTER TABLE supabase_migrations.schema_migrations ADD COLUMN IF NOT EXISTS statements text[];',
  'ALTER TABLE supabase_migrations.schema_migrations ADD COLUMN IF NOT EXISTS name text;',
].join('\n')
