import { Siren as HeaderIcon } from 'lucide-react'
import Link from 'next/link'
import { CircleCheck } from 'lucide-react'
import { CentralStateBadge } from '@/components/central/StateBadge'
import { EmptyState } from '@/components/ui/EmptyState'
import { PageHeader } from '@/components/ui/PageHeader'
import { IT_VIEW } from '@/lib/auth/capabilities'
import { requireCapability } from '@/lib/auth/profile'
import { listIncidents, type Incident } from '@/lib/central/queries'
import { createClient } from '@/lib/supabase/server'
import { formatDateTime } from '@/lib/time'

export const metadata = { title: 'Incidents' }

// M-1: incidents-lite. One row per ROOT CAUSE (the devices it made UNKNOWN are counted, not listed as incidents of their own), with its
// alert state: alerting, or held inside a maintenance window (re-evaluated when the window ends). Acknowledgement, escalation,
// notifications and reports are package A-1, built on the same store (mon_incidents).

const CAUSE: Record<Incident['cause'], string> = { host: 'Not reachable', agent: 'Agent not checking in', check: 'Check failing', common: 'Devices behind it failing together' }
const CLOSED: Record<NonNullable<Incident['close_reason']>, string> = { recovered: 'Recovered', merged: 'Merged into its parent\'s incident', removed: 'Device no longer monitored' }

export default async function IncidentsPage() {
  await requireCapability(IT_VIEW)
  const supabase = await createClient()
  let data: { open: Incident[]; closed: Incident[] } | null = null
  let error: string | null = null
  try {
    data = await listIncidents(supabase, { closedDays: 7 })
  } catch (e) {
    error = e instanceof Error ? e.message : 'Could not read the incidents.'
  }
  // Review finding 8: an empty list means "nothing is NOT OK" only while central monitoring is evaluating.
  const { data: evalRow } = await supabase.from('mon_eval').select('last_evaluated_at').maybeSingle()
  const evaluatedAt = evalRow?.last_evaluated_at ?? null
  const evaluationStale = !evaluatedAt || new Date().getTime() - Date.parse(evaluatedAt) > 3 * 60_000
  return (
    <div className="space-y-4">
      <PageHeader icon={HeaderIcon} title="Incidents" breadcrumbs={[{ label: 'Device Dashboard', href: '/devices' }, { label: 'Incidents' }]}
        description="Open root causes of the devices you can see: one per cause, however many devices it affects. A failure inside a maintenance window is held and alerts only if it still fails when the window ends." />
      <p className="text-xs text-muted-foreground">{evaluatedAt ? <>Last evaluated {formatDateTime(evaluatedAt)}.</> : 'Central monitoring has not evaluated yet (no check is enabled).'}</p>
      {evaluatedAt && evaluationStale && (
        <p role="status" className="rounded-lg border border-amber-500 bg-amber-50 p-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-100">
          Central monitoring has not evaluated for more than 3 minutes: this list is not current (is the worker running?).
        </p>
      )}
      {error && <p role="alert" className="rounded-lg border border-destructive bg-destructive-soft/40 p-3 text-sm text-destructive-strong">{error} Reload the page to try again.</p>}
      {data && (
        <>
          <section aria-labelledby="open-heading" className="space-y-2">
            <h2 id="open-heading" className="text-base font-bold">Open ({data.open.length})</h2>
            {data.open.length === 0 ? (
              <div className="rounded-xl border bg-card"><EmptyState icon={CircleCheck} title="No open incident" description={evaluationStale ? 'No incident is recorded, but the evaluation is not current: this says nothing about the devices now.' : 'Nothing you can see is NOT OK right now.'} /></div>
            ) : (
              <IncidentTable rows={data.open} open />
            )}
          </section>
          <section aria-labelledby="closed-heading" className="space-y-2">
            <h2 id="closed-heading" className="text-base font-bold">Closed in the last 7 days ({data.closed.length})</h2>
            {data.closed.length === 0 ? <p className="text-sm text-muted-foreground">None.</p> : <IncidentTable rows={data.closed} open={false} />}
          </section>
        </>
      )}
    </div>
  )
}

function IncidentTable({ rows, open }: { rows: Incident[]; open: boolean }) {
  return (
    <div className="overflow-x-auto rounded-xl border bg-card">
      <table className="w-full text-sm">
        <thead className="bg-muted text-left text-xs uppercase text-muted-foreground">
          <tr>
            <th className="px-3 py-2">Root cause</th><th className="px-3 py-2">Location</th><th className="px-3 py-2">Alert</th>
            <th className="px-3 py-2 text-right">Devices affected</th><th className="px-3 py-2">Opened</th><th className="px-3 py-2">{open ? 'Last change' : 'Closed'}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((i) => (
            <tr key={i.id} className="border-t align-top">
              <td className="px-3 py-2">
                <div className="font-medium">{i.root_name ?? 'Device'}</div>
                <div className="text-xs text-muted-foreground">{CAUSE[i.cause]}: {i.title}</div>
              </td>
              <td className="whitespace-nowrap px-3 py-2">{i.location_id ? <Link className="underline" href={`/devices?location=${i.location_id}`}>{i.location_code ?? 'Location'}</Link> : '—'}</td>
              <td className="px-3 py-2">
                {i.alert === 'held' ? <CentralStateBadge state="maintenance" /> : i.alert === 'alerting' ? <CentralStateBadge state="not_ok" /> : <span className="text-xs text-muted-foreground">Never alerted</span>}
                {i.alert === 'alerting' && i.released_at && <div className="text-xs text-muted-foreground">after a maintenance window</div>}
              </td>
              <td className="px-3 py-2 text-right tabular-nums">{i.affected_count}{i.camera_count > 0 ? <div className="text-xs text-muted-foreground">{i.camera_count} cameras</div> : null}</td>
              <td className="whitespace-nowrap px-3 py-2">{formatDateTime(i.opened_at)}</td>
              <td className="whitespace-nowrap px-3 py-2">{open ? formatDateTime(i.updated_at) : <>{formatDateTime(i.closed_at)}<div className="text-xs text-muted-foreground">{i.close_reason ? CLOSED[i.close_reason] : ''}</div></>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
