import Link from 'next/link'
import { notFound } from 'next/navigation'
import { z } from 'zod'
import { PolicyEditor } from '@/components/admin/branding/PolicyEditor'
import { WithdrawPolicy } from '@/components/admin/branding/SmallForms'
import { StateBadge } from '@/components/admin/branding/StateBadge'
import { PageHeader } from '@/components/ui/PageHeader'
import { IT_VIEW } from '@/lib/auth/capabilities'
import { mayAdminister, requireCapability } from '@/lib/auth/profile'
import { BRANDING_STATES, deliveryStats, SAVER_LABELS, STATE_LABELS, STYLE_LABELS } from '@/lib/branding/protocol'
import { countStates, deliveriesOf, deliveryTarget, listAssets, policyDetail, statusEndpoints, statusSessions } from '@/lib/branding/queries'
import { scopeCatalogue, scopeName } from '@/lib/branding/scopes'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { formatDateTime } from '@/lib/time'

export const metadata = { title: 'Branding policy' }

const LINK = 'font-medium text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring'
const secs = (v: number | null) => (v === null ? '—' : v < 120 ? `${Math.round(v)} s` : `${(v / 60).toFixed(1)} min`)
const clock = () => Date.now()

// W-1 brief item 4: one policy: its current version, the status board (counts per state, per computer, per account and session,
// conflicts, failures with reasons, the measured delivery), its version history, and for administrators the next version and withdraw.
// Every state is read as the person through the database (only the computers of their IT view); a policy they may not see is "not found".
export default async function BrandingPolicyPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const profile = await requireCapability(IT_VIEW)
  if (!z.uuid().safeParse(id).success) notFound()
  const rls = await createClient()
  const found = await policyDetail(rls, id)
  if (!found) notFound()
  const { policy, versions } = found
  const manage = mayAdminister(profile, 'admin.inventory') && policy.status === 'active'
  const current = versions.find((v) => v.id === policy.current_version_id) ?? null
  const [computers, sessions, deliveries, target, cat, assets] = await Promise.all([
    policy.status === 'active' ? statusEndpoints(rls, { policy: id }) : Promise.resolve([]),
    policy.status === 'active' ? statusSessions(rls, { policy: id }) : Promise.resolve([]),
    current ? deliveriesOf(rls, [current.id]) : Promise.resolve([]),
    deliveryTarget(rls),
    scopeCatalogue(createAdminClient(), profile.org_id),
    manage ? listAssets(rls) : Promise.resolve([]),
  ])
  const counts = countStates(computers ?? [])
  const sessionCounts = countStates(sessions ?? [])
  const stats = deliveryStats(deliveries)
  const problems = [...(computers ?? []).filter((c) => c.state === 'failed' || c.state === 'policy_conflict')]
  const now = clock()
  const assetName = new Map(assets.map((a) => [a.id, `${a.name} v${a.version}`]))
  const scopeLabel = scopeName(cat, policy.scope_kind, policy.scope_id)

  return (
    <div className="space-y-5">
      <PageHeader
        title={policy.name}
        description={`${scopeLabel}. ${policy.status === 'active' ? 'Active' : `Withdrawn ${formatDateTime(policy.withdrawn_at)}${policy.withdraw_reason ? `: ${policy.withdraw_reason}` : ''}`}`}
        breadcrumbs={[{ label: 'Wallpaper and screensaver', href: '/admin/branding' }, { label: policy.name }]}
        actions={manage ? <WithdrawPolicy policyId={policy.id} name={policy.name} /> : undefined}
      />

      {current && (
        <section aria-labelledby="current-heading" className="grid gap-4 rounded-xl border bg-card p-4 md:grid-cols-[minmax(0,16rem)_1fr]">
          <h2 id="current-heading" className="sr-only">Current version</h2>
          {current.wallpaper_asset_id ? (
            // eslint-disable-next-line @next/next/no-img-element -- signed-in preview (never a public address)
            <img src={`/api/branding/assets/${current.wallpaper_asset_id}`} alt="The wallpaper of the current version" className="w-full rounded border bg-muted object-contain" />
          ) : <div className="flex aspect-video items-center justify-center rounded border bg-muted text-xs text-muted-foreground">No wallpaper</div>}
          <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
            {([
              ['Version', `v${current.version}, published ${formatDateTime(current.published_at)}`],
              ['Mode', current.mode === 'enforced' ? 'Enforced (re-applied when changed, at most 5 tries)' : 'Default (applied once per user, changes reported)'],
              ['Wallpaper', current.wallpaper_style ? `${STYLE_LABELS[current.wallpaper_style]}` : 'Not set (left as it is)'],
              ['Screensaver', current.screensaver_saver ? `${SAVER_LABELS[current.screensaver_saver]}, after ${Math.round((current.screensaver_timeout_sec ?? 0) / 60)} min${current.screensaver_secure ? ', sign-in on resume' : ''}` : 'Not set (left as it is)'],
              ['Picture SHA-256', current.wallpaper_sha256 ?? '—'],
              ['Note', current.note ?? '—'],
            ] as const).map(([k, v]) => (
              <div key={k} className="flex flex-col py-1 sm:flex-row sm:gap-2"><dt className="shrink-0 text-muted-foreground sm:w-32">{k}</dt><dd className={`min-w-0 break-words ${k === 'Picture SHA-256' ? 'font-mono text-xs' : ''}`}>{v}</dd></div>
            ))}
          </dl>
        </section>
      )}

      {policy.status === 'active' && (
        <section aria-labelledby="board-heading" className="space-y-3">
          <h2 id="board-heading" className="font-medium">Status board</h2>
          {computers === null || sessions === null ? (
            <p role="alert" className="text-sm text-destructive">The states could not be read just now. Reload the page in a moment.</p>
          ) : (
            <>
              <dl className="grid grid-cols-2 gap-3 md:grid-cols-4" aria-label="Computers per state">
                {BRANDING_STATES.map((k) => (
                  <div key={k} className="rounded-xl border bg-card px-3 py-2">
                    <dt className="text-xs font-medium text-muted-foreground">{STATE_LABELS[k]}</dt>
                    <dd className="text-xl font-semibold tabular-nums">{counts[k]} <span className="text-xs font-normal text-muted-foreground">({sessionCounts[k]} account{sessionCounts[k] === 1 ? '' : 's'})</span></dd>
                  </div>
                ))}
              </dl>
              <div className="rounded-xl border bg-card p-3 text-sm">
                <span className="font-medium">Delivery of v{current?.version}:</span> received p50 {secs(stats.received.p50)} / p95 {secs(stats.received.p95)} (bounded by each computer&apos;s regular check-in, every {(computers ?? [])[0]?.next_checkin_sec ?? 300} s; then every {target} s until settled),
                staged p50 {secs(stats.staged.p50)} / p95 {secs(stats.staged.p95)}, verified p50 {secs(stats.verified.p50)} / p95 {secs(stats.verified.p95)}; {stats.count} computer(s) online at publishing.
              </div>
              {problems.length > 0 && (
                <div role="region" aria-label="Conflicts and failures" className="space-y-1 rounded-xl border border-red-600/40 bg-red-50 p-3 text-sm dark:bg-red-950">
                  <p className="font-medium">Need a look ({problems.length})</p>
                  <ul className="list-disc pl-5">
                    {problems.map((c) => <li key={c.endpoint_id}><Link className={LINK} href={`/admin/endpoints/${c.endpoint_id}`}>{c.endpoint_name}</Link>: {STATE_LABELS[c.state]}{c.reason ? `: ${c.reason}` : ''}</li>)}
                  </ul>
                </div>
              )}
              <div className="overflow-x-auto rounded-xl border bg-card">
                <table className="w-full text-sm">
                  <caption className="px-3 pt-2 text-left text-xs font-semibold uppercase text-muted-foreground">Per computer</caption>
                  <thead className="text-left text-xs uppercase text-muted-foreground">
                    <tr><th scope="col" className="px-3 py-2">Computer</th><th scope="col" className="px-3 py-2">Location</th><th scope="col" className="px-3 py-2">State</th><th scope="col" className="px-3 py-2">Since</th><th scope="col" className="px-3 py-2">Last check-in</th></tr>
                  </thead>
                  <tbody>
                    {computers.map((c) => {
                      const late = !c.last_checkin_at || now - Date.parse(c.last_checkin_at) > Math.max(900, 3 * c.next_checkin_sec) * 1000
                      return (
                        <tr key={c.endpoint_id} className="border-t align-top">
                          <td className="px-3 py-2"><Link className={LINK} href={`/admin/endpoints/${c.endpoint_id}`}>{c.endpoint_name}</Link></td>
                          <td className="px-3 py-2">{c.location_code ?? '—'}</td>
                          <td className="px-3 py-2"><StateBadge state={c.state} />{c.reason && <div className="text-xs text-muted-foreground">{c.reason}</div>}</td>
                          <td className="whitespace-nowrap px-3 py-2">{c.state_at ? formatDateTime(c.state_at) : '—'}</td>
                          <td className="whitespace-nowrap px-3 py-2">{c.last_checkin_at ? formatDateTime(c.last_checkin_at) : 'Never'}{late && <div className="text-xs text-amber-800 dark:text-amber-300">Offline or late</div>}</td>
                        </tr>
                      )
                    })}
                    {computers.length === 0 && <tr><td colSpan={5} className="px-3 py-6 text-center text-muted-foreground">No enrolled computer of your view gets this policy (a more specific one may win, or none is enrolled in its scope yet).</td></tr>}
                  </tbody>
                </table>
              </div>
              <div className="overflow-x-auto rounded-xl border bg-card">
                <table className="w-full text-sm">
                  <caption className="px-3 pt-2 text-left text-xs font-semibold uppercase text-muted-foreground">Per account and session (accounts by SID: Drishti never uses account names or passwords)</caption>
                  <thead className="text-left text-xs uppercase text-muted-foreground">
                    <tr><th scope="col" className="px-3 py-2">Computer</th><th scope="col" className="px-3 py-2">Account (SID)</th><th scope="col" className="px-3 py-2">Session</th><th scope="col" className="px-3 py-2">State</th><th scope="col" className="px-3 py-2">Seen</th></tr>
                  </thead>
                  <tbody>
                    {sessions.map((s) => (
                      <tr key={`${s.endpoint_id}-${s.user_sid}`} className="border-t align-top">
                        <td className="px-3 py-2">{s.endpoint_name}</td>
                        <td className="break-all px-3 py-2 font-mono text-xs">{s.user_sid}</td>
                        <td className="whitespace-nowrap px-3 py-2">{s.session_id ?? '—'} {s.session_kind === 'rdp' ? '(remote)' : s.session_kind === 'console' ? '(console)' : ''}</td>
                        <td className="px-3 py-2"><StateBadge state={s.state} />{s.drift && <div className="text-xs text-amber-800 dark:text-amber-300">Changed by the user since (default mode: reported, not re-applied)</div>}{s.reason && <div className="text-xs text-muted-foreground">{s.reason}</div>}{s.attempts > 1 && <div className="text-xs text-muted-foreground">{s.attempts} tries</div>}</td>
                        <td className="whitespace-nowrap px-3 py-2">{formatDateTime(s.observed_at)}</td>
                      </tr>
                    ))}
                    {sessions.length === 0 && <tr><td colSpan={5} className="px-3 py-6 text-center text-muted-foreground">No account has reported yet. Accounts appear after they sign in (or when they are signed in while the computer stages the version).</td></tr>}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </section>
      )}

      {manage && (
        <section aria-labelledby="next-heading" className="space-y-2 rounded-xl border bg-card p-4">
          <h2 id="next-heading" className="font-medium">Publish a new version</h2>
          <PolicyEditor
            policy={{ id: policy.id, name: policy.name, scopeKind: policy.scope_kind, scopeId: policy.scope_id, scopeLabel }}
            initial={current ? {
              mode: current.mode, wallpaperAssetId: current.wallpaper_asset_id && assetName.has(current.wallpaper_asset_id) ? current.wallpaper_asset_id : null,
              style: current.wallpaper_style, saver: current.screensaver_saver, timeoutMin: current.screensaver_timeout_sec ? Math.round(current.screensaver_timeout_sec / 60) : null,
              secure: current.screensaver_secure, slideshow: (current.slideshow ?? []).map((s) => s.asset_id),
            } : null}
            scopes={[]}
            assets={assets.filter((a) => !a.archived_at).map((a) => ({ id: a.id, name: a.name, version: a.version, width: a.width, height: a.height }))}
          />
        </section>
      )}

      <section aria-labelledby="history-heading" className="rounded-xl border bg-card p-4">
        <h2 id="history-heading" className="mb-2 font-medium">Versions</h2>
        <ol className="space-y-1 text-sm">
          {versions.map((v) => (
            <li key={v.id} className="flex flex-wrap gap-x-3 border-t py-1 first:border-t-0">
              <span className="font-medium">v{v.version}</span>
              <span>{formatDateTime(v.published_at)}</span>
              <span>{v.mode === 'enforced' ? 'Enforced' : 'Default'}</span>
              <span>{v.wallpaper_style ? `Wallpaper (${STYLE_LABELS[v.wallpaper_style]})` : 'No wallpaper'}</span>
              <span>{v.screensaver_saver ? SAVER_LABELS[v.screensaver_saver] : 'No screensaver'}</span>
              {v.id === policy.current_version_id && <span className="text-emerald-700 dark:text-emerald-300">current</span>}
              {v.note && <span className="text-muted-foreground">{v.note}</span>}
            </li>
          ))}
        </ol>
      </section>
    </div>
  )
}
