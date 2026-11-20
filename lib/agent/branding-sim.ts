import { createHash } from 'node:crypto'
import { AgentSimulator } from '@/lib/agent/simulator'
import { applyDecision, policyConflicts } from '@/lib/branding/apply'
import { neededAssets, readbackProblem, type BrandingReport, type DesiredBranding, type Readback, type SessionReport } from '@/lib/branding/protocol'

// W-1 brief item 5: a TypeScript stand-in for the Windows side of branding (the SYSTEM agent's staging and the per-user helper,
// agent/windows/agent/Drishti-Agent.ps1 and Drishti-UserHelper.ps1), on top of the protocol simulator. It plays a PC with several
// Windows accounts known ONLY by SID (no account names exist here), several sessions (console, remote), locked and disconnected
// sessions, accounts that sign in for the first time later, Group Policy values, and something else that keeps changing a setting.
// The decisions are lib/branding/apply.ts (the same rules as the PowerShell helper). Nothing touches a real PC or writes a file.

export const STAGE_DIR = 'C:\\ProgramData\\Drishti\\Agent\\assets'
const DEFAULT_WALLPAPER = 'C:\\Windows\\Web\\Wallpaper\\Windows\\img0.jpg'

export type SimSession = { sid: string; sessionId: number | null; kind: 'console' | 'rdp'; state: 'active' | 'locked' | 'disconnected' | 'signed_out' }
type Memory = { versionId: string | null; verifiedOnce: boolean; attempts: number; lastAttemptMs: number | null; verifiedReadback: Readback | null }
type UserSide = { session: SimSession; reg: Readback; memory: Memory; result: SessionReport | null }

export class BrandingPC {
  readonly agent: AgentSimulator
  desired: DesiredBranding | null = null
  staged = new Map<string, Buffer>()
  endpoint: { state: 'downloading' | 'staged' | 'failed'; reason: string | null } = { state: 'downloading', reason: null }
  users = new Map<string, UserSide>()
  /** Registry values of Group Policy / MDM present on this PC (lib/branding/apply.ts POLICY_VALUES). */
  policyValues: string[] = []
  /** Accounts whose wallpaper something else resets right after each write (a fight Drishti must not keep up). */
  fightBack = new Set<string>()
  /** Accounts where a write does not take effect (the read-back never matches). */
  brokenWrites = new Set<string>()
  /** Number of helper starts per account (proves who was started, and that locked sessions were not). */
  helperRuns = new Map<string, number>()
  now: () => number

  constructor(agent: AgentSimulator, o: { now?: () => number } = {}) {
    this.agent = agent
    this.now = o.now ?? Date.now
  }

  private utc(ms = this.now()) {
    return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z')
  }

  /** The report for the next check-in (null before any desired state arrived). */
  report(): BrandingReport | undefined {
    if (!this.desired) return undefined
    const sessions = [...this.users.values()].map((u) => u.result).filter((r): r is SessionReport => !!r)
    return { version_id: this.desired.version_id, observed_at: this.utc(), endpoint: { state: this.endpoint.state, reason: this.endpoint.reason }, sessions }
  }

  /**
   * One agent cycle: check in (carrying the last report), take the desired state from the answer, stage what it needs (download each
   * image once, verify the SHA-256), then start the helper in every active session (the service's session starter). Returns the
   * check-in answers.
   */
  async cycle(): Promise<{ status: number; body: unknown }[]> {
    const results = await this.agent.checkin({ brandingReport: this.report() })
    const last = [...results].reverse().find((r) => r.status === 200)
    if (last) {
      const b = (last.body as { branding?: DesiredBranding | null }).branding
      if (b !== undefined) await this.converge(b)
    }
    return results
  }

  async converge(d: DesiredBranding | null): Promise<void> {
    if (d === null) {
      // No policy: stop applying; nothing is reverted (Drishti never touches what it does not own).
      this.desired = null
      return
    }
    const changed = this.desired?.version_id !== d.version_id
    this.desired = d
    if (changed) this.endpoint = { state: 'downloading', reason: null }
    for (const a of neededAssets(d)) {
      if (this.staged.has(a.sha256)) continue
      const r = await this.agent.fetchAsset(a.sha256)
      if (r.status !== 200 || !r.bytes) { this.endpoint = { state: 'failed', reason: `The image could not be downloaded (status ${r.status}).` }; return }
      if (createHash('sha256').update(r.bytes).digest('hex') !== a.sha256) { this.endpoint = { state: 'failed', reason: 'The downloaded image does not match its SHA-256.' }; return }
      this.staged.set(a.sha256, r.bytes)
    }
    this.endpoint = { state: 'staged', reason: null }
    // As the SYSTEM agent: the helpers are started in the open sessions when a version is newly staged (Get-DrishtiHelperDue; the
    // periodic re-check of the real agent is played by calling runHelper).
    if (changed) for (const u of this.users.values()) if (u.session.state !== 'signed_out') this.runHelper(u.session.sid)
  }

  /** A sign-in (a new account the first time: no password, no name, only its SID): the logon registration starts the helper. */
  logon(sid: string, sessionId: number, kind: 'console' | 'rdp' = 'console'): void {
    const u = this.users.get(sid)
    const session: SimSession = { sid, sessionId, kind, state: 'active' }
    if (u) u.session = session
    else this.users.set(sid, { session, reg: { wallpaper_path: DEFAULT_WALLPAPER, style: 'fill', saver: null, timeout_sec: 900, secure: false, active: false }, memory: { versionId: null, verifiedOnce: false, attempts: 0, lastAttemptMs: null, verifiedReadback: null }, result: null })
    this.runHelper(sid)
  }
  lock(sid: string): void { this.setState(sid, 'locked') }
  disconnect(sid: string): void { this.setState(sid, 'disconnected') }
  signOut(sid: string): void { this.setState(sid, 'signed_out') }
  /** Unlock or reconnect: the registration's session-state trigger starts the helper again. */
  unlock(sid: string): void {
    this.setState(sid, 'active')
    this.runHelper(sid)
  }
  /** The user changes their own wallpaper (drift). */
  userChangesWallpaper(sid: string, path = 'C:\\Users\\Public\\Pictures\\holiday.jpg'): void {
    const u = this.users.get(sid)
    if (u) u.reg = { ...u.reg, wallpaper_path: path }
  }
  private setState(sid: string, state: SimSession['state']) {
    const u = this.users.get(sid)
    if (u) u.session = { ...u.session, state }
  }

  /** The per-user helper in that user's own session (lib/branding/apply.ts rules). */
  runHelper(sid: string): void {
    const u = this.users.get(sid)
    const d = this.desired
    if (!u || !d || u.session.state === 'signed_out' || this.endpoint.state !== 'staged') return
    this.helperRuns.set(sid, (this.helperRuns.get(sid) ?? 0) + 1)
    const base = { sid, session_id: u.session.sessionId, session_kind: u.session.kind, observed_at: this.utc() }
    if (u.memory.versionId !== d.version_id) u.memory = { versionId: null, verifiedOnce: false, attempts: 0, lastAttemptMs: null, verifiedReadback: null }
    const conflicts = policyConflicts(this.policyValues, { wallpaper: !!d.wallpaper, screensaver: !!d.screensaver })
    const decision = applyDecision({
      mode: d.mode, sameVersion: u.memory.versionId === d.version_id, verifiedOnce: u.memory.verifiedOnce, attempts: u.memory.attempts,
      lastAttemptMs: u.memory.lastAttemptMs, nowMs: this.now(), maxAttempts: d.enforce.max_attempts, backoffSec: d.enforce.backoff_sec,
      conflict: conflicts.length > 0, locked: u.session.state !== 'active', matches: readbackProblem(d, u.reg) === null,
    })
    const set = (state: SessionReport['state'], extra: Partial<SessionReport> = {}) => {
      u.result = { ...base, state, attempts: u.memory.attempts, drift: false, readback: { ...u.reg }, ...extra }
    }
    switch (decision) {
      case 'wait': return set('waiting_for_login', { reason: 'The session is locked or disconnected: applied at the next unlock or sign-in.' })
      case 'conflict': return set('policy_conflict', { reason: `Owned by Group Policy / MDM: ${conflicts.join(', ')}` })
      case 'verified':
        u.memory.verifiedOnce = true
        u.memory.verifiedReadback = { ...u.reg }
        return set('configuration_verified')
      case 'drift': return set('configuration_verified', { drift: true, readback: u.memory.verifiedReadback, reason: 'The user changed it since; default mode only reports it.' })
      case 'backoff': return set('applied_awaiting_verification', { reason: 'Waiting before the next try (back-off).' })
      case 'stopped': return set('policy_conflict', { reason: `Something else keeps changing this setting: stopped after ${u.memory.attempts} tries.` })
      case 'gave_up': return set('failed', { reason: `The setting could not be verified after ${u.memory.attempts} tries.` })
      case 'apply': {
        u.memory.versionId = d.version_id
        u.memory.attempts += 1
        u.memory.lastAttemptMs = this.now()
        if (!this.brokenWrites.has(sid)) {
          if (d.wallpaper) u.reg = { ...u.reg, wallpaper_path: `${STAGE_DIR}\\${d.wallpaper.sha256}.${d.wallpaper.format}`, style: d.wallpaper.style }
          if (d.screensaver) u.reg = { ...u.reg, saver: d.screensaver.saver, timeout_sec: d.screensaver.timeout_sec, secure: d.screensaver.secure, active: true }
        }
        if (this.fightBack.has(sid)) u.reg = { ...u.reg, wallpaper_path: DEFAULT_WALLPAPER }
        // Read back in the same session.
        if (readbackProblem(d, u.reg) === null) {
          u.memory.verifiedOnce = true
          u.memory.verifiedReadback = { ...u.reg }
          return set('configuration_verified')
        }
        return set('applied_awaiting_verification', { reason: readbackProblem(d, u.reg) })
      }
    }
  }
}
