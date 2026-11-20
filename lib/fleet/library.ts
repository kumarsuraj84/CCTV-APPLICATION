// F-1: the approved library's rules (docs/drishti/fleet-changes.md "Library"). An artifact version is immutable: its package bytes
// (SHA-256), and its DEFINITION: the declared parameter schema (no free-form command line ever comes from a screen), how it runs
// (argument templates with {param} placeholders, a timeout, which exit codes mean success or a pending restart), how it is undone
// (the uninstall / rollback artifact family, its own approved rollout) and how the result is VERIFIED (a detection rule; an exit code
// alone never verifies). The same rules run in the agent (Drishti.Agent.Fleet.ps1 re-checks every value before it executes).
import { z } from 'zod'
import { canonicalize, sha256Hex, type JsonObject, type JsonValue } from '@/lib/jobs/canonical'
import type { RiskLevel } from '@/lib/jobs/types'

export const ACTIONS = ['software.install', 'software.uninstall', 'script.run', 'config.deploy', 'diagnostics.run', 'device.restart', 'windows.patch'] as const
export type FleetAction = (typeof ACTIONS)[number]
export const PACKAGE_TYPES = ['msi', 'exe', 'ps1', 'cmd', 'none'] as const
export type PackageType = (typeof PACKAGE_TYPES)[number]

/** The capability each action needs at the target scope (the database's fleet_action_capability says the same). */
export const ACTION_CAPABILITY: Record<FleetAction, 'it.software.manage' | 'it.script.run' | 'it.config.deploy' | 'it.patch.manage' | 'it.diagnostics'> = {
  'software.install': 'it.software.manage',
  'software.uninstall': 'it.software.manage',
  'script.run': 'it.script.run',
  // No restart capability exists for computers; a controlled restart is an approved operational action like a script (fleet-changes.md).
  'device.restart': 'it.script.run',
  'config.deploy': 'it.config.deploy',
  'windows.patch': 'it.patch.manage',
  'diagnostics.run': 'it.diagnostics',
}

export const ACTION_LABEL: Record<FleetAction, string> = {
  'software.install': 'Install software',
  'software.uninstall': 'Remove software',
  'script.run': 'Run an approved script',
  'config.deploy': 'Deploy configuration',
  'diagnostics.run': 'Run diagnostics',
  'device.restart': 'Controlled restart',
  'windows.patch': 'Windows updates',
}

/** Which package types each action takes ('none': a built-in action of the agent). */
export const ACTION_PACKAGES: Record<FleetAction, readonly PackageType[]> = {
  'software.install': ['msi', 'exe'],
  // F-1 fix round (review M-8): no 'none' here: the agent has no built-in uninstall or diagnostics, so such an item could never run.
  'software.uninstall': ['msi', 'exe'],
  'script.run': ['ps1', 'cmd'],
  'config.deploy': ['ps1', 'cmd', 'msi'],
  'diagnostics.run': ['ps1'],
  'device.restart': ['none'],
  'windows.patch': ['none'],
}

/** The lowest risk an action may be filed at (the requester cannot go lower; the engine also takes the adapter's minimum). */
export const ACTION_MIN_RISK: Record<FleetAction, RiskLevel> = {
  'software.install': 'medium',
  'software.uninstall': 'medium',
  'script.run': 'high',
  'config.deploy': 'medium',
  'diagnostics.run': 'low',
  'device.restart': 'medium',
  'windows.patch': 'medium',
}

/** Longest validity of one signed command (its end is also bounded by the plan's expiry and the maintenance window). */
export const ACTION_MAX_VALIDITY_MS: Record<FleetAction, number> = {
  'software.install': 24 * 3_600_000,
  'software.uninstall': 24 * 3_600_000,
  'script.run': 12 * 3_600_000,
  'config.deploy': 24 * 3_600_000,
  'diagnostics.run': 4 * 3_600_000,
  'device.restart': 8 * 3_600_000,
  'windows.patch': 24 * 3_600_000,
}

export const MAX_PACKAGE_BYTES = 10 * 1024 * 1024

/** Characters a parameter value or an argument may contain: no quote, no shell or cmd.exe metacharacter (& | < > ^ % ! ; ` $ ( ) " '). */
export const SAFE_VALUE = /^[A-Za-z0-9 ._:/\\@=,+{}#-]*$/
const PARAM_NAME = /^[a-z][a-z0-9_]{0,31}$/
const GUID = /^\{[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\}$/
// A local absolute path (no UNC share, no "..", no alternate data stream, no environment variable).
const LOCAL_PATH = /^(?!.*\\\.{1,2}(?:\\|$))[A-Za-z]:\\(?:[A-Za-z0-9 ._()-]+\\)*[A-Za-z0-9 ._()-]+$/
const REG_KEY = /^(SOFTWARE|SYSTEM)\\[A-Za-z0-9 ._\\-]{1,250}$/

const paramSpec = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('string'), label: z.string().min(1).max(80), required: z.boolean().default(true),
    max_length: z.number().int().min(1).max(200).default(100),
    enum: z.array(z.string().max(100).regex(SAFE_VALUE)).min(1).max(50).optional(),
    // Review M-12: a short pattern without nested quantifiers or back-references (it runs in the web app and the signer).
    pattern: z.string().max(100).optional(),
    default: z.string().max(200).regex(SAFE_VALUE).optional(),
  }).strict(),
  z.object({
    type: z.literal('integer'), label: z.string().min(1).max(80), required: z.boolean().default(true),
    min: z.number().int().min(-1_000_000).max(1_000_000), max: z.number().int().min(-1_000_000).max(1_000_000), default: z.number().int().optional(),
  }).strict(),
  z.object({ type: z.literal('boolean'), label: z.string().min(1).max(80), required: z.boolean().default(true), default: z.boolean().optional() }).strict(),
])
export type ParamSpec = z.infer<typeof paramSpec>

const detection = z.discriminatedUnion('type', [
  z.object({ type: z.literal('msi_product'), product_code: z.string().regex(GUID), present: z.boolean(), min_version: z.string().regex(/^\d+(\.\d+){0,3}$/).optional() }).strict(),
  z.object({ type: z.literal('file_sha256'), path: z.string().max(260).regex(LOCAL_PATH), sha256: z.string().regex(/^[0-9a-f]{64}$/) }).strict(),
  z.object({ type: z.literal('file_version'), path: z.string().max(260).regex(LOCAL_PATH), min_version: z.string().regex(/^\d+(\.\d+){0,3}$/) }).strict(),
  z.object({ type: z.literal('file_absent'), path: z.string().max(260).regex(LOCAL_PATH) }).strict(),
  z.object({
    type: z.literal('registry_value'), key: z.string().regex(REG_KEY), name: z.string().max(200).regex(/^[A-Za-z0-9 ._-]*$/),
    equals: z.union([z.string().max(200).regex(SAFE_VALUE), z.number().int()]),
  }).strict(),
  z.object({ type: z.literal('service_state'), name: z.string().regex(/^[A-Za-z0-9_.-]{1,80}$/), state: z.enum(['running', 'stopped', 'absent']) }).strict(),
  // device.restart: the computer booted after the restart was scheduled.
  z.object({ type: z.literal('boot_after_command') }).strict(),
  // windows.patch: no update of the selected classes is missing any more (pending restart reported separately).
  z.object({ type: z.literal('no_missing_updates') }).strict(),
  // Read-only diagnostics: nothing to verify; the job ends "accepted but not verified" (honest: never "verified" by an exit code).
  z.object({ type: z.literal('none'), reason: z.string().min(3).max(200) }).strict(),
])
export type DetectionRule = z.infer<typeof detection>

const run = z.object({
  /** Argument templates; "{name}" is replaced by the parameter's checked value; each element is one argument (the agent quotes it). */
  args: z.array(z.string().max(200).regex(SAFE_VALUE)).max(30),
  timeout_sec: z.number().int().min(30).max(7200),
  success_exit_codes: z.array(z.number().int()).min(1).max(10),
  reboot_exit_codes: z.array(z.number().int()).max(10).default([]),
  /**
   * F-1 fix round (review I-5). exe: the vendor's switches that make it silent and stop it restarting (reviewed with the version,
   * e.g. "/S", "/quiet", "/norestart"); placed before the arguments. msi needs none: the agent always adds /qn /norestart.
   */
  silent_args: z.array(z.string().max(60).regex(SAFE_VALUE)).max(6).optional(),
  /** What the package does about restarts: 'none', or 'may_request' (it may ask for one: reported as a pending restart, never done). */
  restart: z.enum(['none', 'may_request']).optional(),
}).strict()

/** msiexec: the agent supplies the verb, /qn and /norestart; an author passes only PROPERTY=value pairs, never REBOOT or REBOOTPROMPT. */
const MSI_PROPERTY_ARG = /^[A-Za-z_][A-Za-z0-9_.]*=/
const RESTART_SWITCH = /^[-/](forcerestart|promptrestart|restart|reboot|forcereboot)$/i
/** Exit codes Windows Installer uses for "a restart is needed" (3010) and "a restart was started" (1641). */
export const MSI_REBOOT_EXIT_CODES = [3010, 1641] as const

/** Why an argument template is refused for a package type (null: allowed). The agent re-checks the filled arguments the same way. */
export function argumentProblem(packageType: PackageType, template: string): string | null {
  if (RESTART_SWITCH.test(template)) return `"${template}" would restart the computer: restarts go only through a controlled restart`
  if (packageType === 'msi') {
    if (!MSI_PROPERTY_ARG.test(template)) return `"${template}": an msi takes only PROPERTY=value arguments (the agent adds /i or /x, /qn and /norestart)`
    if (/^(REBOOT|REBOOTPROMPT)=/i.test(template)) return `"${template}": the restart behaviour of an msi is fixed (/norestart)`
  }
  return null
}

/** Rejects regular expressions that can take exponential time (nested quantifiers, back-references, lookarounds) or are long. */
export function patternProblem(p: string): string | null {
  if (p.length > 100) return 'at most 100 characters'
  if (/\\[1-9]|\(\?[=!<]/.test(p)) return 'no back-references or lookarounds'
  if (/\([^)]*[+*}][^)]*\)\s*[+*{]/.test(p)) return 'no repeated group that itself repeats'
  return null
}

export const definitionSchema = z.object({
  params_schema: z.record(z.string().regex(PARAM_NAME), paramSpec).refine((o) => Object.keys(o).length <= 20, 'at most 20 parameters'),
  run: run.nullable(),
  detection,
  /** device.restart: the warning users get and how long; windows.patch: which update classes. */
  restart: z.object({ min_warning_minutes: z.number().int().min(5).max(60) }).strict().optional(),
  patch: z.object({ classes: z.array(z.enum(['security', 'critical', 'definition', 'other'])).min(1).max(4) }).strict().optional(),
}).strict()
export type ArtifactDefinition = z.infer<typeof definitionSchema>

export const definitionHash = (d: ArtifactDefinition | JsonObject) => sha256Hex(`drishti.artifact-definition.v1\n${canonicalize(d as unknown as JsonValue)}`)

/** Problems with a definition for an action and package type (plain words), else the parsed definition. */
export function checkDefinition(action: FleetAction, packageType: PackageType, raw: unknown): { ok: true; value: ArtifactDefinition } | { ok: false; issues: string[] } {
  const parsed = definitionSchema.safeParse(raw)
  if (!parsed.success) return { ok: false, issues: parsed.error.issues.map((i) => `${i.path.join('.') || 'definition'}: ${i.message}`) }
  const d = parsed.data
  const issues: string[] = []
  if (!ACTION_PACKAGES[action].includes(packageType)) issues.push(`${ACTION_LABEL[action]} takes ${ACTION_PACKAGES[action].join(', ')} packages, not ${packageType}`)
  if (packageType === 'none' && d.run !== null) issues.push('a built-in action has no run definition')
  if (packageType !== 'none' && d.run === null) issues.push('a package needs a run definition (arguments, timeout, exit codes)')
  for (const [name, spec] of Object.entries(d.params_schema)) {
    if (spec.type === 'integer' && spec.min > spec.max) issues.push(`${name}: min is above max`)
    if (spec.type === 'string' && spec.pattern !== undefined) {
      if (!spec.pattern.startsWith('^') || !spec.pattern.endsWith('$')) issues.push(`${name}: the pattern must be anchored (^...$)`)
      const pp = patternProblem(spec.pattern)
      if (pp) issues.push(`${name}: the pattern: ${pp}`)
      try {
        new RegExp(spec.pattern)
      } catch {
        issues.push(`${name}: the pattern is not a valid regular expression`)
      }
    }
  }
  for (const arg of d.run?.args ?? []) {
    for (const m of arg.matchAll(/\{([^}]*)\}/g)) if (!(m[1] in d.params_schema)) issues.push(`argument "${arg}" names an unknown parameter {${m[1]}}`)
    const ap = argumentProblem(packageType, arg)
    if (ap) issues.push(ap)
  }
  // F-1 fix round (review I-5): every package runs silently and never restarts by itself.
  if (d.run) {
    if (packageType === 'exe') {
      if (!d.run.silent_args?.length) issues.push('an exe needs its silent switches (run.silent_args, e.g. /S or /quiet /norestart), reviewed with the version')
      if (!d.run.restart) issues.push('an exe must declare its restart behaviour (run.restart: none or may_request)')
    } else if (d.run.silent_args?.length) issues.push('only an exe takes silent switches (an msi is always run with /qn /norestart)')
    for (const s of d.run.silent_args ?? []) if (RESTART_SWITCH.test(s)) issues.push(`"${s}" would restart the computer`)
  }
  if (action === 'device.restart') {
    if (!d.restart) issues.push('a restart needs restart.min_warning_minutes')
    if (d.detection.type !== 'boot_after_command') issues.push('a restart is verified by boot_after_command')
  }
  if (action === 'windows.patch') {
    if (!d.patch) issues.push('Windows updates need patch.classes')
    if (d.detection.type !== 'no_missing_updates') issues.push('Windows updates are verified by no_missing_updates')
  }
  if (d.detection.type === 'none' && action !== 'diagnostics.run') issues.push('only read-only diagnostics may go without a detection rule')
  return issues.length ? { ok: false, issues } : { ok: true, value: d }
}

/** Checks the exact parameters against the declared schema: unknown names, missing required values, types, ranges, safe characters. */
export function checkParams(schema: ArtifactDefinition['params_schema'], raw: unknown): { ok: true; value: Record<string, string | number | boolean> } | { ok: false; issues: string[] } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, issues: ['parameters must be an object'] }
  const input = raw as Record<string, unknown>
  const out: Record<string, string | number | boolean> = {}
  const issues: string[] = []
  for (const k of Object.keys(input)) if (!Object.prototype.hasOwnProperty.call(schema, k)) issues.push(`${k}: not a declared parameter`)
  for (const [name, spec] of Object.entries(schema)) {
    const has = Object.prototype.hasOwnProperty.call(input, name) && input[name] !== '' && input[name] !== undefined && input[name] !== null
    const v = has ? input[name] : spec.default
    if (v === undefined) {
      if (spec.required) issues.push(`${spec.label}: required`)
      continue
    }
    if (spec.type === 'string') {
      if (typeof v !== 'string') { issues.push(`${spec.label}: text expected`); continue }
      if (v.length > spec.max_length) { issues.push(`${spec.label}: at most ${spec.max_length} characters`); continue }
      if (!SAFE_VALUE.test(v)) { issues.push(`${spec.label}: only letters, digits, spaces and . _ : / \\ @ = , + { } # - are allowed`); continue }
      // A value never becomes a switch of the program it is passed to (-Force, /x, /qn ...).
      if (/^[-/]/.test(v)) { issues.push(`${spec.label}: may not start with - or /`); continue }
      if (spec.enum && !spec.enum.includes(v)) { issues.push(`${spec.label}: one of ${spec.enum.join(', ')}`); continue }
      if (spec.pattern && !new RegExp(spec.pattern).test(v)) { issues.push(`${spec.label}: does not match the declared form`); continue }
      out[name] = v
    } else if (spec.type === 'integer') {
      const n = typeof v === 'string' && /^-?\d+$/.test(v) ? Number(v) : v
      if (typeof n !== 'number' || !Number.isInteger(n) || n < spec.min || n > spec.max) { issues.push(`${spec.label}: a whole number from ${spec.min} to ${spec.max}`); continue }
      out[name] = n
    } else {
      const b = v === 'true' || v === 'on' ? true : v === 'false' ? false : v
      if (typeof b !== 'boolean') { issues.push(`${spec.label}: yes or no`); continue }
      out[name] = b
    }
  }
  return issues.length ? { ok: false, issues } : { ok: true, value: out }
}

/** The arguments a package runs with (templates filled with checked values). The agent builds the same list and quotes each element. */
export function buildArguments(d: ArtifactDefinition, params: Record<string, string | number | boolean>): string[] {
  return (d.run?.args ?? []).map((t) => t.replace(/\{([a-z][a-z0-9_]*)\}/g, (_m, n: string) => String(params[n] ?? '')))
}

/**
 * What the agent starts for a package, as unquoted arguments after the program (Get-DrishtiProcessPlan is the twin): msi:
 * /i|/x <staged> /qn /norestart PROPERTY=value...; exe: silent switches then arguments; ps1 / cmd: the script then arguments.
 * null: an argument is refused (argumentProblem), nothing runs.
 */
export function processArguments(packageType: PackageType, action: FleetAction, d: ArtifactDefinition, params: Record<string, string | number | boolean>, staged = '<staged>'): string[] | null {
  const args = buildArguments(d, params)
  if (args.some((a) => argumentProblem(packageType, a) !== null)) return null
  switch (packageType) {
    case 'msi': return [action === 'software.uninstall' ? '/x' : '/i', staged, '/qn', '/norestart', ...args]
    case 'exe': return [...(d.run?.silent_args ?? []), ...args]
    case 'ps1': return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', staged, ...args]
    case 'cmd': return ['/d', '/c', staged, ...args]
    default: return null
  }
}

/** Package type by file name (a type check of the bytes follows in checkPackageBytes). */
export function packageTypeOf(fileName: string): PackageType | null {
  const m = /\.([A-Za-z0-9]{2,4})$/.exec(fileName)
  const ext = m?.[1].toLowerCase()
  return ext === 'msi' || ext === 'exe' || ext === 'ps1' || ext === 'cmd' ? ext : ext === 'bat' ? 'cmd' : null
}

/** The bytes are what the name says: an MSI is an OLE compound file, an EXE starts with MZ, a script is plain text without NUL bytes. */
export function checkPackageBytes(type: PackageType, bytes: Buffer): string | null {
  if (bytes.length === 0) return 'the file is empty'
  if (bytes.length > MAX_PACKAGE_BYTES) return `the file is ${(bytes.length / 1048576).toFixed(1)} MB: at most 10 MB`
  if (type === 'msi' && !bytes.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))) return 'this is not a Windows Installer (.msi) file'
  if (type === 'exe' && !(bytes[0] === 0x4d && bytes[1] === 0x5a)) return 'this is not a Windows program (.exe)'
  if (type === 'ps1' || type === 'cmd') {
    if (bytes.includes(0)) return 'a script must be plain text'
    const text = bytes.toString('utf8')
    if (type === 'ps1' && /\bInvoke-Expression\b|\biex\b|-EncodedCommand|ExecutionPolicy\s+Bypass/i.test(text)) {
      return 'the script uses Invoke-Expression, an encoded command or -ExecutionPolicy Bypass, which the library refuses'
    }
  }
  return null
}

/** The built-in actions (no package): their definitions are fixed here, so their SHA-256 is the definition's. */
export const BUILT_IN: Partial<Record<FleetAction, { name: string; risk: RiskLevel; definition: ArtifactDefinition }>> = {
  'device.restart': {
    name: 'Controlled restart',
    risk: 'medium',
    definition: {
      params_schema: {
        warning_minutes: { type: 'integer', label: 'Warning before the restart (minutes)', required: true, min: 5, max: 60, default: 15 },
        message: { type: 'string', label: 'Message shown to the signed-in user', required: false, max_length: 120, default: 'IT will restart this computer for maintenance' },
      },
      run: null,
      detection: { type: 'boot_after_command' },
      restart: { min_warning_minutes: 5 },
    },
  },
  'windows.patch': {
    name: 'Windows security and critical updates',
    risk: 'medium',
    definition: {
      params_schema: {},
      run: null,
      detection: { type: 'no_missing_updates' },
      patch: { classes: ['security', 'critical'] },
    },
  },
}
