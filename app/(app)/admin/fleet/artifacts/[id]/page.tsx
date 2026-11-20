import Link from 'next/link'
import { notFound } from 'next/navigation'
import { z } from 'zod'
import { ReviewArtifact } from '@/components/admin/fleet/FleetForms'
import { PageHeader } from '@/components/ui/PageHeader'
import { isAdminRole } from '@/lib/admin/roles'
import { FLEET_CAPABILITIES } from '@/lib/auth/fresh'
import { requireCapability } from '@/lib/auth/profile'
import { ACTION_LABEL, type FleetAction } from '@/lib/fleet/library'
import { artifactById } from '@/lib/fleet/queries'
import { createClient } from '@/lib/supabase/server'
import { formatDateTime } from '@/lib/time'

export const metadata = { title: 'Library version' }

const LINK = 'font-medium text-primary underline-offset-2 hover:underline'

// F-1: one library version: what it does, its package hash, the declared parameters, how it runs and is verified, its rollback item,
// author and review. A reviewer other than the author (administrative role, the action's right for the whole organisation, fresh
// sign-in) approves it here; the database refuses the author.
export default async function ArtifactPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const profile = await requireCapability(FLEET_CAPABILITIES)
  if (!z.uuid().safeParse(id).success) notFound()
  const rls = await createClient()
  const a = await artifactById(rls, id)
  if (!a) notFound()
  const own = a.created_by === profile.id
  const d = a.definition
  return (
    <div className="space-y-5">
      <PageHeader
        title={`${a.name} v${a.version}`}
        description={`${ACTION_LABEL[a.action as FleetAction] ?? a.action}. ${a.risk} risk. ${a.status.replace(/_/g, ' ')}.`}
        breadcrumbs={[{ label: 'Fleet changes', href: '/admin/fleet' }, { label: `${a.name} v${a.version}` }]}
        actions={a.status === 'approved' && isAdminRole(profile.role) ? <Link className={LINK} href={`/admin/fleet/rollouts/new?artifact=${a.id}`}>Roll it out</Link> : undefined}
      />
      <dl className="grid gap-3 rounded-xl border bg-card p-4 text-sm sm:grid-cols-2">
        <div><dt className="text-xs text-muted-foreground">Package</dt><dd>{a.package_type === 'none' ? 'Built-in action of the agent' : `${a.file_name} (${a.package_type}, ${a.size_bytes.toLocaleString()} bytes)`}</dd></div>
        <div><dt className="text-xs text-muted-foreground">SHA-256</dt><dd className="break-all font-mono text-xs">{a.sha256}</dd></div>
        <div><dt className="text-xs text-muted-foreground">Definition SHA-256</dt><dd className="break-all font-mono text-xs">{a.definition_sha256}</dd></div>
        <div><dt className="text-xs text-muted-foreground">Added</dt><dd>{formatDateTime(a.created_at)}{own ? ' by you' : ''}</dd></div>
        <div><dt className="text-xs text-muted-foreground">Review</dt><dd>{a.reviewed_at ? `${a.status.replace(/_/g, ' ')} ${formatDateTime(a.reviewed_at)}${a.review_note ? `: ${a.review_note}` : ''}` : 'Not reviewed yet'}</dd></div>
        <div><dt className="text-xs text-muted-foreground">Undone by</dt><dd>{a.rollback_family_id ? 'a rollback item in the library (its own approved rollout)' : 'No rollback item'}</dd></div>
        {a.description && <div className="sm:col-span-2"><dt className="text-xs text-muted-foreground">Description</dt><dd>{a.description}</dd></div>}
      </dl>
      <section aria-labelledby="params-heading" className="space-y-2 rounded-xl border bg-card p-4">
        <h2 id="params-heading" className="font-medium">Declared parameters</h2>
        {Object.keys(d.params_schema).length === 0 ? <p className="text-sm text-muted-foreground">None.</p> : (
          <ul className="space-y-1 text-sm">
            {Object.entries(d.params_schema).map(([n, s]) => (
              <li key={n}><span className="font-mono">{n}</span>: {s.label}, {s.type}{s.type === 'string' && s.enum ? ` (one of ${s.enum.join(', ')})` : ''}{s.type === 'integer' ? ` (${s.min} to ${s.max})` : ''}{s.required ? '' : ', optional'}</li>
            ))}
          </ul>
        )}
        <h2 className="pt-2 font-medium">How it runs</h2>
        {d.run ? (
          <p className="text-sm">Silent arguments: <span className="font-mono text-xs">{d.run.args.join(' ') || '(none)'}</span>; at most {Math.round(d.run.timeout_sec / 60)} minutes; success exit codes {d.run.success_exit_codes.join(', ')}{d.run.reboot_exit_codes.length ? `; restart pending on ${d.run.reboot_exit_codes.join(', ')}` : ''}. From the agent&apos;s administrators-only staging folder, after its SHA-256 is checked.</p>
        ) : <p className="text-sm">A built-in action of the agent.</p>}
        <h2 className="pt-2 font-medium">How the result is verified</h2>
        <pre className="overflow-auto rounded bg-muted p-2 text-xs">{JSON.stringify(d.detection, null, 2)}</pre>
      </section>
      {a.status === 'pending_review' && isAdminRole(profile.role) && (
        own ? <p className="text-sm text-muted-foreground">You added this version: another administrator must review it.</p> : <ReviewArtifact artifactId={a.id} name={`${a.name} v${a.version}`} />
      )}
    </div>
  )
}
