// E-1: how an enrolled PC is shown (plain rules, no server imports: the pages and their tests use them). A PC is "Online" while its
// last check-in is no older than two of its intervals plus two minutes (one missed check-in never alarms, as docs/drishti/agent-
// telemetry.md asks), "Not checked in lately" after that, "Never checked in" before its first, and "Revoked" once revoked.

export type EndpointPresence = 'online' | 'late' | 'never' | 'revoked'

export const PRESENCE_LABELS: Record<EndpointPresence, string> = {
  online: 'Online',
  late: 'Not checked in lately',
  never: 'Never checked in',
  revoked: 'Revoked',
}

export function presenceOf(e: { state: string; last_checkin_at: string | null; next_checkin_sec: number | null }, now: number = Date.now()): EndpointPresence {
  if (e.state === 'revoked') return 'revoked'
  if (!e.last_checkin_at) return 'never'
  const last = Date.parse(e.last_checkin_at)
  if (!Number.isFinite(last)) return 'never'
  const interval = Math.min(3600, Math.max(60, e.next_checkin_sec ?? 300))
  return now - last <= (2 * interval + 120) * 1000 ? 'online' : 'late'
}

export const FORM_FACTOR_LABELS: Record<string, string> = { desktop: 'Desktop', laptop: 'Laptop', server: 'Server', unknown: 'Not known' }

/**
 * The exact install command an administrator runs, elevated, in the folder with the agent files. Process-scoped RemoteSigned (never
 * Bypass); a plain http:// address (development only) needs the explicit -AllowInsecureDevHttp switch, which the agent accepts only for
 * a server on this computer (localhost, 127.0.0.1, ::1, *.localhost, *.test) and drops at once when the server says it is production.
 */
export function installCommand(serverUrl: string, token: string): string {
  const url = serverUrl.replace(/\/+$/, '')
  const dev = /^http:\/\//i.test(url) ? ' -AllowInsecureDevHttp' : ''
  return `powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\\Install-DrishtiAgent.ps1 -ServerUrl "${url}" -EnrolmentToken "${token}"${dev}`
}
