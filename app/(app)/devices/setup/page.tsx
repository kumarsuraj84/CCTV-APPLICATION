import { Network as HeaderIcon } from 'lucide-react'
import Link from 'next/link'
import { redirect } from 'next/navigation'
import { Network } from 'lucide-react'
import { OfflineNotice } from '@/components/admin/branding/OfflineNotice'
import { CheckEditor, ParentSelect } from '@/components/central/SetupForms'
import { EmptyState } from '@/components/ui/EmptyState'
import { PageHeader } from '@/components/ui/PageHeader'
import { requireAdministration } from '@/lib/auth/profile'
import { mayManageMonitoring, setupForLocation, type SetupDevice } from '@/lib/central/queries'
import type { CheckKind } from '@/lib/central/types'
import { createClient } from '@/lib/supabase/server'
import { Select } from '@/components/ui/select'

export const metadata = { title: 'Checks and dependencies' }

// M-1: per location, each device's network parent (simple parent selection; the database refuses cycles) and its checks. A device
// without a parent depends on the location's uplink. Administrative role AND admin.inventory; every change is checked again by the
// action (fresh sign-in) and the database (as the person), and audited.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function kindsFor(d: SetupDevice): CheckKind[] {
  const k: CheckKind[] = ['reachability', 'cert_expiry']
  if (d.type === 'windows_pc') k.push('agent_heartbeat', 'disk_free', 'pending_reboot', 'patch_age')
  if (d.type === 'nvr') k.push('recording_health')
  return k
}

export default async function SetupPage({ searchParams }: { searchParams: Promise<{ location?: string }> }) {
  await requireAdministration('admin.inventory')
  const supabase = await createClient()
  if (!(await mayManageMonitoring(supabase))) redirect('/devices')
  const { location } = await searchParams
  const { data: locs } = await supabase.from('locations').select('id, code, name').eq('is_active', true).order('code').limit(2000)
  const current = location && UUID.test(location) ? location : locs?.[0]?.id
  let setup: { uplink: string | null; devices: SetupDevice[] } | null = null
  let error: string | null = null
  if (current) {
    try {
      setup = await setupForLocation(supabase, current)
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not read the devices.'
    }
  }
  const uplinkName = setup?.uplink ? setup.devices.find((d) => d.id === setup!.uplink)?.name ?? 'outside this location' : null
  return (
    <div className="space-y-4">
      <PageHeader icon={HeaderIcon} title="Checks and dependencies" breadcrumbs={[{ label: 'Device Dashboard', href: '/devices' }, { label: 'Checks and dependencies' }]}
        description="Choose what is checked on each device and what it depends on. When a parent is NOT OK, the devices behind it show UNKNOWN (caused by the parent) and raise no incident of their own." />
      <form method="get" className="flex flex-wrap items-end gap-2 text-sm" aria-label="Choose a location">
        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">Location</span>
          <Select name="location" defaultValue={current ?? ''} wrapperClassName="w-auto" className="h-8 max-w-[18rem] text-sm">
            {(locs ?? []).map((l) => <option key={l.id} value={l.id}>{l.code} · {l.name}</option>)}
          </Select>
        </label>
        <button type="submit" className="h-8 rounded-md border bg-background px-3 hover:bg-accent">Open</button>
      </form>
      <OfflineNotice />
      {error && <p role="alert" className="rounded-lg border border-destructive bg-destructive-soft/40 p-3 text-sm text-destructive-strong">{error} Reload the page to try again.</p>}
      {!current && <div className="rounded-xl border bg-card"><EmptyState icon={Network} title="No location" description="Add a location first." /></div>}
      {setup && setup.devices.length === 0 && <div className="rounded-xl border bg-card"><EmptyState icon={Network} title="No device at this location" description="Add devices under Add Device or Assets." /></div>}
      {setup && setup.devices.length > 0 && (
        <ul className="space-y-2">
          {setup.devices.map((d) => (
            <li key={d.id} className="rounded-xl border bg-card p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span className="font-medium">{d.name}</span> <span className="text-xs text-muted-foreground">{d.type}{d.ip ? ` · ${d.ip}${d.tcp_port ? `:${d.tcp_port}` : ''}` : ' · no address'}{!d.enabled ? ' · switched off' : ''}{setup!.uplink === d.id ? ' · location uplink' : ''}</span>
                </div>
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="text-xs text-muted-foreground">Depends on</span>
                  <ParentSelect deviceId={d.id} deviceName={d.name} current={d.parent} options={setup!.devices.map((x) => ({ id: x.id, name: x.name }))} uplinkName={setup!.uplink === d.id ? null : uplinkName} />
                  <Link className="text-xs underline" href={`/devices/maintenance?asset=${d.id}`}>Maintenance window</Link>
                </div>
              </div>
              <details className="mt-2">
                <summary className="cursor-pointer text-sm">Checks ({d.checks.filter((c) => c.enabled).length} enabled)</summary>
                <div className="mt-2"><CheckEditor deviceId={d.id} deviceName={d.name} kinds={kindsFor(d)} checks={d.checks} /></div>
              </details>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
