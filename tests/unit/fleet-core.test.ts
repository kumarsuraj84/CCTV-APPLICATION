import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { sanitiseFleet } from '@/lib/fleet/agent-protocol'
import { FLEET_MIN_AGENT_VERSION, snapshotEnvironment, versionAtLeast, WINDOWS_AGENT_CAPABILITIES } from '@/lib/fleet/engine'
import {
  applyKeyMessage, checkEnvelope, COMMAND_DOMAIN, envelopeText, generateSigningKey, keyIdOf, pruneReplay, revocationMessage, rotationMessage, signText,
  type CommandEnvelope, type TrustedKey,
} from '@/lib/fleet/envelope'
import { FakeLapsReader, lapsEligibility, notConfiguredLaps } from '@/lib/fleet/laps'
import { ACTION_CAPABILITY, ACTIONS, argumentProblem, BUILT_IN, checkDefinition, checkPackageBytes, checkParams, definitionHash, MSI_REBOOT_EXIT_CODES, packageTypeOf, patternProblem, processArguments } from '@/lib/fleet/library'
import { reconcileAnswer } from '@/lib/fleet/agent-sim'
import { proposalProblem } from '@/lib/fleet/admin'
import { readFileSync as readSource } from 'node:fs'
import { FleetSigner, windowEndAfter } from '@/lib/fleet/signer-core'
import { signerHandler } from '@/lib/fleet/signer-http'
import { loadKeyFile, loadSigningKey } from '@/lib/fleet/signer-key'
import { makePlan } from '@/lib/jobs/testing'

// F-1 (docs/drishti/fleet-changes.md): the pure parts of fleet changes: the library's rules, the signed envelope and key messages (the
// agent's twin is tests/unit/fleet-ps.test.ts), the check-in sanitiser, the signer's narrow interface and key store, the engine's
// environment, LAPS eligibility. The end-to-end behaviour against the database is tests/integration/fleet-e2e.test.ts.

const msiDef = {
  params_schema: { channel: { type: 'string', label: 'Channel', required: false, max_length: 20, enum: ['stable', 'beta'], default: 'stable' } },
  run: { args: ['CHANNEL={channel}'], timeout_sec: 600, success_exit_codes: [0, 3010], reboot_exit_codes: [3010] },
  detection: { type: 'msi_product', product_code: '{11111111-2222-3333-4444-555555555555}', present: true },
}

describe('library rules', () => {
  it('each action has its capability (restart under it.script.run, diagnostics under it.diagnostics) and allowed packages', () => {
    expect(ACTION_CAPABILITY['device.restart']).toBe('it.script.run')
    expect(ACTION_CAPABILITY['diagnostics.run']).toBe('it.diagnostics')
    expect(ACTION_CAPABILITY['windows.patch']).toBe('it.patch.manage')
    expect(ACTIONS).not.toContain('os.deploy')
    expect(checkDefinition('software.install', 'msi', msiDef).ok).toBe(true)
    expect(checkDefinition('software.install', 'ps1', msiDef)).toMatchObject({ ok: false })
    expect(checkDefinition('device.restart', 'none', BUILT_IN['device.restart']!.definition).ok).toBe(true)
    expect(checkDefinition('windows.patch', 'none', BUILT_IN['windows.patch']!.definition).ok).toBe(true)
  })

  it('refuses free-form or dangerous definitions: unknown placeholders, metacharacters in arguments, no verification, unanchored patterns, UNC paths', () => {
    const bad = (d: object) => checkDefinition('software.install', 'msi', { ...msiDef, ...d })
    expect(bad({ run: { ...msiDef.run, args: ['CHANNEL={nope}'] } })).toMatchObject({ ok: false })
    expect(bad({ run: { ...msiDef.run, args: ['/qn & del c:\\'] } })).toMatchObject({ ok: false })
    expect(bad({ detection: { type: 'none', reason: 'trust me' } })).toMatchObject({ ok: false })
    expect(bad({ detection: { type: 'file_sha256', path: '\\\\server\\share\\x.exe', sha256: 'a'.repeat(64) } })).toMatchObject({ ok: false })
    expect(bad({ detection: { type: 'file_absent', path: 'C:\\a\\..\\b' } })).toMatchObject({ ok: false })
    expect(bad({ params_schema: { x: { type: 'string', label: 'X', pattern: 'abc' } } })).toMatchObject({ ok: false })
    expect(checkDefinition('script.run', 'ps1', { ...msiDef, run: null })).toMatchObject({ ok: false })
  })

  it('parameters: declared names only, types, ranges, safe characters, never a switch', () => {
    const d = checkDefinition('software.install', 'msi', msiDef)
    if (!d.ok) throw new Error('def')
    expect(checkParams(d.value.params_schema, {})).toEqual({ ok: true, value: { channel: 'stable' } })
    expect(checkParams(d.value.params_schema, { channel: 'beta' }).ok).toBe(true)
    expect(checkParams(d.value.params_schema, { channel: 'nightly' }).ok).toBe(false)
    expect(checkParams(d.value.params_schema, { other: 'x' }).ok).toBe(false)
    const free = { p: { type: 'string' as const, label: 'P', required: true, max_length: 50 } }
    for (const v of ['a&b', 'a|b', '"x"', "a'b", '%PATH%', '$(x)', 'a;b', '-Force', '/x', 'a`b', 'a<b']) expect(checkParams(free, { p: v }).ok, v).toBe(false)
    for (const v of ['C:\\Program Files\\App', 'user@example.test', 'a=b,c+d', '{GUID-1}']) expect(checkParams(free, { p: v }).ok, v).toBe(true)
    expect(checkParams({ n: { type: 'integer', label: 'N', required: true, min: 1, max: 5 } }, { n: '7' }).ok).toBe(false)
  })

  it('package bytes are what their name says; scripts with Invoke-Expression or Bypass are refused; 10 MB at most', () => {
    expect(packageTypeOf('setup.MSI')).toBe('msi')
    expect(packageTypeOf('tool.bat')).toBe('cmd')
    expect(packageTypeOf('x.scr')).toBeNull()
    expect(checkPackageBytes('msi', Buffer.from('MZ not an msi'))).toMatch(/not a Windows Installer/)
    expect(checkPackageBytes('exe', Buffer.from('#!/bin/sh'))).toMatch(/not a Windows program/)
    expect(checkPackageBytes('ps1', Buffer.from('Invoke-Expression $x'))).toMatch(/refuses/)
    expect(checkPackageBytes('ps1', Buffer.from('powershell -ExecutionPolicy Bypass'))).toMatch(/refuses/)
    expect(checkPackageBytes('ps1', Buffer.from([0x41, 0x00, 0x42]))).toMatch(/plain text/)
    expect(checkPackageBytes('ps1', Buffer.alloc(10 * 1024 * 1024 + 1, 0x41))).toMatch(/at most 10 MB/)
    expect(checkPackageBytes('ps1', Buffer.from('Get-Service wuauserv'))).toBeNull()
  })

  it('the definition hash is stable across key order', () => {
    const d = checkDefinition('software.install', 'msi', msiDef)
    if (!d.ok) throw new Error('def')
    const reordered = JSON.parse(JSON.stringify({ detection: d.value.detection, run: d.value.run, params_schema: d.value.params_schema }))
    expect(definitionHash(reordered)).toBe(definitionHash(d.value))
  })
})

describe('signed envelope', () => {
  const key = generateSigningKey()
  const trusted: TrustedKey[] = [{ key_id: key.keyId, x: key.x, y: key.y, not_after_ms: null, revoked: false, generation: 1 }]
  const now = Date.parse('2026-11-20T10:00:00Z')
  const env = (o: Partial<CommandEnvelope> = {}): CommandEnvelope => ({
    v: 1, type: 'command', command_id: 'c1', org_id: 'o', device_id: 'd1', job_id: 'j', rollout_id: 'r', idempotency_key: 'j:h', attempt: 1, action: 'software.install',
    artifact: { id: 'a', family_id: 'f', version: '1', sha256: 'b'.repeat(64), size_bytes: 10, package_type: 'msi', file_name: 'x.msi' },
    definition: msiDef as never, definition_sha256: 'c'.repeat(64), params: { channel: 'stable' }, policy_version: 1, payload_hash: 'd'.repeat(64), effective_hash: 'e'.repeat(64),
    approval: { subject: 'f'.repeat(64), approvers: ['u2'], approval_ids: ['a1'] }, not_before: '2026-11-20T09:59:00Z', not_after: '2026-11-20T12:00:00Z',
    issued_at: '2026-11-20T10:00:00Z', nonce: 'n', counter: 3, key_id: key.keyId, ...o,
  })
  const signed = (e: CommandEnvelope) => { const t = envelopeText(e); return { command_id: e.command_id, key_id: e.key_id, envelope: t, signature: signText(COMMAND_DOMAIN, t, key.privateKey) } }
  const fresh = () => ({ seen: new Map<string, { counter: number; not_after_ms: number }>(), counter_floor: 0 })

  it('accepts the genuine command and refuses every forgery and misuse with its reason', () => {
    const c = signed(env())
    expect(checkEnvelope(c, { deviceId: 'd1', keys: trusted, replay: fresh(), nowMs: now }).ok).toBe(true)
    expect(checkEnvelope({ ...c, envelope: c.envelope.replace('"stable"', '"beta"') }, { deviceId: 'd1', keys: trusted, replay: fresh(), nowMs: now })).toEqual({ ok: false, reason: 'bad_signature' })
    expect(checkEnvelope(c, { deviceId: 'd2', keys: trusted, replay: fresh(), nowMs: now })).toEqual({ ok: false, reason: 'wrong_device' })
    expect(checkEnvelope(c, { deviceId: 'd1', keys: trusted, replay: fresh(), nowMs: Date.parse('2026-11-20T12:00:00Z') })).toEqual({ ok: false, reason: 'expired' })
    expect(checkEnvelope(c, { deviceId: 'd1', keys: trusted, replay: fresh(), nowMs: Date.parse('2026-11-20T09:50:00Z') })).toEqual({ ok: false, reason: 'not_yet' })
    expect(checkEnvelope(c, { deviceId: 'd1', keys: [], replay: fresh(), nowMs: now })).toEqual({ ok: false, reason: 'unknown_key' })
    expect(checkEnvelope(c, { deviceId: 'd1', keys: [{ ...trusted[0], revoked: true }], replay: fresh(), nowMs: now })).toEqual({ ok: false, reason: 'revoked_key' })
    expect(checkEnvelope(c, { deviceId: 'd1', keys: [{ ...trusted[0], not_after_ms: now - 1 }], replay: fresh(), nowMs: now })).toEqual({ ok: false, reason: 'retired_key' })
    const other = generateSigningKey()
    const byOther = signed(env({ key_id: key.keyId }))
    expect(checkEnvelope({ ...byOther, signature: signText(COMMAND_DOMAIN, byOther.envelope, other.privateKey) }, { deviceId: 'd1', keys: trusted, replay: fresh(), nowMs: now })).toEqual({ ok: false, reason: 'bad_signature' })
    // The same signature under the key-message domain does not verify as a command (domain separation).
    expect(checkEnvelope({ ...c, signature: signText('drishti.key.v1', c.envelope, key.privateKey) }, { deviceId: 'd1', keys: trusted, replay: fresh(), nowMs: now })).toEqual({ ok: false, reason: 'bad_signature' })
  })

  it('replay: a seen command is refused; after it expires its id is forgotten but the floor keeps it out', () => {
    const c = signed(env())
    const replay = fresh()
    const first = checkEnvelope(c, { deviceId: 'd1', keys: trusted, replay, nowMs: now })
    expect(first.ok).toBe(true)
    replay.seen.set('c1', { counter: 3, not_after_ms: Date.parse('2026-11-20T12:00:00Z') })
    expect(checkEnvelope(c, { deviceId: 'd1', keys: trusted, replay, nowMs: now })).toEqual({ ok: false, reason: 'replayed' })
    pruneReplay(replay, Date.parse('2026-11-21T00:00:00Z'))
    expect(replay.seen.size).toBe(0)
    expect(replay.counter_floor).toBe(3)
    // Even a re-signed copy with a fresh end and the old counter is refused.
    expect(checkEnvelope(signed(env({ not_after: '2026-11-22T00:00:00Z', not_before: '2026-11-20T23:00:00Z' })), { deviceId: 'd1', keys: trusted, replay, nowMs: Date.parse('2026-11-21T00:00:00Z') })).toEqual({ ok: false, reason: 'counter_too_old' })
  })

  it('key messages: rotation by the trusted key (bounded), never by a stranger; revocation only by another trusted key', () => {
    const next = generateSigningKey()
    const keys: TrustedKey[] = [{ key_id: key.keyId, x: key.x, y: key.y, not_after_ms: null, revoked: false, generation: 1 }]
    expect(applyKeyMessage(keys, rotationMessage({ keyId: next.keyId, privateKey: next.privateKey, generation: 1 }, next, now + 1000, now), now).ok).toBe(false)
    expect(applyKeyMessage(keys, rotationMessage({ keyId: key.keyId, privateKey: key.privateKey, generation: 1 }, next, now + 40 * 86_400_000, now), now)).toEqual({ ok: false, reason: 'unbounded old key' })
    expect(applyKeyMessage(keys, rotationMessage({ keyId: key.keyId, privateKey: key.privateKey, generation: 1 }, next, now + 86_400_000, now), now).ok).toBe(true)
    expect(keys.map((k) => [k.key_id, k.generation])).toEqual([[key.keyId, 1], [next.keyId, 2]])
    expect(keys[0].not_after_ms).toBe(Math.floor((now + 86_400_000) / 1000) * 1000)
    expect(applyKeyMessage(keys, revocationMessage(key.keyId, { keyId: key.keyId, privateKey: key.privateKey }, now), now).ok).toBe(false)
    expect(applyKeyMessage(keys, revocationMessage(key.keyId, { keyId: next.keyId, privateKey: next.privateKey }, now), now).ok).toBe(true)
    expect(keys[0].revoked).toBe(true)
    expect(keyIdOf(next)).toBe(next.keyId)
  })

  // Review I-1: K1 is suspected stolen; the operator rotates K1 -> K2 (K1 retiring). The thief holding K1 then tries both attacks.
  it('review I-1: an older or retiring key can neither revoke the newer key nor rotate in a key of its own choosing', () => {
    const k1 = generateSigningKey()
    const k2 = generateSigningKey()
    const k3 = generateSigningKey()
    const keys: TrustedKey[] = [{ key_id: k1.keyId, x: k1.x, y: k1.y, not_after_ms: null, revoked: false, generation: 1 }]
    expect(applyKeyMessage(keys, rotationMessage({ ...k1, generation: 1 }, k2, now + 7 * 86_400_000, now), now).ok).toBe(true)
    // 1. K1 revokes K2: refused (K1 is retiring; K2 is newer).
    expect(applyKeyMessage(keys, revocationMessage(k2.keyId, k1, now), now)).toEqual({ ok: false, reason: 'a retiring key may neither rotate nor revoke' })
    expect(keys.find((k) => k.key_id === k2.keyId)?.revoked).toBe(false)
    // 2. K1 rotates to K3 (any generation): refused; K3 is never trusted.
    expect(applyKeyMessage(keys, rotationMessage({ ...k1, generation: 1 }, k3, now + 86_400_000, now), now).ok).toBe(false)
    expect(applyKeyMessage(keys, rotationMessage({ ...k1, generation: 2 }, k3, now + 86_400_000, now), now).ok).toBe(false)
    expect(keys.some((k) => k.key_id === k3.keyId)).toBe(false)
    // Even an older key whose retirement was not received (no bound end here) may not act while a newer key is held.
    const stale: TrustedKey[] = [{ ...keys[0], not_after_ms: null }, { ...keys[1] }]
    expect(applyKeyMessage(stale, revocationMessage(k2.keyId, k1, now), now)).toEqual({ ok: false, reason: 'a newer key exists: an older key may not act' })
    // The active newest key may revoke the older one, never the other way round.
    expect(applyKeyMessage(keys, revocationMessage(k1.keyId, k2, now), now).ok).toBe(true)
    // A rotation must name exactly the next generation.
    const skip: TrustedKey[] = [{ key_id: k2.keyId, x: k2.x, y: k2.y, not_after_ms: null, revoked: false, generation: 2 }]
    expect(applyKeyMessage(skip, rotationMessage({ ...k2, generation: 5 }, k3, now + 86_400_000, now), now)).toEqual({ ok: false, reason: 'the new key must be the next generation' })
  })

  it('review I-1: a compromise rotation revokes the old key in the same signed message', () => {
    const k1 = generateSigningKey()
    const k2 = generateSigningKey()
    const keys: TrustedKey[] = [{ key_id: k1.keyId, x: k1.x, y: k1.y, not_after_ms: null, revoked: false, generation: 1 }]
    expect(applyKeyMessage(keys, rotationMessage({ ...k1, generation: 1 }, k2, now + 86_400_000, now, { revokeOld: true }), now).ok).toBe(true)
    expect(keys.map((k) => [k.generation, k.revoked])).toEqual([[1, true], [2, false]])
    const c = signed(env())
    expect(checkEnvelope(c, { deviceId: 'd1', keys: [{ ...keys[0], x: key.x, y: key.y, key_id: key.keyId }], replay: fresh(), nowMs: now })).toEqual({ ok: false, reason: 'revoked_key' })
  })
})

describe('the check-in fleet part is checked entry by entry (a bad entry never fails the check-in)', () => {
  it('keeps good reports, rebuilds bodies from known fields, scrubs output, drops (but acknowledges) bad ones', () => {
    const r = sanitiseFleet({
      has_keys: true, key_ids: ['k-aaaaaaaaaaaaaaaaaaaaaaaa', 'BAD KEY'],
      reports: [
        { report_id: 'result:c1:abcd1234', job_id: 'j1', command_id: '11111111-1111-1111-1111-111111111111', kind: 'result', body: { outcome: 'applied', exit_code: 0, output_tail: 'done password=hunter2', extra: 'x' } },
        { report_id: 'verify:c1:abcd1234', job_id: 'j1', kind: 'verify', body: { outcome: 'match', expected: { present: true }, observed: { present: true, 'bad key!': 1 } } },
        { report_id: 'short', job_id: 'j1', kind: 'ack' },
        { report_id: 'refused:c2:abcd1234', job_id: 'j2', kind: 'run_anything', body: {} },
      ],
    })
    expect(r.dropped).toBe(2)
    expect(r.dropIds).toEqual(['refused:c2:abcd1234'])
    expect(r.upload?.key_ids).toEqual(['k-aaaaaaaaaaaaaaaaaaaaaaaa'])
    expect(r.upload?.reports).toHaveLength(2)
    expect(r.upload?.reports[0].body).toEqual({ outcome: 'applied', exit_code: 0, output_tail: 'done password=[redacted]' })
    expect(r.upload?.reports[1].body).toEqual({ outcome: 'match', expected: { present: true }, observed: { present: true } })
    expect(sanitiseFleet('nonsense')).toEqual({ upload: null, dropped: 0, dropIds: [] })
  })
})

describe('signer interface', () => {
  const key = generateSigningKey()
  const signer = new FleetSigner({ db: () => ({ rpc: async () => ({ data: { ok: false, reason: 'approvals_missing' }, error: null }) }), key: { keyId: key.keyId, privateKey: key.privateKey, x: key.x, y: key.y } })
  const listen = async (token: string) => {
    const server = createServer(signerHandler(signer, token))
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const port = (server.address() as AddressInfo).port
    return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((r) => server.close(() => r())) }
  }

  it('one operation, behind the client token; strict body; a database refusal is passed on as a final reason', async () => {
    const token = 'x'.repeat(40)
    const s = await listen(token)
    try {
      const post = (body: string, auth = `Bearer ${token}`, type = 'application/json') => fetch(`${s.url}/sign`, { method: 'POST', headers: { Authorization: auth, 'Content-Type': type }, body })
      expect((await post('{}', 'Bearer wrong')).status).toBe(401)
      expect((await fetch(`${s.url}/health`)).status).toBe(401)
      expect((await post('{"org_id":"x"}')).status).toBe(400)
      expect((await post('x'.repeat(5000))).status).toBe(413)
      expect((await post('{}', `Bearer ${token}`, 'text/plain')).status).toBe(415)
      expect((await fetch(`${s.url}/approve`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } })).status).toBe(404)
      const ok = await post(JSON.stringify({ org_id: '11111111-1111-4111-8111-111111111111', job_id: 'j1', lease_token: 'tok-12345678' }))
      expect(await ok.json()).toEqual({ ok: false, reason: 'approvals_missing', retry: false })
      const h = await fetch(`${s.url}/health`, { headers: { Authorization: `Bearer ${token}` } })
      expect(await h.json()).toEqual({ ok: true, key_id: key.keyId })
    } finally {
      await s.close()
    }
    expect(() => signerHandler(signer, 'short')).toThrow(/32 characters/)
  })

  it('the key never comes from the project folder; production refuses a file key unless the risk is accepted; the CNG store says it is not built', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'drishti-signer-'))
    try {
      const file = path.join(dir, 'k.pem')
      writeFileSync(file, generateSigningKey().pem)
      expect(loadSigningKey({ DRISHTI_SIGNER_KEY_FILE: file }, path.resolve(__dirname, '../..')).ok).toBe(true)
      expect(loadSigningKey({ DRISHTI_SIGNER_KEY_FILE: file }, dir)).toMatchObject({ ok: false, error: expect.stringMatching(/inside the project folder/) })
      expect(loadSigningKey({ DRISHTI_SIGNER_KEY_FILE: file, DRISHTI_ENV: 'production' })).toMatchObject({ ok: false, error: expect.stringMatching(/production refuses a file key/) })
      expect(loadSigningKey({ DRISHTI_SIGNER_KEY_FILE: file, DRISHTI_ENV: 'production', DRISHTI_SIGNER_ALLOW_FILE_KEY: '1' }, path.resolve(__dirname, '../..')).ok).toBe(true)
      expect(loadSigningKey({ DRISHTI_SIGNER_KEY_SOURCE: 'cng' })).toMatchObject({ ok: false, error: expect.stringMatching(/not built yet/) })
      expect(loadSigningKey({ DRISHTI_SIGNER_KEY_FILE: 'relative.pem' })).toMatchObject({ ok: false })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('the signed end is bounded by the maintenance window that is open now', () => {
    const at = Date.parse('2026-11-20T17:00:00Z') // 22:30 in Asia/Kolkata
    const w = { kind: 'daily' as const, time_zone: 'Asia/Kolkata', start: '22:00', end: '23:00' }
    expect(new Date(windowEndAfter(w, at)).toISOString()).toBe('2026-11-20T17:30:00.000Z')
    expect(windowEndAfter(null, at)).toBe(Infinity)
    expect(windowEndAfter({ ...w, start: '01:00', end: '02:00' }, at)).toBe(at)
  })
})

describe('engine environment and capabilities', () => {
  it('presence on the database clock; old agents and computers without keys are ineligible with a reason', async () => {
    const env = snapshotEnvironment({
      policy_version: 4, online_window_sec: 900, now_ms: 1_000_000_000,
      endpoints: [
        { id: 'a', location_id: 'l', state: 'active', archived: false, last_checkin_ms: 1_000_000_000 - 60_000, next_checkin_sec: 300, fleet_ready: true, agent_version: '0.4.0' },
        { id: 'b', location_id: 'l', state: 'active', archived: false, last_checkin_ms: 1_000_000_000 - 3_600_000, next_checkin_sec: 300, fleet_ready: true, agent_version: '0.3.0' },
        { id: 'c', location_id: 'l', state: 'revoked', archived: false, last_checkin_ms: null, next_checkin_sec: 300, fleet_ready: false, agent_version: '0.4.1' },
      ],
    })
    expect([env.isOnline('a'), env.isOnline('b'), env.isOnline('c'), env.isOnline('zzz')]).toEqual([true, false, false, false])
    expect(env.currentPolicyVersion('software.install')).toBe(4)
    expect(await env.eligibility('a', makePlan())).toEqual({ eligible: true, reasons: [] })
    expect((await env.eligibility('b', makePlan())).reasons[0]).toMatch(/too old/)
    expect((await env.eligibility('c', makePlan())).reasons).toEqual(expect.arrayContaining([expect.stringMatching(/revoked/)]))
    expect(versionAtLeast('0.10.0', FLEET_MIN_AGENT_VERSION)).toBe(true)
    expect(versionAtLeast(null, FLEET_MIN_AGENT_VERSION)).toBe(false)
    expect(WINDOWS_AGENT_CAPABILITIES.operations).toEqual({ snapshot: false, rollback: false, stop: true, verify: true, reconcile: true })
    expect(WINDOWS_AGENT_CAPABILITIES.kinds['script.run'].min_risk).toBe('high')
  })
})

describe('LAPS (eligible joined computers; workgroup is a separate design)', () => {
  it('eligibility and honest refusals', async () => {
    const base = { endpoint_id: 'e1', os_build: 22631, laps_policy_seen: true }
    expect(lapsEligibility({ ...base, join_type: 'domain' })).toEqual({ eligible: true, directory: 'active_directory' })
    expect(lapsEligibility({ ...base, join_type: 'entra' })).toEqual({ eligible: true, directory: 'entra' })
    expect(lapsEligibility({ ...base, join_type: 'workgroup' })).toMatchObject({ eligible: false, reason: expect.stringMatching(/separate design/) })
    expect(lapsEligibility({ ...base, join_type: 'domain', os_build: 10240 })).toMatchObject({ eligible: false })
    expect(await notConfiguredLaps.read({ ...base, join_type: 'domain' })).toMatchObject({ ok: false, reason: expect.stringMatching(/not built yet/) })
    const fake = new FakeLapsReader(new Map([['e1', { account: 'LocalAdmin', secret: 'synthetic-only', expires_at: null }]]))
    expect(await fake.read({ ...base, join_type: 'domain' })).toMatchObject({ ok: true, account: 'LocalAdmin' })
    expect(await fake.read({ ...base, join_type: 'workgroup' })).toMatchObject({ ok: false })
  })
})

// F-1 fix round (review of 2026-11-20): each test below fails on the code before the fix.
describe('fix round: installs are silent and never restart by themselves (review I-5)', () => {
  it('an msi takes only PROPERTY=value (never a restart property or switch); the agent adds /qn /norestart', () => {
    expect(argumentProblem('msi', 'CHANNEL={channel}')).toBeNull()
    expect(argumentProblem('msi', '/qn')).toMatch(/PROPERTY=value/)
    expect(argumentProblem('msi', 'REBOOT=Force')).toMatch(/fixed/)
    expect(argumentProblem('msi', 'rebootprompt=S')).toMatch(/fixed/)
    expect(argumentProblem('exe', '/forcerestart')).toMatch(/restart/)
    expect(argumentProblem('exe', '-reboot')).toMatch(/restart/)
    expect(argumentProblem('exe', '/norestart')).toBeNull()
    expect(checkDefinition('software.install', 'msi', { ...msiDef, run: { ...msiDef.run, args: ['REBOOT=Force'] } })).toMatchObject({ ok: false })
    const d = checkDefinition('software.install', 'msi', msiDef)
    if (!d.ok) throw new Error('def')
    expect(processArguments('msi', 'software.install', d.value, { channel: 'beta' })).toEqual(['/i', '<staged>', '/qn', '/norestart', 'CHANNEL=beta'])
    expect(processArguments('msi', 'software.uninstall', d.value, { channel: 'beta' })?.slice(0, 4)).toEqual(['/x', '<staged>', '/qn', '/norestart'])
    expect(MSI_REBOOT_EXIT_CODES).toEqual([3010, 1641])
  })

  it('an exe needs its reviewed silent switches and a declared restart behaviour; they come before the arguments', () => {
    const exe = { ...msiDef, run: { args: ['--channel={channel}'], timeout_sec: 600, success_exit_codes: [0] } }
    expect(checkDefinition('software.install', 'exe', exe)).toMatchObject({ ok: false, issues: expect.arrayContaining([expect.stringMatching(/silent switches/), expect.stringMatching(/restart behaviour/)]) })
    const ok = { ...exe, run: { ...exe.run, silent_args: ['/S', '/norestart'], restart: 'none' } }
    const d = checkDefinition('software.install', 'exe', ok)
    expect(d.ok).toBe(true)
    if (!d.ok) return
    expect(processArguments('exe', 'software.install', d.value, { channel: 'stable' })).toEqual(['/S', '/norestart', '--channel=stable'])
    expect(checkDefinition('software.install', 'exe', { ...ok, run: { ...ok.run, silent_args: ['/S', '/forcerestart'] } })).toMatchObject({ ok: false })
    expect(checkDefinition('software.install', 'msi', { ...msiDef, run: { ...msiDef.run, silent_args: ['/S'] } })).toMatchObject({ ok: false })
  })
})

describe('fix round: library items that could never run are refused (review M-8); patterns are bounded (M-12)', () => {
  it('no package-less uninstall or diagnostics', () => {
    const none = { params_schema: {}, run: null, detection: { type: 'none', reason: 'read-only checks' } }
    expect(checkDefinition('diagnostics.run', 'none', none)).toMatchObject({ ok: false })
    expect(checkDefinition('software.uninstall', 'none', { ...none, detection: msiDef.detection })).toMatchObject({ ok: false })
  })

  it('patterns: short, no nested repetition, no back-references', () => {
    expect(patternProblem('^(a+)+$')).toMatch(/repeats/)
    expect(patternProblem('^(\\w)\\1$')).toMatch(/back-references/)
    expect(patternProblem(`^${'a'.repeat(120)}$`)).toMatch(/100/)
    expect(patternProblem('^[A-Z]{2}-[0-9]{3}$')).toBeNull()
    expect(checkDefinition('software.install', 'msi', { ...msiDef, params_schema: { x: { type: 'string', label: 'X', pattern: '^(a*)*$' } } })).toMatchObject({ ok: false })
  })
})

describe('fix round: reconcile never answers "not applied" for a run that started (review I-3)', () => {
  const done = (outcome: string) => ({ state: 'done' as const, launched: true, outcome: { outcome } })
  it('a recorded outcome other than applied is decided by the detection rule', () => {
    expect(reconcileAnswer(done('unknown'), 'mismatch')).toBe('unknown')
    expect(reconcileAnswer(done('failed'), 'mismatch')).toBe('unknown')
    expect(reconcileAnswer(done('unknown'), 'match')).toBe('applied')
    expect(reconcileAnswer(done('partial'), 'mismatch')).toBe('partial')
    expect(reconcileAnswer(done('applied'), 'unsupported')).toBe('applied')
  })
  it('an intent is not applied only when the action never launched', () => {
    expect(reconcileAnswer({ state: 'intent', launched: false, outcome: null }, 'mismatch')).toBe('not_applied')
    expect(reconcileAnswer({ state: 'intent', launched: true, outcome: null }, 'mismatch')).toBe('unknown')
    expect(reconcileAnswer({ state: 'intent', launched: true, outcome: null }, 'match')).toBe('applied')
    expect(reconcileAnswer(null, 'unsupported')).toBe('not_applied')
  })
})

describe('fix round: the signer refuses a plan of an older policy (review M-1); key files obey one rule (M-4)', () => {
  it('policy_changed is a final refusal', async () => {
    const key = generateSigningKey()
    const plan = makePlan({ policy_version: 1 })
    const db = { rpc: async () => ({ data: { ok: true, policy_version: 2, rollout: { plan, payload_hash: 'x' }, job: {} }, error: null }) }
    const signer = new FleetSigner({ db: () => db, key: { keyId: key.keyId, privateKey: key.privateKey, x: key.x, y: key.y } })
    expect(await signer.sign({ org_id: 'o', job_id: 'j', lease_token: 't' })).toEqual({ ok: false, reason: 'policy_changed', retry: false })
  })
  it('the --rotate-to key file is refused inside the project folder or as a relative path', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'drishti-signer-'))
    try {
      const file = path.join(dir, 'next.pem')
      writeFileSync(file, generateSigningKey().pem)
      expect(loadKeyFile(file, path.resolve(__dirname, '../..')).ok).toBe(true)
      expect(loadKeyFile(file, dir)).toMatchObject({ ok: false, error: expect.stringMatching(/inside the project folder/) })
      expect(loadKeyFile('next.pem')).toMatchObject({ ok: false })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// F-1 fix round 2 (re-review N-1): the web app confirms a key proposal only when it verifies in code (the database cannot verify ECDSA).
describe('fix round 2: a key proposal is confirmed only when its rotation verifies against the active key', () => {
  const row = (k: ReturnType<typeof generateSigningKey>, generation: number, status: string, rotation: { envelope: string; signature: string; signed_by: string } | null = null) =>
    ({ key_id: k.keyId, public_x: k.x, public_y: k.y, status, generation, created_at: '', not_after: null, confirmed_at: null, confirmed_by: null, proposed_old_not_after: '2026-11-21T10:00:00.000Z', rotation_message: rotation })
  it('genuine rotation passes; junk signature, a stranger, a wrong generation or a mismatched id do not', () => {
    const k1 = generateSigningKey()
    const k2 = generateSigningKey()
    const evil = generateSigningKey()
    const now = Date.parse('2026-11-20T10:00:00Z')
    const active = row(k1, 1, 'active')
    const good = rotationMessage({ ...k1, generation: 1 }, k2, now + 86_400_000, now)
    expect(proposalProblem(row(k2, 2, 'pending', good), active)).toBeNull()
    // Re-review 2 P-4: the old key's end given to the database must be the signed one (not stretched to 30 days).
    expect(proposalProblem({ ...row(k2, 2, 'pending', good), proposed_old_not_after: '2026-12-19T10:00:00.000Z' }, active)).toMatch(/differs from the signed one/)
    expect(proposalProblem({ ...row(k2, 2, 'pending', good), proposed_old_not_after: null }, active)).toMatch(/differs from the signed one/)
    expect(proposalProblem(row(k2, 2, 'pending', { ...good, signature: 'A'.repeat(86) }), active)).toMatch(/does not verify/)
    const byEvil = rotationMessage({ keyId: evil.keyId, privateKey: evil.privateKey, generation: 1 }, k2, now + 86_400_000, now)
    expect(proposalProblem(row(k2, 2, 'pending', byEvil), active)).toMatch(/not signed by the active key/)
    // The text of a genuine rotation re-used for another key, or another generation.
    expect(proposalProblem(row(evil, 2, 'pending', good), active)).toMatch(/does not introduce this key/)
    expect(proposalProblem(row(k2, 3, 'pending', good), active)).toMatch(/does not introduce this key/)
    expect(proposalProblem({ ...row(k2, 2, 'pending', good), key_id: evil.keyId }, active)).toMatch(/key id does not match/)
    // A first key (no active key): its id must match its point; the administrator compares it with the signer's.
    expect(proposalProblem(row(k1, 1, 'pending'), null)).toBeNull()
  })
})

// Re-review 2 P-2: a rollout waiting for approval (also one its requester never confirmed) offers Cancel on its page.
describe('fix round 3: the rollout page offers cancel while a rollout waits for approval', () => {
  it('the controls are not hidden for pending_approval', () => {
    const page = readSource(path.resolve(__dirname, '../../app/(app)/admin/fleet/rollouts/[id]/page.tsx'), 'utf8')
    const m = /\{manage && !\[([^\]]*)\]\.includes\(r\.state\) && <RolloutControls/.exec(page)
    expect(m, 'the RolloutControls condition').not.toBeNull()
    expect(m![1]).not.toContain('pending_approval')
  })
})
