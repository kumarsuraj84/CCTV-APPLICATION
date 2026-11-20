'use client'

import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import { useOnline } from '@/components/admin/branding/OfflineNotice'
import { Button } from '@/components/ui/button'
import { saveCheckAction, setDependencyAction } from '@/lib/actions/central'
import { DEFAULTS, KIND_LABELS, PARAM_BOUNDS, type CheckKind } from '@/lib/central/types'
import { Select } from '@/components/ui/select'

// M-1: the dependency editor (one network parent per device; the database refuses a cycle, also one through a location uplink) and the
// check editor (enable a check, its interval, timeout, freshness window, hysteresis and its bounded settings). Enabling a network check
// is what allows the server to contact that device.

export function ParentSelect({ deviceId, deviceName, current, options, uplinkName }: {
  deviceId: string; deviceName: string; current: string | null; options: { id: string; name: string }[]; uplinkName: string | null
}) {
  const [value, setValue] = useState(current ?? '')
  const [pending, start] = useTransition()
  const online = useOnline()
  return (
    <span className="inline-flex flex-col gap-0.5">
      <label className="sr-only" htmlFor={`parent-${deviceId}`}>Network parent of {deviceName}</label>
      <Select id={`parent-${deviceId}`} wrapperClassName="w-auto" className="h-8 max-w-[18rem] text-sm" value={value} disabled={pending || !online}
        onChange={(e) => {
          const next = e.target.value
          const before = value
          setValue(next)
          start(async () => {
            const r = await setDependencyAction(deviceId, next || null)
            if (r.error) {
              toast.error(r.error)
              setValue(before)
            } else toast.success(next ? 'Parent saved.' : 'Parent removed.')
          })
        }}>
        <option value="">{uplinkName ? `Location uplink (${uplinkName})` : 'None'}</option>
        {current && !options.some((o) => o.id === current) && <option value={current}>A device at another location</option>}
        {options.filter((o) => o.id !== deviceId).map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
      </Select>
    </span>
  )
}

type CheckRow = { kind: CheckKind; enabled: boolean; interval_sec: number; timeout_ms: number; freshness_sec: number; open_after: number; close_after: number; params: Record<string, number> }

export function CheckEditor({ deviceId, deviceName, kinds, checks }: { deviceId: string; deviceName: string; kinds: CheckKind[]; checks: CheckRow[] }) {
  const [pending, start] = useTransition()
  const online = useOnline()
  return (
    <div className="grid gap-2 md:grid-cols-2">
      {kinds.map((kind) => {
        const c = checks.find((x) => x.kind === kind)
        const d = DEFAULTS[kind]
        const id = (f: string) => `${deviceId}-${kind}-${f}`
        return (
          <form key={kind} className="space-y-1 rounded-lg border p-2 text-xs" aria-label={`${KIND_LABELS[kind]} of ${deviceName}`}
            action={(fd) => start(async () => {
              const r = await saveCheckAction(fd)
              if (r.error) toast.error(r.error)
              else toast.success(`${KIND_LABELS[kind]} saved.`)
            })}>
            <input type="hidden" name="asset_id" value={deviceId} />
            <input type="hidden" name="kind" value={kind} />
            <label className="flex items-center gap-2 text-sm font-medium"><input type="checkbox" name="enabled" defaultChecked={c?.enabled ?? false} /> {KIND_LABELS[kind]}</label>
            <div className="grid grid-cols-2 gap-1 sm:grid-cols-3">
              <label htmlFor={id('i')}>Every (s)<input id={id('i')} name="interval_sec" type="number" min={30} max={86400} defaultValue={c?.interval_sec ?? d.intervalSec} className="h-7 w-full rounded border bg-background px-1" /></label>
              <label htmlFor={id('t')}>Timeout (ms)<input id={id('t')} name="timeout_ms" type="number" min={500} max={30000} defaultValue={c?.timeout_ms ?? d.timeoutMs} className="h-7 w-full rounded border bg-background px-1" /></label>
              <label htmlFor={id('f')}>Stale after (s)<input id={id('f')} name="freshness_sec" type="number" min={60} max={604800} defaultValue={c?.freshness_sec ?? d.freshnessSec} className="h-7 w-full rounded border bg-background px-1" /></label>
              <label htmlFor={id('o')}>Failures to open<input id={id('o')} name="open_after" type="number" min={1} max={10} defaultValue={c?.open_after ?? d.openAfter} className="h-7 w-full rounded border bg-background px-1" /></label>
              <label htmlFor={id('c')}>Successes to close<input id={id('c')} name="close_after" type="number" min={1} max={10} defaultValue={c?.close_after ?? d.closeAfter} className="h-7 w-full rounded border bg-background px-1" /></label>
              {Object.entries(PARAM_BOUNDS[kind]).map(([p, b]) => (
                <label key={p} htmlFor={id(p)}>{p.replace(/_/g, ' ')}<input id={id(p)} name={`param_${p}`} type="number" min={b.min} max={b.max} defaultValue={c?.params?.[p] ?? d.params[p] ?? ''} className="h-7 w-full rounded border bg-background px-1" /></label>
              ))}
            </div>
            <Button type="submit" size="sm" variant="outline" disabled={pending || !online}>Save</Button>
          </form>
        )
      })}
    </div>
  )
}
