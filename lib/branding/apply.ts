// W-1: the per-user helper's decisions, as plain functions. agent/windows/agent/Drishti-UserHelper.ps1 implements the SAME rules
// (Get-DrishtiApplyDecision, Get-DrishtiPolicyConflicts); tests/unit/branding-ps.test.ts runs one table of cases against both, and
// the simulator (lib/agent/simulator.ts) uses these to play many users and sessions.
//
// Rules (brief decision 1, 5):
//   - A locked or disconnected session is never touched: waiting_for_login, served at the next unlock / sign-in.
//   - A setting owned by a Group Policy or MDM value is never written: policy_conflict (reported, not fought).
//   - A new version is applied once in the session, then READ BACK in the same session.
//   - default mode: after it was verified once for this user, it is never applied again; a later difference is only reported (drift).
//   - enforced mode: a difference is re-applied, with a back-off (backoff_sec x 2^(attempts-1)). It stops and reports policy_conflict
//     ("something else keeps changing it") after max_attempts CONSECUTIVE tries that did not verify, or after max_attempts applies within
//     24 hours even when each verified (something resets it again and again). A verified read-back resets the consecutive count (fix
//     round 1, review I-2): five corrections over months never stop enforcement.
//   - default mode that was applied but never verified is retried the same bounded way, then reported failed.

export type Decision = 'wait' | 'conflict' | 'apply' | 'verified' | 'drift' | 'backoff' | 'stopped' | 'gave_up'

export type DecisionInput = {
  mode: 'default' | 'enforced'
  /** The user's memory (%LOCALAPPDATA%\Drishti\branding-state.json) is about this same version. */
  sameVersion: boolean
  /** Verified at least once for this user and version. */
  verifiedOnce: boolean
  /** Consecutive tries that did not verify (reset by a verified read-back). */
  attempts: number
  /** Applies of this version in the last 24 hours (verified or not). */
  recentApplies: number
  lastAttemptMs: number | null
  nowMs: number
  maxAttempts: number
  backoffSec: number
  /** A Group Policy / MDM value owns a setting this version sets. */
  conflict: boolean
  /** The session is locked or disconnected. */
  locked: boolean
  /** The current read-back matches the version. */
  matches: boolean
}

export function applyDecision(i: DecisionInput): Decision {
  if (i.locked) return 'wait'
  if (i.conflict) return 'conflict'
  if (!i.sameVersion) return 'apply'
  if (i.matches) return 'verified'
  if (i.mode === 'default' && i.verifiedOnce) return 'drift'
  if (i.attempts >= i.maxAttempts || i.recentApplies >= i.maxAttempts) return i.mode === 'enforced' ? 'stopped' : 'gave_up'
  const wait = i.backoffSec * 2 ** Math.max(0, i.attempts - 1) * 1000
  if (i.lastAttemptMs !== null && i.nowMs - i.lastAttemptMs < wait) return 'backoff'
  return 'apply'
}

/** The registry values that override what Drishti would set (read in the user's session; HKLM is readable by every user). */
export const POLICY_VALUES = {
  wallpaper: [
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\System\\Wallpaper',
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\System\\WallpaperStyle',
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\System\\Wallpaper',
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\ActiveDesktop\\NoChangingWallPaper',
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\ActiveDesktop\\NoChangingWallPaper',
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\PersonalizationCSP\\DesktopImagePath',
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\PersonalizationCSP\\DesktopImageUrl',
  ],
  screensaver: [
    'HKCU\\Software\\Policies\\Microsoft\\Windows\\Control Panel\\Desktop\\ScreenSaveActive',
    'HKCU\\Software\\Policies\\Microsoft\\Windows\\Control Panel\\Desktop\\ScreenSaveTimeOut',
    'HKCU\\Software\\Policies\\Microsoft\\Windows\\Control Panel\\Desktop\\ScreenSaverIsSecure',
    'HKCU\\Software\\Policies\\Microsoft\\Windows\\Control Panel\\Desktop\\SCRNSAVE.EXE',
    'HKLM\\Software\\Policies\\Microsoft\\Windows\\Control Panel\\Desktop\\ScreenSaveActive',
    'HKLM\\Software\\Policies\\Microsoft\\Windows\\Control Panel\\Desktop\\ScreenSaveTimeOut',
    'HKLM\\Software\\Policies\\Microsoft\\Windows\\Control Panel\\Desktop\\ScreenSaverIsSecure',
    'HKLM\\Software\\Policies\\Microsoft\\Windows\\Control Panel\\Desktop\\SCRNSAVE.EXE',
  ],
} as const

/** Which of the version's settings an existing policy value owns (only the settings the version actually sets). */
export function policyConflicts(present: readonly string[], sets: { wallpaper: boolean; screensaver: boolean }): string[] {
  const has = new Set(present.map((p) => p.toLowerCase()))
  const hit = (list: readonly string[]) => list.filter((k) => has.has(k.toLowerCase()))
  return [...(sets.wallpaper ? hit(POLICY_VALUES.wallpaper) : []), ...(sets.screensaver ? hit(POLICY_VALUES.screensaver) : [])]
}
