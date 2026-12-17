import { Monitor as HeaderIcon } from 'lucide-react'
import { notFound } from 'next/navigation'
import { z } from 'zod'
import Link from 'next/link'
import { StateBadge } from '@/components/admin/branding/StateBadge'
import { EndpointActions } from '@/components/admin/endpoints/EndpointActions'
import { PageHeader } from '@/components/ui/PageHeader'
import { FORM_FACTOR_LABELS, presenceOf, PRESENCE_LABELS } from '@/lib/agent/status'
import { allSections, type SectionView } from '@/lib/agent/telemetry-view'
import { IT_VIEW } from '@/lib/auth/capabilities'
import { mayAdminister, requireCapability } from '@/lib/auth/profile'
import { statusEndpoints, statusSessions } from '@/lib/branding/queries'
import { endpointDetail } from '@/lib/queries/endpoints'
import { endpointJobs } from '@/lib/fleet/queries'
import { ACTION_LABEL, type FleetAction } from '@/lib/fleet/library'
import { createClient } from '@/lib/supabase/server'
import { formatDateTime } from '@/lib/time'

export const metadata = { title: 'Endpoint' }

const OUTCOME: Record<string, string> = { stored: 'Stored', duplicate: 'Already had it', stale: 'Older than the kept history', none: 'No telemetry' }

function Section({ view }: { view: SectionView }) {
  return (
    <section className="rounded-xl border bg-card p-4" aria-labelledby={`s-${view.section}`}>
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <h2 id={`s-${view.section}`} className="font-bold">{view.title}</h2>
        {view.collectedAt && <span className="text-xs text-muted-foreground">Collected {formatDateTime(view.collectedAt)}</span>}
      </div>
      {view.state !== 'ok' && <p className="text-sm text-muted-foreground">{view.state === 'missing' ? view.reason : <>Unavailable: {view.reason}</>}</p>}
      {view.fields.length > 0 && (
        <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
          {view.fields.map((f, i) => (
            <div key={`${f.label}-${i}`} className="flex flex-col border-b border-dashed py-1 sm:flex-row sm:gap-2">
              <dt className="shrink-0 text-muted-foreground sm:w-48">{f.label}</dt>
              <dd className="min-w-0 break-words">
                {f.value}
                {f.reason && <span className="block text-xs text-amber-800 dark:text-amber-300">Why: {f.reason}</span>}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {view.tables.map((t) => (
        <div key={t.label} className="mt-3 overflow-x-auto">
          <table className="w-full text-xs">
            <caption className="pb-1 text-left font-semibold uppercase text-muted-foreground">{t.label}{t.total > t.rows.length ? ` (first ${t.rows.length} of ${t.total})` : ''}</caption>
            <thead className="text-left text-muted-foreground"><tr>{t.columns.map((c) => <th key={c} scope="col" className="px-2 py-1">{c}</th>)}</tr></thead>
            <tbody>
              {t.rows.map((r, i) => <tr key={i} className="border-t">{r.map((c, j) => <td key={j} className="break-words px-2 py-1">{c}</td>)}</tr>)}
              {t.rows.length === 0 && <tr><td colSpan={Math.max(1, t.columns.length)} className="px-2 py-1 text-muted-foreground">None</td></tr>}
            </tbody>
          </table>
        </div>
      ))}
      {view.notes.length > 0 && (
        <ul className="mt-2 list-disc pl-5 text-xs text-muted-foreground" aria-label={`Notes for ${view.title}`}>
          {view.notes.map((n) => <li key={n}>{n}</li>)}
        </ul>
      )}
    </section>
  )
}

// E-1 brief item 5: one enrolled PC — its identity and state, the latest telemetry per section (every unavailable value with its
// reason), and its recent check-ins. Read through the person's own sign-in (row-level security): an endpoint outside their IT view
// is "not found", exactly like one that does not exist.
export default async function EndpointPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const profile = await requireCapability(IT_VIEW)
  if (!z.uuid().safeParse(id).success) notFound()
  const rls = await createClient()
  const found = await endpointDetail(rls, id)
  if (!found) notFound()
  const { endpoint: e, checkins } = found
  // W-1: this computer's wallpaper / screensaver state and its accounts (read as the person, like everything on this page).
  // F-1: this computer's fleet job history (only when the person's fleet capabilities cover it: row-level security).
  const [brand, accounts, fleetJobs] = await Promise.all([statusEndpoints(rls, { endpoint: id }), statusSessions(rls, { endpoint: id }), endpointJobs(rls, profile.org_id, id)])
  const b = brand?.[0] ?? null
  const asset = e.assets as unknown as { name: string; locations: { code: string; name: string } | null } | null
  const name = asset?.name ?? e.computer_name ?? 'Computer'
  const p = presenceOf(e)
  const facts: [string, string][] = [
    ['Status', PRESENCE_LABELS[p]],
    ['Location', asset?.locations ? `${asset.locations.code} · ${asset.locations.name}` : 'No location'],
    ['Kind', FORM_FACTOR_LABELS[e.form_factor] ?? e.form_factor],
    ['Windows', e.os_caption ? `${e.os_caption}${e.os_build ? ` (build ${e.os_build})` : ''}` : 'Not reported yet'],
    ['Agent version', e.agent_version ?? 'Not reported'],
    ['Enrolled', formatDateTime(e.enrolled_at)],
    ['Last check-in', e.last_checkin_at ? formatDateTime(e.last_checkin_at) : 'Never'],
    ['Last full inventory', e.last_inventory_at ? formatDateTime(e.last_inventory_at) : 'Not yet'],
    ['Credential', `Generation ${e.credential_generation}${e.credential_rotated_at ? `, rotated ${formatDateTime(e.credential_rotated_at)}` : ''}${e.rotation_requested_at && e.state === 'active' ? ' · new one at the next check-in' : ''}`],
  ]
  if (e.state === 'revoked') facts.push(['Revoked', `${formatDateTime(e.revoked_at)}${e.revoke_reason ? `: ${e.revoke_reason}` : ''}`])
  return (
    <div className="space-y-4">
      <PageHeader icon={HeaderIcon}
        title={name}
        description="An enrolled Windows PC and what it last reported."
        breadcrumbs={[{ label: 'Endpoints', href: '/admin/endpoints' }, { label: name }]}
        actions={mayAdminister(profile, 'admin.inventory') ? <EndpointActions endpointId={e.asset_id} name={name} revoked={e.state === 'revoked'} /> : undefined}
      />
      <dl className="grid gap-x-6 gap-y-1 rounded-xl border bg-card p-4 text-sm sm:grid-cols-2">
        {facts.map(([k, v]) => (
          <div key={k} className="flex flex-col py-1 sm:flex-row sm:gap-2"><dt className="shrink-0 text-muted-foreground sm:w-40">{k}</dt><dd className="min-w-0 break-words">{v}</dd></div>
        ))}
      </dl>
      <section className="rounded-xl border bg-card p-4" aria-labelledby="branding">
        <h2 id="branding" className="mb-2 font-bold">Wallpaper and screensaver</h2>
        {brand === null || accounts === null ? (
          <p role="alert" className="text-sm text-destructive">The branding state could not be read just now.</p>
        ) : !b ? (
          <p className="text-sm text-muted-foreground">No branding policy applies to this computer.</p>
        ) : (
          <div className="space-y-2 text-sm">
            <p>
              <Link className="font-medium text-primary underline-offset-2 hover:underline" href={`/admin/branding/policies/${b.policy_id}`}>{b.policy_name}</Link> v{b.version} ({b.mode === 'enforced' ? 'enforced' : 'default'}):{' '}
              <StateBadge state={b.state} />{b.reason && <span className="ml-2 text-muted-foreground">{b.reason}</span>}
            </p>
            <p className="text-xs text-muted-foreground">
              Received {b.received_at ? formatDateTime(b.received_at) : '—'} · staged {b.staged_at ? formatDateTime(b.staged_at) : '—'} · first verified {b.verified_at ? formatDateTime(b.verified_at) : '—'}
            </p>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <caption className="pb-1 text-left text-xs font-semibold uppercase text-muted-foreground">Accounts (by SID) and sessions</caption>
                <thead className="text-left text-xs uppercase text-muted-foreground"><tr><th scope="col" className="px-2 py-1">Account (SID)</th><th scope="col" className="px-2 py-1">Session</th><th scope="col" className="px-2 py-1">State</th><th scope="col" className="px-2 py-1">Seen</th></tr></thead>
                <tbody>
                  {accounts.map((s) => (
                    <tr key={s.user_sid} className="border-t align-top">
                      <td className="break-all px-2 py-1 font-mono text-xs">{s.user_sid}</td>
                      <td className="px-2 py-1">{s.session_id ?? '—'} {s.session_kind === 'rdp' ? '(remote)' : s.session_kind === 'console' ? '(console)' : ''}</td>
                      <td className="px-2 py-1"><StateBadge state={s.state} />{s.drift && <div className="text-xs text-amber-800 dark:text-amber-300">Changed by the user since</div>}{s.reason && <div className="text-xs text-muted-foreground">{s.reason}</div>}</td>
                      <td className="whitespace-nowrap px-2 py-1">{formatDateTime(s.observed_at)}</td>
                    </tr>
                  ))}
                  {accounts.length === 0 && <tr><td colSpan={4} className="px-2 py-2 text-muted-foreground">No account has reported yet.</td></tr>}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>
      <section className="rounded-xl border bg-card p-4" aria-labelledby="fleet-jobs">
        <h2 id="fleet-jobs" className="mb-2 font-bold">Fleet changes on this computer</h2>
        <p className="mb-2 text-xs text-muted-foreground">Fleet ready: {e.fleet_ready_at ? `since ${formatDateTime(e.fleet_ready_at)} (the agent holds the signing keys)` : 'no (agent 0.4.0 or later needed)'}.</p>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-xs uppercase text-muted-foreground">
              <tr><th scope="col" className="px-2 py-1">Rollout</th><th scope="col" className="px-2 py-1">Change</th><th scope="col" className="px-2 py-1">State</th><th scope="col" className="px-2 py-1">Verification</th><th scope="col" className="px-2 py-1">Updated</th></tr>
            </thead>
            <tbody>
              {fleetJobs.map((f) => (
                <tr key={f.job.id} className="border-t">
                  <td className="px-2 py-1"><Link className="font-medium text-primary underline-offset-2 hover:underline" href={`/admin/fleet/rollouts/${f.job.rollout_id}`}>{f.title}</Link></td>
                  <td className="px-2 py-1">{ACTION_LABEL[f.kind as FleetAction] ?? f.kind}</td>
                  <td className="px-2 py-1">{f.job.state.replace(/_/g, ' ')}{f.job.terminal_reason ? <span className="block text-xs text-muted-foreground">{f.job.terminal_reason.replace(/_/g, ' ')}</span> : null}</td>
                  <td className="px-2 py-1">{f.job.verification?.outcome ?? '—'}</td>
                  <td className="whitespace-nowrap px-2 py-1">{formatDateTime(new Date(f.job.updated_at).toISOString())}</td>
                </tr>
              ))}
              {fleetJobs.length === 0 && <tr><td colSpan={5} className="px-2 py-3 text-center text-muted-foreground">No fleet change you can see has run here.</td></tr>}
            </tbody>
          </table>
        </div>
      </section>
      {allSections(e.latest).map((v) => <Section key={v.section} view={v} />)}
      <section className="rounded-xl border bg-card p-4" aria-labelledby="checkins">
        <h2 id="checkins" className="mb-2 font-bold">Recent check-ins</h2>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-xs uppercase text-muted-foreground">
              <tr><th scope="col" className="px-2 py-1">Received</th><th scope="col" className="px-2 py-1">Number</th><th scope="col" className="px-2 py-1">Agent</th><th scope="col" className="px-2 py-1">Credential</th><th scope="col" className="px-2 py-1">Telemetry</th></tr>
            </thead>
            <tbody>
              {(checkins ?? []).map((c) => (
                <tr key={c.id} className="border-t">
                  <td className="whitespace-nowrap px-2 py-1">{formatDateTime(c.received_at)}</td>
                  <td className="px-2 py-1 tabular-nums">{c.seq}</td>
                  <td className="px-2 py-1 font-mono text-xs">{c.agent_version ?? '—'}</td>
                  <td className="px-2 py-1">Generation {c.credential_generation}</td>
                  <td className="px-2 py-1">{c.telemetry_kind ? `${c.telemetry_kind === 'inventory' ? 'Full inventory' : 'Health'}: ` : ''}{OUTCOME[c.telemetry_outcome] ?? c.telemetry_outcome}</td>
                </tr>
              ))}
              {(checkins ?? []).length === 0 && <tr><td colSpan={5} className="px-2 py-3 text-center text-muted-foreground">No check-ins yet.</td></tr>}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  )
}
