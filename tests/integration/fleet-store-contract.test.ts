// F-1 brief decision 1: the engine's behaviour must not drift between stores. This file runs the engine's own test suites (store,
// lifecycle, protocol, scenarios, review probes and the property test with fewer runs) against the DATABASE store (lib/fleet/pg-store.ts:
// fleet_store_apply / _read / _lease / _next_seq), each engine in its own namespace of a test organisation. The same files run against
// the in-memory store in the unit suite. Synthetic data only; the namespaces are removed with the test organisation.
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, vi } from 'vitest'
import { PgJobStore } from '@/lib/fleet/pg-store'
import { useStoreFactory } from '@/lib/jobs/testing'
import { createClient } from '@supabase/supabase-js'
import { cleanupOrg, createOrg } from '../setup/fixtures'
import { keepAliveFetch } from '../helpers/keepalive-fetch'

vi.hoisted(() => {
  // The property test's random worlds against the database: a handful of runs (each is hundreds of commits).
  process.env.JOBS_PROPERTY_RUNS = process.env.FLEET_CONTRACT_PROPERTY_RUNS ?? '6'
})

// The heaviest scenario (a maintenance window over many simulated days) makes tens of thousands of database calls.
vi.setConfig({ testTimeout: 300_000 })

let orgId: string
beforeAll(async () => {
  orgId = await createOrg()
  // The service key: the only one that may take the engine lease without a worker lease (tests and diagnostics). Kept-alive
  // connections: thousands of calls (tests/helpers/keepalive-fetch.ts).
  const service = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: keepAliveFetch, headers: { 'x-drishti-test-fixture': 'on' } },
  })
  useStoreFactory(() => new PgJobStore(
    (fn, args) => service.rpc(fn as never, args as never) as unknown as PromiseLike<{ data: unknown; error: { code?: string; message: string } | null }>,
    `test:${randomUUID()}`, orgId, { kind: 'service' },
  ))
}, 60_000)

afterAll(async () => {
  useStoreFactory(null)
  await cleanupOrg(orgId)
})

await import('../unit/jobs-store.test')
await import('../unit/jobs-engine-rollout.test')
await import('../unit/jobs-engine-protocol.test')
await import('../unit/jobs-scenarios.test')
await import('../unit/jobs-review.test')
await import('../unit/jobs-property.test')
