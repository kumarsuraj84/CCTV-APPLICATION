// M-1 (docs/drishti/central-monitoring.md): central IT monitoring. The shared vocabulary of the pure engine (state machine, correlation,
// availability), the worker loop and the screens. Nothing here touches the network or the database.

export const CHECK_KINDS = ['reachability', 'agent_heartbeat', 'disk_free', 'pending_reboot', 'patch_age', 'cert_expiry', 'recording_health'] as const
export type CheckKind = (typeof CHECK_KINDS)[number]

/** What one run of a check found. `error`: the check could not run (no address, no agent data, no provider): no evidence either way. */
export type Outcome = 'pass' | 'fail' | 'error'

/** The confirmed state of one check after hysteresis. */
export type CheckState = 'ok' | 'not_ok' | 'unknown'
/** A check's or device's state as shown: confirmed state, or STALE when the evidence behind it is older than its freshness window. */
export type EffectiveState = 'ok' | 'not_ok' | 'unknown' | 'stale'
/** What the screens show: the effective state, or MAINTENANCE inside an approved window (the underlying state is still recorded). */
export type DisplayState = EffectiveState | 'maintenance'

/** Why a device is in its state. host: the device itself does not answer; agent: its agent is silent while the host answers or is not checked. */
export type Cause = 'none' | 'host' | 'agent' | 'check' | 'parent' | 'no_checks'

export const STATE_WORDS: Record<DisplayState, string> = {
  ok: 'OK', not_ok: 'NOT OK', unknown: 'UNKNOWN', stale: 'STALE', maintenance: 'MAINTENANCE',
}

export const KIND_LABELS: Record<CheckKind, string> = {
  reachability: 'Reachability',
  agent_heartbeat: 'Agent check-in',
  disk_free: 'Disk free',
  pending_reboot: 'Pending restart',
  patch_age: 'Patch age',
  cert_expiry: 'Certificate expiry',
  recording_health: 'NVR recording health',
}

/** Checks that need the server to open a connection (only for devices an administrator enabled). The rest read agent evidence. */
export const NETWORK_KINDS: ReadonlySet<CheckKind> = new Set(['reachability', 'cert_expiry'])
export const AGENT_KINDS: ReadonlySet<CheckKind> = new Set(['agent_heartbeat', 'disk_free', 'pending_reboot', 'patch_age'])

export type Bounds = { min: number; max: number }
/** Bounds the database enforces too (migration 0061 CHECK constraints and mon_check_save). */
export const BOUNDS = {
  intervalSec: { min: 30, max: 86_400 },
  timeoutMs: { min: 500, max: 30_000 },
  freshnessSec: { min: 60, max: 604_800 },
  openAfter: { min: 1, max: 10 },
  closeAfter: { min: 1, max: 10 },
} as const satisfies Record<string, Bounds>

export type CheckDefaults = { intervalSec: number; timeoutMs: number; freshnessSec: number; openAfter: number; closeAfter: number; params: Record<string, number> }

export const DEFAULTS: Record<CheckKind, CheckDefaults> = {
  reachability: { intervalSec: 60, timeoutMs: 3_000, freshnessSec: 300, openAfter: 3, closeAfter: 2, params: {} },
  agent_heartbeat: { intervalSec: 120, timeoutMs: 1_000, freshnessSec: 900, openAfter: 1, closeAfter: 1, params: { max_silence_sec: 900 } },
  disk_free: { intervalSec: 300, timeoutMs: 1_000, freshnessSec: 21_600, openAfter: 1, closeAfter: 1, params: { min_free_pct: 10 } },
  pending_reboot: { intervalSec: 300, timeoutMs: 1_000, freshnessSec: 21_600, openAfter: 1, closeAfter: 1, params: {} },
  patch_age: { intervalSec: 3_600, timeoutMs: 1_000, freshnessSec: 172_800, openAfter: 1, closeAfter: 1, params: { max_days: 45 } },
  cert_expiry: { intervalSec: 21_600, timeoutMs: 5_000, freshnessSec: 172_800, openAfter: 1, closeAfter: 1, params: { port: 443, warn_days: 14 } },
  recording_health: { intervalSec: 300, timeoutMs: 5_000, freshnessSec: 900, openAfter: 2, closeAfter: 1, params: {} },
}

/** Parameter names and their bounds per kind (anything else is refused, here and in the database). */
export const PARAM_BOUNDS: Record<CheckKind, Record<string, Bounds>> = {
  reachability: { port: { min: 1, max: 65_535 } },
  agent_heartbeat: { max_silence_sec: { min: 120, max: 86_400 } },
  disk_free: { min_free_pct: { min: 1, max: 90 } },
  pending_reboot: {},
  patch_age: { max_days: { min: 1, max: 365 } },
  cert_expiry: { port: { min: 1, max: 65_535 }, warn_days: { min: 1, max: 365 } },
  recording_health: {},
}

export type CheckConfig = {
  id: string
  assetId: string
  kind: CheckKind
  intervalSec: number
  timeoutMs: number
  freshnessSec: number
  openAfter: number
  closeAfter: number
  params: Record<string, number>
}

/** The stored state of one check (mon_check_state). Times are ISO strings or null. */
export type CheckStateRow = {
  checkId: string
  state: CheckState
  reason: string
  /** When the evidence behind `state` was taken (the newest result consistent with it); null when there is none. */
  evidenceAt: string | null
  stateSince: string | null
  consecutiveFail: number
  consecutiveOk: number
  lastOutcome: Outcome | null
  lastDetail: string | null
  lastRunAt: string | null
  nextDueAt: string | null
  backoff: number
}

/** One run of one check. `evidenceAt`: when the data was taken (agent data carries its own collection time); default `at`. */
export type CheckRun = { checkId: string; at: string; outcome: Outcome; detail: string; evidenceAt?: string | null; durationMs: number; reset?: boolean }

export const freshState = (checkId: string): CheckStateRow => ({
  checkId, state: 'unknown', reason: 'Never checked.', evidenceAt: null, stateSince: null, consecutiveFail: 0, consecutiveOk: 0,
  lastOutcome: null, lastDetail: null, lastRunAt: null, nextDueAt: null, backoff: 0,
})

/** Validates a check's settings against the bounds; returns the problem in plain words, or null. */
export function configProblem(kind: string, c: { intervalSec: number; timeoutMs: number; freshnessSec: number; openAfter: number; closeAfter: number; params: Record<string, unknown> }): string | null {
  if (!(CHECK_KINDS as readonly string[]).includes(kind)) return 'Unknown check.'
  const within = (v: number, b: Bounds) => Number.isInteger(v) && v >= b.min && v <= b.max
  if (!within(c.intervalSec, BOUNDS.intervalSec)) return `The interval must be ${BOUNDS.intervalSec.min} to ${BOUNDS.intervalSec.max} seconds.`
  if (!within(c.timeoutMs, BOUNDS.timeoutMs)) return `The timeout must be ${BOUNDS.timeoutMs.min} to ${BOUNDS.timeoutMs.max} ms.`
  if (c.timeoutMs >= c.intervalSec * 1000) return 'The timeout must be shorter than the interval.'
  if (!within(c.freshnessSec, BOUNDS.freshnessSec)) return `The freshness window must be ${BOUNDS.freshnessSec.min} to ${BOUNDS.freshnessSec.max} seconds.`
  // Review finding 2: room for a backed-off run before the evidence turns stale (schedule() caps the back-off by the freshness window).
  if (c.freshnessSec < 2 * c.intervalSec) return 'The freshness window must be at least twice the interval.'
  if (!within(c.openAfter, BOUNDS.openAfter)) return 'Failures to open must be 1 to 10.'
  if (!within(c.closeAfter, BOUNDS.closeAfter)) return 'Successes to close must be 1 to 10.'
  const allowed = PARAM_BOUNDS[kind as CheckKind]
  for (const [k, v] of Object.entries(c.params ?? {})) {
    const b = allowed[k]
    if (!b) return `"${k}" is not a setting of this check.`
    if (typeof v !== 'number' || !within(v, b)) return `"${k}" must be ${b.min} to ${b.max}.`
  }
  return null
}
