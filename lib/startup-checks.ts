import { isProductionMode } from '@/lib/runtime-mode'
import { getSecret, PRODUCTION_SECRET_LENGTH, SECRET_PURPOSES, secretEnvName, secretWeakness, type SecretPurpose } from '@/lib/secrets'
import { connectRefusal } from '@/lib/security/targets'
import { SERVICE_KEY_ENV, serviceKeyFor, type ServiceRole } from '@/lib/supabase/service-clients'

// Start-up checks of the three processes (P2-6 review round 1: I-1, I-2, M-4, M-16). Every process calls startupProblems() before it
// serves anything — the web app from instrumentation.ts, the worker and the gateway from services/*/index.ts. In production mode
// (lib/runtime-mode.ts) any problem stops the process with the plain message; in development the same findings are warnings only (the
// fallback to the service key stays, with its warning). Never returns or mentions a key or secret value.

export type ProcessName = 'web' | 'worker' | 'gateway' | 'signer'
type Env = Record<string, string | undefined>

// F-1: the signer service has its own key (fleet_signer) and the client token the worker presents (SIGNER_SECRET).
const ROLES: Record<ProcessName, ServiceRole[]> = { web: ['app_web', 'media_service', 'agent_service'], worker: ['monitor_worker'], gateway: ['video_gateway'], signer: ['fleet_signer'] }
const SECRETS: Record<ProcessName, SecretPurpose[]> = { web: ['stream_token', 'access_preview', 'merge_confirm', 'verified_user'], worker: [], gateway: ['stream_token'], signer: ['signer'] }
const GO2RTC: Record<ProcessName, boolean> = { web: true, worker: false, gateway: true, signer: false }
/** A key that ends within this many days is announced at every start. */
export const KEY_WARN_DAYS = 30

function claims(jwt: string): { exp?: number } | null {
  const part = jwt.split('.')[1]
  if (!part) return null
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as { exp?: number }
  } catch {
    return null
  }
}

export function startupProblems(proc: ProcessName, env: Env = process.env, now: number = Date.now()): { problems: string[]; warnings: string[] } {
  const production = isProductionMode(env)
  const problems: string[] = []
  const warnings: string[] = []
  const add = (text: string) => (production ? problems : warnings).push(text)

  for (const role of ROLES[proc]) {
    const name = SERVICE_KEY_ENV[role]
    const k = serviceKeyFor(role, env)
    if (!k.ok) {
      add(k.error)
      continue
    }
    if (k.fallback) {
      add(`${name} is not set: this process uses the full service key.`)
      continue
    }
    const exp = claims(k.key)?.exp
    if (typeof exp === 'number') {
      const daysLeft = Math.floor((exp * 1000 - now) / 86_400_000)
      if (exp * 1000 <= now) add(`${name} has ended (it is older than its one-year lifetime): make a new one with node scripts/gen-secrets.mjs --rotate=${name}.`)
      else if (daysLeft < KEY_WARN_DAYS) warnings.push(`${name} ends in ${daysLeft} days: rotate it (node scripts/gen-secrets.mjs --rotate=${name}) and restart.`)
    }
  }

  // The full service key belongs to the web app (GoTrue's admin API) and the scripts only (ADR, review Release-1 ruling).
  if (production && proc !== 'web' && env.SUPABASE_SERVICE_ROLE_KEY?.trim()) {
    problems.push(`SUPABASE_SERVICE_ROLE_KEY must not be in the ${proc}'s environment in production (give each process its own env file).`)
  }

  for (const purpose of SECRETS[proc]) {
    const name = secretEnvName(purpose)
    // P5.4 brief item 3: production refuses a missing, short (under 32 characters) or weak secret; development keeps the old minimum.
    if (production) {
      const p = productionSecretProblem(name, env[name])
      if (p) problems.push(p)
    } else if (!getSecret(purpose, env)) add(`${name} is not set (or too short).`)
  }

  if (GO2RTC[proc]) {
    const user = env.GO2RTC_API_USERNAME?.trim()
    const pass = env.GO2RTC_API_PASSWORD?.trim()
    if (!user || !pass || !getSecret('go2rtc_api', env)) {
      add('GO2RTC_API_USERNAME and GO2RTC_API_PASSWORD (32 characters or more) are required: go2rtc\'s API must ask for its login.')
    } else if (production) {
      const weak = secretWeakness(pass)
      if (weak) problems.push(`GO2RTC_API_PASSWORD ${weak} (easy to guess): make a new one with node scripts/gen-secrets.mjs --rotate=GO2RTC_API_PASSWORD.`)
    }
  }

  if (production) {
    // P5.4: one value per purpose. Every secret set in this process's environment counts, needed by it or not.
    const byValue = new Map<string, string[]>()
    for (const purpose of SECRET_PURPOSES) {
      const name = secretEnvName(purpose)
      const v = env[name]?.trim()
      if (v) byValue.set(v, [...(byValue.get(v) ?? []), name])
    }
    for (const names of byValue.values()) {
      if (names.length > 1) problems.push(`${names.join(' and ')} have the same value: every purpose needs its own secret (node scripts/gen-secrets.mjs --rotate=${names.slice(1).join(',')}).`)
    }
    const entries = (env.OUTBOUND_TARGET_ALLOWLIST ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    for (const entry of entries) {
      const m = /^\[?([^\]]+?)\]?:(\d{1,5})$/.exec(entry)
      if (!m || connectRefusal(m[1], env)) {
        problems.push('OUTBOUND_TARGET_ALLOWLIST lists an address that cannot be used in production (this computer, link-local, metadata or another special address).')
        break
      }
    }
    if (env.DEMO_VIDEO?.trim()) problems.push('DEMO_VIDEO must not be set in production.')
    // Release 1 (P2-6 re-review N-2): without the proxy count no client address is known: there is no per-address ceiling of sign-ins
    // and anyone can keep a named person in the sign-in delay. Production sits behind the one TLS proxy with TRUSTED_PROXY_HOPS=1.
    const hops = Number((env.TRUSTED_PROXY_HOPS ?? '').trim() || '0')
    if (proc === 'web' && !(Number.isInteger(hops) && hops > 0)) {
      warnings.push('TRUSTED_PROXY_HOPS is not set: the web app cannot tell client addresses apart (no per-address limit of sign-ins, of agent enrolments or of failed agent check-ins; one wrong try per delay keeps a named person waiting). Behind the TLS proxy set TRUSTED_PROXY_HOPS=1 (docs/drishti/runbook-tls.md).')
    }
    // P5.4 fix round 5 (final-fix-Y review R5): with an explicit wss/https video address the server would read the gateway's /g/health
    // through the TLS proxy, which does not pass it on: the Health and Monitoring pages then always say the gateway does not answer.
    const videoUrl = (env.NEXT_PUBLIC_STREAM_GATEWAY_URL ?? '').trim()
    if (proc === 'web' && /^(wss?|https?):\/\//i.test(videoUrl) && !env.GATEWAY_HEALTH_URL?.trim()) {
      warnings.push('GATEWAY_HEALTH_URL is not set while NEXT_PUBLIC_STREAM_GATEWAY_URL is an explicit address: the Health and Monitoring pages would ask the gateway through the TLS proxy, which does not pass /g/health on. Set GATEWAY_HEALTH_URL=http://127.0.0.1:3412 in web.env (docs/drishti/runbook-tls.md).')
    }
    // P5.4 fix round 3 (P5.5 report defect 1): a gateway on this computer only sits behind the TLS proxy, so every socket comes from
    // 127.0.0.1; without the proxy count its per-address limits (open videos, attempts a minute) apply to everybody together.
    const gatewayHost = (env.GATEWAY_HOST ?? '').trim().toLowerCase()
    if (proc === 'gateway' && ['127.0.0.1', '::1', 'localhost'].includes(gatewayHost) && !(Number.isInteger(hops) && hops > 0)) {
      warnings.push('TRUSTED_PROXY_HOPS is not set: the gateway listens on this computer only, behind the TLS proxy, so every video socket comes from 127.0.0.1 and the per-address limits apply to all users together. Set TRUSTED_PROXY_HOPS=1 in gateway.env (docs/drishti/runbook-tls.md).')
    }
  }
  return { problems, warnings }
}

/** Keys of this process that have ended or end within KEY_WARN_DAYS days (P2-6 re-review N-4). Never a key value. */
export function keyExpiryWarnings(proc: ProcessName, env: Env = process.env, now: number = Date.now()): string[] {
  const out: string[] = []
  for (const role of ROLES[proc]) {
    const name = SERVICE_KEY_ENV[role]
    const k = serviceKeyFor(role, env)
    if (!k.ok || k.fallback) continue
    const exp = claims(k.key)?.exp
    if (typeof exp !== 'number') continue
    const daysLeft = Math.floor((exp * 1000 - now) / 86_400_000)
    if (exp * 1000 <= now) out.push(`${name} has ended (it is older than its one-year lifetime): make a new one with node scripts/gen-secrets.mjs --rotate=${name} and restart.`)
    else if (daysLeft < KEY_WARN_DAYS) out.push(`${name} ends in ${daysLeft} days: rotate it (node scripts/gen-secrets.mjs --rotate=${name}) and restart.`)
  }
  return out
}

/**
 * Release 1 (P2-6 re-review N-4): a process that stays up for months is told every day, not only at its start, that one of its keys
 * ends soon (or has ended). The timer never keeps the process alive. Returns the function that stops it.
 */
export function watchKeyExpiry(proc: ProcessName, o: { env?: Env; log: (message: string) => void; everyMs?: number }): () => void {
  const timer = setInterval(() => {
    for (const w of keyExpiryWarnings(proc, o.env ?? process.env, Date.now())) o.log(w)
  }, o.everyMs ?? 86_400_000)
  ;(timer as { unref?: () => void }).unref?.()
  return () => clearInterval(timer)
}

/** Production: why one needed secret cannot be used (not set, under 32 characters, easy to guess), or null. Never the value. */
function productionSecretProblem(name: string, value: string | undefined): string | null {
  const v = value?.trim() ?? ''
  const fix = `make one with node scripts/gen-secrets.mjs --rotate=${name}`
  if (!v) return `${name} is not set (${fix}).`
  if (v.length < PRODUCTION_SECRET_LENGTH) return `${name} must be at least ${PRODUCTION_SECRET_LENGTH} characters in production (${fix}).`
  const weak = secretWeakness(v)
  return weak ? `${name} ${weak}, so it is weak (easy to guess): ${fix}.` : null
}

/** The plain line a process logs when it refuses to start. */
export const refusalMessage = (proc: ProcessName, problems: string[]) =>
  `The ${proc === 'web' ? 'web app' : proc} does not start in production mode (DRISHTI_ENV=production or NODE_ENV=production): ${problems.join(' ')}`
