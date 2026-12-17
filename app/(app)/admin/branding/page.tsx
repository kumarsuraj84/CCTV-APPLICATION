import { Image as HeaderIcon } from 'lucide-react'
import Link from 'next/link'
import { ImageIcon } from 'lucide-react'
import { DeleteButton } from '@/components/admin/DeleteButton'
import { AssetUploadForm } from '@/components/admin/branding/AssetUploadForm'
import { TargetForm } from '@/components/admin/branding/SmallForms'
import { StateBadge } from '@/components/admin/branding/StateBadge'
import { EmptyState } from '@/components/ui/EmptyState'
import { PageHeader } from '@/components/ui/PageHeader'
import { archiveBrandingAssetAction } from '@/lib/actions/admin/branding'
import { IT_VIEW } from '@/lib/auth/capabilities'
import { mayAdminister, requireCapability } from '@/lib/auth/profile'
import { BRANDING_STATES, deliveryStats, percentile, SCOPE_LABELS, STATE_LABELS } from '@/lib/branding/protocol'
import { countStates, deliveriesOf, deliveryTarget, listAssets, listPolicies, statusEndpoints, versionsOf } from '@/lib/branding/queries'
import { scopeCatalogue, scopeName } from '@/lib/branding/scopes'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { formatDateTime } from '@/lib/time'

export const metadata = { title: 'Wallpaper and screensaver' }

const LINK = 'font-medium text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring'
const secs = (v: number | null) => (v === null ? '—' : v < 120 ? `${Math.round(v)} s` : `${(v / 60).toFixed(1)} min`)

// W-1 brief item 4: wallpaper and screensaver for every Windows user. Viewing needs it.inventory.view or it.monitoring.view (the
// per-computer states are read as the person through the database: only the computers of their IT view; camera rights give nothing).
// Uploading, publishing, withdrawing and the delivery target are for an administrative role with admin.inventory, under a fresh sign-in.
export default async function BrandingPage() {
  const profile = await requireCapability(IT_VIEW)
  const manage = mayAdminister(profile, 'admin.inventory')
  const rls = await createClient()
  const [policies, assets, status, target, cat] = await Promise.all([
    listPolicies(rls), listAssets(rls), statusEndpoints(rls), deliveryTarget(rls), scopeCatalogue(createAdminClient(), profile.org_id),
  ])
  const active = policies.filter((p) => p.status === 'active')
  const versions = await versionsOf(rls, active.map((p) => p.current_version_id).filter((x): x is string => !!x))
  const deliveries = await deliveriesOf(rls, versions.map((v) => v.id))
  const stats = deliveryStats(deliveries)
  const counts = countStates(status ?? [])
  // Fix round 1 (review I-3): the computers' regular check-in interval, which bounds the FIRST receipt of a new version.
  const interval = percentile((status ?? []).map((s) => s.next_checkin_sec), 50) ?? 300
  const versionOf = new Map(versions.map((v) => [v.id, v]))
  const perPolicy = new Map<string, { total: number; verified: number; problems: number }>()
  for (const s of status ?? []) {
    const c = perPolicy.get(s.policy_id) ?? { total: 0, verified: 0, problems: 0 }
    c.total++
    if (s.state === 'configuration_verified') c.verified++
    if (s.state === 'failed' || s.state === 'policy_conflict') c.problems++
    perPolicy.set(s.policy_id, c)
  }
  const families = new Map<string, { id: string; name: string; version: number }>()
  for (const a of assets) if (!a.archived_at && (families.get(a.family_id)?.version ?? 0) < a.version) families.set(a.family_id, { id: a.family_id, name: a.name, version: a.version })

  return (
    <div className="space-y-6">
      <PageHeader icon={HeaderIcon}
        title="Wallpaper and screensaver"
        description="Approved branding for every Windows user of the enrolled computers, now and in the future, without anybody's password. A policy is desired state: each computer applies the latest version when it can."
        actions={manage ? <Link href="/admin/branding/policies/new" className={LINK}>New policy</Link> : undefined}
      />

      <section aria-labelledby="states-heading" className="space-y-2">
        <h2 id="states-heading" className="font-bold">Computers by state</h2>
        {status === null ? (
          <p role="alert" className="text-sm text-destructive">The states could not be read just now. Reload the page in a moment.</p>
        ) : (
          <dl className="grid grid-cols-2 gap-3 md:grid-cols-4">
            {BRANDING_STATES.map((k) => (
              <div key={k} className="rounded-xl border bg-card px-3 py-2">
                <dt className="text-xs font-medium text-muted-foreground">{STATE_LABELS[k]}</dt>
                <dd className="text-2xl font-semibold tabular-nums">{counts[k]}</dd>
              </div>
            ))}
          </dl>
        )}
      </section>

      <section aria-labelledby="delivery-heading" className="space-y-2 rounded-xl border bg-card p-4">
        <h2 id="delivery-heading" className="font-bold">Delivery, measured</h2>
        <p className="text-sm text-muted-foreground">
          Measured from the moment a version became a computer&apos;s policy, for computers that were online then. A computer learns of a new version at its
          next regular check-in, every {interval} s here, so the first receipt can take up to about {interval} s; only after that does it check in every {target} s
          (the target) until the version is settled there. A computer that was switched off gets the latest version when it returns.
          {stats.received.p95 !== null && <> Measured p95 of the first receipt: {secs(stats.received.p95)}.</>}
        </p>
        <dl className="grid grid-cols-1 gap-2 text-sm sm:grid-cols-3">
          {([['Received (first check-in)', stats.received], ['Staged on the computer', stats.staged], ['Verified in a session', stats.verified]] as const).map(([label, v]) => (
            <div key={label} className="rounded-lg border px-3 py-2">
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="tabular-nums">p50 {secs(v.p50)} · p95 {secs(v.p95)}</dd>
            </div>
          ))}
        </dl>
        <p className="text-xs text-muted-foreground">{stats.count} computer(s) online at publishing counted; {stats.verifiedCount} verified so far (current versions of active policies).</p>
        {manage && <TargetForm current={target} />}
      </section>

      <section aria-labelledby="policies-heading" className="space-y-2">
        <h2 id="policies-heading" className="font-bold">Policies</h2>
        <p className="text-sm text-muted-foreground">The most specific policy wins on each computer: one computer, then its location, cluster, region, then the whole organisation.</p>
        <div className="overflow-x-auto rounded-xl border bg-card">
          <table className="w-full text-sm">
            <caption className="sr-only">Branding policies</caption>
            <thead className="bg-muted text-left text-xs uppercase text-muted-foreground">
              <tr><th scope="col" className="px-3 py-2">Policy</th><th scope="col" className="px-3 py-2">Applies to</th><th scope="col" className="px-3 py-2">Mode</th><th scope="col" className="px-3 py-2">Version</th><th scope="col" className="px-3 py-2">Computers</th><th scope="col" className="px-3 py-2">Status</th></tr>
            </thead>
            <tbody>
              {policies.map((p) => {
                const v = p.current_version_id ? versionOf.get(p.current_version_id) : undefined
                const c = perPolicy.get(p.id)
                return (
                  <tr key={p.id} className="border-t align-top">
                    <td className="px-3 py-2"><Link className={LINK} href={`/admin/branding/policies/${p.id}`}>{p.name}</Link></td>
                    <td className="px-3 py-2">{scopeName(cat, p.scope_kind, p.scope_id)}</td>
                    <td className="px-3 py-2">{v ? (v.mode === 'enforced' ? 'Enforced' : 'Default') : '—'}</td>
                    <td className="whitespace-nowrap px-3 py-2">{v ? <>v{v.version}<div className="text-xs text-muted-foreground">{formatDateTime(v.published_at)}</div></> : '—'}</td>
                    <td className="whitespace-nowrap px-3 py-2 tabular-nums">{p.status === 'active' && c ? <>{c.verified} of {c.total} verified{c.problems ? <div className="text-xs text-red-700 dark:text-red-300">{c.problems} need a look</div> : null}</> : '—'}</td>
                    <td className="px-3 py-2">{p.status === 'active' ? 'Active' : `Withdrawn ${formatDateTime(p.withdrawn_at)}`}</td>
                  </tr>
                )
              })}
              {policies.length === 0 && (
                <tr><td colSpan={6} className="px-3 py-6 text-center text-muted-foreground">No policy yet.{manage ? ' Upload a picture below, then make a policy.' : ''}</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section aria-labelledby="library-heading" className="space-y-3 rounded-xl border bg-card p-4">
        <h2 id="library-heading" className="font-bold">Picture library</h2>
        {manage && <AssetUploadForm families={[...families.values()]} />}
        {assets.length === 0 ? (
          <EmptyState icon={ImageIcon} title="No pictures yet" description={manage ? 'Upload an approved PNG, JPEG or BMP picture.' : 'An administrator uploads the approved pictures.'} />
        ) : (
          <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4" aria-label="Pictures">
            {assets.map((a) => (
              <li key={a.id} className={`space-y-1 rounded-lg border p-2 ${a.archived_at ? 'opacity-60' : ''}`}>
                {/* eslint-disable-next-line @next/next/no-img-element -- signed-in preview through /api/branding/assets (never a public address) */}
                <img src={`/api/branding/assets/${a.id}`} alt={`Preview of ${a.name}, version ${a.version}`} loading="lazy" className="aspect-video w-full rounded bg-muted object-contain" />
                <div className="text-sm font-medium">{a.name} <span className="text-xs font-normal text-muted-foreground">v{a.version}</span></div>
                <div className="text-xs text-muted-foreground">{a.format.toUpperCase()} · {a.width} x {a.height} · {(a.size_bytes / 1048576).toFixed(2)} MB · {formatDateTime(a.created_at)}</div>
                <div className="break-all font-mono text-[10px] text-muted-foreground" title="SHA-256 of the stored picture">{a.sha256}</div>
                {a.metadata_removed.length > 0 && <div className="text-xs text-muted-foreground">Metadata removed: {a.metadata_removed.join(', ')}</div>}
                {a.archived_at ? <div className="text-xs">Archived</div> : manage && (
                  <DeleteButton onDelete={archiveBrandingAssetAction.bind(null, a.id)} label="Archive" confirmLabel="Yes, archive" doneMessage="Archived." itemName={a.name} />
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <details className="rounded-xl border bg-card p-4">
        <summary className="cursor-pointer font-medium">Supervised visual pilot (instead of screenshots)</summary>
        <div className="mt-2 space-y-2 text-sm">
          <p>Drishti never takes screenshots of anybody&apos;s desktop. &quot;Verified&quot; means the values were read back in the user&apos;s own session. To see it with your own eyes, on one pilot computer with its user present:</p>
          <ol className="list-decimal space-y-1 pl-5">
            <li>Publish the policy for that one computer ({SCOPE_LABELS.endpoint}) first.</li>
            <li>With the user signed in, wait for &quot;Verified in the session&quot; on the policy page (the account shows by its SID, not its name).</li>
            <li>Look at the screen together: the picture, its display style on every monitor, no flicker, no Explorer restart, the user&apos;s work undisturbed.</li>
            <li>Lock and unlock; sign out and in; sign in as a second, new user: each must show the picture without anybody typing a password for Drishti.</li>
            <li>If a screensaver is set: wait the idle time; it must start then (never at once when the policy arrives) and, if chosen, ask for the sign-in on resume.</li>
            <li>Note the result, the computer and the time in the pilot record. Only then widen the scope to its location.</li>
          </ol>
        </div>
      </details>
      <p className="text-xs text-muted-foreground">States: {BRANDING_STATES.map((s) => <span key={s} className="mr-1 inline-block"><StateBadge state={s} /></span>)}</p>
    </div>
  )
}
