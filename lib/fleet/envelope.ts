// F-1 (decision D-9): the signed command envelope and the key messages. ECDSA P-256 with SHA-256 (.NET Framework on Windows has no
// Ed25519); signatures are IEEE P1363 (r || s, 64 bytes), base64url, which is what Windows CNG verifies. The envelope is canonical JSON
// (lib/jobs/canonical.ts) and is TRANSMITTED AS THAT TEXT: the agent verifies the signature over the exact bytes it received
// ("drishti.command.v1\n" + text) and only then parses them, so no canonicalisation is needed in PowerShell.
//
// Signing happens only in the signer service (services/signer, lib/fleet/signer-core.ts) with a private key that never enters the
// web app, the worker, the agent's role, the database or the repository. This file also holds the VERIFIER used by the simulator and
// the tests; the agent's own verifier is Test-DrishtiEnvelope in agent/windows/agent/Drishti.Agent.Fleet.ps1 (same rules, parity tests).
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify, type KeyObject } from 'node:crypto'
import { canonicalize, parseJsonStrict, sha256Hex, type JsonObject, type JsonValue } from '@/lib/jobs/canonical'
import type { ArtifactDefinition, FleetAction, PackageType } from '@/lib/fleet/library'

export const COMMAND_DOMAIN = 'drishti.command.v1'
export const KEY_DOMAIN = 'drishti.key.v1'

export interface CommandEnvelope {
  v: 1
  type: 'command'
  command_id: string
  org_id: string
  /** The endpoint (asset) id the command is for: any other computer refuses it. */
  device_id: string
  job_id: string
  rollout_id: string
  /** job id + payload hash: what the agent's journal recognises a repeat by. */
  idempotency_key: string
  attempt: number
  action: FleetAction
  artifact: { id: string; family_id: string; version: string; sha256: string; size_bytes: number; package_type: PackageType; file_name: string | null }
  /** The library definition (parameter schema, run, detection), immutable, with its hash. */
  definition: ArtifactDefinition
  definition_sha256: string
  /** The exact parameters, checked against the schema. */
  params: Record<string, string | number | boolean>
  policy_version: number
  payload_hash: string
  effective_hash: string
  approval: { subject: string; approvers: string[]; approval_ids: string[] }
  /** UTC instants "YYYY-MM-DDTHH:MM:SSZ": not before / not after (the action's own validity, the plan's expiry and the window). */
  not_before: string
  not_after: string
  issued_at: string
  nonce: string
  /** Per-device, strictly increasing (replay floor). */
  counter: number
  key_id: string
}

export interface SignedCommand {
  command_id: string
  key_id: string
  envelope: string
  signature: string
}

export interface PublicKeyInfo {
  key_id: string
  x: string
  y: string
  status: 'active' | 'retiring' | 'revoked'
  not_after: string | null
  /** F-1 fix round (review I-1): 1 for an organisation's first key, +1 per rotation. A key may revoke only an older generation. */
  generation?: number
}

export type KeyMessage = { kind: 'rotation' | 'revocation'; envelope: string; signature: string; signed_by: string }

export const utcSeconds = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z')

/** The bytes that are signed for a message of a domain. */
export const signedBytes = (domain: string, text: string) => Buffer.from(`${domain}\n${text}`, 'utf8')

export function envelopeText(e: CommandEnvelope): string {
  return canonicalize(e as unknown as JsonValue)
}

export function signText(domain: string, text: string, privateKey: KeyObject): string {
  return sign('sha256', signedBytes(domain, text), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')
}

export function verifyText(domain: string, text: string, signature: string, key: { x: string; y: string }): boolean {
  if (!/^[A-Za-z0-9_-]{86}$/.test(signature)) return false
  try {
    const pub = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: key.x, y: key.y }, format: 'jwk' })
    return verify('sha256', signedBytes(domain, text), { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'))
  } catch {
    return false
  }
}

/** The public point of a P-256 key as base64url x and y (what agents store and build their CNG key from). */
export function publicPoint(key: KeyObject): { x: string; y: string } {
  const jwk = (key.type === 'private' ? createPublicKey(key) : key).export({ format: 'jwk' }) as { x?: string; y?: string; crv?: string }
  if (jwk.crv !== 'P-256' || !jwk.x || !jwk.y) throw new Error('the signing key is not a P-256 key')
  return { x: jwk.x, y: jwk.y }
}

/** The key id: derived from the public point, so an agent can recompute it. */
export const keyIdOf = (p: { x: string; y: string }) => `k-${sha256Hex(`${KEY_DOMAIN}\n${p.x}.${p.y}`).slice(0, 24)}`

export function generateSigningKey(): { privateKey: KeyObject; pem: string; keyId: string; x: string; y: string } {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const p = publicPoint(privateKey)
  return { privateKey, pem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(), keyId: keyIdOf(p), ...p }
}

export function loadPrivateKeyPem(pem: string): { privateKey: KeyObject; keyId: string; x: string; y: string } {
  const privateKey = createPrivateKey(pem)
  const p = publicPoint(privateKey)
  return { privateKey, keyId: keyIdOf(p), ...p }
}

export const newNonce = () => randomBytes(16).toString('base64url')

/**
 * A rotation message: signed by the OLD (active) key, it introduces the new key with the NEXT generation (old + 1) and bounds how long
 * the old one is still accepted. `revokeOld` (a compromise rotation): the old key is revoked by the same signed message, so there is
 * no window in which the old key could still act.
 */
export function rotationMessage(
  oldKey: { keyId: string; privateKey: KeyObject; generation: number }, newKey: { keyId: string; x: string; y: string },
  oldNotAfterMs: number, nowMs: number, o: { revokeOld?: boolean } = {},
): KeyMessage {
  const text = canonicalize({
    v: 1, type: 'key_rotation', new_key: { key_id: newKey.keyId, x: newKey.x, y: newKey.y, generation: oldKey.generation + 1 }, old_key_id: oldKey.keyId,
    old_key_not_after: utcSeconds(oldNotAfterMs), revoke_old: o.revokeOld === true, issued_at: utcSeconds(nowMs), nonce: newNonce(),
  })
  return { kind: 'rotation', envelope: text, signature: signText(KEY_DOMAIN, text, oldKey.privateKey), signed_by: oldKey.keyId }
}

/** A revocation message: signed by ANOTHER trusted key of a NEWER generation (an older or retiring key never revokes a newer one). */
export function revocationMessage(revoked: string, signer: { keyId: string; privateKey: KeyObject }, nowMs: number): KeyMessage {
  const text = canonicalize({ v: 1, type: 'key_revocation', key_id: revoked, issued_at: utcSeconds(nowMs), nonce: newNonce() })
  return { kind: 'revocation', envelope: text, signature: signText(KEY_DOMAIN, text, signer.privateKey), signed_by: signer.keyId }
}

// ── The verifier (simulator and tests; the agent has the same rules in PowerShell) ─────────────────────────────────────────────────────

export interface TrustedKey { key_id: string; x: string; y: string; not_after_ms: number | null; revoked: boolean; generation: number }

/** What a device remembers to refuse replays: every command id it has seen (until expiry) and a counter floor below which nothing is new. */
export interface ReplayState { seen: Map<string, { counter: number; not_after_ms: number }>; counter_floor: number }

export type EnvelopeRefusal =
  | 'bad_signature' | 'unknown_key' | 'revoked_key' | 'retired_key' | 'malformed' | 'wrong_device' | 'not_yet' | 'expired' | 'replayed'
  | 'counter_too_old' | 'unknown_artifact_hash' | 'bad_parameters'

export type EnvelopeCheck = { ok: true; envelope: CommandEnvelope } | { ok: false; reason: EnvelopeRefusal }

const SKEW_MS = 5 * 60_000

/**
 * Verifies a delivered command in the agent's order: signature by a trusted key (active, or retiring before its bound end, never
 * revoked) over the exact text; then the fields: this device, not before / not after (with five minutes for clock skew), not replayed
 * (seen id, or a counter at or below the floor), artifact hash in the form the library uses. The downloaded package's own SHA-256 is
 * checked again when it is staged.
 */
export function checkEnvelope(cmd: SignedCommand, o: { deviceId: string; keys: TrustedKey[]; replay: ReplayState; nowMs: number }): EnvelopeCheck {
  const key = o.keys.find((k) => k.key_id === cmd.key_id)
  if (!key) return { ok: false, reason: 'unknown_key' }
  if (key.revoked) return { ok: false, reason: 'revoked_key' }
  if (key.not_after_ms !== null && o.nowMs > key.not_after_ms) return { ok: false, reason: 'retired_key' }
  if (!verifyText(COMMAND_DOMAIN, cmd.envelope, cmd.signature, key)) return { ok: false, reason: 'bad_signature' }
  let e: CommandEnvelope
  try {
    e = parseJsonStrict(cmd.envelope) as unknown as CommandEnvelope
  } catch {
    return { ok: false, reason: 'malformed' }
  }
  if (e.v !== 1 || e.type !== 'command' || e.command_id !== cmd.command_id || e.key_id !== cmd.key_id || typeof e.counter !== 'number') return { ok: false, reason: 'malformed' }
  if (e.device_id !== o.deviceId) return { ok: false, reason: 'wrong_device' }
  const nb = Date.parse(e.not_before)
  const na = Date.parse(e.not_after)
  if (!Number.isFinite(nb) || !Number.isFinite(na)) return { ok: false, reason: 'malformed' }
  if (o.nowMs + SKEW_MS < nb) return { ok: false, reason: 'not_yet' }
  if (o.nowMs >= na) return { ok: false, reason: 'expired' }
  if (o.replay.seen.has(e.command_id)) return { ok: false, reason: 'replayed' }
  if (e.counter <= o.replay.counter_floor) return { ok: false, reason: 'counter_too_old' }
  if (!/^[0-9a-f]{64}$/.test(e.artifact?.sha256 ?? '')) return { ok: false, reason: 'unknown_artifact_hash' }
  return { ok: true, envelope: e }
}

/** Forget seen ids whose command has expired, raising the floor to their highest counter (an old command can never come back). */
export function pruneReplay(state: ReplayState, nowMs: number): void {
  for (const [id, s] of state.seen) {
    if (s.not_after_ms + SKEW_MS < nowMs) {
      state.counter_floor = Math.max(state.counter_floor, s.counter)
      state.seen.delete(id)
    }
  }
}

/**
 * Applies a key message the device received. F-1 fix round (review I-1): keys are ordered by GENERATION, and only the ACTIVE key (no
 * bound end: not retiring, not revoked) of the NEWEST generation may act:
 *   - a rotation introduces exactly the next generation (signer + 1); a retiring key, or a key with a newer key beside it, may not
 *     rotate (an older key that leaked cannot introduce a key of the thief's choosing); with revoke_old the signer is revoked at once;
 *   - a revocation names only an OLDER generation (a leaked old key can never revoke the legitimate new one; never itself).
 */
export function applyKeyMessage(keys: TrustedKey[], m: KeyMessage, nowMs: number): { ok: boolean; reason?: string } {
  const signer = keys.find((k) => k.key_id === m.signed_by && !k.revoked && (k.not_after_ms === null || k.not_after_ms > nowMs))
  if (!signer) return { ok: false, reason: 'signed by an unknown or untrusted key' }
  if (signer.not_after_ms !== null) return { ok: false, reason: 'a retiring key may neither rotate nor revoke' }
  if (keys.some((k) => !k.revoked && k.generation > signer.generation)) return { ok: false, reason: 'a newer key exists: an older key may not act' }
  if (!verifyText(KEY_DOMAIN, m.envelope, m.signature, signer)) return { ok: false, reason: 'bad signature' }
  let body: JsonObject
  try {
    body = parseJsonStrict(m.envelope) as JsonObject
  } catch {
    return { ok: false, reason: 'malformed' }
  }
  if (body.type === 'key_rotation') {
    const nk = body.new_key as { key_id: string; x: string; y: string; generation?: unknown }
    if (!nk || body.old_key_id !== signer.key_id || keyIdOf(nk) !== nk.key_id) return { ok: false, reason: 'rotation does not match its signer or key id' }
    if (nk.generation !== signer.generation + 1) return { ok: false, reason: 'the new key must be the next generation' }
    const until = Date.parse(String(body.old_key_not_after))
    if (!Number.isFinite(until) || until > nowMs + 31 * 86_400_000) return { ok: false, reason: 'unbounded old key' }
    const known = keys.find((k) => k.key_id === nk.key_id)
    if (known) {
      if (known.revoked) return { ok: false, reason: 'the new key was revoked' }
      known.generation = nk.generation
    } else keys.push({ key_id: nk.key_id, x: nk.x, y: nk.y, not_after_ms: null, revoked: false, generation: nk.generation })
    if (body.revoke_old === true) signer.revoked = true
    else signer.not_after_ms = Math.min(signer.not_after_ms ?? Infinity, until)
    return { ok: true }
  }
  if (body.type === 'key_revocation') {
    if (body.key_id === signer.key_id) return { ok: false, reason: 'a key cannot revoke itself here' }
    const k = keys.find((x) => x.key_id === body.key_id)
    if (k && k.generation >= signer.generation) return { ok: false, reason: 'a key may revoke only an older key' }
    if (k) k.revoked = true
    return { ok: true }
  }
  return { ok: false, reason: 'unknown message' }
}

/** Trusted keys from a bootstrap list (enrolment or the first fleet check-in): generation 1 when the server names none. */
export function trustedFromList(list: { key_id: string; x: string; y: string; not_after?: string | null; generation?: number }[]): TrustedKey[] {
  return list
    .filter((k) => keyIdOf(k) === k.key_id)
    .map((k) => ({ key_id: k.key_id, x: k.x, y: k.y, not_after_ms: k.not_after ? Date.parse(k.not_after) : null, revoked: false, generation: Number.isInteger(k.generation) && (k.generation as number) >= 1 ? (k.generation as number) : 1 }))
}

export const envelopeSha256 = (text: string) => sha256Hex(text)
