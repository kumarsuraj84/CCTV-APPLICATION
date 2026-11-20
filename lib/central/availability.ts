// M-1: availability over KNOWN time only (pure). A device's history is a list of periods in one display state (mon_periods: written by
// the evaluation whenever the state shown changes). Rules (docs/drishti/central-monitoring.md section 6):
//
//   * known time   = OK time + NOT OK time. Availability = OK / known. Never "up" for time we did not see.
//   * unknown time = UNKNOWN + STALE time, time inside an evaluation gap (the monitoring itself was not running), and time in the period
//                    asked for that no period covers (before monitoring started, after the last evaluation).
//   * maintenance  = reported on its own; neither up nor down, and not counted as unknown either.
//   * unknown because of a parent (review finding 7) = part of unknown, and also reported on its own: a location cut off for an hour
//     shows that hour here, not as a near-perfect availability with nothing to say why.
//   * coverage     = known / (period length - maintenance). Shown next to the availability, always.
import type { PeriodState } from '@/lib/central/correlate'

export type Period = { state: PeriodState; from: number; to: number | null }
export type Gap = { from: number; to: number }

export type Availability = {
  totalSec: number
  okSec: number
  notOkSec: number
  unknownSec: number
  maintenanceSec: number
  /** Unknown because a device it depends on was NOT OK (included in unknownSec). */
  parentUnknownSec: number
  knownSec: number
  /** OK / known, in percent; null when nothing is known. */
  availabilityPct: number | null
  /** known / (total - maintenance), in percent; null when the whole period was maintenance. */
  coveragePct: number | null
  unknownPct: number | null
  parentUnknownPct: number | null
}

/** Merges overlapping or touching intervals (sorted, clipped to [from, to]). */
export function mergeIntervals(list: readonly Gap[], from: number, to: number): Gap[] {
  const clipped = list.map((g) => ({ from: Math.max(from, g.from), to: Math.min(to, g.to) })).filter((g) => g.to > g.from).sort((a, b) => a.from - b.from)
  const out: Gap[] = []
  for (const g of clipped) {
    const last = out[out.length - 1]
    if (last && g.from <= last.to) last.to = Math.max(last.to, g.to)
    else out.push({ ...g })
  }
  return out
}

const overlap = (a: Gap, list: readonly Gap[]) => list.reduce((s, g) => s + Math.max(0, Math.min(a.to, g.to) - Math.max(a.from, g.from)), 0)

/**
 * One device over [from, to] (milliseconds), as seen at `now` (time after now is not counted). Periods may overlap only by mistake: the
 * later one wins for the overlap. `gaps`: when the evaluation was not running (unknown, whatever the periods say).
 */
export function deviceAvailability(periods: readonly Period[], gaps: readonly Gap[], from: number, to: number, now: number): Availability {
  const end = Math.min(to, now)
  const span = Math.max(0, end - from)
  const g = mergeIntervals(gaps, from, end)
  const sorted = [...periods].sort((a, b) => a.from - b.from)
  let ok = 0, notOk = 0, maint = 0, unk = 0, parent = 0
  let covered = 0
  for (let i = 0; i < sorted.length; i++) {
    const p = sorted[i]
    const nextFrom = i + 1 < sorted.length ? sorted[i + 1].from : Infinity
    const a = { from: Math.max(from, p.from), to: Math.min(end, p.to ?? end, nextFrom) }
    if (a.to <= a.from) continue
    const len = a.to - a.from
    const inGap = overlap(a, g)
    covered += len
    const seen = len - inGap
    unk += inGap
    if (p.state === 'ok') ok += seen
    else if (p.state === 'not_ok') notOk += seen
    else if (p.state === 'maintenance') maint += seen
    else {
      unk += seen
      if (p.state === 'suppressed') parent += seen
    }
  }
  unk += Math.max(0, span - covered) // time no period covers
  return summarise(span, ok, notOk, unk, maint, parent)
}

function summarise(span: number, ok: number, notOk: number, unk: number, maint: number, parent: number): Availability {
  const known = ok + notOk
  const base = span - maint
  const s = (x: number) => Math.round(x / 1000)
  return {
    totalSec: s(span), okSec: s(ok), notOkSec: s(notOk), unknownSec: s(unk), maintenanceSec: s(maint), parentUnknownSec: s(parent), knownSec: s(known),
    availabilityPct: known > 0 ? (ok / known) * 100 : null,
    coveragePct: base > 0 ? (known / base) * 100 : null,
    unknownPct: base > 0 ? (unk / base) * 100 : null,
    parentUnknownPct: base > 0 ? (parent / base) * 100 : null,
  }
}

/** Adds devices up (a location, an organisation): sums of time, percentages recomputed from the sums. */
export function sumAvailability(list: readonly Availability[]): Availability {
  const t = list.reduce((a, x) => ({ span: a.span + x.totalSec, ok: a.ok + x.okSec, notOk: a.notOk + x.notOkSec, unk: a.unk + x.unknownSec, maint: a.maint + x.maintenanceSec, parent: a.parent + x.parentUnknownSec }),
    { span: 0, ok: 0, notOk: 0, unk: 0, maint: 0, parent: 0 })
  return summarise(t.span * 1000, t.ok * 1000, t.notOk * 1000, t.unk * 1000, t.maint * 1000, t.parent * 1000)
}

/** "99.9%" (one decimal, rounded down so 100% means exactly 100) or "No data". */
export function formatPct(p: number | null): string {
  if (p === null) return 'No data'
  if (p >= 100) return '100%'
  return `${Math.floor(p * 10 + 1e-9) / 10}%`
}
