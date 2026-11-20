import { redirect } from 'next/navigation'
import { RolloutWizard } from '@/components/admin/fleet/RolloutWizard'
import { PageHeader } from '@/components/ui/PageHeader'
import { isAdminRole } from '@/lib/admin/roles'
import { FLEET_CAPABILITIES } from '@/lib/auth/fresh'
import { requireCapability } from '@/lib/auth/profile'
import { scopeCatalogue } from '@/lib/branding/scopes'
import { listArtifacts } from '@/lib/fleet/queries'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'

export const metadata = { title: 'New rollout' }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const clock = () => Date.now()

// F-1: the new rollout wizard (components/admin/fleet/RolloutWizard.tsx). Administrators with a fleet capability only; the computers
// offered are named from the organisation's catalogue, but who is included is decided by the database as the person (preview).
// A recovery rollout (?artifact=<rollback version>&endpoint=<id>...) starts here with the failed computers chosen.
export default async function NewRolloutPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const profile = await requireCapability(FLEET_CAPABILITIES)
  if (!isAdminRole(profile.role)) redirect('/admin/fleet')
  const sp = await searchParams
  const rls = await createClient()
  const [lib, cat] = await Promise.all([listArtifacts(rls), scopeCatalogue(createAdminClient(), profile.org_id)])
  const approved = lib.rows.filter((a) => a.status === 'approved').map((a) => ({ id: a.id, name: a.name, version: a.version, action: a.action, risk: a.risk, definition: a.definition, family_id: a.family_id }))
  const scopes = cat.options.filter((o) => !o.archived && o.kind !== 'organization').map((o) => ({ kind: o.kind, id: o.id, label: o.label }))
  const artifact = typeof sp.artifact === 'string' && UUID.test(sp.artifact) ? sp.artifact : undefined
  const endpoints = ([] as string[]).concat(sp.endpoint ?? []).filter((e) => UUID.test(e))
  return (
    <div className="space-y-5">
      <PageHeader
        title="New rollout"
        description="Choose an approved library version, its parameters, the computers, the maintenance window and how carefully it spreads. You preview exactly what will be approved; someone else approves it."
        breadcrumbs={[{ label: 'Fleet changes', href: '/admin/fleet' }, { label: 'New rollout' }]}
      />
      {lib.error && <p role="alert" className="text-sm text-destructive">{lib.error} Reload the page in a moment.</p>}
      <RolloutWizard artifacts={approved} scopes={scopes} preselect={{ artifactId: artifact, endpoints }} nowMs={clock()} />
    </div>
  )
}
