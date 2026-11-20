// M-1: monitoring changes, called with the signed-in PERSON's own client (role authenticated): the database checks the administrative
// role, admin.inventory at the scope (MFA as the session has it) and a sign-in within the hour, and audits. The Server Actions
// (lib/actions/central.ts) put the fresh sign-in guard and the rate limit in front.
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/types/database'
import { configProblem, type CheckKind } from '@/lib/central/types'

type Client = SupabaseClient<Database>
export type Result<T = true> = { ok: true; value: T } | { ok: false; error: string }

const rpc = (c: Client) => (fn: string, args: Record<string, unknown>) =>
  c.rpc(fn as never, args as never) as unknown as PromiseLike<{ data: unknown; error: { code?: string; message: string } | null }>

/** The database's own plain words for refusals we raise ourselves; anything else is a generic sentence (no internals on screen). */
function refusal(e: { code?: string; message: string }): string {
  if (['42501', '22023', 'P0002', 'P0001', 'DR005', '54000'].includes(e.code ?? '')) {
    const m = e.message.replace(/^.*?ERROR:\s*/, '')
    return m.charAt(0).toUpperCase() + m.slice(1) + (m.endsWith('.') ? '' : '.')
  }
  if (e.code === '23503' || e.code === '23505') return 'That conflicts with another change. Reload and try again.'
  return 'The change could not be saved. Try again.'
}

export type CheckInput = {
  assetId: string; kind: CheckKind; enabled: boolean; intervalSec: number; timeoutMs: number; freshnessSec: number; openAfter: number; closeAfter: number
  params: Record<string, number>
}

export async function saveCheck(supabase: Client, i: CheckInput): Promise<Result<string>> {
  const problem = configProblem(i.kind, i)
  if (problem) return { ok: false, error: problem }
  const { data, error } = await rpc(supabase)('mon_check_save', {
    p_asset: i.assetId, p_kind: i.kind, p_enabled: i.enabled, p_interval_sec: i.intervalSec, p_timeout_ms: i.timeoutMs, p_freshness_sec: i.freshnessSec,
    p_open_after: i.openAfter, p_close_after: i.closeAfter, p_params: i.params,
  })
  return error ? { ok: false, error: refusal(error) } : { ok: true, value: String(data) }
}

export async function setDependency(supabase: Client, childId: string, parentId: string | null): Promise<Result> {
  const { error } = await rpc(supabase)('mon_dependency_set', { p_child: childId, p_parent: parentId })
  return error ? { ok: false, error: refusal(error) } : { ok: true, value: true }
}

export type WindowInput =
  | { scopeKind: 'asset' | 'location' | 'cluster' | 'region'; scopeId: string; includeDependants: boolean; timezone: string; reason: string; kind: 'once'; startsAt: string; endsAt: string }
  | { scopeKind: 'asset' | 'location' | 'cluster' | 'region'; scopeId: string; includeDependants: boolean; timezone: string; reason: string; kind: 'weekly'; weekdays: number[]; startTime: string; durationMinutes: number; validFrom: string; validUntil: string }

export async function createWindow(supabase: Client, w: WindowInput): Promise<Result<string>> {
  const { data, error } = await rpc(supabase)('mon_window_create', {
    p_scope_kind: w.scopeKind, p_scope_id: w.scopeId, p_include_dependants: w.includeDependants, p_timezone: w.timezone, p_kind: w.kind,
    p_starts_at: w.kind === 'once' ? w.startsAt : null, p_ends_at: w.kind === 'once' ? w.endsAt : null,
    p_weekdays: w.kind === 'weekly' ? w.weekdays : null, p_start_time: w.kind === 'weekly' ? w.startTime : null,
    p_duration_minutes: w.kind === 'weekly' ? w.durationMinutes : null, p_valid_from: w.kind === 'weekly' ? w.validFrom : null,
    p_valid_until: w.kind === 'weekly' ? w.validUntil : null, p_reason: w.reason,
  })
  return error ? { ok: false, error: refusal(error) } : { ok: true, value: String(data) }
}

export async function cancelWindow(supabase: Client, id: string, note: string | null): Promise<Result> {
  const { error } = await rpc(supabase)('mon_window_cancel', { p_id: id, p_note: note })
  return error ? { ok: false, error: refusal(error) } : { ok: true, value: true }
}

/**
 * A local date and time typed in a time zone ("2026-11-21T22:00" in Asia/Kolkata) as an instant. Done without a library: the zone's
 * offset at that moment is found from Intl (twice, so a time next to a daylight-saving change lands right).
 */
export function zonedToUtc(local: string, timeZone: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(local)
  if (!m) return null
  const asUtc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5])
  const offset = (t: number) => {
    try {
      const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
        .formatToParts(new Date(t)).filter((p) => p.type !== 'literal').map((p) => [p.type, Number(p.value)]))
      return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour % 24, parts.minute, parts.second) - t
    } catch {
      return NaN
    }
  }
  const first = asUtc - offset(asUtc)
  const second = asUtc - offset(first)
  return Number.isFinite(second) ? new Date(second) : null
}
