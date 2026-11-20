'use client'

import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import { revokeEndpointAction, rotateEndpointCredentialAction } from '@/lib/actions/admin/endpoints'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

// E-1: rotate a computer's credential (sent at its next check-in; the old one keeps working 24 hours after the computer got the new
// one) and revoke it (every credential at once; its next request is refused). Both with the confirmation inside the page.
export function EndpointActions({ endpointId, name, revoked }: { endpointId: string; name: string; revoked: boolean }) {
  const [mode, setMode] = useState<'idle' | 'rotate' | 'revoke'>('idle')
  const [reason, setReason] = useState('')
  const [pending, start] = useTransition()
  if (revoked) return <span className="text-xs text-muted-foreground">Revoked</span>
  const run = (fn: () => Promise<{ ok?: boolean; error?: string }>, done: string) =>
    start(async () => {
      const res = await fn()
      if (res.error) toast.error(res.error)
      else {
        toast.success(done)
        setMode('idle')
        setReason('')
      }
    })
  if (mode === 'rotate') {
    return (
      <span className="inline-flex flex-wrap items-center gap-1">
        {/* Review M-2: rotation is routine care, not the answer to a copied credential (whoever uses the new one first keeps it). */}
        <span className="text-xs text-muted-foreground">Suspect a copy of its credential? Revoke it and enrol it again instead.</span>
        <Button size="sm" disabled={pending} aria-label={`Yes, rotate the credential of ${name}`}
          onClick={() => run(() => rotateEndpointCredentialAction(endpointId), 'A new credential is sent at the next check-in.')}>Yes, rotate</Button>
        <Button size="sm" variant="ghost" onClick={() => setMode('idle')} aria-label={`Cancel: ${name}`}>Cancel</Button>
      </span>
    )
  }
  if (mode === 'revoke') {
    return (
      <span className="inline-flex flex-wrap items-center gap-1">
        <label className="sr-only" htmlFor={`reason-${endpointId}`}>Why is {name} revoked?</label>
        <Input id={`reason-${endpointId}`} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why? (required)" className="h-8 w-48" maxLength={500} />
        <Button size="sm" variant="destructive" disabled={pending || reason.trim().length < 3} aria-label={`Yes, revoke ${name}`}
          onClick={() => run(() => revokeEndpointAction(endpointId, reason), 'Revoked. Its next request is refused.')}>Yes, revoke</Button>
        <Button size="sm" variant="ghost" onClick={() => setMode('idle')} aria-label={`Cancel: ${name}`}>Cancel</Button>
      </span>
    )
  }
  return (
    <span className="inline-flex flex-wrap gap-1">
      <Button size="sm" variant="outline" onClick={() => setMode('rotate')} aria-label={`Rotate the credential of ${name}`}>Rotate credential</Button>
      <Button size="sm" variant="outline" onClick={() => setMode('revoke')} aria-label={`Revoke ${name}`}>Revoke</Button>
    </span>
  )
}
