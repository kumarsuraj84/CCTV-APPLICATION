// F-1 test world: the REAL route code (enrol, check-in, artifact download), the real signer code (in process, its own database role
// fleet_signer, a key made for the test), the real worker cycle (monitor_worker role, a fenced worker lease of its own), the real web
// administration code (app_web for the store, the person's own client for every decision) against the local database, and simulated
// Windows computers (lib/agent/simulator.ts + lib/fleet/agent-sim.ts). Synthetic data in test organisations only.
import { spawn } from 'node:child_process'
import { createHmac, randomUUID } from 'node:crypto'
import { expect } from 'vitest'
import { createEnrolmentToken } from '@/lib/agent/admin'
import type { EnrolResponse } from '@/lib/agent/protocol'
import { asAgentDb, handleArtifact, handleCheckin, handleEnrol, type AgentDeps } from '@/lib/agent/service'
import { AgentSimulator, type Transport } from '@/lib/agent/simulator'
import { FleetPC, type Behaviour } from '@/lib/fleet/agent-sim'
import { createRollout, decideRollout, decideSigningKey, reviewArtifact, uploadArtifact, type Actor, type RolloutInput } from '@/lib/fleet/admin'
import { generateSigningKey } from '@/lib/fleet/envelope'
import { FleetSigner, type SignerDb } from '@/lib/fleet/signer-core'
import { directSignerClient, type SignerClient } from '@/lib/fleet/signer-http'
import { runFleetCycle, type CycleReport, type FleetWorkerDeps } from '@/lib/fleet/worker'
import type { Clock } from '@/lib/jobs/engine-deps'
import { adminClient, type TestUser } from '../setup/fixtures'
import { createClient } from '@supabase/supabase-js'
import type { Database } from '@/types/database'
import { localJwtSecret, serviceClient, serviceKey, TEST_FIXTURE_HEADERS, type ServiceRole } from '../setup/service-keys'
import { keepAliveFetch } from './keepalive-fetch'

/** A service-role client over kept-alive connections (the fleet tests make many calls; see keepalive-fetch.ts). One per role. */
const clients = new Map<ServiceRole, ReturnType<typeof serviceClient>>()
export function fleetClient(role: ServiceRole): ReturnType<typeof serviceClient> {
  let c = clients.get(role)
  if (!c) {
    c = createClient<Database>(process.env.NEXT_PUBLIC_SUPABASE_URL!, serviceKey(role), { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: keepAliveFetch, headers: TEST_FIXTURE_HEADERS } })
    clients.set(role, c)
  }
  return c
}

type RpcAnswer = { data: unknown; error: { code?: string; message: string } | null }
export const call = (c: { rpc: unknown }, fn: string, args: object = {}) =>
  (c as { rpc: (f: string, a: object) => PromiseLike<RpcAnswer> }).rpc(fn, args)

const allow = { hit: async () => ({ allowed: true as const }) }
export const agentDeps = (): AgentDeps => ({ db: () => asAgentDb(fleetClient('agent_service')), limiter: allow, env: {} })
export const transport: Transport = async (path, init) => {
  const req = new Request(`http://drishti.test${path}`, init)
  if (path === '/api/agent/enrol') return handleEnrol(req, agentDeps())
  if (path === '/api/agent/artifact') return handleArtifact(req, agentDeps())
  return handleCheckin(req, agentDeps())
}

/** A controllable clock for the worker's engine (deadlines); everything else uses real time. */
export class WorkerClock implements Clock {
  private offset = 0
  now(): number {
    return Date.now() + this.offset
  }
  advance(ms: number): void {
    this.offset += ms
  }
  /** Back to real time (tests only: the engine itself never sees a clock go back within one cycle). */
  reset(): void {
    this.offset = 0
  }
}

/**
 * A client for a test person in a session confirmed with the authenticator app (aal2, a sign-in now): a short-lived JWT signed with
 * the LOCAL stack's secret, as the integration tests already do for the service roles. Test people only.
 */
export function aal2Client(user: TestUser): ReturnType<typeof serviceClient> {
  const now = Math.floor(Date.now() / 1000)
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const head = b64({ alg: 'HS256', typ: 'JWT' })
  const body = b64({
    aud: 'authenticated', iat: now, exp: now + 600, sub: user.id, email: user.email, role: 'authenticated', aal: 'aal2',
    amr: [{ method: 'password', timestamp: now }, { method: 'totp', timestamp: now }], session_id: randomUUID(), is_anonymous: false,
  })
  const jwt = `${head}.${body}.${createHmac('sha256', localJwtSecret()).update(`${head}.${body}`).digest('base64url')}`
  return createClient<Database>(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: keepAliveFetch, headers: { Authorization: `Bearer ${jwt}` } },
  })
}

/** An administrator (holding it.script.run for the organisation) confirms a proposed signing key as the person (aal2). */
export async function confirmKey(admin: TestUser, orgId: string, keyId: string): Promise<void> {
  const r = await decideSigningKey(aal2Client(admin), orgId, keyId, 'confirm')
  if (!r.ok) throw new Error(`confirm ${keyId}: ${r.error}`)
}

/** psql as the database OWNER (break-glass functions no API role may call), local stack only. */
export function ownerSql(sql: string): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn('docker', ['exec', '-i', process.env.SUPABASE_DB_CONTAINER ?? 'supabase_db_cctv_hub', 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-q', '-At', '-f', '-'])
    let out = ''
    let err = ''
    p.stdout.on('data', (d) => (out += String(d)))
    p.stderr.on('data', (d) => (err += String(d)))
    p.on('close', (c) => resolve({ code: c, out, err }))
    p.stdin.end(sql)
  })
}

/** A real signer with a key made for this test and its database role fleet_signer; publish(orgId) before computers enrol. */
export async function testSigner(): Promise<{ signer: FleetSigner; client: SignerClient; key: ReturnType<typeof generateSigningKey> }> {
  const db = fleetClient('fleet_signer')
  const sdb: SignerDb = { rpc: (fn, args) => call(db, fn, args) }
  const key = generateSigningKey()
  const signer = new FleetSigner({ db: () => sdb, key: { keyId: key.keyId, privateKey: key.privateKey, x: key.x, y: key.y } })
  return { signer, client: directSignerClient(signer), key }
}

const FILE_HOLDER = randomUUID()

/** A worker lease of its own (fenced like the real one) and the worker's database role. */
export async function testWorker(o: { signer: SignerClient; clock?: Clock; holder?: string; leaseName?: string }): Promise<FleetWorkerDeps & { leaseName: string; token: number; run(): Promise<CycleReport> }> {
  const db = fleetClient('monitor_worker')
  const leaseName = o.leaseName ?? `fleet:t${randomUUID().slice(0, 8)}`
  // One engine-lease holder per test file (a new holder would wait for the previous one's 60 s engine lease to run out).
  const holder = o.holder ?? FILE_HOLDER
  const got = await call(db, 'worker_acquire_lease', { p_name: leaseName, p_holder: holder, p_ttl_sec: 900 })
  if (got.error) throw new Error(got.error.message)
  const row = (got.data as { acquired?: boolean; fencing_token: number }[])[0]
  if (row.acquired === false) throw new Error(`the worker lease ${leaseName} is held by another worker`)
  const token = Number(row.fencing_token)
  const deps: FleetWorkerDeps = {
    rpc: (fn, args) => call(db, fn, args), lease: { name: leaseName, token: () => token }, signer: o.signer, holder, clock: o.clock,
  }
  return { ...deps, leaseName, token, run: () => runFleetCycle(deps) }
}

/** A worker gives its lease up (as at shutdown): its token is stale from now on. */
export async function releaseWorker(w: { leaseName: string; holder: string; token: number }): Promise<void> {
  const r = await call(fleetClient('monitor_worker'), 'worker_release_lease', { p_name: w.leaseName, p_holder: w.holder, p_fencing_token: w.token })
  if (r.error) throw new Error(r.error.message)
}

export async function enrolPC(web: ReturnType<typeof serviceClient>, actor: Actor, location: string, o: { behaviour?: Behaviour; version?: string; name?: string } = {}): Promise<FleetPC> {
  const t = await createEnrolmentToken(web, actor, { locationId: location, validHours: 1, label: 'f1' })
  if (!t.ok) throw new Error(t.error)
  const sim = new AgentSimulator({ transport, computerName: o.name ?? `F1-${randomUUID().slice(0, 6)}`, agentVersion: o.version ?? '0.4.0', features: ['branding', 'fleet'] })
  const r = await sim.enrol(t.token)
  expect(r.status).toBe(200)
  const pc = new FleetPC(sim, { behaviour: o.behaviour })
  pc.trustKeys((r.body as EnrolResponse).signing_keys ?? [])
  return pc
}

/** An OLE-compound-file header followed by random bytes: passes the .msi type check (never executed anywhere). */
export const fakeMsi = (seed = randomUUID()) => Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.from(`synthetic test package ${seed}`)])

export const productCode = () => `{${randomUUID().toUpperCase()}}`

export const msiDefinition = (code: string) => JSON.stringify({
  params_schema: { channel: { type: 'string', label: 'Update channel', required: false, max_length: 20, enum: ['stable', 'beta'], default: 'stable' } },
  // An msi takes PROPERTY=value only: the agent itself runs it /qn /norestart (fix round, review I-5).
  run: { args: ['CHANNEL={channel}'], timeout_sec: 600, success_exit_codes: [0, 3010], reboot_exit_codes: [3010] },
  detection: { type: 'msi_product', product_code: code, present: true },
})

/** A library item uploaded by `author` (the upload ticket as their own client) and approved by `reviewer` (their own client). */
export async function approvedArtifact(web: ReturnType<typeof serviceClient>, author: TestUser, orgId: string, reviewer: TestUser, o: { name?: string; family?: string | null; risk?: 'medium' | 'high'; code?: string } = {}) {
  const code = o.code ?? productCode()
  const up = await uploadArtifact(web, author.client, {
    orgId, family: o.family ?? null, name: o.name ?? `Test package ${randomUUID().slice(0, 4)}`, description: null, action: 'software.install', risk: o.risk ?? 'medium',
    file: { name: 'package.msi', bytes: fakeMsi() }, definitionJson: msiDefinition(code), rollbackFamily: null,
  })
  if (!up.ok) throw new Error(`${up.error} ${(up.issues ?? []).join('; ')}`)
  const rv = await reviewArtifact(reviewer.client, up.id, 'approved', 'checked in test')
  if (!rv.ok) throw new Error(rv.error)
  return { id: up.id, family: up.family_id, code }
}

export const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')

export function rolloutInput(artifactId: string, scopeIds: string[], o: Partial<RolloutInput> = {}): RolloutInput {
  return {
    title: `F1 rollout ${randomUUID().slice(0, 4)}`, artifactId, params: {}, scopeKind: 'location', scopeIds, exclude: [],
    notBefore: iso(Date.now() - 60_000), expiresAt: iso(Date.now() + 2 * 86_400_000), window: null,
    canary: { mode: 'first_n', count: 1, soakMinutes: 0 }, batchSize: 2, globalConcurrency: 5, perLocationConcurrency: 5, batchSoakMinutes: 0,
    stopAfterFailures: 2, stopAfterFailurePct: 60, stopAfterConsecutive: 2, maxAttempts: 2, risk: 'medium', ...o,
  }
}

/** Create (as `requester`) and approve (as `approver`), so it is scheduled. */
export async function approvedRollout(web: ReturnType<typeof serviceClient>, requester: TestUser, approver: TestUser, orgId: string, input: RolloutInput): Promise<string> {
  const c = await createRollout(web, requester.client, { id: requester.id, orgId }, input)
  if (!c.ok) throw new Error(`${c.error} ${(c.issues ?? []).join('; ')}`)
  const subject = await subjectOf(orgId, c.rolloutId)
  const d = await decideRollout(web, approver.client, { id: approver.id, orgId }, c.rolloutId, { decision: 'approve', subject, acknowledged: true, note: null })
  if (!d.ok) throw new Error(d.error)
  expect(d.state).toBe('scheduled')
  return c.rolloutId
}

export async function subjectOf(orgId: string, rolloutId: string): Promise<string> {
  const { data } = await adminClient().from('fleet_rollouts').select('record').eq('ns', `org:${orgId}`).eq('id', rolloutId).single()
  return (data as unknown as { record: { approval_subject: string } }).record.approval_subject
}

export async function rolloutState(orgId: string, id: string): Promise<{ state: string; jobs: { id: string; target_id: string; state: string; attempt: number; record: Record<string, unknown> }[] }> {
  const r = await adminClient().from('fleet_rollouts').select('state').eq('ns', `org:${orgId}`).eq('id', id).single()
  const j = await adminClient().from('fleet_jobs').select('id, target_id, state, record').eq('ns', `org:${orgId}`).eq('rollout_id', id).order('ord')
  return {
    state: (r.data as { state: string }).state,
    jobs: ((j.data ?? []) as { id: string; target_id: string; state: string; record: { attempt: number } }[]).map((x) => ({ ...x, attempt: x.record.attempt, record: x.record as unknown as Record<string, unknown> })),
  }
}

/** Alternates worker cycles and computer cycles until `done` (or the step limit). */
export async function drive(worker: { run(): Promise<CycleReport> }, pcs: FleetPC[], done: () => Promise<boolean>, o: { steps?: number; between?: () => void | Promise<void> } = {}): Promise<number> {
  for (let i = 0; i < (o.steps ?? 40); i++) {
    await worker.run()
    if (await done()) return i
    for (const pc of pcs) await pc.cycle()
    await o.between?.()
  }
  return -1
}
