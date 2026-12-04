import { statfs } from 'node:fs/promises'
import { getWorkerStatus } from '@/lib/monitor/health'
import { logger } from '@/lib/observability/logger'
import { isProductionMode } from '@/lib/runtime-mode'
import { collectHealth, diskDirs, expectedMigration, type DetailedHealth, type DiskInfo, type OpsDbStatus } from '@/lib/ops/health'
import { readGatewayHealth } from '@/lib/streams/gateway-health'
import { createAdminClient } from '@/lib/supabase/admin'

// P5.4: the real inputs of lib/ops/health.ts on the web server. The database part goes through the web app's own role (app_web:
// ops_health_status, worker_state, worker_leases); the gateway through its /g/health (lib/streams/gateway-health.ts); the disks are
// those holding DRISHTI_DATA_DIR (data and logs) and DRISHTI_BACKUP_DIR (backups, deploy/windows), or the server's own folder.

export async function diskInfo(dir: string): Promise<DiskInfo | null> {
  try {
    const s = await statfs(dir)
    return { path: dir, freeBytes: Number(s.bavail) * Number(s.bsize), totalBytes: Number(s.blocks) * Number(s.bsize) }
  } catch {
    return null
  }
}

/**
 * DW-2 fix round 1 (R5): the expiry of the anon and service_role keys when Drishti signed them (iss "drishti": a self-run data API,
 * scripts/gen-secrets.mjs --data-services); undefined on a Supabase stack (its own keys). Only the exp claim is read: the signature is
 * PostgREST's and Auth's business, and nothing of a key is ever shown.
 */
export function apiKeyExpiries(env: Record<string, string | undefined>): { name: string; exp: number | null }[] | undefined {
  const keys: [string, string | undefined][] = [['NEXT_PUBLIC_SUPABASE_ANON_KEY', env.NEXT_PUBLIC_SUPABASE_ANON_KEY], ['SUPABASE_SERVICE_ROLE_KEY', env.SUPABASE_SERVICE_ROLE_KEY]]
  const claims = keys.map(([name, jwt]) => {
    try {
      const c = JSON.parse(Buffer.from(String(jwt ?? '').split('.')[1] ?? '', 'base64url').toString('utf8')) as { iss?: unknown; exp?: unknown }
      return { name, iss: c.iss, exp: typeof c.exp === 'number' && Number.isFinite(c.exp) ? c.exp : null }
    } catch {
      return { name, iss: undefined, exp: null }
    }
  })
  if (!claims.some((c) => c.iss === 'drishti')) return undefined
  return claims.map(({ name, exp }) => ({ name, exp }))
}

export function readDetailedHealth(env: Record<string, string | undefined> = process.env): Promise<DetailedHealth> {
  const admin = createAdminClient()
  return collectHealth({
    // The literal next.config inlines at build time (review M-15), as app/api/version/route.ts reads it.
    build: process.env.NEXT_PUBLIC_BUILD_ID || 'dev',
    now: () => new Date(),
    opsStatus: async () => {
      const { data, error } = await admin.rpc('ops_health_status')
      if (error || !data || typeof data !== 'object') throw new Error('ops_health_status could not be read')
      return data as unknown as OpsDbStatus
    },
    workerStatus: () => getWorkerStatus(admin),
    gateway: () => readGatewayHealth(),
    disk: () => Promise.all(diskDirs(env, process.cwd()).map((d) => diskInfo(d))),
    expectedMigration: () => expectedMigration(process.cwd(), env),
    production: isProductionMode(env),
    workerExpected: (env.DRISHTI_WORKER_EXPECTED ?? '').trim().toLowerCase() !== 'false',
    // NEXT_PUBLIC_SUPABASE_ANON_KEY is inlined at build time: process.env gives the key the pages were built with.
    apiKeys: apiKeyExpiries({ ...env, NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? env.NEXT_PUBLIC_SUPABASE_ANON_KEY }),
  })
}

/** A lasting problem would otherwise be logged on every request; once a minute is enough. Only the names of the failed checks. */
const DEGRADED_LOG_EVERY_MS = 60_000
let lastDegradedLog = Number.NEGATIVE_INFINITY
export function logIfDegraded(h: DetailedHealth, nowMs: number = Date.now()): void {
  if (h.status === 'ok' || nowMs - lastDegradedLog < DEGRADED_LOG_EVERY_MS) return
  lastDegradedLog = nowMs
  logger.warn({ event: 'health_degraded', failed: h.checks.filter((c) => c.state === 'failed').map((c) => c.key) })
}
