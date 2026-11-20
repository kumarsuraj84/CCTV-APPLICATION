// F-1 (D-9): the command-signing service. A separate small Node process (`npm run signer`) that alone holds the private key
// (lib/fleet/signer-key.ts) and the database identity fleet_signer (EXECUTE on the fleet_signer_* functions only). It offers ONE
// operation to the worker, over 127.0.0.1 with the shared client token SIGNER_SECRET: sign the offer of a job after the database has
// re-checked that it is approved, in its window, not expired and not superseded (lib/fleet/signer-core.ts). Runbook:
// docs/drishti/signer-runbook.md.
//
//   npm run signer                         serve (publishes this key's public point first when it is the first key)
//   npm run signer -- --publish            publish this key and stop
//   npm run signer -- --rotate-to <file>   the CURRENT (active) key signs the introduction of the key in <file> (absolute, outside the
//                                          project) as the next generation; the current key stays accepted by agents for --old-days
//                                          (default 7, at most 30) days, or with --compromise is revoked by the same message; then serve
//                                          with the new key file
//   npm run signer -- --revoke <key id>    the ACTIVE key signs the revocation of an OLDER key (a lost or suspected one)
import { existsSync } from 'node:fs'
import { createClient } from '@supabase/supabase-js'
import { FleetSigner, type SignerDb } from '@/lib/fleet/signer-core'
import { SIGNER_DEFAULT_PORT, startSignerServer } from '@/lib/fleet/signer-http'
import { loadKeyFile, loadSigningKey } from '@/lib/fleet/signer-key'
import { logger } from '@/lib/observability/logger'
import { getSecret } from '@/lib/secrets'
import { refusalMessage, startupProblems } from '@/lib/startup-checks'
import { serviceKeyFor } from '@/lib/supabase/service-clients'
import type { Database } from '@/types/database'

async function main() {
  process.on('unhandledRejection', (e) => logger.error({ event: 'signer_unhandled_rejection', error: e }))
  if (existsSync('.env.local')) process.loadEnvFile('.env.local')
  const startup = startupProblems('signer')
  for (const w of startup.warnings) logger.warn({ event: 'signer_startup_warning', message: w })
  if (startup.problems.length > 0) {
    logger.error({ event: 'signer_config_refused', message: refusalMessage('signer', startup.problems) })
    process.exit(1)
  }
  const dbKey = serviceKeyFor('fleet_signer')
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !dbKey.ok) {
    logger.error({ event: 'signer_config_missing', message: dbKey.ok ? 'NEXT_PUBLIC_SUPABASE_URL is required' : dbKey.error })
    process.exit(1)
  }
  const key = loadSigningKey()
  if (!key.ok) {
    logger.error({ event: 'signer_key_refused', message: key.error })
    process.exit(1)
  }
  const client = createClient<Database>(process.env.NEXT_PUBLIC_SUPABASE_URL, dbKey.key, { auth: { autoRefreshToken: false, persistSession: false } })
  const db: SignerDb = { rpc: (fn, args) => client.rpc(fn as never, args as never) as unknown as PromiseLike<{ data: unknown; error: { code?: string; message: string } | null }> }
  const log = (e: Record<string, unknown>) => logger.info(e)
  const signer = new FleetSigner({ db: () => db, key: key.key, log })

  const args = process.argv.slice(2)
  const arg = (name: string) => {
    const i = args.indexOf(name)
    return i >= 0 ? args[i + 1] : undefined
  }
  if (args.includes('--rotate-to')) {
    const file = arg('--rotate-to')
    if (!file) throw new Error('--rotate-to needs the new key file')
    // Review M-4: the new key file obeys the same rules as the serving key (absolute, outside the project folder).
    const loaded = loadKeyFile(file)
    if (!loaded.ok) {
      logger.error({ event: 'signer_key_refused', message: loaded.error })
      process.exit(1)
    }
    const next = loaded.key
    const days = Math.min(30, Math.max(1, Number(arg('--old-days') ?? 7)))
    // --compromise: the old key is suspected; the same signed message revokes it (no window in which it could still act).
    const compromise = args.includes('--compromise')
    const r = await signer.rotateTo(next, Date.now() + days * 86_400_000, { revokeOld: compromise })
    // Fix round 2 (re-review N-1): the new key is only PROPOSED; an administrator confirms it (Fleet changes > Signing keys) before agents
    // learn it or it can sign. Compare this key id with the one shown there.
    logger.info({ event: 'signer_key_rotated', ok: r.ok, organisations: r.rotated, new_key: next.keyId, old_key: signer.keyId, old_days: days, compromise, message: r.error, next_step: 'an administrator confirms the proposed key on Fleet changes > Signing keys' })
    process.exit(r.ok ? 0 : 1)
  }
  if (args.includes('--revoke')) {
    const id = arg('--revoke')
    if (!id) throw new Error('--revoke needs a key id')
    const r = await signer.revoke(id)
    logger.info({ event: 'signer_key_revoked', ok: r.ok, organisations: r.revoked, key: id, by: signer.keyId, message: r.error })
    process.exit(r.ok ? 0 : 1)
  }
  const published = await signer.publish()
  if (!published.ok) {
    // A second key without a rotation message is refused by the database: rotate with the current key first (runbook).
    logger.error({ event: 'signer_key_not_published', key: signer.keyId, message: published.error })
    process.exit(1)
  }
  // A first key is only PROPOSED: it signs nothing until an administrator confirms it (Fleet changes > Signing keys).
  logger.info({ event: 'signer_key_published', key: signer.keyId, organisations: published.published, next_step: 'confirm this key id on Fleet changes > Signing keys where it is proposed' })
  if (args.includes('--publish')) process.exit(0)

  const clientToken = getSecret('signer')
  if (!clientToken) {
    logger.error({ event: 'signer_config_missing', message: 'SIGNER_SECRET (the worker\'s client token, 32+ characters) is not set: node scripts/gen-secrets.mjs' })
    process.exit(1)
  }
  const port = Number(process.env.SIGNER_PORT ?? SIGNER_DEFAULT_PORT)
  await startSignerServer(signer, clientToken, port, log)
  logger.info({ event: 'signer_started', port, key: signer.keyId, store: key.store })
  // New organisations get the key too (their agents bootstrap it at enrolment or their first fleet check-in).
  const again = setInterval(() => void signer.publish().catch(() => undefined), 5 * 60_000)
  again.unref?.()
}

main().catch((e) => {
  logger.error({ event: 'signer_crashed', error: e })
  process.exit(1)
})
