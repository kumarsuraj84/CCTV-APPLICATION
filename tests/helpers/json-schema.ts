// A small JSON Schema (draft-07 subset) checker for the tests (ajv is not a project dependency): the keywords
// docs/drishti/agent-telemetry-schema.json actually uses — type, enum, const, required, properties, additionalProperties, items,
// minItems, maxItems, minimum, maximum, maxLength, pattern, anyOf, $ref to #/definitions. The same rules as the copy in
// tests/unit/agent-collect.test.ts (which checks the collector's real output); E-1 uses this one to check the zod mirror against it.
export type Schema = Record<string, unknown>

function typeOf(v: unknown): string {
  if (v === null) return 'null'
  if (Array.isArray(v)) return 'array'
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number'
  return typeof v
}

function matchesType(v: unknown, t: string): boolean {
  const actual = typeOf(v)
  if (t === actual) return true
  return t === 'number' && actual === 'integer'
}

export function validate(value: unknown, schema: Schema, root: Schema, at = '$'): string[] {
  const errors: string[] = []
  if (typeof schema.$ref === 'string') {
    const name = schema.$ref.replace('#/definitions/', '')
    const target = (root.definitions as Record<string, Schema>)[name]
    return validate(value, target, root, at)
  }
  if (Array.isArray(schema.anyOf)) {
    const ok = (schema.anyOf as Schema[]).some((s) => validate(value, s, root, at).length === 0)
    if (!ok) errors.push(`${at}: matches none of anyOf`)
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? (schema.type as string[]) : [schema.type as string]
    if (!types.some((t) => matchesType(value, t))) {
      errors.push(`${at}: wrong type ${typeOf(value)}`)
      return errors
    }
  }
  if ('const' in schema && value !== schema.const) errors.push(`${at}: not the constant value`)
  if (Array.isArray(schema.enum) && !(schema.enum as unknown[]).includes(value)) errors.push(`${at}: not an allowed value`)
  if (typeof value === 'string') {
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) errors.push(`${at}: longer than ${schema.maxLength}`)
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern).test(value)) errors.push(`${at}: does not match pattern`)
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) errors.push(`${at}: below minimum`)
    if (typeof schema.maximum === 'number' && value > schema.maximum) errors.push(`${at}: above maximum`)
  }
  if (Array.isArray(value)) {
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) errors.push(`${at}: more than ${schema.maxItems} items`)
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) errors.push(`${at}: fewer than ${schema.minItems} items`)
    if (schema.items && typeof schema.items === 'object') {
      value.forEach((v, i) => errors.push(...validate(v, schema.items as Schema, root, `${at}[${i}]`)))
    }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>
    const props = (schema.properties ?? {}) as Record<string, Schema>
    for (const req of (schema.required ?? []) as string[]) {
      if (!(req in obj)) errors.push(`${at}: missing ${req}`)
    }
    for (const [k, v] of Object.entries(obj)) {
      if (k in props) errors.push(...validate(v, props[k], root, `${at}.${k}`))
      else if (schema.additionalProperties === false) errors.push(`${at}: unexpected property ${k}`)
    }
  }
  return errors
}
