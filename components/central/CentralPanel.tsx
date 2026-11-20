import Link from 'next/link'
import { CentralStateBadge } from '@/components/central/StateBadge'
import { formatAge } from '@/lib/central/state-machine'
import { KIND_LABELS } from '@/lib/central/types'
import type { CentralDashboard, DashboardFilter, Incident } from '@/lib/central/queries'
import { formatDateTime } from '@/lib/time'
import { Select } from '@/components/ui/select'

// M-1: the Device Dashboard's central monitoring section. Server component: counts per state (OK / NOT OK / UNKNOWN / STALE /
// MAINTENANCE, and how many are UNKNOWN because of a parent), filters by state and location (a plain GET form: works without script),
// the open root causes ("caused by X: n devices"), and the devices worst first with their reason and the age of the evidence.

const FILTER_LABELS: Record<DashboardFilter, string> = {
  not_ok: 'NOT OK', stale: 'STALE', unknown: 'UNKNOWN', maintenance: 'MAINTENANCE', suppressed: 'UNKNOWN because of a parent', ok: 'OK',
}

export function CentralPanel({ data, error, state, locationId, locations, incidents, now }: {
  data: CentralDashboard | null
  error: string | null
  state?: DashboardFilter
  locationId?: string
  locations: { id: string; code: string; name: string }[]
  incidents: Incident[]
  now: Date
}) {
  if (error || !data) {
    return <p role="alert" className="rounded-lg border border-destructive bg-destructive-soft/40 p-3 text-sm text-destructive-strong">{error ?? 'Could not read the monitoring states.'} Reload the page to try again.</p>
  }
  const c = data.counts
  const tiles: { key: DashboardFilter | 'all'; label: string; value: number; tone: string }[] = [
    { key: 'ok', label: 'OK', value: c.ok, tone: 'text-emerald-700 dark:text-emerald-300' },
    { key: 'not_ok', label: 'NOT OK', value: c.not_ok, tone: 'text-red-700 dark:text-red-300' },
    { key: 'unknown', label: 'UNKNOWN', value: c.unknown, tone: 'text-muted-foreground' },
    { key: 'stale', label: 'STALE', value: c.stale, tone: 'text-amber-800 dark:text-amber-200' },
    { key: 'maintenance', label: 'MAINTENANCE', value: c.maintenance, tone: 'text-sky-800 dark:text-sky-200' },
  ]
  const href = (s?: string) => {
    const q = new URLSearchParams()
    if (s) q.set('state', s)
    if (locationId) q.set('location', locationId)
    const t = q.toString()
    return t ? `/devices?${t}` : '/devices'
  }
  return (
    <section aria-labelledby="central-heading" className="space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="central-heading" className="text-base font-semibold">Central monitoring</h2>
        <p className="text-xs text-muted-foreground">
          {data.evaluated_at ? <>Evaluated {formatDateTime(data.evaluated_at)}</> : 'Not evaluated yet: no check is enabled.'}
          {' · '}<Link className="underline" href="/devices/incidents">Incidents</Link>{' · '}<Link className="underline" href="/devices/availability">Availability</Link>
        </p>
      </div>
      {data.evaluation_stale && (
        <p role="status" className="rounded-lg border border-amber-500 bg-amber-50 p-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-100">
          Central monitoring has not evaluated for more than 3 minutes. Every state below is shown as STALE until it runs again (is the worker running?).
        </p>
      )}
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5" aria-label="Central monitoring summary">
        {tiles.map((t) => (
          <Link key={t.key} href={href(t.key)} className="rounded-xl border bg-card px-3 py-2 hover:bg-accent focus-visible:outline-2 focus-visible:outline-[var(--ring)]" aria-current={state === t.key ? 'true' : undefined}>
            <dt className="text-xs font-medium uppercase text-muted-foreground">{t.label}</dt>
            <dd className={`text-2xl font-semibold tabular-nums ${t.tone}`}>{t.value}</dd>
          </Link>
        ))}
      </dl>
      {c.suppressed > 0 && (
        <p className="text-sm text-muted-foreground">
          <Link className="underline" href={href('suppressed')}>{c.suppressed} of the UNKNOWN</Link> are not known because a device they depend on is NOT OK (shown once, as its root cause).
        </p>
      )}
      {incidents.length > 0 && (
        <div className="rounded-xl border bg-card p-3">
          <h3 className="mb-2 text-sm font-semibold">Root causes now</h3>
          <ul className="space-y-1 text-sm">
            {incidents.slice(0, 5).map((i) => (
              <li key={i.id} className="flex flex-wrap items-center gap-2">
                <CentralStateBadge state={i.alert === 'held' ? 'maintenance' : 'not_ok'} />
                <span className="font-medium">{i.root_name ?? 'Device'}</span>
                <span className="text-muted-foreground">{i.location_code ?? ''}</span>
                {i.affected_count > 0 && <span>caused {i.affected_count} device{i.affected_count === 1 ? '' : 's'} to be UNKNOWN</span>}
                <span className="text-xs text-muted-foreground">since {formatDateTime(i.opened_at)}</span>
              </li>
            ))}
          </ul>
          {incidents.length > 5 && <Link className="mt-1 inline-block text-sm underline" href="/devices/incidents">All {incidents.length} open root causes</Link>}
        </div>
      )}
      <form method="get" action="/devices" className="flex flex-wrap items-end gap-2 text-sm" aria-label="Filter central monitoring">
        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">State</span>
          <Select name="state" defaultValue={state ?? ''} wrapperClassName="w-auto" className="h-8 max-w-[18rem] text-sm">
            <option value="">All states</option>
            {(Object.keys(FILTER_LABELS) as DashboardFilter[]).map((k) => <option key={k} value={k}>{FILTER_LABELS[k]}</option>)}
          </Select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">Location</span>
          <Select name="location" defaultValue={locationId ?? ''} wrapperClassName="w-auto" className="h-8 max-w-[18rem] text-sm">
            <option value="">All locations</option>
            {locations.map((l) => <option key={l.id} value={l.id}>{l.code} · {l.name}</option>)}
          </Select>
        </label>
        <button type="submit" className="h-8 rounded-md border bg-background px-3 hover:bg-accent">Show</button>
        {(state || locationId) && <Link className="h-8 px-1 py-1.5 underline" href="/devices">Clear</Link>}
      </form>
      <div className="overflow-x-auto rounded-xl border bg-card">
        <table className="w-full text-sm">
          <caption className="sr-only">Devices, worst first</caption>
          <thead className="bg-muted text-left text-xs uppercase text-muted-foreground">
            <tr><th className="px-3 py-2">Device</th><th className="px-3 py-2">Location</th><th className="px-3 py-2">State</th><th className="px-3 py-2">Why</th><th className="px-3 py-2">Evidence</th></tr>
          </thead>
          <tbody>
            {data.rows.map((r) => (
              <tr key={r.id} className="border-t align-top">
                <td className="px-3 py-2"><div className="font-medium">{r.name}</div><div className="text-xs text-muted-foreground">{r.type}</div></td>
                <td className="whitespace-nowrap px-3 py-2">{r.location_code ?? '—'}</td>
                <td className="px-3 py-2"><CentralStateBadge state={r.shown} suppressed={r.cause === 'parent'} /></td>
                <td className="min-w-[16rem] px-3 py-2">
                  {r.cause === 'parent' && r.root_name ? <div>Caused by <span className="font-medium">{r.root_name}</span></div> : null}
                  <div className="text-xs text-muted-foreground">{r.reason}</div>
                  {r.checks.length > 0 && (
                    <ul className="mt-1 flex flex-wrap gap-1">
                      {r.checks.map((k) => <li key={k.kind} className="text-[11px]"><span className="sr-only">{KIND_LABELS[k.kind]}: </span><CentralStateBadge state={k.state} className="px-1.5 py-0 text-[10px]" /> {KIND_LABELS[k.kind]}</li>)}
                    </ul>
                  )}
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-xs text-muted-foreground">{r.evidence_at ? `${formatAge(Math.max(0, now.getTime() - Date.parse(r.evidence_at)))} ago` : 'none'}</td>
              </tr>
            ))}
            {data.rows.length === 0 && (
              <tr><td colSpan={5} className="px-3 py-6 text-center text-muted-foreground">{c.total === 0 ? 'No devices to show.' : 'No device in this state.'}</td></tr>
            )}
          </tbody>
        </table>
      </div>
      {data.filtered_total > data.rows.length && <p className="text-xs text-muted-foreground">Showing the first {data.rows.length} of {data.filtered_total}. Use the filters to narrow the list.</p>}
    </section>
  )
}
