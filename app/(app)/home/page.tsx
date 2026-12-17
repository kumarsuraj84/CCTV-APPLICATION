import { Home as HeaderIcon } from 'lucide-react'
import Link from 'next/link'
import { Inbox } from 'lucide-react'
import { RollupCards } from '@/components/live/RollupCards'
import { AutoRefresh } from '@/components/monitor/AutoRefresh'
import { CheckNowButton } from '@/components/monitor/CheckNowButton'
import { MonitoringBanner } from '@/components/monitor/MonitoringBanner'
import { StatusBadge } from '@/components/monitor/StatusBadge'
import { EmptyState } from '@/components/ui/EmptyState'
import { PageHeader } from '@/components/ui/PageHeader'
import { holds, MSG_ACCESS_UNREADABLE, MSG_NOTHING_ASSIGNED } from '@/lib/auth/capabilities'
import { requireProfile } from '@/lib/auth/profile'
import { DEVICE_TYPE_LABELS, DEVICE_TYPES, type DeviceType } from '@/lib/inventory/device-types'
import { locationTitle } from '@/lib/inventory/forms' // final fix Y (C M-16): "JL1 - Patna", not "JL1 · JL1 - Patna"
import { getWorkerStatus } from '@/lib/monitor/health'
import { lastCheckedAt } from '@/lib/monitor/last-checked'
import { getMonitoringState } from '@/lib/monitor/uptime'
import { homeSections } from '@/lib/nav'
import { loadHomeRollups } from '@/lib/queries/home-rollups'
import { getDashboard, outageLabel, type Dashboard } from '@/lib/queries/status'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { StatCard } from '@/components/ui/StatCard'
import { formatDateTime } from '@/lib/time'

export const metadata = { title: 'Home' }

type Outage = Dashboard['recentOutages'][number]

function OutageList({ items, empty }: { items: Outage[]; empty: string }) {
  if (items.length === 0) return <p className="text-sm text-muted-foreground">{empty}</p>
  return (
    <ul className="divide-y rounded-xl border bg-card text-sm">
      {items.map((o) => (
        <li key={o.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
          <span className="min-w-0 break-words">
            {o.kind === 'recorder' ? 'NVR' : o.kind === 'camera' ? 'Camera' : 'Device'} · {o.label}
            {o.store ? <span className="text-muted-foreground"> · {o.store}</span> : null}
          </span>
          <span className="flex flex-wrap items-center gap-2 text-muted-foreground">
            {formatDateTime(o.startedAt)}
            {o.endedAt ? (
              <>
                <StatusBadge status="up" />
                <span>back live {formatDateTime(o.endedAt)}</span>
              </>
            ) : (
              // P4-L1 review I-3: a camera outage caused by its NVR is "Recorder not reachable", not offline.
              <StatusBadge status={outageLabel(o) === 'Recorder not reachable' ? 'unreachable' : 'down'} />
            )}
          </span>
        </li>
      ))}
    </ul>
  )
}

// P2-2 (brief items 4 and 6): a CCTV section (camera availability only) for any CCTV capability, an IT section (devices, NVRs) for the
// IT view, "Check now" for it.monitoring.operate, and a clear state when nothing is assigned. The numbers come through the person's own
// client (row security), so each section can only ever count what the person may see; only the monitoring heartbeat, which is not
// about any location, uses the service role.
export default async function HomePage() {
  const profile = await requireProfile()
  const show = homeSections({ role: profile.role, capabilities: profile.capabilities })
  const header = (
    <PageHeader icon={HeaderIcon}
      title={`Welcome, ${profile.full_name || profile.email}`}
      description="What is working and what is not, right now."
      actions={show.checkNow ? <CheckNowButton /> : undefined}
    />
  )

  if (show.state !== 'ok') {
    return (
      <div className="space-y-6">
        {header}
        <div className="rounded-xl border bg-card">
          <EmptyState
            icon={Inbox}
            title={show.state === 'unreadable' ? 'Your access could not be read' : 'Nothing is assigned yet'}
            description={
              show.state === 'unreadable'
                ? MSG_ACCESS_UNREADABLE
                : show.adminPages
                  ? `${MSG_NOTHING_ASSIGNED} You can still use the administration pages in the menu.`
                  : MSG_NOTHING_ASSIGNED
            }
          />
        </div>
      </div>
    )
  }

  const admin = createAdminClient()
  const supabase = await createClient()
  const [d, monitoring, worker, rollups] = await Promise.all([
    getDashboard(supabase),
    getMonitoringState(admin),
    // Only the time of the last full check is shown; if it cannot be read, the line is simply left out.
    getWorkerStatus(admin).catch(() => null),
    // P4-L1: roll-ups per region and cluster (status_rollups as the person: camera words for everybody, NVR figures for the IT view).
    loadHomeRollups(supabase, profile.capabilities),
  ])
  const liveLinks = holds(profile.capabilities, 'cctv.live')
  // The most recent of the last devices round, the last cameras round and the last full check.
  const checkedAt = worker ? lastCheckedAt(worker) : null
  const cameraProblems = d.recentOutages.filter((o) => o.kind === 'camera')
  const itProblems = d.recentOutages.filter((o) => o.kind !== 'camera')
  // UI-1: the CK Desk number card (components/ui/StatCard.tsx): a good or bad figure above 0 shows its colour, with the word.
  const tile = (key: string, label: string, value: string | number, href: string, tone?: 'good' | 'bad') => (
    <StatCard key={key} label={label} value={value} href={href} tone={tone ?? 'neutral'} hot={(tone === 'good' || tone === 'bad') && Number(value) > 0} />
  )
  return (
    <div className="space-y-6">
      {header}
      {/* Only while monitoring runs: with the checker stopped nothing new will appear. Same pacing as the Monitoring page. */}
      {monitoring.running && <AutoRefresh busy={!!worker?.running} />}
      {worker && (
        <p className="text-sm text-muted-foreground">
          {worker.running ? 'Checking everything now…' : checkedAt ? `Last checked ${formatDateTime(checkedAt)}` : 'Nothing has been checked yet.'}
        </p>
      )}
      <MonitoringBanner monitoring={monitoring} />

      {show.cctv && (
        <section aria-labelledby="home-cctv" className="space-y-4">
          <div className="space-y-2">
            <h2 id="home-cctv" className="font-bold">Cameras</h2>
            {rollups.cameras.total === 0 ? (
              <p className="text-sm text-muted-foreground">No cameras are assigned to you yet. Ask an administrator for access.</p>
            ) : (
              // P4-L1 (directive MC-4, LG-19): from the roll-ups — a camera whose NVR cannot be reached is "Recorder not reachable", not
              // counted as offline; switched-off NVRs' cameras are "Switched off".
              <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                {tile('cam-live', 'Live', rollups.cameras.live, liveLinks ? '/live' : '/locations', 'good')}
                {/* Final fix Y (final review C M-12): each tile opens the locations it counts. */}
                {tile('cam-down', 'Offline', rollups.cameras.offline, '/locations?state=offline', 'bad')}
                {rollups.cameras.recorderUnreachable > 0 && tile('cam-unreachable', 'Recorder not reachable', rollups.cameras.recorderUnreachable, '/locations?state=unreachable')}
                {rollups.cameras.stale > 0 && tile('cam-stale', 'Not checked lately', rollups.cameras.stale, '/locations?state=stale')}
                {tile('cam-unknown', 'Not checked yet', rollups.cameras.notChecked, '/locations?state=not_checked')}
                {rollups.cameras.off > 0 && tile('cam-off', 'Switched off', rollups.cameras.off, '/locations')}
                {tile('locations', 'Locations', d.stores.total, '/locations')}
              </div>
            )}
          </div>
          <div className="space-y-2">
            <h3 className="text-sm font-bold">Recent camera problems</h3>
            <OutageList items={cameraProblems} empty="No camera problems have been recorded yet." />
          </div>
        </section>
      )}

      {(rollups.regions.length > 0 || rollups.clusters.length > 0) && (
        <section aria-labelledby="home-rollups" className="space-y-4">
          <div className="space-y-1">
            <h2 id="home-rollups" className="font-bold">By region and cluster</h2>
            <p className="text-sm text-muted-foreground">
              &ldquo;Recorder not reachable&rdquo; means the recorder the cameras are on cannot be reached, so whether the cameras themselves work is not known.
            </p>
          </div>
          <RollupCards title="Regions" level="region" rows={rollups.regions} liveIds={rollups.liveIds} />
          <RollupCards title="Clusters" level="cluster" rows={rollups.clusters} liveIds={rollups.liveIds} />
        </section>
      )}

      {show.it && (
        <section aria-labelledby="home-it" className="space-y-4">
          <h2 id="home-it" className="font-bold">IT devices and recorders</h2>
          {d.stores.nvrStale > 0 && (
            <p className="text-sm text-muted-foreground">
              {d.stores.nvrStale} {d.stores.nvrStale === 1 ? 'NVR has' : 'NVRs have'} not been checked lately. Their cameras and status may be out of date.
            </p>
          )}
          {d.stores.nvrDown.length > 0 && (
            <div className="space-y-2">
              <h3 className="text-sm font-bold">NVRs that are down ({d.stores.nvrDown.length})</h3>
              <ul className="divide-y rounded-xl border bg-card text-sm">
                {d.stores.nvrDown.map((s) => (
                  <li key={s.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-2">
                    <Link href={`/locations/${s.locationId}`} className="underline">{locationTitle(s.code, s.name)} · {s.recorder}</Link>
                    <span className="text-muted-foreground">Offline since {formatDateTime(s.since)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {Object.keys(d.devices).length === 0 ? (
            <p className="text-sm text-muted-foreground">No devices are assigned to you yet. Ask an administrator for access.</p>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {DEVICE_TYPES.filter((t) => d.devices[t]).map((t) => {
                const c = d.devices[t]
                return (
                  <Link key={t} href={`/devices?type=${t}`} className="rounded-xl border bg-card p-4 hover:bg-muted">
                    <div className="text-sm font-medium">{DEVICE_TYPE_LABELS[t as DeviceType]}s</div>
                    <div className="mt-1 text-sm text-muted-foreground">
                      <span className="text-emerald-600 dark:text-emerald-400">{c.up} live</span> ·{' '}
                      <span className={c.down ? 'text-red-600 dark:text-red-400' : ''}>{c.down} offline</span>
                      {c.stale > 0 && <> · {c.stale} not checked lately</>}
                      {c.unknown > 0 && <> · {c.unknown} not checked yet</>}
                    </div>
                  </Link>
                )
              })}
            </div>
          )}
          <div className="space-y-2">
            <h3 className="text-sm font-bold">Recent device and recorder problems</h3>
            <OutageList
              items={itProblems}
              empty={
                d.recentOutagesLimited
                  ? 'Showing the most recent problems: there is nothing else to list. Most recent problems are cameras whose recorder is not reachable (see the NVRs above).'
                  : 'No device or recorder problems have been recorded yet.'
              }
            />
          </div>
        </section>
      )}
    </div>
  )
}
