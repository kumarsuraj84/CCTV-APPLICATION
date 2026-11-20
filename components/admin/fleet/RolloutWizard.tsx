'use client'

import { useActionState, useMemo, useState } from 'react'
import Link from 'next/link'
import { createFleetRolloutAction, previewFleetRolloutAction, type FleetFormState, type PreviewState } from '@/lib/actions/admin/fleet'
import { OfflineNotice, useOnline } from '@/components/admin/branding/OfflineNotice'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select } from '@/components/ui/select'
import type { ArtifactDefinition } from '@/lib/fleet/library'

// F-1: the new rollout wizard. 1 an approved library version; 2 its declared parameters (a form generated from the schema: no
// free-form command line); 3 the computers (scope) with a preview of who is included and who is left out and why, and the impact; 4
// when (start, end, maintenance window in a named time zone); 5 canary, batches and stop rules; 6 the plan as it will be approved
// (redacted) and its parameters against the previous rollout of the same item. "Create" submits it for approval by someone else.

type Artifact = { id: string; name: string; version: number; action: string; risk: string; definition: ArtifactDefinition; family_id: string }
type Scope = { kind: 'organization' | 'region' | 'cluster' | 'location' | 'endpoint'; id: string; label: string }

const LINK = 'font-medium text-primary underline-offset-2 hover:underline'
const field = 'space-y-1.5'
const isoLocal = (ms: number) => new Date(ms - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 16)

export function RolloutWizard({ artifacts, scopes, preselect, nowMs }: { artifacts: Artifact[]; scopes: Scope[]; preselect?: { artifactId?: string; endpoints?: string[] }; nowMs: number }) {
  const [preview, previewAction, previewing] = useActionState<PreviewState, FormData>(previewFleetRolloutAction, {})
  const [created, createAction, creating] = useActionState<FleetFormState, FormData>(createFleetRolloutAction, {})
  const online = useOnline()
  const [artifactId, setArtifactId] = useState(preselect?.artifactId ?? artifacts[0]?.id ?? '')
  const [scopeKind, setScopeKind] = useState<Scope['kind']>(preselect?.endpoints?.length ? 'endpoint' : 'location')
  const [windowKind, setWindowKind] = useState<'none' | 'daily' | 'absolute'>('daily')
  const a = useMemo(() => artifacts.find((x) => x.id === artifactId) ?? null, [artifacts, artifactId])
  const now = nowMs

  if (artifacts.length === 0) {
    return <p className="text-sm text-muted-foreground">No approved library version yet. <Link className={LINK} href="/admin/fleet">Add one to the library</Link> and have another administrator review it.</p>
  }
  const choices = scopes.filter((s) => s.kind === scopeKind)
  return (
    <form className="space-y-6" aria-label="New rollout">
      <fieldset className="space-y-3 rounded-xl border bg-card p-4">
        <legend className="px-1 font-medium">1. What</legend>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className={field}>
            <Label htmlFor="rw-title">Title</Label>
            <Input id="rw-title" name="title" required minLength={3} maxLength={120} placeholder="For example: 7-Zip update, Pune locations" />
          </div>
          <div className={field}>
            <Label htmlFor="rw-artifact">Approved library version</Label>
            <Select id="rw-artifact" name="artifact_id" value={artifactId} onChange={(e) => setArtifactId(e.target.value)}>
              {artifacts.map((x) => <option key={x.id} value={x.id}>{x.name} v{x.version} ({x.action}, {x.risk} risk)</option>)}
            </Select>
          </div>
        </div>
      </fieldset>

      <fieldset className="space-y-3 rounded-xl border bg-card p-4">
        <legend className="px-1 font-medium">2. Parameters (declared by the library version)</legend>
        {a && Object.keys(a.definition.params_schema).length === 0 && <p className="text-sm text-muted-foreground">This version takes no parameters.</p>}
        <div className="grid gap-3 sm:grid-cols-2">
          {a && Object.entries(a.definition.params_schema).map(([name, spec]) => (
            <div key={`${a.id}-${name}`} className={field}>
              <Label htmlFor={`p-${name}`}>{spec.label}{spec.required ? '' : ' (optional)'}</Label>
              {spec.type === 'boolean' ? (
                <Select id={`p-${name}`} name={`param_${name}`} defaultValue={spec.default === undefined ? '' : String(spec.default)}>
                  <option value="">—</option><option value="true">Yes</option><option value="false">No</option>
                </Select>
              ) : spec.type === 'string' && spec.enum ? (
                <Select id={`p-${name}`} name={`param_${name}`} defaultValue={spec.default ?? ''}>
                  {!spec.required && <option value="">—</option>}
                  {spec.enum.map((v) => <option key={v} value={v}>{v}</option>)}
                </Select>
              ) : spec.type === 'integer' ? (
                <Input id={`p-${name}`} name={`param_${name}`} type="number" min={spec.min} max={spec.max} step={1} defaultValue={spec.default} required={spec.required} />
              ) : (
                <Input id={`p-${name}`} name={`param_${name}`} maxLength={spec.type === 'string' ? spec.max_length : 100} defaultValue={spec.type === 'string' ? spec.default : undefined} required={spec.required} />
              )}
            </div>
          ))}
        </div>
      </fieldset>

      <fieldset className="space-y-3 rounded-xl border bg-card p-4">
        <legend className="px-1 font-medium">3. Which computers</legend>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className={field}>
            <Label htmlFor="rw-scope-kind">Choose by</Label>
            <Select id="rw-scope-kind" name="scope_kind" value={scopeKind} onChange={(e) => setScopeKind(e.target.value as Scope['kind'])}>
              <option value="location">Location</option><option value="cluster">Cluster</option><option value="region">Region</option>
              <option value="endpoint">Single computers</option><option value="organization">The whole organisation (confirm in the preview)</option>
            </Select>
          </div>
          {scopeKind !== 'organization' && (
            <div className={field}>
              <Label htmlFor="rw-scope">Select one or more</Label>
              <Select id="rw-scope" name="scope_id" multiple size={Math.min(8, Math.max(3, choices.length))} defaultValue={preselect?.endpoints ?? []} wrapperClassName="h-auto">
                {choices.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
              </Select>
            </div>
          )}
        </div>
        <p className="text-xs text-muted-foreground">Only computers you hold the right for, with an agent that verifies signed commands, are included; the preview lists every other one with the reason.</p>
      </fieldset>

      <fieldset className="space-y-3 rounded-xl border bg-card p-4">
        <legend className="px-1 font-medium">4. When</legend>
        <div className="grid gap-3 sm:grid-cols-3">
          <div className={field}><Label htmlFor="rw-nb">Not before</Label><Input id="rw-nb" name="not_before" type="datetime-local" defaultValue={isoLocal(now)} required /></div>
          <div className={field}><Label htmlFor="rw-exp">Ends (nothing new after this; at most 30 days)</Label><Input id="rw-exp" name="expires_at" type="datetime-local" defaultValue={isoLocal(now + 7 * 86_400_000)} required /></div>
          <div className={field}><Label htmlFor="rw-tz">Offset of these times</Label><Input id="rw-tz" name="tz_offset" defaultValue="+05:30" pattern="^([+-]\d{2}:\d{2}|Z)$" required /></div>
          <div className={field}>
            <Label htmlFor="rw-wk">Maintenance window</Label>
            <Select id="rw-wk" name="window_kind" value={windowKind} onChange={(e) => setWindowKind(e.target.value as typeof windowKind)}>
              <option value="daily">Every day in a time zone</option><option value="absolute">One period</option><option value="none">Any time</option>
            </Select>
          </div>
          {windowKind === 'daily' && (
            <>
              <div className={field}><Label htmlFor="rw-wz">Time zone (IANA)</Label><Input id="rw-wz" name="window_zone" defaultValue="Asia/Kolkata" required /></div>
              <div className="grid grid-cols-2 gap-2">
                <div className={field}><Label htmlFor="rw-ws">From</Label><Input id="rw-ws" name="window_start" defaultValue="22:00" pattern="^\d{2}:\d{2}$" required /></div>
                <div className={field}><Label htmlFor="rw-we">To</Label><Input id="rw-we" name="window_end" defaultValue="06:00" pattern="^\d{2}:\d{2}$" required /></div>
              </div>
            </>
          )}
          {windowKind === 'absolute' && (
            <>
              <div className={field}><Label htmlFor="rw-was">Start (with offset)</Label><Input id="rw-was" name="window_abs_start" placeholder="2026-11-22T22:00:00+05:30" required /></div>
              <div className={field}><Label htmlFor="rw-wae">End (with offset)</Label><Input id="rw-wae" name="window_abs_end" placeholder="2026-11-23T06:00:00+05:30" required /></div>
            </>
          )}
        </div>
      </fieldset>

      <fieldset className="space-y-3 rounded-xl border bg-card p-4">
        <legend className="px-1 font-medium">5. Canary, batches and stop rules</legend>
        <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-4">
          <div className={field}>
            <Label htmlFor="rw-cm">Canary</Label>
            <Select id="rw-cm" name="canary_mode" defaultValue="first_n"><option value="first_n">First computers</option><option value="per_location">Per location</option><option value="none">No canary</option></Select>
          </div>
          <div className={field}><Label htmlFor="rw-cc">Canary computers</Label><Input id="rw-cc" name="canary_count" type="number" min={1} max={50} defaultValue={1} /></div>
          <div className={field}><Label htmlFor="rw-cs">Canary soak (minutes)</Label><Input id="rw-cs" name="canary_soak_min" type="number" min={0} max={1440} defaultValue={30} /></div>
          <div className={field}><Label htmlFor="rw-bs">Batch size</Label><Input id="rw-bs" name="batch_size" type="number" min={1} max={500} defaultValue={10} /></div>
          <div className={field}><Label htmlFor="rw-gc">At once, overall</Label><Input id="rw-gc" name="global_concurrency" type="number" min={1} max={500} defaultValue={10} /></div>
          <div className={field}><Label htmlFor="rw-lc">At once, per location</Label><Input id="rw-lc" name="per_location_concurrency" type="number" min={1} max={50} defaultValue={2} /></div>
          <div className={field}><Label htmlFor="rw-bw">Wait between batches (minutes)</Label><Input id="rw-bw" name="batch_soak_min" type="number" min={0} max={1440} defaultValue={10} /></div>
          <div className={field}><Label htmlFor="rw-sf">Stop after failures</Label><Input id="rw-sf" name="stop_after_failures" type="number" min={1} max={1000} defaultValue={3} /></div>
          <div className={field}><Label htmlFor="rw-sp">Stop at failure %</Label><Input id="rw-sp" name="stop_after_failure_pct" type="number" min={0} max={100} defaultValue={20} /></div>
          <div className={field}><Label htmlFor="rw-sc">Stop after failures in a row</Label><Input id="rw-sc" name="stop_after_consecutive" type="number" min={1} max={100} defaultValue={2} /></div>
          <div className={field}><Label htmlFor="rw-ma">Tries per computer</Label><Input id="rw-ma" name="max_attempts" type="number" min={1} max={5} defaultValue={2} /></div>
          <div className={field}>
            <Label htmlFor="rw-risk">Risk (never below the library version&apos;s)</Label>
            <Select id="rw-risk" name="risk" defaultValue={a?.risk ?? 'medium'}><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option></Select>
          </div>
        </div>
      </fieldset>

      <div className="space-y-2">
        <OfflineNotice />
        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="outline" formAction={previewAction} disabled={previewing || !online}>{previewing ? 'Working out…' : 'Preview computers and plan'}</Button>
          <Button type="submit" formAction={createAction} disabled={creating || !online || !preview.plan}>{creating ? 'Creating…' : 'Create and ask for approval'}</Button>
        </div>
        {!preview.plan && <p className="text-xs text-muted-foreground">Preview first: you create exactly what you saw.</p>}
        {(preview.error || created.error) && <p role="alert" className="text-sm text-destructive">{created.error ?? preview.error}</p>}
        {[...(created.issues ?? []), ...(preview.issues ?? [])].length > 0 && <ul className="list-disc pl-5 text-sm text-destructive">{[...(created.issues ?? []), ...(preview.issues ?? [])].map((i) => <li key={i}>{i}</li>)}</ul>}
        {created.error && created.id && <p className="text-sm"><Link className={LINK} href={`/admin/fleet/rollouts/${created.id}`}>Open the rollout to confirm it</Link></p>}
        {created.done && <p role="status" className="text-sm text-emerald-700 dark:text-emerald-300">{created.done} <Link className={LINK} href={`/admin/fleet/rollouts/${created.id}`}>Open the rollout</Link></p>}
      </div>

      {preview.plan !== undefined && (
        <section aria-labelledby="pv-heading" className="space-y-3 rounded-xl border bg-card p-4">
          <h2 id="pv-heading" className="font-medium">6. Preview</h2>
          <input type="hidden" name="preview_digest" value={preview.digest ?? ''} />
          <p className="text-sm">Effective risk at least <strong>{preview.effectiveRisk}</strong>. {preview.impact?.join(' ')}</p>
          <div className="grid gap-3 md:grid-cols-2">
            <div>
              <h3 className="text-sm font-medium">Included ({preview.included?.length ?? 0})</h3>
              <p className="text-xs text-muted-foreground">Tick a computer to leave it out, then preview again.</p>
              <ul className="max-h-64 overflow-auto text-sm">
                {(preview.included ?? []).map((c) => (
                  <li key={c.id}><label className="flex items-start gap-2"><input type="checkbox" name="exclude" value={c.id} className="mt-1" aria-label={`Leave out ${c.name}`} />{c.name}</label></li>
                ))}
              </ul>
            </div>
            <div>
              <h3 className="text-sm font-medium">Left out ({preview.excluded?.length ?? 0})</h3>
              <ul className="max-h-64 overflow-auto text-sm">
                {(preview.excluded ?? []).map((c) => (
                  <li key={c.id}>
                    <label className="flex items-start gap-2"><input type="checkbox" name="exclude" value={c.id} defaultChecked className="mt-1" aria-label={`Keep ${c.name} left out`} />{c.name}: <span className="text-muted-foreground">{c.reasons.join('; ')}</span></label>
                  </li>
                ))}
              </ul>
            </div>
          </div>
          <details>
            <summary className="cursor-pointer text-sm font-medium">The plan as it will be approved (parameters named like secrets are redacted; values are checked)</summary>
            <pre className="mt-2 max-h-96 overflow-auto rounded bg-muted p-2 text-xs">{JSON.stringify(preview.plan, null, 2)}</pre>
          </details>
        </section>
      )}
    </form>
  )
}
