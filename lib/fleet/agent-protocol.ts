// F-1: the fleet part of the check-in (docs/drishti/fleet-changes.md "Agent protocol"). An agent that declares the 'fleet' feature
// (header X-Drishti-Features) sends `fleet` = { has_keys, key_ids, reports } and gets back `commands` (signed envelopes) and `fleet`
// = { acked, withdrawn, requests, keys, key_messages }.
//
// Like the W-1 report, `fleet` is NOT part of the strict check-in envelope (z.unknown): a malformed report must never make the whole
// check-in a 400 (the outbox would block). It is checked here entry by entry; a bad entry is dropped (and acknowledged by id when it has
// one, so the agent does not send it for ever). Every text that can carry program output is cut and scrubbed (redactText).
import { z } from 'zod'
import { redactText } from '@/lib/jobs/redact'
import type { JsonObject, JsonValue } from '@/lib/jobs/canonical'
import type { KeyMessage, PublicKeyInfo, SignedCommand } from '@/lib/fleet/envelope'

export const FLEET_FEATURE = 'fleet'
export const MAX_REPORTS_PER_CHECKIN = 50

const REPORT_ID = /^[A-Za-z0-9:_.-]{8,160}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const KEY_ID = /^[a-z0-9-]{8,64}$/

export type FleetReportKind = 'ack' | 'start' | 'result' | 'verify' | 'reconcile' | 'refused' | 'stopped'
export type FleetReport = { report_id: string; job_id: string; command_id?: string; kind: FleetReportKind; body: JsonObject }
export type FleetUpload = { has_keys: boolean; key_ids: string[]; reports: FleetReport[] }

const item = z.object({
  report_id: z.string().regex(REPORT_ID),
  job_id: z.string().min(1).max(200),
  command_id: z.string().regex(UUID).optional(),
  kind: z.enum(['ack', 'start', 'result', 'verify', 'reconcile', 'refused', 'stopped']),
  body: z.record(z.string(), z.unknown()).optional(),
})

const small = (v: unknown): JsonObject => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {}
  const out: JsonObject = {}
  for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, 20)) {
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(k)) continue
    if (typeof x === 'string') out[k] = redactText(x, 200)
    else if (typeof x === 'number' && Number.isFinite(x)) out[k] = x
    else if (typeof x === 'boolean' || x === null) out[k] = x as JsonValue
  }
  return out
}

/** The body rebuilt from known fields only (the database stores at most 8 KB of it). */
function cleanBody(kind: FleetReportKind, b: Record<string, unknown>): JsonObject {
  const out: JsonObject = {}
  const str = (k: string, max: number) => { if (typeof b[k] === 'string') out[k] = redactText(b[k] as string, max) }
  const int = (k: string) => { if (typeof b[k] === 'number' && Number.isInteger(b[k])) out[k] = b[k] as number }
  const bool = (k: string) => { if (typeof b[k] === 'boolean') out[k] = b[k] as boolean }
  const word = (k: string, allowed: string[]) => { if (typeof b[k] === 'string' && allowed.includes(b[k] as string)) out[k] = b[k] as string }
  switch (kind) {
    case 'result':
      word('outcome', ['applied', 'failed', 'partial', 'unknown'])
      str('message', 480); int('exit_code'); bool('reboot_pending'); bool('timed_out'); int('duration_ms')
      // The redacted, bounded tail of the program's output (the agent keeps at most 4 KB; 2,000 characters travel).
      str('output_tail', 2000)
      break
    case 'verify':
      word('outcome', ['match', 'mismatch', 'inconclusive', 'unsupported'])
      out.expected = small(b.expected); out.observed = small(b.observed); bool('reboot_pending')
      break
    case 'reconcile':
      word('state', ['applied', 'not_applied', 'partial', 'unknown', 'unsupported'])
      str('evidence', 200)
      break
    case 'refused':
      word('reason', ['bad_signature', 'unknown_key', 'revoked_key', 'retired_key', 'malformed', 'wrong_device', 'not_yet', 'expired', 'replayed',
        'counter_too_old', 'unknown_artifact_hash', 'bad_parameters', 'artifact_hash_mismatch', 'download_failed', 'withdrawn', 'staging_unsafe', 'busy_user_session'])
      str('message', 200)
      break
    case 'stopped':
      str('message', 200)
      break
    default:
      str('at', 32)
  }
  return out
}

/** The fleet upload checked entry by entry: what passes, how many entries were dropped, and the ids to acknowledge anyway. */
export function sanitiseFleet(raw: unknown): { upload: FleetUpload | null; dropped: number; dropIds: string[] } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { upload: null, dropped: 0, dropIds: [] }
  const o = raw as Record<string, unknown>
  const keyIds = Array.isArray(o.key_ids) ? o.key_ids.filter((k): k is string => typeof k === 'string' && KEY_ID.test(k)).slice(0, 10) : []
  const reports: FleetReport[] = []
  const dropIds: string[] = []
  let dropped = 0
  for (const r of Array.isArray(o.reports) ? o.reports.slice(0, MAX_REPORTS_PER_CHECKIN) : []) {
    const p = item.safeParse(r)
    if (!p.success) {
      dropped += 1
      const id = (r as { report_id?: unknown })?.report_id
      if (typeof id === 'string' && REPORT_ID.test(id)) dropIds.push(id)
      continue
    }
    reports.push({ report_id: p.data.report_id, job_id: p.data.job_id, command_id: p.data.command_id, kind: p.data.kind, body: cleanBody(p.data.kind, p.data.body ?? {}) })
  }
  return { upload: { has_keys: o.has_keys === true, key_ids: keyIds, reports }, dropped, dropIds }
}

export type FleetDownload = {
  /** Report ids the server stored (or dropped for good): the agent forgets them. */
  acked: string[]
  /** Commands delivered earlier that no longer apply (cancelled, expired, superseded): a queued one is dropped, never run. */
  withdrawn: string[]
  /** Read-only questions: reconcile (from the journal, never by running again), verify (the detection rule), stop (abort a scheduled restart). */
  requests: { request_id: string; kind: 'reconcile' | 'verify' | 'stop'; job_id: string; idempotency_key: string }[]
  /** Only for an agent without keys: the trusted public keys (bootstrap over the authenticated TLS channel). */
  keys: PublicKeyInfo[] | null
  /** Signed rotation / revocation messages for keys the agent holds. */
  key_messages: KeyMessage[]
}

export type FleetExchange = { commands: SignedCommand[]; fleet: FleetDownload; busy: boolean }
