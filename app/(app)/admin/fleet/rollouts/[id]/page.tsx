import Link from 'next/link'
import { notFound } from 'next/navigation'
import { z } from 'zod'
import { ApprovalPanel, ConfirmRollout, ResolveJob, RolloutControls } from '@/components/admin/fleet/FleetForms'
import { rolloutConfirmation } from '@/lib/fleet/admin'
import { PageHeader } from '@/components/ui/PageHeader'
import { isAdminRole } from '@/lib/admin/roles'
import { FLEET_CAPABILITIES } from '@/lib/auth/fresh'
import { requireCapability } from '@/lib/auth/profile'
import { ACTION_LABEL, type FleetAction } from '@/lib/fleet/library'
import { rolloutDetail } from '@/lib/fleet/queries'
import { redactDetails } from '@/lib/jobs/redact'
import type { JsonObject } from '@/lib/jobs/canonical'
import { createClient } from '@/lib/supabase/server'
import { formatDateTime } from '@/lib/time'

export const metadata = { title: 'Rollout' }

const LINK = 'font-medium text-primary underline-offset-2 hover:underline'
const human = (s: string | null | undefined) => (s ?? '').replace(/_/g, ' ')
const SETTLE = new Set(['unknown', 'reconciling', 'verifying', 'blocked'])
const PROBLEM = new Set(['failed', 'verification_failed', 'partially_applied'])

// F-1: one rollout: its state, the plan that was approved (redacted, with its parameters against the previous rollout of the same item),
// the approvals (ledger: who, when, with MFA), per-computer state and verification, the event log, and for administrators pause /
// resume / cancel, settling a job by hand after checking the computer, and recovery (the rollback item as its own approved rollout).
export default async function RolloutPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const profile = await requireCapability(FLEET_CAPABILITIES)
  if (!z.uuid().safeParse(id).success) notFound()
  const rls = await createClient()
  const d = await rolloutDetail(rls, profile.org_id, id)
  if (d === 'error') {
    return (
      <div className="space-y-4">
        <PageHeader title="Rollout" />
        <p role="alert" className="text-sm text-destructive">This rollout could not be read just now. Reload the page in a moment; nothing was changed.</p>
        <Link className={LINK} href="/admin/fleet">Back to fleet changes</Link>
      </div>
    )
  }
  if (!d) notFound()
  const { rollout: r, jobs, events, approvals, summary, names, people } = d
  const manage = isAdminRole(profile.role)
  const author = r.authors.includes(profile.id)
  const confirmation = r.state === 'pending_approval' ? await rolloutConfirmation(rls, r.id) : null
  const name = (t: string) => names[t] ?? t.slice(0, 8)
  const failedTargets = jobs.filter((j) => PROBLEM.has(j.state)).map((j) => j.target_id)
  const planParams = (r.plan.params ?? {}) as JsonObject
  const prev = (d.previousParams ?? null) as JsonObject | null
  const redacted = redactDetails(planParams)
  const prevRedacted = prev ? redactDetails(prev) : null
  const keys = [...new Set([...Object.keys(redacted), ...Object.keys(prevRedacted ?? {})])].sort()

  return (
    <div className="space-y-5">
      <PageHeader
        title={r.title}
        description={`${ACTION_LABEL[r.plan.kind as FleetAction] ?? r.plan.kind}. ${human(r.state)}. Effective risk ${r.effective_risk}; ${r.targets.length} computer(s), ${r.excluded.length} left out.`}
        breadcrumbs={[{ label: 'Fleet changes', href: '/admin/fleet' }, { label: r.title }]}
      />

      <dl className="grid grid-cols-2 gap-3 md:grid-cols-4 lg:grid-cols-6" aria-label="Summary">
        {([['Verified', summary.verified], ['Already right', summary.already_satisfied], ['Accepted, not verified', summary.accepted_but_not_verified], ['Failed', summary.failed],
          ['Unknown', summary.unknown], ['Needs a person', summary.needs_manual], ['In progress', summary.in_progress], ['Waiting', summary.waiting + summary.blocked],
          ['Cancelled', summary.cancelled], ['Expired', summary.expired], ['Superseded', summary.superseded], ['Settled by hand', summary.resolved_manually]] as const).map(([l, v]) => (
          <div key={l} className="rounded-xl border bg-card px-3 py-2"><dt className="text-xs text-muted-foreground">{l}</dt><dd className="text-xl font-semibold tabular-nums">{v}</dd></div>
        ))}
      </dl>
      {r.pause_reason && <p role="status" className="rounded-lg border border-amber-500 bg-amber-50 p-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-100">Paused: {r.pause_reason}</p>}

      {/* Re-review 2 P-2: a rollout waiting for approval (confirmed or not) can be cancelled too (fleet_may_operate, audited). */}
      {manage && !['draft', 'validated', 'targets_resolved', 'approved'].includes(r.state) && <RolloutControls rolloutId={r.id} state={r.state} />}
      {manage && r.state === 'pending_approval' && confirmation && !confirmation.confirmed && (
        <div role="status" className="space-y-2 rounded-lg border border-amber-500 bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-100">
          <p>The requester has not confirmed this version as themselves yet, so nobody can approve it and nothing is signed.</p>
          {confirmation.requested_by === profile.id ? <ConfirmRollout rolloutId={r.id} /> : <p>Ask {people[confirmation.requested_by] ?? 'the requester'} to open this page and confirm it.</p>}
        </div>
      )}
      {manage && r.state === 'pending_approval' && r.approval_subject && confirmation?.confirmed !== false && (
        author
          ? <p className="text-sm text-muted-foreground">You are an author of this version: someone else must approve it ({r.effective_risk === 'high' ? 'two people' : 'one person'}, holding the right on every computer).</p>
          : <ApprovalPanel rolloutId={r.id} subject={r.approval_subject} needsAck={r.impact_requires_acknowledgement} impact={(r.impact?.notes ?? []).join(' ') || 'not estimated'} />
      )}

      <section aria-labelledby="plan-heading" className="space-y-2 rounded-xl border bg-card p-4">
        <h2 id="plan-heading" className="font-medium">What was approved</h2>
        <dl className="grid gap-2 text-sm sm:grid-cols-2">
          <div><dt className="text-xs text-muted-foreground">Library version</dt><dd><Link className={LINK} href={`/admin/fleet/artifacts/${r.plan.artifact.id}`}>v{r.plan.artifact.version}</Link> <span className="break-all font-mono text-[10px]">{r.plan.artifact.sha256}</span></dd></div>
          <div><dt className="text-xs text-muted-foreground">Payload hash</dt><dd className="break-all font-mono text-xs">{r.payload_hash}</dd></div>
          <div><dt className="text-xs text-muted-foreground">Window</dt><dd>{r.plan.schedule.window ? (r.plan.schedule.window.kind === 'daily' ? `${r.plan.schedule.window.start} to ${r.plan.schedule.window.end} (${r.plan.schedule.window.time_zone})` : `${r.plan.schedule.window.start} to ${r.plan.schedule.window.end}`) : 'Any time'}; from {r.plan.schedule.not_before}; ends {r.plan.expires_at}</dd></div>
          <div><dt className="text-xs text-muted-foreground">Spread</dt><dd>{r.plan.canary.mode === 'none' ? 'no canary' : `canary ${r.plan.canary.mode.replace('_', ' ')}`}; batches of {r.plan.batch.batch_size}; {r.plan.batch.global_concurrency} at once ({r.plan.batch.per_location_concurrency} per location); stops after {r.plan.thresholds.stop_after_failures} failures or {r.plan.thresholds.stop_after_failure_pct}%</dd></div>
        </dl>
        <div className="overflow-x-auto">
          <table className="text-sm">
            <caption className="text-left text-xs text-muted-foreground">Parameters, against the previous rollout of the same item (secret-looking values are hidden)</caption>
            <thead className="text-left text-xs text-muted-foreground"><tr><th scope="col" className="pr-4">Parameter</th><th scope="col" className="pr-4">This rollout</th><th scope="col">Previous</th></tr></thead>
            <tbody>
              {keys.map((k) => {
                const now = JSON.stringify(redacted[k] ?? null)
                const before = prevRedacted ? JSON.stringify(prevRedacted[k] ?? null) : '—'
                return <tr key={k} className={now !== before && prevRedacted ? 'font-medium' : ''}><td className="pr-4 font-mono">{k}</td><td className="pr-4">{now}</td><td>{before}</td></tr>
              })}
              {keys.length === 0 && <tr><td colSpan={3} className="text-muted-foreground">No parameters.</td></tr>}
            </tbody>
          </table>
        </div>
      </section>

      <section aria-labelledby="approvals-heading" className="space-y-2">
        <h2 id="approvals-heading" className="font-medium">Approvals</h2>
        <ul className="text-sm">
          {approvals.map((a) => (
            <li key={a.id}>{a.decision === 'approve' ? 'Approved' : 'Rejected'} by {people[a.approver] ?? a.approver.slice(0, 8)} {formatDateTime(a.at)}{a.aal2 ? ' (confirmed with the authenticator app)' : ''}{a.subject === r.approval_subject ? '' : ' (an earlier version: does not count)'}{a.note ? `: ${a.note}` : ''}</li>
          ))}
          {approvals.length === 0 && <li className="text-muted-foreground">None yet.</li>}
        </ul>
        <p className="text-xs text-muted-foreground">Authors (never approvers): {r.authors.map((x) => people[x] ?? x.slice(0, 8)).join(', ')}.</p>
      </section>

      <section aria-labelledby="jobs-heading" className="space-y-2">
        <h2 id="jobs-heading" className="font-medium">Computers</h2>
        <div className="overflow-x-auto rounded-xl border bg-card">
          <table className="w-full text-sm">
            <caption className="sr-only">State per computer</caption>
            <thead className="bg-muted text-left text-xs uppercase text-muted-foreground">
              <tr><th scope="col" className="px-3 py-2">Computer</th><th scope="col" className="px-3 py-2">Phase</th><th scope="col" className="px-3 py-2">State</th><th scope="col" className="px-3 py-2">Verification</th><th scope="col" className="px-3 py-2">Why</th><th scope="col" className="px-3 py-2"><span className="sr-only">Actions</span></th></tr>
            </thead>
            <tbody>
              {jobs.map((j) => (
                <tr key={j.id} className="border-t align-top">
                  <td className="px-3 py-2"><Link className={LINK} href={`/admin/endpoints/${j.target_id}`}>{name(j.target_id)}</Link></td>
                  <td className="px-3 py-2">{j.phase === 'canary' ? 'canary' : `batch ${Number(j.phase) + 1}`}</td>
                  <td className="px-3 py-2">{human(j.state)}{j.needs_manual ? <div className="text-xs text-red-700 dark:text-red-300">needs a person</div> : null}{j.attempt > 1 ? <div className="text-xs text-muted-foreground">try {j.attempt}</div> : null}</td>
                  <td className="px-3 py-2">{j.verification ? `${j.verification.outcome}` : '—'}</td>
                  <td className="px-3 py-2 text-xs">{human(j.terminal_reason ?? j.blocked_reason ?? j.waiting_reason) || '—'}{j.last_result ? <div>last result: {j.last_result.outcome}</div> : null}</td>
                  <td className="px-3 py-2">{manage && SETTLE.has(j.state) && <ResolveJob rolloutId={r.id} jobId={j.id} label={name(j.target_id)} />}</td>
                </tr>
              ))}
              {jobs.length === 0 && <tr><td colSpan={6} className="px-3 py-6 text-center text-muted-foreground">{r.targets.length ? 'Jobs are made when the rollout starts.' : 'No computers.'}</td></tr>}
            </tbody>
          </table>
        </div>
        {r.excluded.length > 0 && (
          <details className="text-sm"><summary className="cursor-pointer">Left out ({r.excluded.length})</summary>
            <ul className="mt-1">{r.excluded.map((e) => <li key={e.target_id}>{name(e.target_id)}: {e.reasons.join('; ')}</li>)}</ul>
          </details>
        )}
        {manage && failedTargets.length > 0 && (
          <p className="text-sm">Recovery: run the library item&apos;s rollback version on the {failedTargets.length} failed computer(s) as its own approved rollout. <Link className={LINK} href={`/admin/fleet/rollouts/new?${failedTargets.map((t) => `endpoint=${t}`).join('&')}`}>Start a recovery rollout</Link></p>
        )}
      </section>

      <section aria-labelledby="events-heading" className="space-y-2">
        <h2 id="events-heading" className="font-medium">Events (newest first)</h2>
        <ol className="max-h-96 overflow-auto rounded-xl border bg-card p-3 text-xs">
          {events.map((e) => (
            <li key={e.seq} className="border-b py-1 last:border-0">
              <span className="tabular-nums text-muted-foreground">#{e.seq} {formatDateTime(new Date(e.at).toISOString())}</span>{' '}
              {e.entity === 'job' && e.target_id ? `${name(e.target_id)}: ` : ''}{e.type === 'transition' ? `${human(e.from) || 'new'} → ${human(e.to)}` : e.type}{' '}
              ({human(e.reason)}){e.actor.startsWith('system:') ? '' : ` by ${people[e.actor] ?? 'a person'}`}
            </li>
          ))}
          {events.length === 0 && <li className="text-muted-foreground">No events.</li>}
        </ol>
      </section>
    </div>
  )
}
