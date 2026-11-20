// F-1: what the fleet screens read, always through the PERSON's own client (row-level security: holders of a fleet capability see the
// library, rollouts, approvals and events of their organisation, and the jobs of the computers their fleet capabilities cover).
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/types/database'
import { summarize, type RolloutSummary } from '@/lib/jobs/planner'
import { isTerminalRollout } from '@/lib/jobs/machines'
import type { Job, JobEvent, Rollout } from '@/lib/jobs/types'
import type { ArtifactDefinition } from '@/lib/fleet/library'

type Client = SupabaseClient<Database>
// The generated types know these tables; a narrow cast keeps the selects readable.
const from = (c: Client, t: string) => (c as unknown as SupabaseClient).from(t)

export type ArtifactListRow = {
  id: string; family_id: string; version: number; name: string; description: string | null; action: string; package_type: string; file_name: string | null
  size_bytes: number; sha256: string; risk: string; status: string; created_by: string; created_at: string; reviewed_by: string | null; reviewed_at: string | null
  review_note: string | null; rollback_family_id: string | null; definition: ArtifactDefinition; definition_sha256: string
}

export async function listArtifacts(person: Client): Promise<{ rows: ArtifactListRow[]; error: string | null }> {
  const { data, error } = await from(person, 'fleet_artifacts')
    .select('id, family_id, version, name, description, action, package_type, file_name, size_bytes, sha256, risk, status, created_by, created_at, reviewed_by, reviewed_at, review_note, rollback_family_id, definition, definition_sha256')
    .order('name').order('version', { ascending: false }).limit(500)
  return { rows: (data as unknown as ArtifactListRow[] | null) ?? [], error: error ? 'The library could not be read.' : null }
}

export async function artifactById(person: Client, id: string): Promise<ArtifactListRow | null> {
  const { data } = await from(person, 'fleet_artifacts')
    .select('id, family_id, version, name, description, action, package_type, file_name, size_bytes, sha256, risk, status, created_by, created_at, reviewed_by, reviewed_at, review_note, rollback_family_id, definition, definition_sha256')
    .eq('id', id).maybeSingle()
  return (data as unknown as ArtifactListRow | null) ?? null
}

export type RolloutListRow = { id: string; title: string; state: string; kind: string; artifact: string; targets: number; created_at: string; effective_risk: string; finished: boolean }

export async function listRollouts(person: Client, orgId: string): Promise<{ rows: RolloutListRow[]; error: string | null }> {
  const { data, error } = await from(person, 'fleet_rollouts').select('id, state, record, created_at').eq('ns', `org:${orgId}`).order('seq', { ascending: false }).limit(200)
  const rows = ((data as { id: string; state: string; record: Rollout; created_at: string }[] | null) ?? []).map((r) => ({
    id: r.id, title: r.record.title, state: r.state, kind: r.record.plan.kind, artifact: `${r.record.plan.artifact.id.slice(0, 8)} v${r.record.plan.artifact.version}`,
    targets: r.record.targets.length, created_at: r.created_at, effective_risk: r.record.effective_risk, finished: isTerminalRollout(r.record.state),
  }))
  return { rows, error: error ? 'The rollouts could not be read.' : null }
}

export type LedgerRow = { id: string; approver: string; decision: string; subject: string; revision: number; aal2: boolean; at: string; note: string | null }

export type RolloutDetail = {
  rollout: Rollout
  jobs: Job[]
  events: JobEvent[]
  approvals: LedgerRow[]
  summary: RolloutSummary
  names: Record<string, string>
  people: Record<string, string>
  previousParams: Record<string, unknown> | null
}

/** null: no such rollout (or not visible); 'error': it could not be read (review M-12: shown as an error, never as "not found"). */
export async function rolloutDetail(person: Client, orgId: string, id: string): Promise<RolloutDetail | null | 'error'> {
  const ns = `org:${orgId}`
  const { data: r, error } = await from(person, 'fleet_rollouts').select('record').eq('ns', ns).eq('id', id).maybeSingle()
  if (error) return 'error'
  if (!r) return null
  const rollout = (r as { record: Rollout }).record
  const [jobsRes, eventsRes, apprRes] = await Promise.all([
    from(person, 'fleet_jobs').select('record').eq('ns', ns).eq('rollout_id', id).order('ord').limit(5000),
    from(person, 'fleet_events').select('record').eq('ns', ns).eq('rollout_id', id).order('seq', { ascending: false }).limit(300),
    from(person, 'fleet_approvals').select('id, approver, decision, subject, revision, aal2, at, note').eq('ns', ns).eq('rollout_id', id).order('at'),
  ])
  if (jobsRes.error || eventsRes.error || apprRes.error) return 'error'
  const jobs = ((jobsRes.data as { record: Job }[] | null) ?? []).map((x) => x.record)
  const events = ((eventsRes.data as { record: JobEvent }[] | null) ?? []).map((x) => x.record)
  const approvals = (apprRes.data as LedgerRow[] | null) ?? []
  const targetIds = [...new Set([...rollout.targets.map((t) => t.target_id), ...rollout.excluded.map((e) => e.target_id)])]
  const names: Record<string, string> = {}
  for (let i = 0; i < targetIds.length; i += 200) {
    const { data } = await person.from('endpoints').select('asset_id, computer_name').in('asset_id', targetIds.slice(i, i + 200))
    for (const e of (data as { asset_id: string; computer_name: string | null }[] | null) ?? []) names[e.asset_id] = e.computer_name ?? e.asset_id.slice(0, 8)
  }
  const personIds = [...new Set([rollout.created_by, ...approvals.map((a) => a.approver), ...rollout.authors].filter((x) => /^[0-9a-f-]{36}$/.test(x)))]
  const people: Record<string, string> = {}
  if (personIds.length) {
    const { data } = await person.from('profiles').select('id, full_name').in('id', personIds)
    for (const p of (data as { id: string; full_name: string }[] | null) ?? []) people[p.id] = p.full_name
  }
  // The redacted diff: this rollout's parameters against the previous rollout of the same library item.
  let previousParams: Record<string, unknown> | null = null
  if (rollout.plan.supersedes_key) {
    const { data: prev } = await from(person, 'fleet_rollouts').select('record').eq('ns', ns).lt('seq', rollout.seq)
      .eq('record->plan->>supersedes_key', rollout.plan.supersedes_key).order('seq', { ascending: false }).limit(1).maybeSingle()
    previousParams = ((prev as { record: Rollout } | null)?.record.plan.params as Record<string, unknown> | undefined) ?? null
  }
  return { rollout, jobs, events, approvals, summary: summarize(rollout, jobs), names, people, previousParams }
}

export type EndpointJobRow = { job: Job; title: string; kind: string; rollout_state: string }

/** The fleet job history of one computer (newest first). */
export async function endpointJobs(person: Client, orgId: string, endpointId: string): Promise<EndpointJobRow[]> {
  const ns = `org:${orgId}`
  const { data } = await from(person, 'fleet_jobs').select('record, rollout_id').eq('ns', ns).eq('target_id', endpointId).order('rollout_seq', { ascending: false }).limit(50)
  const jobs = ((data as { record: Job; rollout_id: string }[] | null) ?? [])
  if (jobs.length === 0) return []
  const { data: rs } = await from(person, 'fleet_rollouts').select('id, state, record').eq('ns', ns).in('id', [...new Set(jobs.map((j) => j.rollout_id))])
  const byId = new Map(((rs as { id: string; state: string; record: Rollout }[] | null) ?? []).map((r) => [r.id, r]))
  return jobs.map((j) => ({ job: j.record, title: byId.get(j.rollout_id)?.record.title ?? 'a rollout you cannot see', kind: byId.get(j.rollout_id)?.record.plan.kind ?? '', rollout_state: byId.get(j.rollout_id)?.state ?? '' }))
}
