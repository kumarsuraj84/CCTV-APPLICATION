import { TELEMETRY_SECTIONS, type TelemetrySection } from '@/lib/agent/telemetry-schema'

// E-1: how the latest telemetry of one PC is shown (the endpoint page). Pure: no server imports. Every value that is `unavailable` or
// not reported shows its reason — the collector's own collection.items line for that datum or section when there is one, otherwise a
// plain sentence — and is never shown as healthy (docs/drishti/agent-telemetry.md: unavailable and null mean "unknown").

export type Item = { section: string; status: string; reason: string | null }
export type LatestEntry = { value: unknown; collected_at: string; items: Item[] }
export type Field = { label: string; value: string; reason?: string; unknown?: boolean }
export type Table = { label: string; columns: string[]; rows: string[][]; total: number }
export type SectionView = {
  section: TelemetrySection
  title: string
  state: 'missing' | 'unavailable' | 'ok'
  collectedAt?: string
  reason?: string
  notes: string[]
  fields: Field[]
  tables: Table[]
}

export const SECTION_TITLES: Record<TelemetrySection, string> = {
  host: 'Computer', os: 'Windows', hardware: 'Hardware', network: 'Network', software: 'Software', services: 'Services',
  security: 'Security', updates: 'Updates', metrics: 'Performance',
}

const LABELS: Record<string, string> = {
  os: 'Windows', cpu_pct: 'Processor use (%)', ram_used_pct: 'Memory used (%)', ram_used_mb: 'Memory used (MB)', ram_total_mb: 'Memory (MB)',
  uptime_s: 'Running for (seconds)', last_boot_utc: 'Last start', smart_status: 'Disk health', size_gb: 'Size (GB)', free_gb: 'Free (GB)',
  free_pct: 'Free (%)', link_speed_mbps: 'Link speed (Mbit/s)', ipv4: 'IPv4', dns: 'DNS', dhcp: 'DHCP', tpm: 'TPM', bitlocker: 'BitLocker',
  macs: 'MAC addresses', gpu: 'Graphics', cpu_name: 'Processor', cpu_cores: 'Cores', cpu_logical: 'Logical processors', uuid: 'UUID',
  bios_serial: 'BIOS serial number', bios_version: 'BIOS version', pending_count: 'Updates waiting', last_install_utc: 'Last update installed',
  last_scan_utc: 'Last update search', pending_reboot: 'Restart needed', pending_reboot_sources: 'Restart asked for by',
}

export const humanLabel = (key: string): string => LABELS[key] ?? (key.charAt(0).toUpperCase() + key.slice(1)).replace(/_/g, ' ')

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

function plain(v: unknown): string {
  if (v === null || v === undefined) return 'Not reported'
  if (v === 'unavailable') return 'Unavailable'
  if (typeof v === 'boolean') return v ? 'Yes' : 'No'
  if (Array.isArray(v)) return v.length === 0 ? 'None' : v.map((x) => (isObj(x) ? Object.values(x).map(plain).join(' ') : plain(x))).join(', ')
  if (isObj(v)) return Object.entries(v).map(([k, x]) => `${humanLabel(k)}: ${plain(x)}`).join('; ')
  return String(v)
}

const MAX_ROWS = 100

function table(label: string, list: unknown[]): Table {
  const objects = list.filter(isObj)
  const columns: string[] = []
  for (const o of objects.slice(0, 50)) for (const k of Object.keys(o)) if (!columns.includes(k)) columns.push(k)
  return {
    label,
    columns: columns.map(humanLabel),
    rows: objects.slice(0, MAX_ROWS).map((o) => columns.map((c) => plain(o[c]))),
    total: objects.length,
  }
}

/** The reason for one datum: its own item (section.part), else the section's, else a plain sentence. */
function reasonFor(items: Item[], section: string, key: string, v: unknown): string {
  const own = items.find((i) => i.section === `${section}.${key}` && i.status !== 'ok')
  if (own?.reason) return own.reason
  const whole = items.find((i) => i.section === section && i.status !== 'ok')
  if (whole?.reason) return whole.reason
  return v === 'unavailable' ? 'The computer could not read this (no reason was given).' : 'The computer did not report this value.'
}

export function sectionView(latest: unknown, section: TelemetrySection): SectionView {
  const title = SECTION_TITLES[section]
  const entry = isObj(latest) ? (latest[section] as LatestEntry | undefined) : undefined
  const base = { section, title, notes: [] as string[], fields: [] as Field[], tables: [] as Table[] }
  if (!entry || !isObj(entry)) return { ...base, state: 'missing', reason: 'Not reported yet: the computer has not sent this part.' }
  const items = Array.isArray(entry.items) ? entry.items.filter((i): i is Item => isObj(i) && typeof i.section === 'string') : []
  const notes = items.filter((i) => i.status !== 'ok' && i.reason).map((i) => `${i.section}: ${i.reason}`)
  const v = entry.value
  if (v === null || v === undefined) {
    return { ...base, state: 'unavailable', collectedAt: entry.collected_at, notes, reason: items.find((i) => i.section === section)?.reason ?? 'The computer could not collect this part.' }
  }
  const view: SectionView = { ...base, state: 'ok', collectedAt: entry.collected_at, notes }
  if (Array.isArray(v)) {
    view.tables.push(table(title, v))
    return view
  }
  if (!isObj(v)) {
    view.fields.push({ label: title, value: plain(v) })
    return view
  }
  for (const [k, x] of Object.entries(v)) {
    if (x === null || x === 'unavailable') {
      view.fields.push({ label: humanLabel(k), value: plain(x), reason: reasonFor(items, section, k, x), unknown: true })
    } else if (Array.isArray(x) && x.some(isObj)) {
      view.tables.push(table(humanLabel(k), x))
    } else if (isObj(x)) {
      for (const [sk, sx] of Object.entries(x)) {
        if (Array.isArray(sx) && sx.some(isObj)) view.tables.push(table(`${humanLabel(k)}: ${humanLabel(sk)}`, sx))
        else if (sx === null || sx === 'unavailable') view.fields.push({ label: `${humanLabel(k)} ${humanLabel(sk).toLowerCase()}`, value: plain(sx), reason: reasonFor(items, section, k, sx), unknown: true })
        else view.fields.push({ label: `${humanLabel(k)} ${humanLabel(sk).toLowerCase()}`, value: plain(sx) })
      }
    } else {
      view.fields.push({ label: humanLabel(k), value: plain(x) })
    }
  }
  return view
}

export const allSections = (latest: unknown): SectionView[] => TELEMETRY_SECTIONS.map((s) => sectionView(latest, s))
