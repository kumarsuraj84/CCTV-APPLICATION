import { Wrench as HeaderIcon } from 'lucide-react'
import Link from 'next/link'
import { CalendarClock } from 'lucide-react'
import { CancelWindowButton, WindowForm, type ScopeOption } from '@/components/central/WindowForms'
import { EmptyState } from '@/components/ui/EmptyState'
import { PageHeader } from '@/components/ui/PageHeader'
import { IT_VIEW } from '@/lib/auth/capabilities'
import { requireCapability } from '@/lib/auth/profile'
import { listWindows, mayManageMonitoring, type MaintenanceWindow } from '@/lib/central/queries'
import { createClient } from '@/lib/supabase/server'
import { DISPLAY_TIME_ZONE, formatDateTime } from '@/lib/time'

export const metadata = { title: 'Maintenance windows' }

// M-1: maintenance windows. Everyone with the IT view sees the windows of what they can see; administrators with admin.inventory create
// and end them (fresh sign-in; the database checks the scope as the person and audits). Times are shown in the window's own zone.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
const SCOPE = { asset: 'Device', location: 'Location', cluster: 'Cluster', region: 'Region' } as const

function inZone(iso: string | null, tz: string): string {
  if (!iso) return '—'
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone: tz, dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso))
  } catch {
    return formatDateTime(iso)
  }
}

function when(w: MaintenanceWindow): string {
  if (w.kind === 'once') return `${inZone(w.starts_at, w.timezone)} to ${inZone(w.ends_at, w.timezone)} (${w.timezone})`
  const days = (w.weekdays ?? []).map((d) => DAYS[d - 1]).join(', ')
  return `${days} at ${String(w.start_time ?? '').slice(0, 5)} for ${w.duration_minutes} min (${w.timezone}), ${w.valid_from} to ${w.valid_until}`
}

export default async function MaintenancePage({ searchParams }: { searchParams: Promise<{ asset?: string; ended?: string }> }) {
  await requireCapability(IT_VIEW)
  const { asset, ended } = await searchParams
  const supabase = await createClient()
  let windows: MaintenanceWindow[] = []
  let error: string | null = null
  try {
    windows = await listWindows(supabase, { includeEnded: ended === '1' })
  } catch (e) {
    error = e instanceof Error ? e.message : 'Could not read the maintenance windows.'
  }
  const manage = await mayManageMonitoring(supabase)
  let scopes: ScopeOption[] = []
  let defaultScope: string | undefined
  if (manage) {
    const [locs, clusters, regions] = await Promise.all([
      supabase.from('locations').select('id, code, name').eq('is_active', true).order('code').limit(2000),
      supabase.from('clusters').select('id, code, name').is('archived_at', null).order('code').limit(500),
      supabase.from('regions').select('id, code, name').is('archived_at', null).order('code').limit(200),
    ])
    if (asset && UUID.test(asset)) {
      const { data: a } = await supabase.from('assets').select('id, name').eq('id', asset).maybeSingle()
      if (a) {
        defaultScope = `asset:${a.id}`
        scopes.push({ value: defaultScope, label: `Device: ${a.name}` })
      }
    }
    scopes = [
      ...scopes,
      ...(locs.data ?? []).map((l) => ({ value: `location:${l.id}`, label: `Location: ${l.code} · ${l.name}` })),
      ...(clusters.data ?? []).map((c) => ({ value: `cluster:${c.id}`, label: `Cluster: ${c.code} · ${c.name}` })),
      ...(regions.data ?? []).map((r) => ({ value: `region:${r.id}`, label: `Region: ${r.code} · ${r.name}` })),
    ]
  }
  const now = new Date().getTime()
  return (
    <div className="space-y-4">
      <PageHeader icon={HeaderIcon} title="Maintenance windows" breadcrumbs={[{ label: 'Device Dashboard', href: '/devices' }, { label: 'Maintenance windows' }]}
        description="Inside a window, failures are still recorded and shown as MAINTENANCE, but their alerts are held. When the window ends, anything still failing alerts. Windows expire by themselves." />
      {manage && (
        <section aria-labelledby="new-window" className="space-y-2 rounded-xl border bg-card p-4">
          <h2 id="new-window" className="text-base font-bold">New window</h2>
          {scopes.length === 0 ? <p className="text-sm text-muted-foreground">There is no location, cluster or region to choose.</p> : <WindowForm scopes={scopes} defaultScope={defaultScope} defaultZone={DISPLAY_TIME_ZONE} />}
          <p className="text-xs text-muted-foreground">For one device, open it from Checks and dependencies (Maintenance window link).</p>
        </section>
      )}
      {error && <p role="alert" className="rounded-lg border border-destructive bg-destructive-soft/40 p-3 text-sm text-destructive-strong">{error} Reload the page to try again.</p>}
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-base font-bold">{ended === '1' ? 'All windows' : 'Current and upcoming'}</h2>
        <Link className="text-sm underline" href={ended === '1' ? '/devices/maintenance' : '/devices/maintenance?ended=1'}>{ended === '1' ? 'Hide ended windows' : 'Show ended windows'}</Link>
      </div>
      {!error && windows.length === 0 ? (
        <div className="rounded-xl border bg-card"><EmptyState icon={CalendarClock} title="No maintenance window" description={manage ? 'Create one above before planned work, so its failures do not alert.' : 'None covers what you can see.'} /></div>
      ) : (
        <div className="overflow-x-auto rounded-xl border bg-card">
          <table className="w-full text-sm">
            <thead className="bg-muted text-left text-xs uppercase text-muted-foreground">
              <tr><th className="px-3 py-2">Covers</th><th className="px-3 py-2">When</th><th className="px-3 py-2">Status</th><th className="px-3 py-2">Reason</th>{manage && <th className="px-3 py-2"><span className="sr-only">Actions</span></th>}</tr>
            </thead>
            <tbody>
              {windows.map((w) => {
                const over = !!w.cancelled_at || Date.parse(w.expires_at) <= now
                const label = `${SCOPE[w.scope_kind]} ${w.scope_name ?? ''}`
                return (
                  <tr key={w.id} className="border-t align-top">
                    <td className="px-3 py-2">{SCOPE[w.scope_kind]}: <span className="font-medium">{w.scope_name ?? 'not visible to you'}</span>{w.include_dependants && <div className="text-xs text-muted-foreground">and the devices that depend on it</div>}</td>
                    <td className="min-w-[14rem] px-3 py-2">{when(w)}</td>
                    <td className="whitespace-nowrap px-3 py-2">{w.cancelled_at ? `Ended early ${formatDateTime(w.cancelled_at)}` : over ? 'Over' : w.active_now ? <span className="font-medium text-sky-800 dark:text-sky-200">Active now</span> : 'Upcoming'}</td>
                    <td className="px-3 py-2">{w.reason}</td>
                    {manage && <td className="px-3 py-2 text-right">{!over && <CancelWindowButton windowId={w.id} label={label} />}</td>}
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
