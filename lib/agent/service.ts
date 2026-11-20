import { createHash } from 'node:crypto'
import {
  AGENT_BODY_LIMIT, AGENT_ERRORS, AGENT_PROTOCOL, checkinRequest, clientIpOf, documentHash, enrolRequest, newSecret, parseBearer, secretHash,
  serverTime, tokenHash, type AgentErrorKind, type CheckinResponse, type EnrolResponse,
} from '@/lib/agent/protocol'
import { telemetryProblems } from '@/lib/agent/telemetry-schema'
import { assetRequest, sanitiseBrandingReport } from '@/lib/branding/protocol'
import { FLEET_FEATURE, sanitiseFleet, type FleetDownload } from '@/lib/fleet/agent-protocol'
import type { KeyMessage, PublicKeyInfo, SignedCommand } from '@/lib/fleet/envelope'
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
  /** W-1 fix round 1 (review M-6): image downloads served at the same time by this process (default ASSET_CONCURRENCY). */
  assetConcurrency?: number
}

/** About 4 x 50 MB of transient memory at the 10 MB image limit (base64 through PostgREST, decoded here); more wait for a later check-in. */
export const ASSET_CONCURRENCY = 4
let assetsInFlight = 0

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
    // F-1: the signer's public keys at enrolment (the same TLS channel and the credential just issued). A failure here never fails the
    // enrolment: the agent then receives them in its first fleet check-in.
    const keys = await deps.db().rpc('agent_fleet_exchange', { p_endpoint: res.endpoint_id, p_secret_hash: secretHash(secret), p_reports: [], p_has_keys: false, p_key_ids: [] })
    const kr = row(keys.data)
    if (!keys.error && kr?.ok === true && Array.isArray(kr.keys)) out.signing_keys = kr.keys as PublicKeyInfo[]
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
    // W-1: the PC's apply results first (so the hint below sees a verification), then its desired branding state. A failure here never
    // fails the check-in (it is stored): the answer then has no `branding` field and the PC keeps working from its local cache.
    // Fix round 1 (review C-1): the report is checked entry by entry; a bad entry is dropped and logged, never the check-in.
    if (r.branding_report !== undefined) {
      const { report, dropped } = sanitiseBrandingReport(r.branding_report)
      if (dropped > 0 || !report) log({ event: 'agent_branding_report_refused', reason: report ? 'entries' : 'report', endpoint: who.endpointId, code: String(dropped) })
      if (report) {
        const rep = await db.rpc('agent_branding_report', { p_endpoint: who.endpointId, p_secret_hash: hash, p_report: report })
        if (rep.error) log({ event: 'agent_branding_report_failed', code: rep.error.code ?? 'error', endpoint: who.endpointId })
      }
    }
    // Fix round 1 (review I-5): only an agent that declares the branding feature gets the desired state (an E-1 agent would never stage
    // it, so it would sit in "downloading" and be told to check in every minute).
    // Fix round 2 (re-review N-1): the W-1 agent says so in the X-Drishti-Features header (an E-1 server ignores a header; its strict schema
    // would refuse a body field). The body field stays accepted.
    const declared = (request.headers.get('x-drishti-features') ?? '').split(',').map((s) => s.trim().toLowerCase())
    const brandingAgent = declared.includes('branding') || r.features?.includes('branding') === true
    const desired = brandingAgent ? await db.rpc('agent_branding_desired', { p_endpoint: who.endpointId, p_secret_hash: hash }) : null
    const want = row(desired?.data)
    if (desired && !desired.error && want?.ok === true) {
      out.branding = (want.branding ?? null) as CheckinResponse['branding']
      const hint = Number(want.checkin_hint_sec)
      // While a rollout is open for this PC: check in at the organisation's delivery target (never below 60 s).
      if (Number.isFinite(hint) && hint >= 60) out.next_checkin_sec = Math.min(out.next_checkin_sec, Math.max(60, hint))
    } else if (desired?.error) {
      log({ event: 'agent_branding_desired_failed', code: desired.error.code ?? 'error', endpoint: who.endpointId })
    }
    // F-1: signed commands and read-only requests for an agent that declares the fleet feature (its reports in, in the same exchange).
    // A failure here never fails the check-in: the reports stay in the agent's journal and are sent again.
    const fleetAgent = declared.includes(FLEET_FEATURE) || r.features?.includes('fleet') === true
    if (fleetAgent) {
      const { upload, dropped, dropIds } = sanitiseFleet(r.fleet)
      if (dropped > 0) log({ event: 'agent_fleet_report_refused', reason: 'entries', endpoint: who.endpointId, code: String(dropped) })
      const ex = await db.rpc('agent_fleet_exchange', {
        p_endpoint: who.endpointId, p_secret_hash: hash, p_reports: upload?.reports ?? [], p_has_keys: upload?.has_keys === true, p_key_ids: upload?.key_ids ?? [],
      })
      const fx = row(ex.data)
      if (!ex.error && fx?.ok === true) {
        out.commands = (Array.isArray(fx.commands) ? fx.commands : []) as SignedCommand[]
        const fleet: FleetDownload = {
          acked: [...(Array.isArray(fx.acked) ? (fx.acked as string[]) : []), ...dropIds],
          withdrawn: Array.isArray(fx.withdrawn) ? (fx.withdrawn as string[]) : [],
          requests: (Array.isArray(fx.requests) ? fx.requests : []) as FleetDownload['requests'],
          keys: Array.isArray(fx.keys) ? (fx.keys as PublicKeyInfo[]) : null,
          key_messages: (Array.isArray(fx.key_messages) ? fx.key_messages : []) as KeyMessage[],
        }
        out.fleet = fleet
        // While this computer has fleet work (a command, a request, a job in flight): check in every minute.
        if (fx.busy === true) out.next_checkin_sec = Math.min(out.next_checkin_sec, 60)
      } else {
        log({ event: 'agent_fleet_exchange_failed', code: ex.error?.code ?? 'refused', endpoint: who.endpointId })
      }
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

/**
 * W-1: POST /api/agent/asset {protocol, sha256} with the device credential. 200: the image bytes, only when the hash belongs to the
 * PC's OWN currently resolved policy version (the database decides: agent_branding_asset); 404 for any other hash (another PC's, an
 * archived one, a made-up one: the same answer). The bytes are checked against the hash again here before they are sent.
 */
export async function handleAsset(request: Request, deps: AgentDeps): Promise<Response> {
  const log = deps.log ?? (() => {})
  try {
    const ip = clientIpOf(request.headers, deps.env)
    const slow = await limited(deps, [['agent_address', ip]])
    if (slow) return slow
    const who = parseBearer(request.headers.get('authorization'))
    if (!who) {
      const over = await limited(deps, [['agent_auth_failed', ip]])
      return over ?? fail('unauthorised')
    }
    // Fix round 1 (review M-7): the per-device download count is taken only for a device that proved who it is (a stranger who knows
    // an endpoint id cannot use up that PC's downloads).
    const db = deps.db()
    const auth = await db.rpc('agent_authenticate', { p_endpoint: who.endpointId, p_secret_hash: secretHash(who.secret) })
    if (auth.error) {
      log({ event: 'agent_asset_failed', code: auth.error.code ?? 'error', endpoint: who.endpointId })
      return fail('unavailable', 30)
    }
    if (row(auth.data)?.ok !== true) {
      log({ event: 'agent_asset_refused', reason: 'credential' })
      const over = await limited(deps, [['agent_auth_failed', ip]])
      return over ?? fail('unauthorised')
    }
    const device = await limited(deps, [['agent_asset', who.endpointId]])
    if (device) return device
    const body = await readJson(request)
    if (!body.ok) return body.response
    const parsed = assetRequest.safeParse(body.value)
    if (!parsed.success) return fail('bad_request')
    if (assetsInFlight >= (deps.assetConcurrency ?? ASSET_CONCURRENCY)) {
      log({ event: 'agent_asset_busy', endpoint: who.endpointId })
      return fail('unavailable', 15)
    }
    assetsInFlight++
    try {
      return await serveAsset(db, who, parsed.data.sha256, log)
    } finally {
      assetsInFlight--
    }
  } catch (e) {
    log({ event: 'agent_asset_failed', code: e instanceof Error ? e.name : 'error' })
    return fail('unavailable', 30)
  }
}

async function serveAsset(db: AgentDb, who: { endpointId: string; secret: string }, sha256: string, log: NonNullable<AgentDeps['log']>): Promise<Response> {
  const { data, error } = await db.rpc('agent_branding_asset', { p_endpoint: who.endpointId, p_secret_hash: secretHash(who.secret), p_sha256: sha256 })
  if (error) {
    log({ event: 'agent_asset_failed', code: error.code ?? 'error', endpoint: who.endpointId })
    return fail('unavailable', 30)
  }
  const res = row(data)
  if (res?.ok !== true) {
    // Revoked between the two calls: refused like any bad credential.
    log({ event: 'agent_asset_refused', reason: 'credential' })
    return fail('unauthorised')
  }
  if (res.found !== true || typeof res.data !== 'string') {
    log({ event: 'agent_asset_refused', reason: 'not_desired', endpoint: who.endpointId })
    return new Response(JSON.stringify({ error: 'Not found.' }), { status: 404, headers: HEADERS })
  }
  const bytes = Buffer.from(res.data, 'base64')
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) {
    log({ event: 'agent_asset_failed', code: 'hash', endpoint: who.endpointId })
    return fail('unavailable', 30)
  }
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: {
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Type': 'application/octet-stream',
      'Content-Length': String(bytes.length), 'X-Drishti-Sha256': sha256, 'X-Drishti-Format': String(res.format ?? ''),
    },
  })
}
/** F-1: agent packages served at the same time by this process (each up to 10 MB, base64 through PostgREST). */
export const ARTIFACT_CONCURRENCY = 2
let artifactsInFlight = 0

/**
 * F-1: POST /api/agent/artifact {protocol, sha256} with the device credential. 200: the bytes of an APPROVED package named by one of the
 * computer's OWN live signed commands (the database decides: agent_fleet_artifact); 404 for anything else. The bytes are checked
 * against the hash here again; the agent checks them a third time before it stages them in its administrators-only folder.
 */
export async function handleArtifact(request: Request, deps: AgentDeps): Promise<Response> {
  const log = deps.log ?? (() => {})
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
    const auth = await db.rpc('agent_authenticate', { p_endpoint: who.endpointId, p_secret_hash: secretHash(who.secret) })
    if (auth.error) return fail('unavailable', 30)
    if (row(auth.data)?.ok !== true) {
      log({ event: 'agent_artifact_refused', reason: 'credential' })
      const over = await limited(deps, [['agent_auth_failed', ip]])
      return over ?? fail('unauthorised')
    }
    const device = await limited(deps, [['agent_artifact', who.endpointId]])
    if (device) return device
    const body = await readJson(request)
    if (!body.ok) return body.response
    const parsed = assetRequest.safeParse(body.value)
    if (!parsed.success) return fail('bad_request')
    if (artifactsInFlight >= ARTIFACT_CONCURRENCY) {
      log({ event: 'agent_artifact_busy', endpoint: who.endpointId })
      return fail('unavailable', 30)
    }
    artifactsInFlight++
    try {
      const { data, error } = await db.rpc('agent_fleet_artifact', { p_endpoint: who.endpointId, p_secret_hash: secretHash(who.secret), p_sha256: parsed.data.sha256 })
      if (error) return fail('unavailable', 30)
      const res = row(data)
      if (res?.ok !== true) return fail('unauthorised')
      if (res.found !== true || typeof res.data !== 'string') {
        log({ event: 'agent_artifact_refused', reason: 'not_commanded', endpoint: who.endpointId })
        return new Response(JSON.stringify({ error: 'Not found.' }), { status: 404, headers: HEADERS })
      }
      const bytes = Buffer.from(res.data, 'base64')
      if (createHash('sha256').update(bytes).digest('hex') !== parsed.data.sha256) {
        log({ event: 'agent_artifact_failed', code: 'hash', endpoint: who.endpointId })
        return fail('unavailable', 30)
      }
      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes.length), 'X-Drishti-Sha256': parsed.data.sha256 },
      })
    } finally {
      artifactsInFlight--
    }
  } catch (e) {
    log({ event: 'agent_artifact_failed', code: e instanceof Error ? e.name : 'error' })
    return fail('unavailable', 30)
  }
}
