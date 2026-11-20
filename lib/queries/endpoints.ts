import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/types/database'
import { fetchAll } from '@/lib/supabase/fetch-all'

// E-1: what the Endpoints screens read, ALWAYS through the person's own sign-in (row-level security: only the endpoints of the assets
// of their IT view; camera-only people get nothing). tests/integration/agent-enrolment-db.test.ts runs these exact reads as people.

type Client = SupabaseClient<Database>

export type EndpointRow = {
  asset_id: string; state: string; agent_version: string | null; os_caption: string | null; os_build: string | null; computer_name: string | null
  form_factor: string; last_checkin_at: string | null; next_checkin_sec: number; enrolled_at: string; credential_generation: number
  rotation_requested_at: string | null
  assets: { name: string; location_id: string | null; locations: { code: string; name: string } | null } | null
}

const LIST = 'asset_id, state, agent_version, os_caption, os_build, computer_name, form_factor, last_checkin_at, next_checkin_sec, enrolled_at, credential_generation, rotation_requested_at, assets:assets!endpoints_asset_fk(name, location_id, locations:locations!assets_location_fk(code, name))'

export async function listEndpoints(rls: Client): Promise<EndpointRow[]> {
  return (await fetchAll((from, to) => rls.from('endpoints').select(LIST).order('enrolled_at', { ascending: false }).order('asset_id').range(from, to))) as unknown as EndpointRow[]
}

export type EndpointDetail = EndpointRow & {
  revoked_at: string | null; revoke_reason: string | null; credential_rotated_at: string | null; last_inventory_at: string | null; latest: unknown
  /** F-1: the agent holds the signing keys (it can verify signed commands). */
  fleet_ready_at: string | null
}
export type CheckinRow = { id: string; received_at: string; seq: number; agent_version: string | null; credential_generation: number; telemetry_kind: string | null; telemetry_outcome: string }

const DETAIL = `${LIST}, revoked_at, revoke_reason, credential_rotated_at, last_inventory_at, latest, fleet_ready_at`

/** One endpoint and its recent check-ins, or null when the person may not see it (or it does not exist: the same answer). */
export async function endpointDetail(rls: Client, id: string): Promise<{ endpoint: EndpointDetail; checkins: CheckinRow[] } | null> {
  const { data, error } = await rls.from('endpoints').select(DETAIL).eq('asset_id', id).maybeSingle()
  if (error || !data) return null
  const { data: checkins } = await rls.from('endpoint_checkins').select('id, received_at, seq, agent_version, credential_generation, telemetry_kind, telemetry_outcome')
    .eq('endpoint_id', id).order('received_at', { ascending: false }).limit(50)
  return { endpoint: data as unknown as EndpointDetail, checkins: (checkins ?? []) as CheckinRow[] }
}
