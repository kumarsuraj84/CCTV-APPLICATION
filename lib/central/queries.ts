// M-1: reads of central monitoring for the screens and for package A-1. Every function reads with the signed-in PERSON's own client:
// row-level security decides (the IT view: it.inventory.view / it.monitoring.view at the device or its location; camera rights give
// nothing). Bounded: the dashboard pages (at most 500 rows), incidents and windows are capped, availability reads one period range.
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/types/database'
import { deviceAvailability, sumAvailability, type Availability, type Gap, type Period } from '@/lib/central/availability'
import type { Cause, CheckKind, DisplayState, EffectiveState } from '@/lib/central/types'
import { fetchAll } from '@/lib/supabase/fetch-all'

type Client = SupabaseClient<Database>
const rpc = (c: Client) => (fn: string, args: Record<string, unknown> = {}) =>
  c.rpc(fn as never, args as never) as unknown as PromiseLike<{ data: unknown; error: { code?: string; message: string } | null }>

export const DASHBOARD_STATES = ['not_ok', 'stale', 'unknown', 'maintenance', 'suppressed', 'ok'] as const
export type DashboardFilter = (typeof DASHBOARD_STATES)[number]

export type DashboardRow = {
  id: string; name: string; type: string; location_id: string | null; location_code: string | null; location_name: string | null
  shown: DisplayState; state: EffectiveState | null; cause: Cause | null; reason: string; evidence_at: string | null; state_since: string | null
  suppressed_by: string | null; root_name: string | null; via: string | null; maintenance_window_id: string | null
  checks: { kind: CheckKind; state: EffectiveState; reason: string; evidenceAt: string | null }[]
}
export type CentralDashboard = {
  evaluated_at: string | null
  evaluation_stale: boolean
  counts: { total: number; ok: number; not_ok: number; unknown: number; stale: number; maintenance: number; suppressed: number }
  filtered_total: number
  rows: DashboardRow[]
}

/** The central section of the Device Dashboard (counts + one page of devices, worst first). */
export async function getCentralDashboard(supabase: Client, o: { state?: DashboardFilter; locationId?: string; limit?: number; offset?: number } = {}): Promise<CentralDashboard> {
  const { data, error } = await rpc(supabase)('mon_dashboard', { p_state: o.state ?? null, p_location: o.locationId ?? null, p_limit: o.limit ?? 200, p_offset: o.offset ?? 0 })
  if (error) throw new Error('Could not read the monitoring states.')
  return data as CentralDashboard
}

export type Incident = {
  id: string; root_asset_id: string; root_name: string | null; location_id: string | null; location_code: string | null; cause: 'host' | 'agent' | 'check' | 'common'
  title: string; status: 'open' | 'closed'; opened_at: string; updated_at: string; closed_at: string | null; close_reason: 'recovered' | 'merged' | 'removed' | null
  merged_into: string | null; alert: 'alerting' | 'held' | 'none'; alerted_at: string | null; held_window_id: string | null; released_at: string | null
  affected_count: number; camera_count: number; affected_sample: string[]
}

const INCIDENT_COLUMNS = 'id, root_asset_id, location_id, cause, title, status, opened_at, updated_at, closed_at, close_reason, merged_into, alert, alerted_at, held_window_id, released_at, affected_count, camera_count, affected_sample'

async function withNames(supabase: Client, rows: Omit<Incident, 'root_name' | 'location_code'>[]): Promise<Incident[]> {
  const assetIds = [...new Set(rows.map((r) => r.root_asset_id))]
  const locIds = [...new Set(rows.map((r) => r.location_id).filter((x): x is string => !!x))]
  const names = new Map<string, string>()
  const codes = new Map<string, string>()
  for (let i = 0; i < assetIds.length; i += 200) {
    const { data } = await supabase.from('assets').select('id, name').in('id', assetIds.slice(i, i + 200))
    for (const a of data ?? []) names.set(a.id, a.name)
  }
  for (let i = 0; i < locIds.length; i += 200) {
    const { data } = await supabase.from('locations').select('id, code').in('id', locIds.slice(i, i + 200))
    for (const l of data ?? []) codes.set(l.id, l.code)
  }
  return rows.map((r) => ({ ...r, root_name: names.get(r.root_asset_id) ?? null, location_code: r.location_id ? codes.get(r.location_id) ?? null : null }))
}

/**
 * Open root-cause incidents (newest first, at most 500) and, optionally, those closed in the last `closedDays` days (at most 200). This is
 * the store package A-1 builds alerting, acknowledgement and reports on: one row per root cause, alert state, affected counts.
 */
export async function listIncidents(supabase: Client, o: { closedDays?: number; locationId?: string } = {}): Promise<{ open: Incident[]; closed: Incident[] }> {
  let q = supabase.from('mon_incidents').select(INCIDENT_COLUMNS).eq('status', 'open').order('opened_at', { ascending: false }).limit(500)
  if (o.locationId) q = q.eq('location_id', o.locationId)
  const open = await q
  if (open.error) throw new Error('Could not read the incidents.')
  let closed: typeof open.data = []
  if (o.closedDays) {
    let c = supabase.from('mon_incidents').select(INCIDENT_COLUMNS).eq('status', 'closed').gte('closed_at', new Date(Date.now() - o.closedDays * 86_400_000).toISOString())
      .order('closed_at', { ascending: false }).limit(200)
    if (o.locationId) c = c.eq('location_id', o.locationId)
    const r = await c
    if (r.error) throw new Error('Could not read the incidents.')
    closed = r.data
  }
  return {
    open: await withNames(supabase, (open.data ?? []) as unknown as Omit<Incident, 'root_name' | 'location_code'>[]),
    closed: await withNames(supabase, (closed ?? []) as unknown as Omit<Incident, 'root_name' | 'location_code'>[]),
  }
}

/** One incident by id (null when it does not exist or the person may not see its root device). */
export async function getIncident(supabase: Client, id: string): Promise<Incident | null> {
  const { data, error } = await supabase.from('mon_incidents').select(INCIDENT_COLUMNS).eq('id', id).maybeSingle()
  if (error) throw new Error('Could not read the incident.')
  if (!data) return null
  return (await withNames(supabase, [data as unknown as Omit<Incident, 'root_name' | 'location_code'>]))[0]
}

export type MaintenanceWindow = {
  id: string; scope_kind: 'asset' | 'location' | 'cluster' | 'region'; scope_id: string; scope_name: string | null; include_dependants: boolean; timezone: string
  kind: 'once' | 'weekly'; starts_at: string | null; ends_at: string | null; weekdays: number[] | null; start_time: string | null; duration_minutes: number | null
  valid_from: string | null; valid_until: string | null; expires_at: string; reason: string; created_at: string; cancelled_at: string | null; active_now: boolean
}

/** Maintenance windows the person may see (open ones; with ended ones when asked), with whether each is active now. */
export async function listWindows(supabase: Client, o: { includeEnded?: boolean } = {}): Promise<MaintenanceWindow[]> {
  const { data, error } = await rpc(supabase)('mon_windows_list', { p_include_ended: o.includeEnded ?? false })
  if (error) throw new Error('Could not read the maintenance windows.')
  const rows = (data ?? []) as Omit<MaintenanceWindow, 'scope_name'>[]
  const ids = (kind: string) => [...new Set(rows.filter((r) => r.scope_kind === kind).map((r) => r.scope_id))]
  const names = new Map<string, string>()
  const load = async (table: 'assets' | 'locations' | 'clusters' | 'regions', list: string[]) => {
    for (let i = 0; i < list.length; i += 200) {
      const { data: d } = await supabase.from(table).select(table === 'assets' ? 'id, name' : 'id, code, name').in('id', list.slice(i, i + 200))
      for (const x of (d ?? []) as unknown as { id: string; name: string; code?: string }[]) names.set(x.id, x.code ? `${x.code} · ${x.name}` : x.name)
    }
  }
  await Promise.all([load('assets', ids('asset')), load('locations', ids('location')), load('clusters', ids('cluster')), load('regions', ids('region'))])
  return rows.map((r) => ({ ...r, scope_name: names.get(r.scope_id) ?? null }))
}

export type LocationAvailability = { locationId: string | null; code: string | null; name: string | null; devices: number; availability: Availability }

/**
 * Availability per location over [from, to): known time only, with unknown and coverage. Periods and gaps come through the person's
 * client (only devices they may see). `now` bounds the end (time after it is not counted).
 */
export async function availabilityByLocation(supabase: Client, o: { from: Date; to: Date; now?: Date; locationId?: string }): Promise<{ total: Availability; locations: LocationAvailability[] }> {
  const now = (o.now ?? new Date()).getTime()
  const from = o.from.getTime()
  const to = o.to.getTime()
  // Review finding 7: every switched-on device the person can see counts (one without any history is unknown for the whole period), and
  // a device counts under the location it is at now (its periods are found by device, not by the location they were recorded at).
  const assets = await fetchAll((a, b) => {
    let q = supabase.from('assets').select('id, location_id').eq('enabled', true).order('id')
    if (o.locationId) q = q.eq('location_id', o.locationId)
    return q.range(a, b)
  })
  const periodsQuery = (ids?: string[]) => fetchAll((a, b) => {
    let q = supabase.from('mon_periods').select('asset_id, location_id, state, started_at, ended_at').lt('started_at', o.to.toISOString())
      .or(`ended_at.is.null,ended_at.gt.${o.from.toISOString()}`).order('asset_id').order('started_at').order('id')
    if (ids) q = q.in('asset_id', ids)
    return q.range(a, b)
  })
  const periods = o.locationId
    ? (await Promise.all(Array.from({ length: Math.ceil(assets.length / 200) }, (_, i) => periodsQuery(assets.slice(i * 200, i * 200 + 200).map((x) => x.id))))).flat()
    : await periodsQuery()
  const [gapsRes, evalRes] = await Promise.all([
    supabase.from('mon_eval_gaps').select('gap_from, gap_to').gt('gap_to', o.from.toISOString()).lt('gap_from', o.to.toISOString()).limit(5000),
    supabase.from('mon_eval').select('last_evaluated_at').maybeSingle(),
  ])
  if (gapsRes.error || evalRes.error) throw new Error('Could not read the availability.')
  const gaps: Gap[] = (gapsRes.data ?? []).map((g) => ({ from: Date.parse(g.gap_from), to: Date.parse(g.gap_to) }))
  // The evaluation not running right now: from its last run (plus the 3-minute grace) on is unknown too.
  const last = evalRes.data?.last_evaluated_at ? Date.parse(evalRes.data.last_evaluated_at) : null
  if (last !== null && now - last > 3 * 60_000) gaps.push({ from: last, to: now })
  const byAsset = new Map<string, { loc: string | null; periods: Period[] }>(assets.map((x) => [x.id, { loc: x.location_id, periods: [] }]))
  for (const p of periods) {
    const e = byAsset.get(p.asset_id)
    if (!e) continue // switched off now: not counted
    e.periods.push({ state: p.state as Period['state'], from: Date.parse(p.started_at), to: p.ended_at ? Date.parse(p.ended_at) : null })
  }
  const perLoc = new Map<string | null, Availability[]>()
  for (const { loc, periods: list } of byAsset.values()) perLoc.set(loc, [...(perLoc.get(loc) ?? []), deviceAvailability(list, gaps, from, to, now)])
  const locIds = [...perLoc.keys()].filter((x): x is string => !!x)
  const info = new Map<string, { code: string; name: string }>()
  for (let i = 0; i < locIds.length; i += 200) {
    const { data } = await supabase.from('locations').select('id, code, name').in('id', locIds.slice(i, i + 200))
    for (const l of data ?? []) info.set(l.id, { code: l.code, name: l.name })
  }
  const locations = [...perLoc.entries()].map(([loc, list]) => ({
    locationId: loc, code: loc ? info.get(loc)?.code ?? null : null, name: loc ? info.get(loc)?.name ?? null : null, devices: list.length, availability: sumAvailability(list),
  })).sort((a, b) => (a.code ?? '~').localeCompare(b.code ?? '~'))
  return { total: sumAvailability(locations.map((l) => l.availability)), locations }
}

export type SetupDevice = {
  id: string; name: string; type: string; ip: string | null; tcp_port: number | null; enabled: boolean
  parent: string | null
  checks: { id: string; kind: CheckKind; enabled: boolean; interval_sec: number; timeout_ms: number; freshness_sec: number; open_after: number; close_after: number; params: Record<string, number> }[]
}

/** The devices of one location with their network parent and checks, plus the location's uplink (the implicit parent). */
export async function setupForLocation(supabase: Client, locationId: string): Promise<{ uplink: string | null; devices: SetupDevice[] }> {
  const [loc, assets] = await Promise.all([
    rpc(supabase)('mon_location_uplink', { p_location: locationId }),
    // An archived device is always switched off; switched-off devices are listed too (their checks can be prepared).
    fetchAll((a, b) => supabase.from('assets').select('id, name, type, ip, tcp_port, enabled').eq('location_id', locationId).order('name').order('id').range(a, b)),
  ])
  if (loc.error) throw new Error('Could not read the location.')
  const ids = assets.map((a) => a.id)
  type CheckRow = SetupDevice['checks'][number] & { asset_id: string }
  const checks: CheckRow[] = []
  const deps = new Map<string, string>()
  for (let i = 0; i < ids.length; i += 200) {
    const part = ids.slice(i, i + 200)
    const [c, d] = await Promise.all([
      supabase.from('mon_checks').select('id, asset_id, kind, enabled, interval_sec, timeout_ms, freshness_sec, open_after, close_after, params').in('asset_id', part),
      supabase.from('asset_dependencies').select('child_asset_id, parent_asset_id').eq('kind', 'network').in('child_asset_id', part),
    ])
    if (c.error || d.error) throw new Error('Could not read the checks.')
    checks.push(...((c.data ?? []) as unknown as CheckRow[]))
    for (const x of d.data ?? []) if (!deps.has(x.child_asset_id)) deps.set(x.child_asset_id, x.parent_asset_id)
  }
  const byAsset = new Map<string, SetupDevice['checks']>()
  for (const c of checks) byAsset.set(c.asset_id, [...(byAsset.get(c.asset_id) ?? []), c])
  return {
    uplink: (loc.data as string | null) ?? null,
    devices: assets.map((a) => ({ id: a.id, name: a.name, type: a.type, ip: a.ip, tcp_port: a.tcp_port, enabled: a.enabled, parent: deps.get(a.id) ?? null, checks: byAsset.get(a.id) ?? [] })),
  }
}

/** Whether the person may change monitoring at all (administrative role and admin.inventory): the database's answer. */
export async function mayManageMonitoring(supabase: Client): Promise<boolean> {
  const { data, error } = await rpc(supabase)('mon_may_manage')
  return !error && data === true
}
