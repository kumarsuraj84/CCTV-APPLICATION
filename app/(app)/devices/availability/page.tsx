import { Gauge as HeaderIcon } from 'lucide-react'
import Link from 'next/link'
import { BarChart3 } from 'lucide-react'
import { EmptyState } from '@/components/ui/EmptyState'
import { PageHeader } from '@/components/ui/PageHeader'
import { IT_VIEW } from '@/lib/auth/capabilities'
import { requireCapability } from '@/lib/auth/profile'
import { formatPct, type Availability } from '@/lib/central/availability'
import { availabilityByLocation, type LocationAvailability } from '@/lib/central/queries'
import { createClient } from '@/lib/supabase/server'

export const metadata = { title: 'Availability' }

// M-1: availability per location over KNOWN time only, always next to how much time was known (coverage) and unknown. Unknown time
// (never checked, agent silent, data too old, the monitoring itself not running) is never counted as up; maintenance time is shown on
// its own and left out of both.

const PERIODS = { '24h': { label: 'Last 24 hours', ms: 86_400_000 }, '7d': { label: 'Last 7 days', ms: 7 * 86_400_000 }, '30d': { label: 'Last 30 days', ms: 30 * 86_400_000 } } as const
type PeriodKey = keyof typeof PERIODS

const hours = (sec: number) => (sec >= 86_400 ? `${(sec / 86_400).toFixed(1)} d` : `${(sec / 3600).toFixed(1)} h`)

export default async function AvailabilityPage({ searchParams }: { searchParams: Promise<{ period?: string }> }) {
  await requireCapability(IT_VIEW)
  const { period } = await searchParams
  const key: PeriodKey = period && period in PERIODS ? (period as PeriodKey) : '24h'
  const now = new Date()
  const supabase = await createClient()
  let data: { total: Availability; locations: LocationAvailability[] } | null = null
  let error: string | null = null
  try {
    data = await availabilityByLocation(supabase, { from: new Date(now.getTime() - PERIODS[key].ms), to: now, now })
  } catch (e) {
    error = e instanceof Error ? e.message : 'Could not read the availability.'
  }
  return (
    <div className="space-y-4">
      <PageHeader icon={HeaderIcon} title="Availability" breadcrumbs={[{ label: 'Device Dashboard', href: '/devices' }, { label: 'Availability' }]}
        description="Availability counts only the time a device's state was known. Coverage says how much of the period that was; the rest is unknown, never counted as up. When a location is cut off, the devices behind its uplink are unknown because of a parent: that share has its own column." />
      <nav aria-label="Period" className="flex flex-wrap gap-3 text-sm">
        {(Object.keys(PERIODS) as PeriodKey[]).map((p) => (
          <Link key={p} href={`/devices/availability?period=${p}`} aria-current={p === key ? 'page' : undefined} className={p === key ? 'font-medium underline' : 'underline'}>{PERIODS[p].label}</Link>
        ))}
      </nav>
      {error && <p role="alert" className="rounded-lg border border-destructive bg-destructive-soft/40 p-3 text-sm text-destructive-strong">{error} Reload the page to try again.</p>}
      {data && data.locations.length === 0 && (
        <div className="rounded-xl border bg-card"><EmptyState icon={BarChart3} title="No history yet" description="Availability appears once checks are enabled and evaluated for the devices you can see." /></div>
      )}
      {data && data.locations.length > 0 && (
        <div className="overflow-x-auto rounded-xl border bg-card">
          <table className="w-full text-sm">
            <thead className="bg-muted text-left text-xs uppercase text-muted-foreground">
              <tr>
                <th className="px-3 py-2">Location</th><th className="px-3 py-2 text-right">Devices</th><th className="px-3 py-2 text-right">Availability (known time)</th>
                <th className="px-3 py-2 text-right">Coverage</th><th className="px-3 py-2 text-right">Unknown</th><th className="px-3 py-2 text-right">of which: a parent down</th><th className="px-3 py-2 text-right">NOT OK time</th><th className="px-3 py-2 text-right">Maintenance</th>
              </tr>
            </thead>
            <tbody>
              <Row label="All locations you can see" devices={data.locations.reduce((s, l) => s + l.devices, 0)} a={data.total} strong />
              {data.locations.map((l) => <Row key={l.locationId ?? 'none'} label={l.code ? `${l.code} · ${l.name ?? ''}` : 'No location'} devices={l.devices} a={l.availability} />)}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

function Row({ label, devices, a, strong = false }: { label: string; devices: number; a: Availability; strong?: boolean }) {
  return (
    <tr className={`border-t ${strong ? 'bg-muted/40 font-medium' : ''}`}>
      <td className="px-3 py-2">{label}</td>
      <td className="px-3 py-2 text-right tabular-nums">{devices}</td>
      <td className="px-3 py-2 text-right tabular-nums">{formatPct(a.availabilityPct)}</td>
      <td className="px-3 py-2 text-right tabular-nums">{formatPct(a.coveragePct)}</td>
      <td className="px-3 py-2 text-right tabular-nums">{formatPct(a.unknownPct)}</td>
      <td className="px-3 py-2 text-right tabular-nums">{formatPct(a.parentUnknownPct)}</td>
      <td className="px-3 py-2 text-right tabular-nums">{hours(a.notOkSec)}</td>
      <td className="px-3 py-2 text-right tabular-nums">{hours(a.maintenanceSec)}</td>
    </tr>
  )
}
