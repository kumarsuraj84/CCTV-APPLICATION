import {
  AGENT_BODY_LIMIT, AGENT_ERRORS, AGENT_PROTOCOL, checkinRequest, clientIpOf, documentHash, enrolRequest, newSecret, parseBearer, secretHash,
  serverTime, tokenHash, type AgentErrorKind, type CheckinResponse, type EnrolResponse,
} from '@/lib/agent/protocol'
import { telemetryProblems } from '@/lib/agent/telemetry-schema'
import { isProductionMode } from '@/lib/runtime-mode'
import type { HitAnswer, LimitName } from '@/lib/rate-limit-shared'
import { readBodyCapped } from '@/lib/web/body-limit'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/types/database'

// E-1: what the two agent routes do (app/api/agent/enrol, app/api/agent/checkin), with the database, the limiter and the clock passed
// in so the unit tests and the simulator drive exactly this code. Machine authentication only: the device's bearer credential is the
// only thing that identifies it; cookies are never read (the proxy also removes them before the route sees the request).
//
// Rules: a body is read up to 256 KB and no further; every answer is one of AGENT_ERRORS or the documented success body; a log line
// names the event and a reason word only (never a secret, a token, an address or a database message); the device credential is
// checked by the database on every request (no cache), so a revocation counts from the very next request.

type RpcResult = { data: unknown; error: { code?: string; message?: string } | null }
export type AgentDb = { rpc(fn: string, args: Record<string, unknown>): PromiseLike<RpcResult> }

/** A supabase-js client (the agent_service one) as the small interface above. */
export function asAgentDb(client: SupabaseClient<Database>): AgentDb {
  return { rpc: (fn, args) => client.rpc(fn as never, args as never) as unknown as PromiseLike<RpcResult> }
}
export type AgentDeps = {
  /** The agent_service client (createAgentClient). */
  db: () => AgentDb
  limiter: { hit(name: LimitName, subject: string): Promise<HitAnswer> }
  env?: Record<string, string | undefined>
  now?: () => number
  log?: (entry: { event: string; reason?: string; endpoint?: string; paths?: string[]; code?: string }) => void
}

const HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Type': 'application/json' }

function fail(kind: AgentErrorKind, retryAfterSec?: number): Response {
  const e = AGENT_ERRORS[kind]
  const headers: Record<string, string> = { ...HEADERS }
  if (retryAfterSec) headers['Retry-After'] = String(Math.max(1, Math.min(3600, Math.ceil(retryAfterSec))))
  return new Response(JSON.stringify({ error: e.error }), { status: e.status, headers })
}
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: HEADERS })

const isJson = (request: Request) => /^application\/json(\s*;|$)/i.test(request.headers.get('content-type') ?? '')

/** The limits in front of the work: per known client address (all agent requests), then the route's own. Null = go ahead. */
async function limited(deps: AgentDeps, checks: [LimitName, string | null][]): Promise<Response | null> {
  for (const [name, subject] of checks) {
    if (subject === null) continue
    const a = await deps.limiter.hit(name, subject)
    if (!a.allowed) return a.reason === 'unavailable' ? fail('unavailable', a.retryAfterSec) : fail('slow_down', a.retryAfterSec)
  }
  return null
}

async function readJson(request: Request): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  if (!isJson(request)) return { ok: false, response: fail('media_type') }
  const text = await readBodyCapped(request, AGENT_BODY_LIMIT)
  if (text === null) return { ok: false, response: fail('too_large') }
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false, response: fail('bad_request') }
  }
}

const INVENTORY_SECTIONS = ['host', 'os', 'hardware', 'software'] as const
function missingInventorySections(doc: unknown): string[] | null {
  const o = doc as Record<string, unknown>
  const missing = INVENTORY_SECTIONS.filter((s) => !(s in o))
  return missing.length ? missing : null
}

const row = (data: unknown): Record<string, unknown> | null =>
  data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : null

export async function handleEnrol(request: Request, deps: AgentDeps): Promise<Response> {
  const log = deps.log ?? (() => {})
  const now = deps.now ?? Date.now
  try {
    const ip = clientIpOf(request.headers, deps.env)
    // E-1 fix round 1 (review I-4): per known address only. A global count could be used up by anybody without a token and would then
    // block every real installer; the token's 256 bits make guessing pointless, and every refusal is audited when the token exists.
    const slow = await limited(deps, [['agent_address', ip], ['agent_enrol', ip]])
    if (slow) return slow
    const body = await readJson(request)
    if (!body.ok) return body.response
    const parsed = enrolRequest.safeParse(body.value)
    if (!parsed.success) return fail('bad_request')
    const r = parsed.data
    const secret = newSecret()
    const { data, error } = await deps.db().rpc('agent_enrol', {
      p_token_hash: tokenHash(r.token), p_secret_hash: secretHash(secret), p_computer_name: r.computer_name, p_agent_version: r.agent_version,
      p_os_caption: r.os_caption ?? null, p_form_factor: r.form_factor ?? null, p_location_code: r.location_code ?? null,
    })
    if (error) {
      log({ event: 'agent_enrol_failed', code: error.code ?? 'error' })
      return fail('unavailable', 30)
    }
    const res = row(data)
    if (!res || res.ok !== true || typeof res.endpoint_id !== 'string') {
      // One answer for an unknown, used, revoked or expired token and a wrong location (the database audits the reason).
      log({ event: 'agent_enrol_refused' })
      return fail('enrol_refused')
    }
    log({ event: 'agent_enrolled', endpoint: res.endpoint_id })
    const out: EnrolResponse = {
      protocol: AGENT_PROTOCOL, endpoint_id: res.endpoint_id, secret, credential_generation: 1,
      next_checkin_sec: Number(res.next_checkin_sec) || 300, environment: isProductionMode(deps.env ?? process.env) ? 'production' : 'development',
      server_time: serverTime(now()),
    }
    return ok(out)
  } catch (e) {
    log({ event: 'agent_enrol_failed', code: e instanceof Error ? e.name : 'error' })
    return fail('unavailable', 30)
  }
}

export async function handleCheckin(request: Request, deps: AgentDeps): Promise<Response> {
  const log = deps.log ?? (() => {})
  const now = deps.now ?? Date.now
  try {
    const ip = clientIpOf(request.headers, deps.env)
    const slow = await limited(deps, [['agent_address', ip]])
    if (slow) return slow
    const who = parseBearer(request.headers.get('authorization'))
    if (!who) {
      const over = await limited(deps, [['agent_auth_failed', ip]])
      return over ?? fail('unauthorised')
    }
    const db = deps.db()
    const hash = secretHash(who.secret)
    const auth = await db.rpc('agent_authenticate', { p_endpoint: who.endpointId, p_secret_hash: hash })
    if (auth.error) {
      log({ event: 'agent_checkin_failed', code: auth.error.code ?? 'error' })
      return fail('unavailable', 30)
    }
    if (row(auth.data)?.ok !== true) {
      log({ event: 'agent_checkin_refused', reason: 'credential' })
      const over = await limited(deps, [['agent_auth_failed', ip]])
      return over ?? fail('unauthorised')
    }
    const device = await limited(deps, [['agent_checkin', who.endpointId]])
    if (device) return device
    // The body is read only for a device that proved who it is (a stranger cannot make the server read 256 KB).
    const body = await readJson(request)
    if (!body.ok) return body.response

    const parsed = checkinRequest.safeParse(body.value)
    if (!parsed.success) {
      log({ event: 'agent_checkin_refused', reason: 'request', endpoint: who.endpointId })
      return fail('bad_request')
    }
    const r = parsed.data
    let doc: unknown = null
    if (r.telemetry) {
      if (documentHash(r.telemetry.document) !== r.telemetry.sha256) {
        log({ event: 'agent_telemetry_refused', reason: 'hash', endpoint: who.endpointId })
        return fail('bad_request')
      }
      try {
        doc = JSON.parse(r.telemetry.document)
      } catch {
        log({ event: 'agent_telemetry_refused', reason: 'json', endpoint: who.endpointId })
        return fail('bad_request')
      }
      // Review M-9: a document called a full inventory carries the inventory sections (each may be null when it could not be read).
      const problems = telemetryProblems(doc) ?? (r.telemetry.kind === 'inventory' ? missingInventorySections(doc) : null)
      if (problems) {
        // The paths only (a value can be a computer name or a serial number).
        log({ event: 'agent_telemetry_refused', reason: 'schema', endpoint: who.endpointId, paths: problems })
        return fail('bad_request')
      }
    }
    const { data, error } = await db.rpc('agent_checkin', {
      p_endpoint: who.endpointId, p_secret_hash: hash, p_journal: r.journal_id, p_seq: r.seq, p_agent_version: r.agent_version,
      p_kind: r.telemetry?.kind ?? null, p_doc: doc, p_doc_sha256: r.telemetry?.sha256 ?? null,
      p_doc_size: r.telemetry ? Buffer.byteLength(r.telemetry.document, 'utf8') : null,
    })
    if (error) {
      log({ event: 'agent_checkin_failed', code: error.code ?? 'error', endpoint: who.endpointId })
      // 22023 a refused argument; 22007/22008 a date the database cannot read (fix round 1, review I-1): never retried by the agent.
      return ['22023', '22007', '22008'].includes(error.code ?? '') ? fail('bad_request') : fail('unavailable', 30)
    }
    const res = row(data)
    if (!res || res.ok !== true) {
      // Revoked between the two calls: refused like any bad credential.
      log({ event: 'agent_checkin_refused', reason: 'credential', endpoint: who.endpointId })
      return fail('unauthorised')
    }
    const out: CheckinResponse = {
      protocol: AGENT_PROTOCOL, accepted: true, duplicate: res.duplicate === true,
      telemetry: (['stored', 'duplicate', 'stale', 'none'] as const).find((t) => t === res.telemetry) ?? 'none',
      next_checkin_sec: Math.min(3600, Math.max(60, Number(res.next_checkin_sec) || 300)),
      inventory_due: res.inventory_due === true,
      commands: [],
      server_time: serverTime(now()),
    }
    if (res.rotation_due === true) {
      const fresh = newSecret()
      const rot = await db.rpc('agent_rotate', { p_endpoint: who.endpointId, p_secret_hash: hash, p_new_hash: secretHash(fresh) })
      const rr = row(rot.data)
      if (!rot.error && rr?.ok === true && rr.rotated === true && typeof rr.generation === 'number') {
        out.rotation = { secret: fresh, generation: rr.generation }
        log({ event: 'agent_credential_rotated', endpoint: who.endpointId })
      } else if (rot.error) {
        // The check-in itself is stored; the rotation is offered again at the next one.
        log({ event: 'agent_rotation_failed', code: rot.error.code ?? 'error', endpoint: who.endpointId })
      }
    }
    return ok(out)
  } catch (e) {
    log({ event: 'agent_checkin_failed', code: e instanceof Error ? e.name : 'error' })
    return fail('unavailable', 30)
  }
}
