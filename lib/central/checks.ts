// M-1: the check runners. Network checks (reachability, certificate expiry) go through injected probes (the worker gives the real ones,
// which ask lib/security/targets.ts first; tests give fakes and never touch a real device). Agent checks read the evidence the endpoint
// agent sent (E-1 check-ins and telemetry) and never open a connection. Recording health is a hook for package C-1.
//
// No credential is ever used by these checks, and no text from outside reaches a result: every detail is built from a fixed set of
// phrases and numbers (safeDetail), so nothing a device or library says (an address, a user name, a password in an error) can land in
// the database, a log line or a screen.
import type { CheckConfig, Outcome } from '@/lib/central/types'
import { formatAge } from '@/lib/central/state-machine'

export type ProbeAnswer = { ok: boolean; error?: string }
export type CertAnswer = { ok: true; validTo: string } | { ok: false; error?: string }
/**
 * What C-1 (recording health) will provide: a code and numbers, never text (so nothing an NVR says can reach a result). Until C-1 exists
 * the default says it cannot run: UNKNOWN, never a guess.
 */
export type RecordingHealthCode = 'recording' | 'gaps' | 'storage_error' | 'not_recording' | 'not_provided'
export type RecordingHealth = { code: RecordingHealthCode; gapMinutes?: number; evidenceAt?: string | null }
const RECORDING_PHRASES: Record<RecordingHealthCode, (h: RecordingHealth) => RunResult> = {
  recording: () => ({ outcome: 'pass', detail: 'the NVR is recording' }),
  gaps: (h) => ({ outcome: 'fail', detail: `recording gaps of ${Math.max(0, Math.round(Number(h.gapMinutes) || 0))} min` }),
  storage_error: () => ({ outcome: 'fail', detail: 'the NVR reports a storage error' }),
  not_recording: () => ({ outcome: 'fail', detail: 'the NVR is not recording' }),
  not_provided: () => ({ outcome: 'error', detail: 'recording health is not provided yet (package C-1)' }),
}
export interface RecordingHealthProvider {
  check(recorderId: string, timeoutMs: number): Promise<RecordingHealth>
}
export const notProvidedRecordingHealth: RecordingHealthProvider = {
  check: async () => ({ code: 'not_provided' }),
}

export type CentralProbes = {
  tcp: (host: string, port: number, timeoutMs: number) => Promise<ProbeAnswer>
  icmp: (host: string, timeoutMs: number) => Promise<ProbeAnswer>
  cert: (host: string, port: number, timeoutMs: number) => Promise<CertAnswer>
  recording: RecordingHealthProvider
}

/** What the agent sent, as the snapshot gives it (endpoints row and its latest telemetry sections). */
export type AgentFacts = {
  lastCheckinAt: string | null
  nextCheckinSec: number | null
  metricsAt: string | null
  disks: { drive: string; free_pct: number | null }[] | null
  updatesAt: string | null
  pendingReboot: boolean | null
  lastInstallAt: string | null
  newestHotfixOn: string | null
}

export type CheckTarget = {
  cfg: CheckConfig
  assetType: string
  ip: string | null
  tcpPort: number | null
  agent: AgentFacts | null
}

/** `reset`: the source of the evidence is gone (no enrolled agent): the check's earlier state is dropped at once (review finding 11). */
export type RunResult = { outcome: Outcome; detail: string; evidenceAt?: string | null; reset?: boolean }

// The phrases a probe may return (lib/probes.ts and lib/security/targets.ts word them plainly, never with an address); anything else is
// replaced by a generic phrase.
const KNOWN_PROBE_PHRASES = [
  'The port refused the connection.', 'No answer in time.', 'That name cannot be found.', 'The address cannot be reached.', 'The connection was reset.',
  'The connection failed.', 'That address or port is not valid.', 'No reply.', 'The host did not answer.',
  'This address is not a registered NVR or device address, so no connection is made.',
  'This port is not the one registered for this NVR or device, so no connection is made.',
  'This address cannot be used: it is a reserved or special network address.',
  'This address cannot be used: it points at this computer, which is only allowed in development.',
]
export function safeDetail(error: unknown): string {
  const s = typeof error === 'string' ? error.trim() : ''
  return KNOWN_PROBE_PHRASES.includes(s) ? s.replace(/\.$/, '') : 'the connection failed'
}

const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1)

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | 'timeout'> {
  let t: NodeJS.Timeout | undefined
  return Promise.race([p, new Promise<'timeout'>((resolve) => { t = setTimeout(() => resolve('timeout'), ms) })]).finally(() => clearTimeout(t))
}

const daysBetween = (a: number, b: number) => (b - a) / 86_400_000

/** Runs one check. Never throws: a probe that throws is "the connection failed". */
export async function runCheck(t: CheckTarget, probes: CentralProbes, now: number): Promise<RunResult> {
  try {
    return await runInner(t, probes, now)
  } catch {
    return { outcome: 'error', detail: 'the check failed to run' }
  }
}

async function runInner(t: CheckTarget, probes: CentralProbes, now: number): Promise<RunResult> {
  const { cfg } = t
  const p = cfg.params ?? {}
  switch (cfg.kind) {
    case 'reachability': {
      if (!t.ip) return { outcome: 'error', detail: 'the device has no address' }
      const port = typeof p.port === 'number' ? p.port : t.tcpPort
      const how = port ? `TCP ${port}` : 'ping'
      const started = Date.now()
      const a = await withTimeout(port ? probes.tcp(t.ip, port, cfg.timeoutMs) : probes.icmp(t.ip, cfg.timeoutMs), cfg.timeoutMs + 250)
      if (a === 'timeout') return { outcome: 'fail', detail: `no answer to ${how} within ${cfg.timeoutMs} ms` }
      if (a.ok) return { outcome: 'pass', detail: `answers ${how} (${Math.max(0, Date.now() - started)} ms)` }
      const why = safeDetail(a.error)
      // A refusal by the target guard is not the device's fault: the check could not run.
      if (/registered|cannot be used|not valid/.test(why)) return { outcome: 'error', detail: lower(why) }
      return { outcome: 'fail', detail: `${how}: ${lower(why)}` }
    }
    case 'cert_expiry': {
      if (!t.ip) return { outcome: 'error', detail: 'the device has no address' }
      const port = typeof p.port === 'number' ? p.port : 443
      const warn = typeof p.warn_days === 'number' ? p.warn_days : 14
      const a = await withTimeout(probes.cert(t.ip, port, cfg.timeoutMs), cfg.timeoutMs + 250)
      // Not reaching the device is reachability's business: here it only means the certificate could not be read.
      if (a === 'timeout') return { outcome: 'error', detail: `the certificate on port ${port} could not be read in time` }
      if (!a.ok) return { outcome: 'error', detail: `the certificate on port ${port} could not be read: ${lower(safeDetail(a.error))}` }
      const until = Date.parse(a.validTo)
      if (!Number.isFinite(until)) return { outcome: 'error', detail: 'the certificate has no readable end date' }
      const left = daysBetween(now, until)
      if (left < 0) return { outcome: 'fail', detail: `the certificate on port ${port} expired ${Math.ceil(-left)} day(s) ago` }
      if (left < warn) return { outcome: 'fail', detail: `the certificate on port ${port} expires in ${Math.floor(left)} day(s) (warning at ${warn})` }
      return { outcome: 'pass', detail: `the certificate on port ${port} is valid for ${Math.floor(left)} more days` }
    }
    case 'agent_heartbeat': {
      const a = t.agent
      if (!a) return { outcome: 'error', detail: 'no agent is enrolled on this device', reset: true }
      if (!a.lastCheckinAt) return { outcome: 'error', detail: 'the agent has never checked in' }
      const at = Date.parse(a.lastCheckinAt)
      const limit = (typeof p.max_silence_sec === 'number' ? p.max_silence_sec : Math.max(900, 3 * (a.nextCheckinSec ?? 300))) * 1000
      const age = now - at
      if (age > limit) return { outcome: 'fail', detail: `the agent has not checked in for ${formatAge(age)} (limit ${formatAge(limit)})`, evidenceAt: new Date(now).toISOString() }
      return { outcome: 'pass', detail: `the agent checked in ${formatAge(age)} ago`, evidenceAt: a.lastCheckinAt }
    }
    case 'disk_free': {
      const a = t.agent
      if (!a) return { outcome: 'error', detail: 'no agent is enrolled on this device', reset: true }
      if (!a.metricsAt || !a.disks) return { outcome: 'error', detail: 'the agent has not sent disk figures' }
      const min = typeof p.min_free_pct === 'number' ? p.min_free_pct : 10
      const known = a.disks.filter((d) => typeof d.free_pct === 'number') as { drive: string; free_pct: number }[]
      if (known.length === 0) return { outcome: 'error', detail: 'the agent could not read any disk', evidenceAt: a.metricsAt }
      const low = known.filter((d) => d.free_pct < min).map((d) => `${driveName(d.drive)} ${Math.floor(d.free_pct)}% free`)
      if (low.length) return { outcome: 'fail', detail: `${low.join(', ')} (minimum ${min}%)`, evidenceAt: a.metricsAt }
      const least = known.reduce((x, y) => (y.free_pct < x.free_pct ? y : x))
      return { outcome: 'pass', detail: `least free: ${driveName(least.drive)} ${Math.floor(least.free_pct)}%`, evidenceAt: a.metricsAt }
    }
    case 'pending_reboot': {
      const a = t.agent
      if (!a) return { outcome: 'error', detail: 'no agent is enrolled on this device', reset: true }
      if (!a.updatesAt || a.pendingReboot === null) return { outcome: 'error', detail: 'the agent has not said whether a restart is pending', evidenceAt: a.updatesAt }
      return a.pendingReboot
        ? { outcome: 'fail', detail: 'a restart is pending', evidenceAt: a.updatesAt }
        : { outcome: 'pass', detail: 'no restart pending', evidenceAt: a.updatesAt }
    }
    case 'patch_age': {
      const a = t.agent
      if (!a) return { outcome: 'error', detail: 'no agent is enrolled on this device', reset: true }
      if (!a.updatesAt) return { outcome: 'error', detail: 'the agent has not sent update history' }
      const max = typeof p.max_days === 'number' ? p.max_days : 45
      const times = [a.lastInstallAt, a.newestHotfixOn].map((x) => (x ? Date.parse(x) : NaN)).filter(Number.isFinite)
      if (times.length === 0) return { outcome: 'error', detail: 'no installed update is known', evidenceAt: a.updatesAt }
      const days = Math.floor(daysBetween(Math.max(...times), Date.parse(a.updatesAt)))
      return days > max
        ? { outcome: 'fail', detail: `last update installed ${days} days before the report (limit ${max})`, evidenceAt: a.updatesAt }
        : { outcome: 'pass', detail: `last update installed ${Math.max(0, days)} days before the report`, evidenceAt: a.updatesAt }
    }
    case 'recording_health': {
      if (t.assetType !== 'nvr') return { outcome: 'error', detail: 'recording health applies to NVRs only' }
      const r = await withTimeout(probes.recording.check(cfg.assetId, cfg.timeoutMs), cfg.timeoutMs + 250)
      if (r === 'timeout') return { outcome: 'error', detail: 'recording health did not answer in time' }
      const phrase = RECORDING_PHRASES[r.code]
      if (!phrase) return { outcome: 'error', detail: 'recording health gave an answer this version does not know' }
      return { ...phrase(r), evidenceAt: r.evidenceAt ?? null }
    }
  }
}

/** A drive letter or a plain label only. */
function driveName(d: string): string {
  const m = /^([A-Za-z]):?\\?$/.exec(String(d).trim())
  return m ? `${m[1].toUpperCase()}:` : 'a disk'
}
