import Link from 'next/link'
import { Boxes } from 'lucide-react'
import { ArchiveArtifact, ArtifactUploadForm } from '@/components/admin/fleet/FleetForms'
import { EmptyState } from '@/components/ui/EmptyState'
import { PageHeader } from '@/components/ui/PageHeader'
import { isAdminRole } from '@/lib/admin/roles'
import { FLEET_CAPABILITIES } from '@/lib/auth/fresh'
import { requireCapability } from '@/lib/auth/profile'
import { ACTION_LABEL, type FleetAction } from '@/lib/fleet/library'
import { listArtifacts, listRollouts } from '@/lib/fleet/queries'
import { createClient } from '@/lib/supabase/server'
import { formatDateTime } from '@/lib/time'

export const metadata = { title: 'Fleet changes' }

const LINK = 'font-medium text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring'
const STATUS: Record<string, string> = { pending_review: 'Waiting for review', approved: 'Approved for use', rejected: 'Rejected', archived: 'Archived' }
const human = (s: string) => s.replace(/_/g, ' ')

// F-1 (docs/drishti/fleet-changes.md): the approved library and the rollouts. Viewing needs a fleet capability (it.software.manage,
// it.script.run, it.config.deploy, it.patch.manage or it.diagnostics, at any scope); everything is read as the person through the
// database. Adding to the library, reviewing and creating rollouts need an administrative role and a fresh sign-in; the database decides
// per computer as the person. Camera rights give nothing here.
export default async function FleetPage() {
  const profile = await requireCapability(FLEET_CAPABILITIES)
  const manage = isAdminRole(profile.role)
  const rls = await createClient()
  const [lib, rollouts] = await Promise.all([listArtifacts(rls), listRollouts(rls, profile.org_id)])
  const families = new Map<string, { id: string; name: string; version: number; action: string }>()
  for (const a of lib.rows) if (a.status !== 'archived' && (families.get(a.family_id)?.version ?? 0) < a.version) families.set(a.family_id, { id: a.family_id, name: a.name, version: a.version, action: a.action })
  const open = rollouts.rows.filter((r) => !r.finished)
  const done = rollouts.rows.filter((r) => r.finished)

  return (
    <div className="space-y-6">
      <PageHeader
        title="Fleet changes"
        description="Approved, versioned changes on Windows computers: software, approved scripts, configuration, diagnostics, controlled restarts and Windows updates. Every change is approved by someone other than its author, signed by a separate authority and verified on each computer."
        actions={manage ? <Link href="/admin/fleet/rollouts/new" className={LINK}>New rollout</Link> : undefined}
      />

      <section aria-labelledby="rollouts-heading" className="space-y-2">
        <h2 id="rollouts-heading" className="font-medium">Rollouts</h2>
        {rollouts.error && <p role="alert" className="text-sm text-destructive">{rollouts.error} Reload the page in a moment.</p>}
        <div className="overflow-x-auto rounded-xl border bg-card">
          <table className="w-full text-sm">
            <caption className="sr-only">Fleet rollouts, unfinished first</caption>
            <thead className="bg-muted text-left text-xs uppercase text-muted-foreground">
              <tr><th scope="col" className="px-3 py-2">Rollout</th><th scope="col" className="px-3 py-2">Change</th><th scope="col" className="px-3 py-2">Computers</th><th scope="col" className="px-3 py-2">Risk</th><th scope="col" className="px-3 py-2">State</th><th scope="col" className="px-3 py-2">Created</th></tr>
            </thead>
            <tbody>
              {[...open, ...done].map((r) => (
                <tr key={r.id} className="border-t align-top">
                  <td className="px-3 py-2"><Link className={LINK} href={`/admin/fleet/rollouts/${r.id}`}>{r.title}</Link></td>
                  <td className="px-3 py-2">{ACTION_LABEL[r.kind as FleetAction] ?? r.kind}</td>
                  <td className="px-3 py-2 tabular-nums">{r.targets}</td>
                  <td className="px-3 py-2">{r.effective_risk}</td>
                  <td className="px-3 py-2">{human(r.state)}</td>
                  <td className="whitespace-nowrap px-3 py-2">{formatDateTime(r.created_at)}</td>
                </tr>
              ))}
              {rollouts.rows.length === 0 && !rollouts.error && (
                <tr><td colSpan={6} className="px-3 py-6 text-center text-muted-foreground">No rollout yet.{manage ? ' Add an item to the library, have it reviewed, then create a rollout.' : ''}</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section aria-labelledby="library-heading" className="space-y-3 rounded-xl border bg-card p-4">
        <h2 id="library-heading" className="font-medium">Approved library</h2>
        {lib.error && <p role="alert" className="text-sm text-destructive">{lib.error} Reload the page in a moment.</p>}
        {manage && <ArtifactUploadForm families={[...families.values()]} />}
        {lib.rows.length === 0 && !lib.error ? (
          <EmptyState icon={Boxes} title="The library is empty" description={manage ? 'Add a silent installer, an approved script or a built-in action above.' : 'An administrator adds approved items.'} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <caption className="sr-only">Library versions</caption>
              <thead className="text-left text-xs uppercase text-muted-foreground">
                <tr><th scope="col" className="px-2 py-1">Item</th><th scope="col" className="px-2 py-1">Does</th><th scope="col" className="px-2 py-1">Package</th><th scope="col" className="px-2 py-1">Risk</th><th scope="col" className="px-2 py-1">Status</th><th scope="col" className="px-2 py-1"><span className="sr-only">Actions</span></th></tr>
              </thead>
              <tbody>
                {lib.rows.map((a) => (
                  <tr key={a.id} className={`border-t align-top ${a.status === 'archived' ? 'opacity-60' : ''}`}>
                    <td className="px-2 py-1"><Link className={LINK} href={`/admin/fleet/artifacts/${a.id}`}>{a.name}</Link> <span className="text-xs text-muted-foreground">v{a.version}</span></td>
                    <td className="px-2 py-1">{ACTION_LABEL[a.action as FleetAction] ?? a.action}</td>
                    <td className="px-2 py-1">{a.package_type === 'none' ? 'built-in' : `${a.package_type} · ${(a.size_bytes / 1048576).toFixed(2)} MB`}<div className="break-all font-mono text-[10px] text-muted-foreground">{a.sha256}</div></td>
                    <td className="px-2 py-1">{a.risk}</td>
                    <td className="px-2 py-1">{STATUS[a.status] ?? a.status}{a.reviewed_at ? <div className="text-xs text-muted-foreground">{formatDateTime(a.reviewed_at)}</div> : null}</td>
                    <td className="px-2 py-1">{manage && a.status !== 'archived' && <ArchiveArtifact artifactId={a.id} name={`${a.name} v${a.version}`} />}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  )
}
