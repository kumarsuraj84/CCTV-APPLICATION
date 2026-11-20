'use client'

import { useActionState, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import {
  archiveFleetArtifactAction, confirmFleetRolloutAction, decideFleetKeyAction, decideFleetRolloutAction, operateFleetRolloutAction, resolveFleetJobAction, reviewFleetArtifactAction,
  uploadFleetArtifactAction, type FleetFormState,
} from '@/lib/actions/admin/fleet'
import { OfflineNotice, useOnline } from '@/components/admin/branding/OfflineNotice'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'

// F-1: the small client forms of the fleet screens. Every one calls a Server Action that checks the person again (administrative role,
// fleet capability, fresh sign-in) and lets the database decide as the person; the reason of a refusal is shown in plain words.

const ACTIONS: [string, string][] = [
  ['software.install', 'Install software'], ['software.uninstall', 'Remove software'], ['script.run', 'Run an approved script'],
  ['config.deploy', 'Deploy configuration'], ['diagnostics.run', 'Run diagnostics'], ['device.restart', 'Controlled restart'], ['windows.patch', 'Windows updates'],
]

const EXAMPLE = JSON.stringify({
  params_schema: { install_dir: { type: 'string', label: 'Install folder', required: false, max_length: 120, default: 'C:\\Program Files\\Example' } },
  run: { args: ['/qn', '/norestart', 'INSTALLDIR={install_dir}'], timeout_sec: 1800, success_exit_codes: [0, 3010], reboot_exit_codes: [3010] },
  detection: { type: 'msi_product', product_code: '{00000000-0000-0000-0000-000000000000}', present: true },
}, null, 2)

export function ArtifactUploadForm({ families }: { families: { id: string; name: string; version: number; action: string }[] }) {
  const [state, action, pending] = useActionState<FleetFormState, FormData>(uploadFleetArtifactAction, {})
  const online = useOnline()
  return (
    <form action={action} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" aria-label="Add to the library">
      <div className="space-y-1.5">
        <Label htmlFor="fa-action">What it does</Label>
        <Select id="fa-action" name="action" defaultValue="software.install" required>
          {ACTIONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </Select>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="fa-name">Name</Label>
        <Input id="fa-name" name="name" maxLength={120} required placeholder="For example: 7-Zip 24.08 (x64)" />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="fa-risk">Risk</Label>
        <Select id="fa-risk" name="risk" defaultValue="medium">
          <option value="low">Low</option><option value="medium">Medium</option><option value="high">High (two approvers, MFA)</option>
        </Select>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="fa-family">New item or new version of</Label>
        <Select id="fa-family" name="family_id" defaultValue="">
          <option value="">A new item</option>
          {families.map((f) => <option key={f.id} value={f.id}>{f.name} (now version {f.version})</option>)}
        </Select>
      </div>
      <div className="space-y-1.5 lg:col-span-2">
        <Label htmlFor="fa-file">Package (.msi, .exe, .ps1 or .cmd, at most 10 MB; none for a restart or Windows updates)</Label>
        <Input id="fa-file" name="file" type="file" accept=".msi,.exe,.ps1,.cmd,.bat" />
      </div>
      <div className="space-y-1.5 lg:col-span-2">
        <Label htmlFor="fa-rollback">Undone by (rollback item, optional)</Label>
        <Select id="fa-rollback" name="rollback_family_id" defaultValue="">
          <option value="">No rollback item</option>
          {families.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
        </Select>
      </div>
      <div className="space-y-1.5 sm:col-span-2 lg:col-span-4">
        <Label htmlFor="fa-desc">Description</Label>
        <Input id="fa-desc" name="description" maxLength={1000} />
      </div>
      <div className="space-y-1.5 sm:col-span-2 lg:col-span-4">
        <Label htmlFor="fa-def">Definition (JSON: declared parameters, silent run arguments, exit codes, detection rule; empty for a built-in action)</Label>
        <Textarea id="fa-def" name="definition" rows={10} className="font-mono text-xs" placeholder={EXAMPLE} />
      </div>
      <div className="space-y-2 sm:col-span-2 lg:col-span-4">
        <OfflineNotice />
        <Button type="submit" disabled={pending || !online}>{pending ? 'Checking and storing…' : 'Add to the library'}</Button>
        {state.error && <p role="alert" className="text-sm text-destructive">{state.error}</p>}
        {state.issues && state.issues.length > 0 && <ul className="list-disc pl-5 text-sm text-destructive">{state.issues.map((i) => <li key={i}>{i}</li>)}</ul>}
        {state.done && <p role="status" className="text-sm text-emerald-700 dark:text-emerald-300">{state.done}</p>}
        <p className="text-xs text-muted-foreground">
          A version is immutable: a change is a new version. Nothing can be rolled out until another administrator holding the same right
          reviews and approves it. No free-form command line is ever taken from a screen: only the declared parameters, checked against their schema.
        </p>
      </div>
    </form>
  )
}

export function ReviewArtifact({ artifactId, name }: { artifactId: string; name: string }) {
  const [note, setNote] = useState('')
  const [pending, start] = useTransition()
  const router = useRouter()
  const decide = (d: 'approved' | 'rejected') => start(async () => {
    const res = await reviewFleetArtifactAction(artifactId, d, note)
    if (res.error) toast.error(res.error)
    else { toast.success(d === 'approved' ? 'Approved for use.' : 'Rejected.'); router.refresh() }
  })
  return (
    <div className="flex flex-wrap items-end gap-2">
      <div className="space-y-1.5">
        <Label htmlFor={`review-${artifactId}`}>Review note</Label>
        <Input id={`review-${artifactId}`} value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} className="w-72" placeholder="What you checked" />
      </div>
      <Button size="sm" disabled={pending} onClick={() => decide('approved')} aria-label={`Approve ${name}`}>Approve for use</Button>
      <Button size="sm" variant="outline" disabled={pending} onClick={() => decide('rejected')} aria-label={`Reject ${name}`}>Reject</Button>
    </div>
  )
}

export function ArchiveArtifact({ artifactId, name }: { artifactId: string; name: string }) {
  const [armed, setArmed] = useState(false)
  const [pending, start] = useTransition()
  const router = useRouter()
  if (!armed) return <Button size="sm" variant="outline" onClick={() => setArmed(true)} aria-label={`Archive ${name}`}>Archive</Button>
  return (
    <span className="inline-flex gap-1">
      <Button size="sm" variant="destructive" disabled={pending} onClick={() => start(async () => {
        const res = await archiveFleetArtifactAction(artifactId)
        if (res.error) toast.error(res.error)
        else { toast.success('Archived.'); router.refresh() }
        setArmed(false)
      })}>Yes, archive</Button>
      <Button size="sm" variant="ghost" onClick={() => setArmed(false)}>Cancel</Button>
    </span>
  )
}

/** Re-review N-3: the requester confirms the current version as themselves (when the first confirmation did not go through). */
export function ConfirmRollout({ rolloutId }: { rolloutId: string }) {
  const [pending, start] = useTransition()
  const router = useRouter()
  return (
    <Button size="sm" disabled={pending} onClick={() => start(async () => {
      const res = await confirmFleetRolloutAction(rolloutId)
      if (res.error) toast.error(res.error)
      else { toast.success('Confirmed: others can now approve it.'); router.refresh() }
    })}>Confirm this version as mine</Button>
  )
}

/** Re-review N-1: confirm or reject a signing-key proposal (an MFA session and a fresh sign-in; the signature is checked first). */
export function DecideSigningKey({ keyId }: { keyId: string }) {
  const [pending, start] = useTransition()
  const router = useRouter()
  const decide = (d: 'confirm' | 'reject') => start(async () => {
    const res = await decideFleetKeyAction(keyId, d)
    if (res.error) toast.error(res.error)
    else { toast.success(d === 'confirm' ? 'Key confirmed.' : 'Proposal rejected.'); router.refresh() }
  })
  return (
    <span className="inline-flex gap-1">
      <Button size="sm" disabled={pending} onClick={() => decide('confirm')} aria-label={`Confirm key ${keyId}`}>Confirm</Button>
      <Button size="sm" variant="outline" disabled={pending} onClick={() => decide('reject')} aria-label={`Reject key ${keyId}`}>Reject</Button>
    </span>
  )
}

export function ApprovalPanel({ rolloutId, subject, needsAck, impact }: { rolloutId: string; subject: string; needsAck: boolean; impact: string }) {
  const [ack, setAck] = useState(false)
  const [note, setNote] = useState('')
  const [pending, start] = useTransition()
  const router = useRouter()
  const online = useOnline()
  const decide = (d: 'approve' | 'reject') => start(async () => {
    const res = await decideFleetRolloutAction(rolloutId, d, subject, ack, note)
    if (res.error) toast.error(res.error)
    else { toast.success(d === 'approve' ? `Approval recorded (${res.state}).` : 'Rejected: the rollout is cancelled.'); router.refresh() }
  })
  return (
    <div className="space-y-2 rounded-xl border bg-card p-4" aria-label="Approve or reject">
      <h2 className="font-medium">Your decision</h2>
      <p className="text-sm text-muted-foreground">
        You approve exactly this version (approval subject <span className="font-mono text-xs">{subject.slice(0, 16)}…</span>): the payload, the
        computers and the exclusions shown here. Any later change makes a new version that needs new approvals.
      </p>
      {needsAck && (
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} className="mt-1" />
          <span>I have read the impact: {impact}</span>
        </label>
      )}
      <Label htmlFor="decision-note">Note</Label>
      <Input id="decision-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
      <OfflineNotice />
      <div className="flex flex-wrap gap-2">
        <Button disabled={pending || !online || (needsAck && !ack)} onClick={() => decide('approve')}>Approve this version</Button>
        <Button variant="outline" disabled={pending || !online || note.trim().length < 3} onClick={() => decide('reject')}>Reject (needs a note)</Button>
      </div>
    </div>
  )
}

export function RolloutControls({ rolloutId, state }: { rolloutId: string; state: string }) {
  const [note, setNote] = useState('')
  const [armed, setArmed] = useState(false)
  const [pending, start] = useTransition()
  const router = useRouter()
  const run = (op: 'pause' | 'resume' | 'cancel') => start(async () => {
    const res = await operateFleetRolloutAction(rolloutId, op, note)
    if (res.error) toast.error(res.error)
    else { toast.success(`Now ${res.state?.replace(/_/g, ' ')}.`); router.refresh() }
    setArmed(false)
  })
  const running = ['running_canary', 'running_batches', 'verifying'].includes(state)
  const paused = state === 'paused' || state === 'paused_by_threshold'
  const ended = ['completed', 'completed_manually', 'partially_failed', 'failed', 'cancelled', 'superseded', 'expired'].includes(state)
  return (
    <div className="flex flex-wrap items-end gap-2">
      <div className="space-y-1.5">
        <Label htmlFor="op-note">Note (why)</Label>
        <Input id="op-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} className="w-64" />
      </div>
      {running && <Button size="sm" variant="outline" disabled={pending} onClick={() => run('pause')}>Pause</Button>}
      {paused && <Button size="sm" disabled={pending || note.trim().length < 3} onClick={() => run('resume')}>{state === 'paused_by_threshold' ? 'Resume (I looked at the failures)' : 'Resume'}</Button>}
      {!ended && !armed && <Button size="sm" variant="outline" disabled={pending} onClick={() => setArmed(true)}>Cancel rollout</Button>}
      {!ended && armed && (
        <>
          <Button size="sm" variant="destructive" disabled={pending || note.trim().length < 3} onClick={() => run('cancel')}>Yes, cancel (queued jobs stop; a scheduled restart is aborted)</Button>
          <Button size="sm" variant="ghost" onClick={() => setArmed(false)}>Keep it</Button>
        </>
      )}
    </div>
  )
}

export function ResolveJob({ rolloutId, jobId, label }: { rolloutId: string; jobId: string; label: string }) {
  const [open, setOpen] = useState(false)
  const [note, setNote] = useState('')
  const [pending, start] = useTransition()
  const router = useRouter()
  if (!open) return <Button size="sm" variant="outline" onClick={() => setOpen(true)} aria-label={`Settle ${label} by hand`}>Settle by hand</Button>
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <label className="sr-only" htmlFor={`resolve-${jobId}`}>What did you check on {label}?</label>
      <Input id={`resolve-${jobId}`} value={note} onChange={(e) => setNote(e.target.value)} placeholder="What you checked on the computer" className="h-8 w-60" maxLength={500} />
      <Button size="sm" disabled={pending || note.trim().length < 5} onClick={() => start(async () => {
        const res = await resolveFleetJobAction(rolloutId, jobId, note)
        if (res.error) toast.error(res.error)
        else { toast.success('Settled.'); router.refresh() }
      })}>Settle</Button>
      <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
    </span>
  )
}
