import { createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import type { DesiredBranding } from '@/lib/branding/protocol'
import { AGENT_BODY_BYTES } from '@/lib/web/body-limit'
import type { PublicKeyInfo, SignedCommand } from '@/lib/fleet/envelope'
import type { FleetDownload } from '@/lib/fleet/agent-protocol'

// E-1: the agent protocol (machine to server, docs/drishti/agent-enrolment.md). Plain data and pure functions shared by the routes
// (app/api/agent/*), the service (lib/agent/service.ts), the simulator (lib/agent/simulator.ts) and the tests. Nothing here logs.
//
//   POST /api/agent/enrol    {protocol, token, computer_name, agent_version, os_caption?, form_factor?, location_code?}
//                            → 200 {protocol, endpoint_id, secret, credential_generation, next_checkin_sec, environment, server_time}
//   POST /api/agent/checkin  Authorization: Bearer <endpoint-id>.<secret>
//                            {protocol, journal_id, seq, agent_version, sent_at?, telemetry?: {kind, sha256, document}}
//                            → 200 {protocol, accepted, duplicate, telemetry, next_checkin_sec, inventory_due, rotation?, commands: [], server_time}
//   W-1: the request may carry branding_report (the PC's apply results); the answer carries branding (the desired wallpaper /
//   screensaver state, lib/branding/protocol.ts) and POST /api/agent/asset serves the images of the PC's own resolved version.
//
// The telemetry document travels as JSON TEXT (telemetry.document is a string) so its SHA-256 is the hash of exactly those bytes: the
// agent computes it once, journals it, and the server checks it before parsing. A replayed check-in (same journal_id and seq) and an
// already stored document (same hash) are never stored twice.

export const AGENT_PROTOCOL = 1
/** The largest request body an agent route reads (a full inventory is 15 to 30 KB; the 2,000-application worst case is about 290 KB). */
export const AGENT_BODY_LIMIT = AGENT_BODY_BYTES
export const AGENT_VERSION = /^[0-9A-Za-z.+-]{1,32}$/
const SECRET = /^[A-Za-z0-9_-]{43}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const ENROL_TOKEN_PREFIX = 'dke1_'
const TOKEN = /^dke1_[A-Za-z0-9_-]{43}$/
const HEX64 = /^[0-9a-f]{64}$/

/** The uniform answers. Fixed sentences: never a secret, an address, an id or a database message. */
export const AGENT_ERRORS = {
  bad_request: { status: 400, error: 'The request is not valid.' },
  unauthorised: { status: 401, error: 'Not authorised.' },
  enrol_refused: { status: 403, error: 'Enrolment refused.' },
  too_large: { status: 413, error: 'The request is too large.' },
  media_type: { status: 415, error: 'Send JSON.' },
  slow_down: { status: 429, error: 'Too many requests. Try again later.' },
  unavailable: { status: 503, error: 'Try again later.' },
} as const
export type AgentErrorKind = keyof typeof AGENT_ERRORS

/** 256 random bits as 43 characters of base64url. */
export const newSecret = (): string => randomBytes(32).toString('base64url')
/** A new enrolment token: `dke1_` and 256 random bits (the prefix makes it recognisable to people and secret scanners). */
export const newEnrolmentToken = (): string => `${ENROL_TOKEN_PREFIX}${newSecret()}`

const sha256Hex = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
/** What the database keeps of a device secret (domain-separated SHA-256). */
export const secretHash = (secret: string): string => sha256Hex(`drishti-agent-secret-v1\u0000${secret}`)
/** What the database keeps of an enrolment token. */
export const tokenHash = (token: string): string => sha256Hex(`drishti-enrol-token-v1\u0000${token}`)
/** The SHA-256 of a telemetry document's exact text. */
export const documentHash = (text: string): string => sha256Hex(text)

export const isEnrolmentToken = (v: unknown): v is string => typeof v === 'string' && TOKEN.test(v)

/** `Authorization: Bearer <endpoint-id>.<secret>`, or null. A cookie is never a credential here. */
export function parseBearer(header: string | null | undefined): { endpointId: string; secret: string } | null {
  if (typeof header !== 'string' || header.length > 200) return null
  const m = /^Bearer ([0-9a-fA-F-]{36})\.([A-Za-z0-9_-]{43})$/.exec(header.trim())
  if (!m) return null
  const endpointId = m[1].toLowerCase()
  if (!UUID.test(endpointId) || !SECRET.test(m[2])) return null
  return { endpointId, secret: m[2] }
}

export const bearerOf = (endpointId: string, secret: string) => `Bearer ${endpointId}.${secret}`

/**
 * The client's address, as lib/rate-limit.ts getClientIp decides it (believed only behind TRUSTED_PROXY_HOPS proxies), from a request's
 * own headers. Null when it cannot be known. Only ever used as a hashed rate-limit key, never logged or stored.
 */
export function clientIpOf(headers: Headers, env: Record<string, string | undefined> = process.env): string | null {
  const hops = Number(env.TRUSTED_PROXY_HOPS ?? 0)
  if (!Number.isInteger(hops) || hops < 1) return null
  const parts = (headers.get('x-forwarded-for') ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  return parts.length >= hops ? parts[parts.length - hops] : null
}

export const enrolRequest = z.strictObject({
  protocol: z.literal(AGENT_PROTOCOL),
  token: z.string().regex(TOKEN),
  computer_name: z.string().min(1).max(200),
  agent_version: z.string().regex(AGENT_VERSION),
  os_caption: z.string().max(256).nullable().optional(),
  form_factor: z.enum(['desktop', 'laptop', 'server', 'unknown']).optional(),
  location_code: z.string().min(1).max(32).optional(),
})
export type EnrolRequest = z.infer<typeof enrolRequest>

export const checkinRequest = z.strictObject({
  protocol: z.literal(AGENT_PROTOCOL),
  journal_id: z.string().regex(UUID),
  seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  agent_version: z.string().regex(AGENT_VERSION),
  sent_at: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/).optional(),
  telemetry: z.strictObject({
    kind: z.enum(['inventory', 'health']),
    sha256: z.string().regex(HEX64),
    document: z.string().min(2).max(AGENT_BODY_LIMIT),
  }).optional(),
  /**
   * W-1: the wallpaper / screensaver apply results of the version the PC holds. Fix round 1 (review C-1): NOT validated as part of the
   * strict envelope: a value written by a user on the PC must never make the whole check-in a 400 (it would be dropped, and the next one
   * too, for good). The route checks it entry by entry (sanitiseBrandingReport) and drops only what is wrong.
   */
  branding_report: z.unknown().optional(),
  /**
   * F-1: the fleet part (lib/fleet/agent-protocol.ts): { has_keys, key_ids, reports }. Not validated in the strict envelope either (as the
   * branding report): checked entry by entry by sanitiseFleet, a bad entry is dropped, never the check-in.
   */
  fleet: z.unknown().optional(),
  /** W-1 fix round 1 (review I-5): what the agent can do. Only an agent that says 'branding' gets the desired state and the hint. */
  features: z.array(z.enum(['branding', 'fleet'])).max(8).optional(),
})
export type CheckinRequest = z.infer<typeof checkinRequest>

export type EnrolResponse = {
  protocol: typeof AGENT_PROTOCOL
  endpoint_id: string
  secret: string
  credential_generation: number
  next_checkin_sec: number
  environment: 'production' | 'development'
  server_time: string
  /** F-1: the signer's public keys (trusted from enrolment; later changes only by signed rotation messages). */
  signing_keys?: PublicKeyInfo[]
}

export type CheckinResponse = {
  protocol: typeof AGENT_PROTOCOL
  accepted: true
  duplicate: boolean
  telemetry: 'stored' | 'duplicate' | 'stale' | 'none'
  next_checkin_sec: number
  inventory_due: boolean
  /** A new device secret, shown once: the device must use it from its next request (the old one keeps working for 24 hours). */
  rotation?: { secret: string; generation: number }
  /**
   * F-1: signed commands for THIS device (only for an agent that declares the 'fleet' feature; otherwise always empty). They are made by
   * people's approved rollouts and the separate signer; a device credential can never create, approve or sign one.
   */
  commands: SignedCommand[]
  /** F-1: acknowledgements, withdrawn commands, read-only requests and key material (fleet agents only). */
  fleet?: FleetDownload
  server_time: string
  /** W-1: the desired branding state (null: no policy applies). Absent when it could not be read just now (the PC keeps its cache). */
  branding?: DesiredBranding | null
}

export const serverTime = (now: number = Date.now()) => new Date(Math.floor(now / 1000) * 1000).toISOString().replace('.000Z', 'Z')

/**
 * Fix round 1 (review I-1): the largest body an agent queues (below the 256 KB the server reads, with room for the JSON escaping of the
 * document text). The Windows agent (Get-DrishtiSendableDocument) and the simulator (fitDocument) follow the same rule: a document that
 * would make the body larger leaves out its application list, reported as unavailable with the reason, then its hotfix list; if it is
 * still too large, the check-in goes without a document. A body the server cannot take would otherwise block the outbox for good.
 */
export const AGENT_SEND_LIMIT = 240_000
export const bodyBytesOf = (documentText: string): number => Buffer.byteLength(JSON.stringify(documentText), 'utf8') + 400

type Doc = Record<string, unknown> & { collection?: { items?: { section: string; status: string; reason: string | null }[] } }
export function fitDocument(doc: Doc, max: number = AGENT_SEND_LIMIT): { doc: Doc | null; trimmed: string[] } {
  if (bodyBytesOf(JSON.stringify(doc)) <= max) return { doc, trimmed: [] }
  const d = structuredClone(doc)
  const trimmed: string[] = []
  const items = () => (d.collection?.items ?? [])
  if (Array.isArray(d.software)) {
    const n = d.software.length
    d.software = null
    if (d.collection) d.collection.items = [...items().filter((i) => i.section !== 'software' && !i.section.startsWith('software.')),
      { section: 'software', status: 'unavailable', reason: `The application list (${n} entries) was too large to send; it is left out of this inventory.` }]
    trimmed.push('software')
    if (bodyBytesOf(JSON.stringify(d)) <= max) return { doc: d, trimmed }
  }
  const updates = d.updates as Record<string, unknown> | null | undefined
  if (updates && Array.isArray(updates.hotfixes)) {
    updates.hotfixes = []
    if (d.collection) d.collection.items = [...items(), { section: 'updates.hotfixes', status: 'unavailable', reason: 'The hotfix list was too large to send; it is left out of this inventory.' }]
    trimmed.push('hotfixes')
    if (bodyBytesOf(JSON.stringify(d)) <= max) return { doc: d, trimmed }
  }
  return { doc: null, trimmed: [...trimmed, 'document'] }
}
