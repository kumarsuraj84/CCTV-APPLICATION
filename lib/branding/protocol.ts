import { z } from 'zod'

// W-1: the wallpaper / screensaver part of the agent protocol (docs/drishti/wallpaper-screensaver.md), shared by the check-in route,
// the asset route, the simulator, the screens and the tests. Plain data and pure functions.
//
//   check-in request   + branding_report?: {version_id, observed_at, endpoint: {state, reason?}, sessions?: [...]}   (the PC's results)
//   check-in answer    + branding: DesiredBranding | null                                                         (the desired state)
//                        next_checkin_sec is lowered to the organisation's delivery target while a rollout is open for this PC
//   POST /api/agent/asset  {protocol, sha256}  → 200 the image bytes (only a hash of the PC's OWN resolved version), 404 otherwise
//
// A policy version is desired state, not a command: the PC converges on the latest version whenever it can; an offline PC that
// returns gets only the latest one.

export const BRANDING_STATES = [
  'waiting_for_device', 'downloading', 'staged', 'applied_awaiting_verification', 'configuration_verified', 'waiting_for_login',
  'policy_conflict', 'failed',
] as const
export type BrandingState = (typeof BRANDING_STATES)[number]

export const STATE_LABELS: Record<BrandingState, string> = {
  waiting_for_device: 'Waiting for the computer',
  downloading: 'Downloading',
  staged: 'Staged on the computer',
  applied_awaiting_verification: 'Applied, not yet verified',
  configuration_verified: 'Verified in the session',
  waiting_for_login: 'Waiting for a sign-in',
  policy_conflict: 'Policy conflict (GPO / MDM)',
  failed: 'Failed',
}
export const STATE_HELP: Record<BrandingState, string> = {
  waiting_for_device: 'The computer has not checked in since this version was published (or it is switched off).',
  downloading: 'The computer has the new version and is fetching the image.',
  staged: 'The image is on the computer (checked by its SHA-256); no session has applied it yet.',
  applied_awaiting_verification: 'The setting was written in the user\'s session; the read-back has not confirmed it yet.',
  configuration_verified: 'Read back in the user\'s own session: the values match the policy.',
  waiting_for_login: 'Nobody is signed in, or the session is locked or disconnected: applied at the next sign-in or unlock.',
  policy_conflict: 'A Group Policy or MDM setting owns this setting. Drishti reports it and does not fight it.',
  failed: 'The computer could not stage or apply it (see the reason).',
}
export const STATE_TONE: Record<BrandingState, 'ok' | 'wait' | 'bad' | 'muted'> = {
  waiting_for_device: 'muted', downloading: 'wait', staged: 'wait', applied_awaiting_verification: 'wait', configuration_verified: 'ok',
  waiting_for_login: 'muted', policy_conflict: 'bad', failed: 'bad',
}

export const STYLES = ['fill', 'fit', 'stretch', 'tile', 'centre', 'span'] as const
export type WallpaperStyle = (typeof STYLES)[number]
export const STYLE_LABELS: Record<WallpaperStyle, string> = { fill: 'Fill', fit: 'Fit', stretch: 'Stretch', tile: 'Tile', centre: 'Centre', span: 'Span (all screens)' }
/** HKCU\Control Panel\Desktop: WallpaperStyle and TileWallpaper per style (what the helper writes and reads back). */
export const STYLE_REGISTRY: Record<WallpaperStyle, { style: string; tile: string }> = {
  fill: { style: '10', tile: '0' }, fit: { style: '6', tile: '0' }, stretch: { style: '2', tile: '0' }, tile: { style: '0', tile: '1' },
  centre: { style: '0', tile: '0' }, span: { style: '22', tile: '0' },
}

/** The allow-list: Windows' own screensavers only (a custom .scr is an executable package: F-1). */
export const SAVERS = ['blank', 'bubbles', 'mystify', 'ribbons', 'photos'] as const
export type Saver = (typeof SAVERS)[number]
export const SAVER_LABELS: Record<Saver, string> = {
  blank: 'Blank (black screen)', bubbles: 'Bubbles', mystify: 'Mystify', ribbons: 'Ribbons', photos: 'Photos slideshow of branded images',
}
export const SAVER_FILES: Record<Saver, string> = {
  blank: 'scrnsave.scr', bubbles: 'Bubbles.scr', mystify: 'Mystify.scr', ribbons: 'Ribbons.scr', photos: 'PhotoScreensaver.scr',
}

export const SCOPE_KINDS = ['organization', 'region', 'cluster', 'location', 'endpoint'] as const
export type ScopeKind = (typeof SCOPE_KINDS)[number]
export const SCOPE_LABELS: Record<ScopeKind, string> = {
  organization: 'Whole organisation', region: 'Region', cluster: 'Cluster', location: 'Location', endpoint: 'One computer',
}
/** Most specific first: explicit endpoint > location > cluster > region > organisation. */
export const SCOPE_RANK: Record<ScopeKind, number> = { endpoint: 1, location: 2, cluster: 3, region: 4, organization: 5 }

/** A Windows account by SID (local or domain S-1-5-21-..., Entra ID S-1-12-1-...). Never an account name. */
export const SID = /^S-1-(5-21|12-1)(-[0-9]{1,10}){3,8}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const HEX64 = /^[0-9a-f]{64}$/
const realUtc = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/).refine((s) => {
  const d = new Date(s)
  return !Number.isNaN(d.getTime()) && d.toISOString().replace('.000Z', 'Z') === s
}, 'not a real time')

export const readback = z.strictObject({
  /** SPI_GETDESKWALLPAPER / HKCU\Control Panel\Desktop\Wallpaper in the user's session: the staged file <sha256>.<ext>. */
  wallpaper_path: z.string().max(400).nullable().optional(),
  style: z.enum(STYLES).nullable().optional(),
  saver: z.enum(SAVERS).nullable().optional(),
  timeout_sec: z.number().int().min(0).max(86400).nullable().optional(),
  secure: z.boolean().nullable().optional(),
  active: z.boolean().nullable().optional(),
})
export type Readback = z.infer<typeof readback>

export const SESSION_STATES = ['staged', 'applied_awaiting_verification', 'configuration_verified', 'waiting_for_login', 'policy_conflict', 'failed'] as const
export const sessionReport = z.strictObject({
  sid: z.string().regex(SID),
  session_id: z.number().int().min(0).max(65535).nullable().optional(),
  session_kind: z.enum(['console', 'rdp', 'unknown']).optional(),
  state: z.enum(SESSION_STATES),
  reason: z.string().max(500).nullable().optional(),
  drift: z.boolean().optional(),
  attempts: z.number().int().min(0).max(1000).optional(),
  observed_at: realUtc.optional(),
  readback: readback.nullable().optional(),
})
export type SessionReport = z.infer<typeof sessionReport>

export const brandingReport = z.strictObject({
  version_id: z.string().regex(UUID),
  observed_at: realUtc,
  endpoint: z.strictObject({ state: z.enum(['downloading', 'staged', 'failed']), reason: z.string().max(500).nullable().optional() }),
  sessions: z.array(sessionReport).max(64).optional(),
})
export type BrandingReport = z.infer<typeof brandingReport>

export type DesiredBranding = {
  version_id: string
  policy_id: string
  policy_version: number
  mode: 'default' | 'enforced'
  published_at: string
  wallpaper: { sha256: string; format: 'png' | 'jpg' | 'bmp'; size_bytes: number; style: WallpaperStyle } | null
  screensaver: { saver: Saver; timeout_sec: number; secure: boolean; slideshow: { sha256: string; format: 'png' | 'jpg' | 'bmp'; size_bytes: number }[] } | null
  enforce: { max_attempts: number; backoff_sec: number }
}

export const assetRequest = z.strictObject({ protocol: z.literal(1), sha256: z.string().regex(HEX64) })

/** The hashes a PC needs for a desired state (wallpaper first, then the slideshow, no duplicates). */
export function neededAssets(d: DesiredBranding | null): { sha256: string; format: string; size_bytes: number }[] {
  if (!d) return []
  const list = [...(d.wallpaper ? [d.wallpaper] : []), ...(d.screensaver?.slideshow ?? [])]
  const seen = new Set<string>()
  return list.filter((a) => (seen.has(a.sha256) ? false : (seen.add(a.sha256), true)))
}

/** The p-th percentile (0..100, nearest rank) of a list of numbers, or null for an empty list. */
export function percentile(values: number[], p: number): number | null {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b)
  if (v.length === 0) return null
  const rank = Math.max(1, Math.ceil((p / 100) * v.length))
  return v[Math.min(v.length, rank) - 1]
}

export type DeliveryRow = { effective_at: string; online_at_publish: boolean; received_at: string; staged_at: string | null; verified_at: string | null }
export type DeliveryStats = { count: number; received: { p50: number | null; p95: number | null }; staged: { p50: number | null; p95: number | null }; verified: { p50: number | null; p95: number | null }; verifiedCount: number }

/**
 * Measured delivery against the target, in seconds from the moment a version became desired for an endpoint: the first check-in that
 * received it, the staged time, the first verified time. Only endpoints that were online when it was published count (an endpoint
 * that was switched off says nothing about the delivery path).
 */
export function deliveryStats(rows: DeliveryRow[]): DeliveryStats {
  const online = rows.filter((r) => r.online_at_publish)
  const since = (r: DeliveryRow, t: string | null) => (t ? Math.max(0, (Date.parse(t) - Date.parse(r.effective_at)) / 1000) : NaN)
  const of = (key: 'received_at' | 'staged_at' | 'verified_at') => {
    const v = online.map((r) => since(r, r[key])).filter((x) => Number.isFinite(x))
    return { p50: percentile(v, 50), p95: percentile(v, 95) }
  }
  return { count: online.length, received: of('received_at'), staged: of('staged_at'), verified: of('verified_at'), verifiedCount: online.filter((r) => r.verified_at).length }
}

/** The helper's verdict on a read-back, the same rule as the database's branding_readback_problem (null = it proves the version). */
export function readbackProblem(d: DesiredBranding, rb: Readback | null | undefined): string | null {
  if (!rb) return 'No read-back from the session.'
  if (d.wallpaper) {
    const m = /([0-9a-f]{64})\.(png|jpg|bmp)$/.exec((rb.wallpaper_path ?? '').toLowerCase())
    if (!m || m[1] !== d.wallpaper.sha256) return "The wallpaper read back in the session is not the policy's image."
    if (rb.style !== d.wallpaper.style) return "The display style read back in the session is not the policy's."
  }
  if (d.screensaver) {
    if (rb.saver !== d.screensaver.saver || rb.timeout_sec !== d.screensaver.timeout_sec || rb.secure !== d.screensaver.secure || rb.active !== true) {
      return "The screensaver settings read back in the session are not the policy's."
    }
  }
  return null
}

/**
 * W-1 fix round 1 (review I-4): the only form of a read-back path that leaves the PC or is stored: the staged file name
 * `<sha256>.<ext>`, otherwise 'other'. A profile folder (usually the account name) or a personal file name never does.
 */
export function safeWallpaperPath(p: unknown): string | null {
  if (typeof p !== 'string') return null
  return /([0-9a-f]{64}\.(png|jpg|bmp))$/.exec(p.toLowerCase())?.[1] ?? 'other'
}

const envelope = z.object({
  version_id: z.string().regex(UUID),
  observed_at: realUtc,
  endpoint: z.object({ state: z.enum(['downloading', 'staged', 'failed']), reason: z.string().nullable().optional() }),
  sessions: z.array(z.unknown()).optional(),
})

/**
 * W-1 fix round 1 (review C-1): a branding report checked entry by entry. A report whose envelope is not valid is ignored as a whole
 * (null); each session that does not match the schema is dropped (counted), the others are kept; a read-back path is reduced to
 * safeWallpaperPath and a reason cut to 500 characters before the check. The check-in that carried it is accepted either way.
 */
export function sanitiseBrandingReport(raw: unknown): { report: BrandingReport | null; dropped: number } {
  const e = envelope.safeParse(raw)
  if (!e.success) return { report: null, dropped: Array.isArray((raw as { sessions?: unknown } | null)?.sessions) ? ((raw as { sessions: unknown[] }).sessions.length) : 0 }
  const list = e.data.sessions ?? []
  const sessions: SessionReport[] = []
  let dropped = 0
  for (const item of list) {
    if (sessions.length >= 64) { dropped++; continue }
    let candidate = item
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const o = { ...(item as Record<string, unknown>) }
      if (typeof o.reason === 'string') o.reason = o.reason.slice(0, 500)
      if (o.readback && typeof o.readback === 'object' && !Array.isArray(o.readback) && 'wallpaper_path' in (o.readback as object)) {
        o.readback = { ...(o.readback as Record<string, unknown>), wallpaper_path: safeWallpaperPath((o.readback as Record<string, unknown>).wallpaper_path) }
      }
      candidate = o
    }
    const s = sessionReport.safeParse(candidate)
    if (s.success) sessions.push(s.data)
    else dropped++
  }
  const reason = e.data.endpoint.reason ? e.data.endpoint.reason.slice(0, 500) : e.data.endpoint.reason
  return { report: { version_id: e.data.version_id, observed_at: e.data.observed_at, endpoint: { state: e.data.endpoint.state, reason }, sessions }, dropped }
}
/** The first agent version that stages and applies branding (W-1). */
export const BRANDING_AGENT_VERSION = '0.3.0'
/** Fix round 2 (re-review M-R3): whether a reported agent version can do branding (null / unreadable: unknown, treated as able). */
export function agentTooOldForBranding(version: string | null | undefined): boolean {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? '')
  if (!m) return false
  const [a, b, c] = m.slice(1).map(Number)
  const [x, y, z] = BRANDING_AGENT_VERSION.split('.').map(Number)
  return a !== x ? a < x : b !== y ? b < y : c < z
}