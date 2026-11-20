'use client'

import { useRouter } from 'next/navigation'
import { useActionState, useEffect, useState, useTransition } from 'react'
import { previewBrandingScopeAction, publishBrandingPolicyAction, type FormState } from '@/lib/actions/admin/branding'
import type { PreviewRow } from '@/lib/branding/admin'
import { SAVER_LABELS, SAVERS, SCOPE_KINDS, SCOPE_LABELS, STYLE_LABELS, STYLES, type Saver, type ScopeKind, type WallpaperStyle } from '@/lib/branding/protocol'
import { OfflineNotice, useOnline } from '@/components/admin/branding/OfflineNotice'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'

export type EditorAsset = { id: string; name: string; version: number; width: number; height: number }
export type EditorScope = { kind: ScopeKind; id: string; label: string }
export type EditorInitial = {
  mode: 'default' | 'enforced'; wallpaperAssetId: string | null; style: WallpaperStyle | null; saver: Saver | null; timeoutMin: number | null
  secure: boolean | null; slideshow: string[]
}

// W-1 brief item 4: the policy editor. A new policy picks its scope (organisation, region, cluster, location or one computer; one
// active policy per scope); an existing one publishes its next version (immutable once published). The effective preview shows,
// before publishing, which computers the scope reaches and which policy wins on each (the most specific one).
export function PolicyEditor({ policy, initial, scopes, assets }: {
  policy: { id: string; name: string; scopeKind: ScopeKind; scopeId: string; scopeLabel: string } | null
  initial: EditorInitial | null
  scopes: EditorScope[]
  assets: EditorAsset[]
}) {
  const router = useRouter()
  const [state, action, pending] = useActionState<FormState & { policyId?: string }, FormData>(publishBrandingPolicyAction, {})
  const online = useOnline()
  const [scopeKind, setScopeKind] = useState<ScopeKind>(policy?.scopeKind ?? 'location')
  const [scopeId, setScopeId] = useState<string>(policy?.scopeId ?? '')
  const [wallpaper, setWallpaper] = useState<string>(initial?.wallpaperAssetId ?? '')
  const [saver, setSaver] = useState<string>(initial?.saver ?? '')
  const [preview, setPreview] = useState<{ rows?: PreviewRow[]; error?: string } | null>(null)
  const [previewing, startPreview] = useTransition()

  useEffect(() => {
    if (state.policyId && !policy) router.push(`/admin/branding/policies/${state.policyId}`)
  }, [state.policyId, policy, router])

  const choices = scopes.filter((s) => s.kind === scopeKind)
  const wins = preview?.rows?.filter((r) => r.wins).length ?? 0
  return (
    <form action={action} className="space-y-4" aria-label={policy ? `Publish a new version of ${policy.name}` : 'New branding policy'}>
      {policy && <input type="hidden" name="policy_id" value={policy.id} />}
      {!policy && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <div className="space-y-1.5">
            <Label htmlFor="policy-name">Name</Label>
            <Input id="policy-name" name="name" maxLength={120} required placeholder="For example: Location wallpaper, Mumbai" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="scope-kind">Applies to</Label>
            <Select id="scope-kind" name="scope_kind" value={scopeKind} onChange={(e) => { setScopeKind(e.target.value as ScopeKind); setScopeId(''); setPreview(null) }}>
              {SCOPE_KINDS.map((k) => <option key={k} value={k}>{SCOPE_LABELS[k]}</option>)}
            </Select>
          </div>
          {scopeKind !== 'organization' && (
            <div className="space-y-1.5">
              <Label htmlFor="scope-id">{SCOPE_LABELS[scopeKind]}</Label>
              <Select id="scope-id" name="scope_id" value={scopeId} onChange={(e) => { setScopeId(e.target.value); setPreview(null) }} required>
                <option value="">Choose…</option>
                {choices.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
              </Select>
              {choices.length === 0 && <p className="text-xs text-muted-foreground">Nothing of this kind yet.</p>}
            </div>
          )}
        </div>
      )}
      {policy && <p className="text-sm">Applies to: <span className="font-medium">{policy.scopeLabel}</span> (the scope of a policy never changes; withdraw it and make a new one to move it).</p>}

      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">Mode</legend>
        <label className="flex items-start gap-2 text-sm">
          <input type="radio" name="mode" value="default" defaultChecked={(initial?.mode ?? 'default') === 'default'} className="mt-1" />
          <span><span className="font-medium">Default</span>: applied once for each user; if the user changes it later, Drishti only reports the difference.</span>
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input type="radio" name="mode" value="enforced" defaultChecked={initial?.mode === 'enforced'} className="mt-1" />
          <span><span className="font-medium">Enforced</span>: applied again when the read-back differs, with a back-off, and it stops after 5 tries when something else keeps changing it (reported as a conflict).</span>
        </label>
      </fieldset>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="wallpaper">Wallpaper</Label>
          <Select id="wallpaper" name="wallpaper_asset_id" value={wallpaper} onChange={(e) => setWallpaper(e.target.value)}>
            <option value="">No wallpaper (leave it as it is)</option>
            {assets.map((a) => <option key={a.id} value={a.id}>{a.name} v{a.version} ({a.width} x {a.height})</option>)}
          </Select>
          {wallpaper && (
            // eslint-disable-next-line @next/next/no-img-element -- a signed-in preview of the chosen picture (no public image URL exists)
            <img src={`/api/branding/assets/${wallpaper}`} alt="Preview of the chosen wallpaper" className="mt-2 max-h-40 w-auto rounded border object-contain" />
          )}
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="style">Display style</Label>
          <Select id="style" name="style" defaultValue={initial?.style ?? 'fill'} disabled={!wallpaper}>
            {STYLES.map((s) => <option key={s} value={s}>{STYLE_LABELS[s]}</option>)}
          </Select>
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <div className="space-y-1.5">
          <Label htmlFor="saver">Screensaver</Label>
          <Select id="saver" name="saver" value={saver} onChange={(e) => setSaver(e.target.value)}>
            <option value="">No screensaver setting (leave it as it is)</option>
            {SAVERS.map((s) => <option key={s} value={s}>{SAVER_LABELS[s]}</option>)}
          </Select>
          <p className="text-xs text-muted-foreground">Windows screensavers only. The Photos slideshow route is UNVERIFIED until a Windows lab has run it.</p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="timeout_min">Start after (minutes idle)</Label>
          <Input id="timeout_min" name="timeout_min" type="number" min={1} max={120} step={1} defaultValue={initial?.timeoutMin ?? 10} disabled={!saver} />
        </div>
        <label className="flex items-center gap-2 pt-6 text-sm">
          <input type="checkbox" name="secure" defaultChecked={initial?.secure ?? true} disabled={!saver} />
          On resume, show the sign-in screen
        </label>
      </div>
      {saver === 'photos' && (
        <fieldset className="space-y-1">
          <legend className="text-sm font-medium">Slideshow pictures (1 to 10)</legend>
          <div className="grid gap-1 sm:grid-cols-2">
            {assets.map((a) => (
              <label key={a.id} className="flex items-center gap-2 text-sm">
                <input type="checkbox" name="slideshow" value={a.id} defaultChecked={initial?.slideshow.includes(a.id)} />
                {a.name} v{a.version}
              </label>
            ))}
          </div>
        </fieldset>
      )}
      <div className="space-y-1.5">
        <Label htmlFor="note">Note for this version (optional)</Label>
        <Textarea id="note" name="note" maxLength={500} rows={2} />
      </div>

      <section className="space-y-2 rounded-lg border p-3" aria-labelledby="preview-heading">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id="preview-heading" className="text-sm font-medium">Which computers get this, and which policy wins where</h3>
          <Button type="button" size="sm" variant="outline" disabled={previewing || (scopeKind !== 'organization' && !scopeId)}
            onClick={() => startPreview(async () => setPreview(await previewBrandingScopeAction(scopeKind, scopeKind === 'organization' ? null : scopeId)))}>
            {previewing ? 'Working it out…' : 'Show the effect'}
          </Button>
        </div>
        {preview?.error && <p role="alert" className="text-sm text-destructive">{preview.error}</p>}
        {preview?.rows && (
          <div className="space-y-1">
            <p className="text-sm">{preview.rows.length} enrolled computer(s) in this scope; this policy wins on {wins}. A more specific policy (one computer, then location, cluster, region) wins over it on the others.</p>
            <div className="max-h-64 overflow-auto">
              <table className="w-full text-xs">
                <thead className="text-left text-muted-foreground"><tr><th scope="col" className="px-2 py-1">Computer</th><th scope="col" className="px-2 py-1">Location</th><th scope="col" className="px-2 py-1">Wins now</th><th scope="col" className="px-2 py-1">After publishing</th></tr></thead>
                <tbody>
                  {preview.rows.map((r) => (
                    <tr key={r.endpoint_id} className="border-t">
                      <td className="px-2 py-1">{r.endpoint_name}</td>
                      <td className="px-2 py-1">{r.location_code ?? '—'}</td>
                      <td className="px-2 py-1">{r.current_policy_name ? `${r.current_policy_name} (${SCOPE_LABELS[r.current_scope_kind ?? 'organization']})` : 'No policy'}</td>
                      <td className="px-2 py-1">{r.wins ? 'This policy' : `Still ${r.current_policy_name}`}</td>
                    </tr>
                  ))}
                  {preview.rows.length === 0 && <tr><td colSpan={4} className="px-2 py-2 text-muted-foreground">No enrolled computer in this scope yet. New computers enrolled here get it at their first check-in.</td></tr>}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>

      <div className="space-y-2">
        <OfflineNotice />
        <Button type="submit" disabled={pending || !online}>{pending ? 'Publishing…' : policy ? 'Publish the new version' : 'Publish the policy'}</Button>
        <p className="text-xs text-muted-foreground">Publishing needs a recent sign-in. It is recorded in the audit log (who, where, which version, which picture). A published version never changes.</p>
        {state.error && <p role="alert" className="text-sm text-destructive">{state.error}</p>}
        {state.done && <p role="status" className="text-sm text-emerald-700 dark:text-emerald-300">{state.done}</p>}
      </div>
    </form>
  )
}
