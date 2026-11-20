// M-1 test world: a test organisation's devices, the person's calls and a worker tick with FAKE probes (no real device is contacted).
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/types/database'
import { notProvidedRecordingHealth, type CentralProbes } from '@/lib/central/checks'
import { runCentralOrg, type CentralDeps } from '@/lib/central/worker'
import { DEFAULTS, type CheckKind } from '@/lib/central/types'
import { adminClient, type TestUser } from '../setup/fixtures'
import { localJwtSecret, serviceClient } from '../setup/service-keys'
import { takeTestLease, testLeaseName } from '../setup/lease'

export type Rpc = (fn: string, args?: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { code?: string; message: string } | null }>
export const rpcOf = (c: SupabaseClient<Database>): Rpc => (fn, args = {}) => c.rpc(fn as never, args as never) as never

/** A person's client whose sign-in happened `signedInSecAgo` seconds ago (aal1 or aal2), signed with the LOCAL stack's secret. Test people only. */
export function personClient(user: TestUser, o: { signedInSecAgo?: number; aal2?: boolean } = {}): SupabaseClient<Database> {
  const now = Math.floor(Date.now() / 1000)
  const signed = now - (o.signedInSecAgo ?? 0)
  const b64 = (x: object) => Buffer.from(JSON.stringify(x)).toString('base64url')
  const head = b64({ alg: 'HS256', typ: 'JWT' })
  const amr = [{ method: 'password', timestamp: signed }, ...(o.aal2 ? [{ method: 'totp', timestamp: signed }] : [])]
  const body = b64({ aud: 'authenticated', iat: now, exp: now + 600, sub: user.id, email: user.email, role: 'authenticated', aal: o.aal2 ? 'aal2' : 'aal1', amr, session_id: randomUUID(), is_anonymous: false })
  const jwt = `${head}.${body}.${createHmac('sha256', localJwtSecret()).update(`${head}.${body}`).digest('base64url')}`
  return createClient<Database>(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false }, global: { headers: { Authorization: `Bearer ${jwt}` } },
  })
}

/** A unique private address prefix per test file run (addresses are unique within an address space). */
export function addressPrefix(): string {
  const b = randomBytes(2)
  return `10.${100 + (b[0] % 100)}.${b[1]}`
}

/** Many devices at a location in one insert (service key, like the fixtures). Returns their ids in order. */
export async function createDevices(orgId: string, locationId: string, n: number, o: { prefix: string; start?: number; type?: string; port?: number | null; name?: string }): Promise<string[]> {
  const [a, b, c] = o.prefix.split('.').map(Number)
  const rows = Array.from({ length: n }, (_, i) => {
    const k = (o.start ?? 0) + i
    const ip = `${a}.${(b + Math.floor(k / 62500)) % 256}.${(c + Math.floor(k / 250)) % 256}.${1 + (k % 250)}`
    return { org_id: orgId, location_id: locationId, type: (o.type ?? 'server') as Database['public']['Enums']['device_type'], name: `${o.name ?? 'DEV'}-${k}`, ip, tcp_port: o.port === undefined ? 80 : o.port }
  })
  const ids: string[] = []
  for (let i = 0; i < rows.length; i += 500) {
    const { data, error } = await adminClient().from('assets').insert(rows.slice(i, i + 500)).select('id, name')
    if (error) throw new Error(`createDevices failed: ${error.message}`)
    const byName = new Map((data ?? []).map((d) => [d.name, d.id]))
    for (const r of rows.slice(i, i + 500)) ids.push(byName.get(r.name)!)
  }
  return ids
}

export async function setUplink(locationId: string, assetId: string | null): Promise<void> {
  const { error } = await adminClient().from('locations').update({ uplink_asset_id: assetId }).eq('id', locationId)
  if (error) throw new Error(`setUplink failed: ${error.message}`)
}

/** Enables a check of `kind` on each device as the person (mon_check_save), with the kind's defaults and optional overrides. */
export async function enableChecks(person: SupabaseClient<Database>, assetIds: string[], kind: CheckKind = 'reachability', o: { openAfter?: number; closeAfter?: number; intervalSec?: number; freshnessSec?: number; params?: Record<string, number>; concurrency?: number } = {}): Promise<void> {
  const d = DEFAULTS[kind]
  let next = 0
  const errors: string[] = []
  await Promise.all(Array.from({ length: o.concurrency ?? 16 }, async () => {
    for (;;) {
      const i = next++
      if (i >= assetIds.length) return
      const { error } = await rpcOf(person)('mon_check_save', {
        p_asset: assetIds[i], p_kind: kind, p_enabled: true, p_interval_sec: o.intervalSec ?? d.intervalSec, p_timeout_ms: d.timeoutMs,
        p_freshness_sec: o.freshnessSec ?? d.freshnessSec, p_open_after: o.openAfter ?? d.openAfter, p_close_after: o.closeAfter ?? d.closeAfter, p_params: o.params ?? d.params,
      })
      if (error) errors.push(error.message)
    }
  }))
  if (errors.length) throw new Error(`enableChecks: ${errors[0]} (${errors.length} failures)`)
}

/** Fake network: every address answers unless it is in `down`. Counts what was asked (to prove nothing real is contacted). */
export class FakeNetwork {
  down = new Set<string>()
  asked: string[] = []
  probes(): CentralProbes {
    const answer = async (host: string) => {
      this.asked.push(host)
      return this.down.has(host) ? { ok: false, error: 'No answer in time.' } : { ok: true }
    }
    return {
      tcp: (host) => answer(host), icmp: (host) => answer(host),
      cert: async (host) => (this.down.has(host) ? { ok: false, error: 'No answer in time.' } : { ok: true, validTo: new Date(Date.now() + 90 * 86400_000).toISOString() }),
      recording: notProvidedRecordingHealth,
    }
  }
}

/** One clock for every test worker of a file: it only moves forward, so checks scheduled by an earlier worker are due for a later one. */
let worldClock = Date.now()

/**
 * A worker for one test organisation: its own test lease (never 'central'), the real monitor_worker database role, fake probes and a
 * clock the test moves (each tick() advances it by `stepSec`, default 61 s: a reachability check is due at every tick, as in real life).
 */
export async function centralWorker(orgId: string, net: FakeNetwork, o: { stepSec?: number; limits?: CentralDeps['limits']; seed?: number } = {}) {
  // A seed gives production-like jitter (review finding 1); without one the jitter is zero (lock-step).
  let seed = o.seed ?? 0
  const rand = o.seed === undefined ? () => 0.5 : () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 }
  const lease = await takeTestLease(testLeaseName())
  const mw = serviceClient('monitor_worker')
  const deps: CentralDeps = {
    rpc: rpcOf(mw), lease: { name: lease.name, token: () => lease.token }, probes: net.probes(), clock: () => worldClock, rand, limits: o.limits,
  }
  return {
    lease, deps,
    async tick() {
      worldClock = Math.max(worldClock + (o.stepSec ?? 61) * 1000, Date.now())
      return runCentralOrg(deps, orgId)
    },
  }
}

export async function deviceStates(orgId: string): Promise<Map<string, Database['public']['Tables']['mon_device_state']['Row']>> {
  const out = new Map<string, Database['public']['Tables']['mon_device_state']['Row']>()
  for (let from = 0; ; from += 1000) {
    const { data, error } = await adminClient().from('mon_device_state').select('*').eq('org_id', orgId).order('asset_id').range(from, from + 999)
    if (error) throw new Error(error.message)
    for (const r of data ?? []) out.set(r.asset_id, r)
    if ((data ?? []).length < 1000) return out
  }
}

export async function incidents(orgId: string) {
  const { data, error } = await adminClient().from('mon_incidents').select('*').eq('org_id', orgId).order('opened_at')
  if (error) throw new Error(error.message)
  return data ?? []
}

/** Review N-8: one bounded batch of a test organisation's monitoring rows (mon_purge_test); returns how many are left. */
export async function purgeMonitoring(orgId: string): Promise<number> {
  const { data, error } = await rpcOf(adminClient())('mon_purge_test', { p_org: orgId, p_limit: 20000 })
  if (error) throw new Error(`mon_purge_test failed: ${error.message}`)
  return Number(data)
}
