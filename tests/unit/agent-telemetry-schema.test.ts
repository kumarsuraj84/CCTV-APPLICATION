import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { sampleDocument } from '@/lib/agent/simulator'
import { TELEMETRY_SECTIONS, telemetryDocument, telemetryProblems } from '@/lib/agent/telemetry-schema'
import { validate, type Schema } from '../helpers/json-schema'

// E-1 brief item 3: the check-in route validates every telemetry document with a zod mirror of docs/drishti/agent-telemetry-schema.json.
// The mirror must accept exactly what the JSON schema accepts: this test runs both on the same documents — the simulator's samples and
// thousands of systematic mutations of them (every value replaced by a wrong type, null, an out-of-range number, a too-long string,
// an unknown enum word; an extra property on every object; every optional property removed; arrays past their size) — and fails on
// any document where the two disagree.

const SCHEMA = JSON.parse(readFileSync(path.resolve(__dirname, '../../docs/drishti/agent-telemetry-schema.json'), 'utf8')) as Schema
const json = (doc: unknown) => validate(doc, SCHEMA, SCHEMA).length === 0
const zod = (doc: unknown) => telemetryDocument.safeParse(doc).success

type Path = (string | number)[]
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T
function paths(v: unknown, at: Path = []): Path[] {
  const out: Path[] = [at]
  if (Array.isArray(v)) v.slice(0, 2).forEach((x, i) => out.push(...paths(x, [...at, i])))
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) out.push(...paths(x, [...at, k]))
  return out
}
function setAt(doc: unknown, p: Path, value: unknown, mode: 'set' | 'delete' = 'set'): unknown {
  const copy = clone(doc)
  if (p.length === 0) return value
  let cur = copy as Record<string | number, unknown>
  for (const k of p.slice(0, -1)) cur = cur[k] as Record<string | number, unknown>
  const last = p[p.length - 1]
  if (mode === 'delete') {
    if (Array.isArray(cur)) cur.splice(Number(last), 1)
    else delete cur[last]
  } else cur[last] = value
  return copy
}
const getAt = (doc: unknown, p: Path) => p.reduce<unknown>((c, k) => (c as Record<string | number, unknown>)[k], doc)

function mutations(doc: unknown): unknown[] {
  const out: unknown[] = []
  for (const p of paths(doc)) {
    const v = getAt(doc, p)
    for (const w of [null, 'nope', 'unavailable', 'x'.repeat(300), -1, 101, 1.5, 4, true, [], {}, '2026-10-22', '2026-10-22T04:28:45Z']) out.push(setAt(doc, p, w))
    if (p.length > 0) out.push(setAt(doc, p, undefined, 'delete'))
    if (v && typeof v === 'object' && !Array.isArray(v)) out.push(setAt(doc, p, { ...(v as object), unexpected_property: 1 }))
    if (Array.isArray(v) && v.length > 0) out.push(setAt(doc, p, Array.from({ length: 2001 }, () => v[0])))
  }
  return out
}

describe('the zod mirror of the telemetry schema (E-1)', () => {
  it('has the same top-level properties and sections as the JSON schema', () => {
    const props = Object.keys(SCHEMA.properties as object).sort()
    expect(Object.keys(telemetryDocument.shape).sort()).toEqual(props)
    expect([...TELEMETRY_SECTIONS].sort()).toEqual(props.filter((p) => !['schema_version', 'collected_at', 'collector_version', 'redacted', 'collection'].includes(p)).sort())
  })

  it('accepts the simulator\'s inventory and health documents, as the JSON schema does', () => {
    for (const doc of [sampleDocument({ kind: 'inventory' }), sampleDocument({ kind: 'health' })]) {
      expect(json(doc), JSON.stringify(validate(doc, SCHEMA, SCHEMA))).toBe(true)
      expect(zod(doc)).toBe(true)
    }
  })

  it('agrees with the JSON schema on every systematic mutation of both documents', () => {
    let checked = 0
    let refused = 0
    const disagreements: string[] = []
    for (const base of [sampleDocument({ kind: 'inventory' }), sampleDocument({ kind: 'health' })]) {
      for (const m of mutations(base)) {
        checked++
        const a = json(m)
        const b = zod(m)
        if (!a) refused++
        if (a !== b && disagreements.length < 10) disagreements.push(`json ${a} zod ${b}: ${JSON.stringify(m).slice(0, 200)}`)
      }
    }
    expect(disagreements).toEqual([])
    expect(checked).toBeGreaterThan(2000)
    expect(refused).toBeGreaterThan(1000)
  })

  it('reports where a document is wrong, never the value', () => {
    const doc = { ...sampleDocument({ name: 'SECRET-HOST-NAME' }), metrics: { cpu_pct: 'SECRET-HOST-NAME' } }
    const p = telemetryProblems(doc)
    expect(p).toEqual(['metrics.cpu_pct'])
    expect(JSON.stringify(p)).not.toContain('SECRET')
    expect(telemetryProblems(sampleDocument())).toBeNull()
  })
})
