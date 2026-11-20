import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/types/database'
import { SCOPE_LABELS, type ScopeKind } from '@/lib/branding/protocol'
import { fetchAll } from '@/lib/supabase/fetch-all'

// W-1: the names of the places a branding policy can apply to (the scope picker and the policy lists). Names of the organisation's
// own regions, clusters, locations and enrolled computers only; read with the service key for the page's organisation (the policies
// and states themselves are read as the person: lib/branding/queries.ts).

type Admin = SupabaseClient<Database>
export type ScopeOption = { kind: ScopeKind; id: string; label: string; archived: boolean }
export type ScopeCatalogue = { options: ScopeOption[]; byKey: Map<string, ScopeOption> }

export async function scopeCatalogue(admin: Admin, orgId: string): Promise<ScopeCatalogue> {
  const [regions, clusters, locations, endpoints] = await Promise.all([
    fetchAll((from, to) => admin.from('regions').select('id, code, name, archived_at').eq('org_id', orgId).order('code').order('id').range(from, to)),
    fetchAll((from, to) => admin.from('clusters').select('id, code, name, archived_at').eq('org_id', orgId).order('code').order('id').range(from, to)),
    fetchAll((from, to) => admin.from('locations').select('id, code, name, archived_at').eq('org_id', orgId).order('code').order('id').range(from, to)),
    fetchAll((from, to) => admin.from('endpoints').select('asset_id, computer_name, state, assets:assets!endpoints_asset_fk(name, archived_at)').eq('org_id', orgId).order('asset_id').range(from, to)),
  ])
  const options: ScopeOption[] = [{ kind: 'organization', id: orgId, label: SCOPE_LABELS.organization, archived: false }]
  for (const r of regions as { id: string; code: string; name: string; archived_at: string | null }[]) options.push({ kind: 'region', id: r.id, label: `${r.code} · ${r.name}`, archived: !!r.archived_at })
  for (const c of clusters as { id: string; code: string; name: string; archived_at: string | null }[]) options.push({ kind: 'cluster', id: c.id, label: `${c.code} · ${c.name}`, archived: !!c.archived_at })
  for (const l of locations as { id: string; code: string; name: string; archived_at: string | null }[]) options.push({ kind: 'location', id: l.id, label: `${l.code} · ${l.name}`, archived: !!l.archived_at })
  for (const e of endpoints as unknown as { asset_id: string; computer_name: string | null; state: string; assets: { name: string; archived_at: string | null } | null }[]) {
    options.push({ kind: 'endpoint', id: e.asset_id, label: e.assets?.name ?? e.computer_name ?? 'Computer', archived: e.state !== 'active' || !!e.assets?.archived_at })
  }
  return { options, byKey: new Map(options.map((o) => [`${o.kind}:${o.id}`, o])) }
}

export function scopeName(cat: ScopeCatalogue, kind: ScopeKind, id: string): string {
  if (kind === 'organization') return SCOPE_LABELS.organization
  const o = cat.byKey.get(`${kind}:${id}`)
  return o ? `${SCOPE_LABELS[kind]}: ${o.label}${o.archived ? ' (archived)' : ''}` : `${SCOPE_LABELS[kind]}: not found`
}
