'use client'

import { useActionState } from 'react'
import { createEnrolmentTokenAction, type TokenFormState } from '@/lib/actions/admin/endpoints'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select } from '@/components/ui/select'
import { formatDateTime } from '@/lib/time'

// E-1: make an enrolment token for one location (or none). The token and the exact install command are shown ONCE, here, right after
// it is made; the page never shows them again (only their hash is kept).
export function EnrolmentTokenForm({ locations }: { locations: { id: string; code: string; name: string }[] }) {
  const [state, action, pending] = useActionState<TokenFormState, FormData>(createEnrolmentTokenAction, {})
  return (
    <div className="space-y-4">
      <form action={action} className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="space-y-1.5">
          <Label htmlFor="location_id">Location</Label>
          <Select id="location_id" name="location_id" defaultValue="">
            <option value="">No location (set it later)</option>
            {locations.map((l) => (<option key={l.id} value={l.id}>{l.code} · {l.name}</option>))}
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="valid_hours">Valid for</Label>
          <Select id="valid_hours" name="valid_hours" defaultValue="72">
            <option value="1">1 hour</option>
            <option value="4">4 hours</option>
            <option value="24">1 day</option>
            <option value="72">3 days</option>
            <option value="168">7 days</option>
          </Select>
        </div>
        <div className="space-y-1.5 lg:col-span-2">
          <Label htmlFor="label">Note (optional)</Label>
          <Input id="label" name="label" maxLength={200} placeholder="For example: billing counter PC" />
        </div>
        <div className="sm:col-span-2 lg:col-span-4">
          <Button type="submit" disabled={pending}>Make an enrolment token</Button>
          {state.error && <p role="alert" className="mt-2 text-sm text-destructive">{state.error}</p>}
        </div>
      </form>
      {state.token && state.command && (
        <div role="status" className="space-y-2 rounded-lg border border-amber-500 bg-amber-50 p-3 text-sm text-foreground dark:bg-amber-950 dark:text-amber-50">
          <p className="font-medium">Copy this now: it is shown only once. It works for one computer, until {formatDateTime(state.expiresAt)}.</p>
          <p>On the computer, open PowerShell as an administrator in the folder with the agent files. If they came from a download, first run <code className="font-mono">Get-ChildItem *.ps1 | Unblock-File</code>. Then run:</p>
          <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded bg-white p-2 font-mono text-xs text-foreground dark:bg-[#0B1220] dark:text-[#E6EAF0]" aria-label="Install command">{state.command}</pre>
          <p className="text-xs">The command line can stay in the PowerShell history: the token works once only. Or save the token in a file and use -EnrolmentTokenFile instead. The token alone: <code className="break-all font-mono">{state.token}</code></p>
        </div>
      )}
    </div>
  )
}
