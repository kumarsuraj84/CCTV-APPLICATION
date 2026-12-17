import { Monitor as HeaderIcon } from 'lucide-react'
import Link from 'next/link'
import { DeleteButton } from '@/components/admin/DeleteButton'
import { EndpointActions } from '@/components/admin/endpoints/EndpointActions'
import { EnrolmentTokenForm } from '@/components/admin/endpoints/EnrolmentTokenForm'
import { PageHeader } from '@/components/ui/PageHeader'
import { listEnrolmentTokens, tokenState } from '@/lib/agent/admin'
import { FORM_FACTOR_LABELS, presenceOf, PRESENCE_LABELS, type EndpointPresence } from '@/lib/agent/status'
import { revokeEnrolmentTokenAction } from '@/lib/actions/admin/endpoints'
import { IT_VIEW } from '@/lib/auth/capabilities'
import { mayAdminister, requireCapability } from '@/lib/auth/profile'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAll } from '@/lib/supabase/fetch-all'
import { createClient } from '@/lib/supabase/server'
import { listEndpoints } from '@/lib/queries/endpoints'
import { formatDateTime } from '@/lib/time'

export const metadata = { title: 'Endpoints' }

const LINK = 'font-medium text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring'
const TONE: Record<EndpointPresence, string> = {
  online: 'text-emerald-700 dark:text-emerald-300',
  late: 'text-amber-700 dark:text-amber-300',
  never: 'text-muted-foreground',
  revoked: 'text-red-700 dark:text-red-300',
}

/** The server's clock when the page is rendered (outside the component, as the app layout does). */
const clock = () => Date.now()

// E-1 brief item 5: the enrolled Windows PCs. Viewing needs it.inventory.view or it.monitoring.view, like the Device Dashboard; the rows
// are read through the person's own sign-in (row-level security: only the assets of their IT view), so camera-only people see
// nothing. Enrolment tokens, rotation and revocation are for an administrative role with admin.inventory, under a fresh sign-in.
export default async function EndpointsPage() {
  const profile = await requireCapability(IT_VIEW)
  const manage = mayAdminister(profile, 'admin.inventory')
  const rls = await createClient()
  const rows = await listEndpoints(rls)
  const now = clock()
  const counts: Record<EndpointPresence, number> = { online: 0, late: 0, never: 0, revoked: 0 }
  for (const r of rows) counts[presenceOf(r, now)]++

  let locations: { id: string; code: string; name: string }[] = []
  let tokens: Awaited<ReturnType<typeof listEnrolmentTokens>> = []
  if (manage) {
    const admin = createAdminClient()
    const actor = { id: profile.id, orgId: profile.org_id }
    ;[locations, tokens] = await Promise.all([
      fetchAll((from, to) => admin.from('locations').select('id, code, name').eq('org_id', profile.org_id).is('archived_at', null).order('code').order('id').range(from, to)),
      listEnrolmentTokens(admin, actor),
    ])
  }

  return (
    <div className="space-y-6">
      <PageHeader icon={HeaderIcon} title="Endpoints" description="Windows PCs with the Drishti agent. Each one checks in on its own over HTTPS about every five minutes." />
      <dl className="grid grid-cols-2 gap-3 md:grid-cols-4" aria-label="Endpoint summary">
        {(Object.keys(counts) as EndpointPresence[]).map((k) => (
          <div key={k} className="rounded-xl border bg-card px-4 py-3">
            <dt className="text-xs font-medium uppercase text-muted-foreground">{PRESENCE_LABELS[k]}</dt>
            <dd className={`text-2xl font-semibold tabular-nums ${TONE[k]}`}>{counts[k]}</dd>
          </div>
        ))}
      </dl>

      <div className="overflow-x-auto rounded-xl border bg-card">
        <table className="w-full text-sm">
          <caption className="sr-only">Enrolled computers</caption>
          <thead className="bg-muted text-left text-xs uppercase text-muted-foreground">
            <tr>
              <th scope="col" className="px-3 py-2">Computer</th><th scope="col" className="px-3 py-2">Location</th><th scope="col" className="px-3 py-2">Status</th>
              <th scope="col" className="px-3 py-2">Last check-in</th><th scope="col" className="px-3 py-2">Agent</th><th scope="col" className="px-3 py-2">Windows</th>
              {manage && <th scope="col" className="px-3 py-2"><span className="sr-only">Actions</span></th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const p = presenceOf(r, now)
              const name = r.assets?.name ?? r.computer_name ?? 'Computer'
              return (
                <tr key={r.asset_id} className="border-t align-top">
                  <td className="px-3 py-2">
                    <Link href={`/admin/endpoints/${r.asset_id}`} className={LINK}>{name}</Link>
                    <div className="text-xs text-muted-foreground">{FORM_FACTOR_LABELS[r.form_factor] ?? r.form_factor}</div>
                  </td>
                  <td className="px-3 py-2">{r.assets?.locations ? `${r.assets.locations.code} · ${r.assets.locations.name}` : 'No location'}</td>
                  <td className={`whitespace-nowrap px-3 py-2 font-medium ${TONE[p]}`}>{PRESENCE_LABELS[p]}{r.rotation_requested_at && r.state === 'active' ? <div className="text-xs font-normal text-muted-foreground">New credential at the next check-in</div> : null}</td>
                  <td className="whitespace-nowrap px-3 py-2">{r.last_checkin_at ? formatDateTime(r.last_checkin_at) : 'Never'}</td>
                  <td className="px-3 py-2 font-mono text-xs">{r.agent_version ?? 'Not reported'}</td>
                  <td className="px-3 py-2">{r.os_caption ?? 'Not reported yet'}{r.os_build ? <div className="text-xs text-muted-foreground">Build {r.os_build}</div> : null}</td>
                  {manage && <td className="whitespace-nowrap px-3 py-2 text-right"><EndpointActions endpointId={r.asset_id} name={name} revoked={r.state === 'revoked'} /></td>}
                </tr>
              )
            })}
            {rows.length === 0 && (
              <tr><td colSpan={manage ? 7 : 6} className="px-3 py-6 text-center text-muted-foreground">No enrolled computers to show.</td></tr>
            )}
          </tbody>
        </table>
      </div>

      {manage && (
        <section className="space-y-4 rounded-xl border bg-card p-4" aria-labelledby="enrol-heading">
          <h2 id="enrol-heading" className="font-bold">Enrol a computer</h2>
          <p className="text-sm text-muted-foreground">
            Make a token for the computer&apos;s location, copy the install command, and run it once, as an administrator, on that computer.
            A token works for one computer only and for at most seven days.
          </p>
          <EnrolmentTokenForm locations={locations} />
          {tokens === null ? (
            <p role="alert" className="text-sm text-destructive">The tokens could not be read just now. Reload the page in a moment.</p>
          ) : tokens.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <caption className="px-1 pb-1 text-left text-xs font-semibold uppercase text-muted-foreground">Tokens of the last 30 days</caption>
                <thead className="text-left text-xs uppercase text-muted-foreground">
                  <tr><th scope="col" className="px-2 py-1">Made</th><th scope="col" className="px-2 py-1">Location</th><th scope="col" className="px-2 py-1">Note</th><th scope="col" className="px-2 py-1">By</th><th scope="col" className="px-2 py-1">State</th><th scope="col" className="px-2 py-1"><span className="sr-only">Actions</span></th></tr>
                </thead>
                <tbody>
                  {tokens.map((t) => {
                    const st = tokenState(t, now)
                    return (
                      <tr key={t.id} className="border-t">
                        <td className="whitespace-nowrap px-2 py-1">{formatDateTime(t.created_at)}</td>
                        <td className="px-2 py-1">{t.location_code ? `${t.location_code} · ${t.location_name ?? ''}` : 'No location'}</td>
                        <td className="px-2 py-1">{t.label ?? '—'}</td>
                        <td className="px-2 py-1">{t.created_by_name ?? '—'}</td>
                        <td className="whitespace-nowrap px-2 py-1">
                          {st === 'used' ? <>Used {formatDateTime(t.used_at)}{t.used_by_endpoint ? <> · <Link className={LINK} href={`/admin/endpoints/${t.used_by_endpoint}`}>computer</Link></> : null}</>
                            : st === 'revoked' ? 'Revoked' : st === 'expired' ? 'Expired' : `Open until ${formatDateTime(t.expires_at)}`}
                        </td>
                        <td className="px-2 py-1 text-right">
                          {st === 'open' && <DeleteButton onDelete={revokeEnrolmentTokenAction.bind(null, t.id)} label="Revoke" confirmLabel="Yes, revoke" doneMessage="Token revoked." itemName="this token" />}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  )
}
