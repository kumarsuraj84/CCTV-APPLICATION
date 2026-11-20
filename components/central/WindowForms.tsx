'use client'

import { useActionState, useState, useTransition } from 'react'
import { toast } from 'sonner'
import { OfflineNotice, useOnline } from '@/components/admin/branding/OfflineNotice'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select } from '@/components/ui/select'
import { cancelWindowAction, createWindowAction, type WindowFormState } from '@/lib/actions/central'

// M-1: create a maintenance window (one-off or weekly, in a named time zone) and end one early. The times are typed as LOCAL times of
// the chosen zone, which is stored with the window; the database checks the scope as the person and audits.

export type ScopeOption = { value: string; label: string }
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
const ZONES = ['Asia/Kolkata', 'UTC', 'Asia/Dubai', 'Asia/Singapore', 'Europe/London', 'America/New_York']

export function WindowForm({ scopes, defaultScope, defaultZone }: { scopes: ScopeOption[]; defaultScope?: string; defaultZone: string }) {
  const [state, action, pending] = useActionState<WindowFormState, FormData>(createWindowAction, {})
  const [kind, setKind] = useState<'once' | 'weekly'>('once')
  const [scope, setScope] = useState(defaultScope ?? scopes[0]?.value ?? '')
  const online = useOnline()
  return (
    <form action={action} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" aria-label="New maintenance window">
      <div className="space-y-1.5 sm:col-span-2">
        <Label htmlFor="scope">Covers</Label>
        <Select id="scope" name="scope" value={scope} onChange={(e) => setScope(e.target.value)} required>
          {scopes.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
        </Select>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="timezone">Time zone</Label>
        <Input id="timezone" name="timezone" list="mw-zones" defaultValue={defaultZone} required maxLength={64} />
        <datalist id="mw-zones">{ZONES.map((z) => <option key={z} value={z} />)}</datalist>
      </div>
      <fieldset className="space-y-1.5">
        <legend className="text-sm font-medium">Repeats</legend>
        <div className="flex gap-3 text-sm">
          <label className="flex items-center gap-1"><input type="radio" name="kind" value="once" checked={kind === 'once'} onChange={() => setKind('once')} /> Once</label>
          <label className="flex items-center gap-1"><input type="radio" name="kind" value="weekly" checked={kind === 'weekly'} onChange={() => setKind('weekly')} /> Weekly</label>
        </div>
      </fieldset>
      {kind === 'once' ? (
        <>
          <div className="space-y-1.5"><Label htmlFor="starts_local">Starts (local time)</Label><Input id="starts_local" name="starts_local" type="datetime-local" required /></div>
          <div className="space-y-1.5"><Label htmlFor="ends_local">Ends (local time, at most 7 days later)</Label><Input id="ends_local" name="ends_local" type="datetime-local" required /></div>
        </>
      ) : (
        <>
          <fieldset className="space-y-1.5 sm:col-span-2">
            <legend className="text-sm font-medium">On</legend>
            <div className="flex flex-wrap gap-3 text-sm">
              {DAYS.map((d, i) => <label key={d} className="flex items-center gap-1"><input type="checkbox" name="weekdays" value={i + 1} /> {d}</label>)}
            </div>
          </fieldset>
          <div className="space-y-1.5"><Label htmlFor="start_time">Starts at (local)</Label><Input id="start_time" name="start_time" type="time" required /></div>
          <div className="space-y-1.5"><Label htmlFor="duration_minutes">Lasts (minutes, up to 1440)</Label><Input id="duration_minutes" name="duration_minutes" type="number" min={1} max={1440} defaultValue={120} required /></div>
          <div className="space-y-1.5"><Label htmlFor="valid_from">From date</Label><Input id="valid_from" name="valid_from" type="date" required /></div>
          <div className="space-y-1.5"><Label htmlFor="valid_until">Until date (at most a year later; then it expires)</Label><Input id="valid_until" name="valid_until" type="date" required /></div>
        </>
      )}
      {scope.startsWith('asset:') && (
        <label className="flex items-center gap-2 text-sm sm:col-span-2"><input type="checkbox" name="include_dependants" /> Include the devices that depend on it</label>
      )}
      <div className="space-y-1.5 sm:col-span-2 lg:col-span-4">
        <Label htmlFor="reason">Reason</Label>
        <Input id="reason" name="reason" required minLength={3} maxLength={300} placeholder="For example: switch firmware upgrade" />
      </div>
      <div className="space-y-2 sm:col-span-2 lg:col-span-4">
        <OfflineNotice />
        <Button type="submit" disabled={pending || !online}>Create the window</Button>
        <div aria-live="polite">
          {state.error && <p role="alert" className="text-sm text-destructive">{state.error}</p>}
          {state.ok && <p role="status" className="text-sm text-emerald-700 dark:text-emerald-300">Window created. Alerts inside it are held and re-checked when it ends.</p>}
        </div>
      </div>
    </form>
  )
}

export function CancelWindowButton({ windowId, label }: { windowId: string; label: string }) {
  const [asking, setAsking] = useState(false)
  const [note, setNote] = useState('')
  const [pending, start] = useTransition()
  const online = useOnline()
  if (!asking) return <Button size="sm" variant="outline" onClick={() => setAsking(true)} aria-label={`End the window: ${label}`}>End now</Button>
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <label className="sr-only" htmlFor={`note-${windowId}`}>Note (optional)</label>
      <Input id={`note-${windowId}`} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (optional)" className="h-8 w-40" maxLength={300} />
      <Button size="sm" variant="destructive" disabled={pending || !online} aria-label={`Yes, end the window: ${label}`}
        onClick={() => start(async () => {
          const r = await cancelWindowAction(windowId, note)
          if (r.error) toast.error(r.error)
          else {
            toast.success('Window ended. Held alerts are re-checked at the next evaluation.')
            setAsking(false)
          }
        })}>Yes, end it</Button>
      <Button size="sm" variant="ghost" onClick={() => setAsking(false)}>Cancel</Button>
    </span>
  )
}
