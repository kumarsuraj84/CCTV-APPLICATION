'use client'

import { useActionState, useState, useTransition } from 'react'
import { toast } from 'sonner'
import { setBrandingTargetAction, withdrawBrandingPolicyAction, type FormState } from '@/lib/actions/admin/branding'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

/** W-1: the delivery target (seconds): the check-in interval hint while a rollout is open, and what the measurement is compared with. */
export function TargetForm({ current }: { current: number }) {
  const [state, action, pending] = useActionState<FormState, FormData>(setBrandingTargetAction, {})
  return (
    <form action={action} className="flex flex-wrap items-end gap-2" aria-label="Delivery target">
      <div className="space-y-1.5">
        <Label htmlFor="target_sec">Delivery target (seconds, 60 to 3600)</Label>
        <Input id="target_sec" name="target_sec" type="number" min={60} max={3600} step={1} defaultValue={current} className="w-40" required />
      </div>
      <Button type="submit" variant="outline" disabled={pending}>Save target</Button>
      {state.error && <p role="alert" className="w-full text-sm text-destructive">{state.error}</p>}
      {state.done && <p role="status" className="w-full text-sm text-emerald-700 dark:text-emerald-300">{state.done}</p>}
    </form>
  )
}

/** W-1: withdraw a policy (with a reason). Nothing on the PCs is reverted; the next less specific policy, if any, wins. */
export function WithdrawPolicy({ policyId, name }: { policyId: string; name: string }) {
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState('')
  const [pending, start] = useTransition()
  if (!open) return <Button size="sm" variant="outline" onClick={() => setOpen(true)} aria-label={`Withdraw ${name}`}>Withdraw</Button>
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <label className="sr-only" htmlFor={`withdraw-${policyId}`}>Why is {name} withdrawn?</label>
      <Input id={`withdraw-${policyId}`} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why? (required)" className="h-8 w-56" maxLength={500} />
      <Button size="sm" variant="destructive" disabled={pending || reason.trim().length < 3} aria-label={`Yes, withdraw ${name}`}
        onClick={() => start(async () => {
          const res = await withdrawBrandingPolicyAction(policyId, reason)
          if (res.error) toast.error(res.error)
          else {
            toast.success('Withdrawn. Computers stop applying it at their next check-in (nothing is reverted on them).')
            setOpen(false)
          }
        })}>Yes, withdraw</Button>
      <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
    </span>
  )
}
