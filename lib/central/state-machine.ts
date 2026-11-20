// M-1: the per-check state machine (pure, deterministic). Rules (docs/drishti/central-monitoring.md section 3):
//
//   * pass  -> consecutive successes + 1, failures 0. unknown -> ok at once (first evidence). not_ok -> ok after `closeAfter` passes in a
//              row (hysteresis). ok stays ok.
//   * fail  -> consecutive failures + 1, successes 0. ok or unknown -> not_ok after `openAfter` failures in a row; before that the state is
//              kept and the reason says "1 of 3 failures". not_ok stays not_ok.
//   * error -> the check could not run: NO evidence either way. Counters and state unchanged; a check that never had evidence stays
//              UNKNOWN with the reason. The evidence time does not move, so a state whose checks keep failing to run turns STALE.
//   * evidenceAt moves only with a result that agrees with the resulting state (a pass while ok, a fail while not_ok). A state kept while
//     the opposite results are being counted is not refreshed: if that lasts longer than the freshness window it is STALE.
//   * effective state: ok / not_ok older than the freshness window -> STALE (with its age); unknown stays unknown.
import type { CheckConfig, CheckRun, CheckStateRow, EffectiveState, Outcome } from '@/lib/central/types'

const iso = (ms: number) => new Date(ms).toISOString()
const ms = (s: string | null | undefined) => (s ? Date.parse(s) : NaN)

/** "4 min", "3 h", "2 d" for an age in milliseconds. */
export function formatAge(ageMs: number): string {
  const s = Math.max(0, Math.round(ageMs / 1000))
  if (s < 90) return `${s} s`
  const m = Math.round(s / 60)
  if (m < 90) return `${m} min`
  const h = Math.round(m / 60)
  if (h < 48) return `${h} h`
  return `${Math.round(h / 24)} d`
}

/** Applies one run to the stored state. Never mutates its input. */
export function applyRun(prev: CheckStateRow, cfg: Pick<CheckConfig, 'openAfter' | 'closeAfter'>, run: CheckRun): CheckStateRow {
  const next: CheckStateRow = { ...prev, lastOutcome: run.outcome, lastDetail: run.detail, lastRunAt: run.at }
  const evidence = run.evidenceAt ?? run.at
  const change = (state: CheckStateRow['state']) => {
    if (next.state !== state) next.stateSince = run.at
    next.state = state
  }
  if (run.reset) {
    // The source of the evidence is gone (an agent no longer enrolled): what it said before is no longer evidence of anything.
    return { ...next, state: 'unknown', stateSince: prev.state === 'unknown' ? prev.stateSince : run.at, evidenceAt: null, consecutiveFail: 0, consecutiveOk: 0,
      reason: `The check cannot run: ${run.detail}` }
  }
  if (run.outcome === 'error') {
    next.reason = prev.state === 'unknown' ? `The check could not run: ${run.detail}` : `${stateWord(prev.state)} (last run could not complete: ${run.detail})`
    return next
  }
  if (run.outcome === 'pass') {
    next.consecutiveOk = prev.consecutiveOk + 1
    next.consecutiveFail = 0
    if (prev.state === 'unknown' || prev.state === 'ok') {
      change('ok')
      next.evidenceAt = evidence
      next.reason = run.detail
    } else if (next.consecutiveOk >= cfg.closeAfter) {
      change('ok')
      next.evidenceAt = evidence
      next.reason = run.detail
    } else {
      next.reason = `NOT OK; ${next.consecutiveOk} of ${cfg.closeAfter} successes needed to call it OK again: ${run.detail}`
    }
    return next
  }
  // fail
  next.consecutiveFail = prev.consecutiveFail + 1
  next.consecutiveOk = 0
  if (prev.state === 'not_ok') {
    next.evidenceAt = evidence
    next.reason = run.detail
  } else if (next.consecutiveFail >= cfg.openAfter) {
    change('not_ok')
    next.evidenceAt = evidence
    next.reason = run.detail
  } else {
    next.reason = `${stateWord(prev.state)}; ${next.consecutiveFail} of ${cfg.openAfter} failures needed to call it NOT OK: ${run.detail}`
  }
  return next
}

const stateWord = (s: CheckStateRow['state']) => (s === 'ok' ? 'OK' : s === 'not_ok' ? 'NOT OK' : 'UNKNOWN')

/** The state as shown at `now`: a confirmed ok / not_ok whose evidence is older than the freshness window is STALE. */
export function effectiveState(row: CheckStateRow, cfg: Pick<CheckConfig, 'freshnessSec'>, now: number): { state: EffectiveState; reason: string; evidenceAt: string | null; freshUntil: string | null } {
  if (row.state === 'unknown') return { state: 'unknown', reason: row.reason, evidenceAt: row.evidenceAt, freshUntil: null }
  const ev = ms(row.evidenceAt)
  if (!Number.isFinite(ev)) return { state: 'stale', reason: 'No time for the evidence: treated as too old.', evidenceAt: null, freshUntil: null }
  const until = ev + cfg.freshnessSec * 1000
  if (now > until) {
    return {
      state: 'stale',
      reason: `Last evidence ${formatAge(now - ev)} old (limit ${formatAge(cfg.freshnessSec * 1000)}); last known ${stateWord(row.state)}.`,
      evidenceAt: row.evidenceAt,
      freshUntil: iso(until),
    }
  }
  return { state: row.state, reason: row.reason, evidenceAt: row.evidenceAt, freshUntil: iso(until) }
}

/** Back-off steps: a confirmed NOT OK or a check that cannot run is retried less often, at most four times the interval. */
export const MAX_BACKOFF = 2
/** Jitter: the next run is moved by up to this share of the delay, either way, so checks of many devices do not run in lock-step. */
export const JITTER = 0.1

/** How much before its evidence turns stale a backed-off check runs again (one tick plus the jitter of one interval). */
export const FRESHNESS_MARGIN_MS = 15_000

/**
 * When the check runs next and its back-off step. `rand` returns [0, 1) (Math.random in the worker; a fixed sequence in tests).
 * Back-off only once a failure is confirmed (or the check cannot run): the failures that open a NOT OK are counted at the normal pace.
 * Review finding 2: a backed-off check never waits past its own freshness window. It runs again before its evidence would turn STALE
 * (evidence + freshness - one interval's jitter - one tick), and never sooner than its plain interval; the database requires
 * freshness >= 2 x interval, so there is always room.
 */
export function schedule(cfg: Pick<CheckConfig, 'intervalSec' | 'freshnessSec'>, after: CheckStateRow, outcome: Outcome, now: number, rand: () => number): { nextDueAt: string; backoff: number } {
  const backingOff = outcome === 'error' || (outcome === 'fail' && after.state === 'not_ok')
  const backoff = backingOff ? Math.min(MAX_BACKOFF, after.backoff + 1) : 0
  const interval = cfg.intervalSec * 1000
  const base = interval * 2 ** backoff
  const jitter = (rand() * 2 - 1) * JITTER * base
  let due = now + Math.max(1000, Math.round(base + jitter))
  const ev = ms(after.evidenceAt)
  if (backoff > 0 && Number.isFinite(ev)) {
    const deadline = ev + cfg.freshnessSec * 1000 - JITTER * interval - FRESHNESS_MARGIN_MS
    due = Math.min(due, Math.max(deadline, now + Math.round(interval * (1 - JITTER))))
  }
  return { nextDueAt: iso(due), backoff }
}
