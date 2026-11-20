import { z } from 'zod'

// E-1: the zod mirror of docs/drishti/agent-telemetry-schema.json (schema version 1.0, JSON Schema draft-07). Every keyword of the JSON
// schema has its counterpart here: additionalProperties false → strictObject, required → no .optional(), type [x, null] → .nullable(),
// anyOf → union, enum/const, maxItems, maxLength, minimum/maximum, pattern. tests/unit/agent-telemetry-schema.test.ts checks the two
// against each other (the same documents accepted and refused) so they cannot drift apart. The check-in route refuses any document that
// does not pass, before anything is stored.

const str = z.string().max(256)
const nstr = z.string().max(256).nullable()
const strlist = z.array(z.string().max(256)).max(16)
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/
// E-1 fix round 1 (review I-1, M-3): stricter than the JSON schema on purpose: the time must be a real calendar time (2026-02-30 or
// 25:00 pass the pattern but not this), so the database's timestamp cast can never fail on a document the route accepted.
export const isRealUtc = (s: string): boolean => {
  const t = Date.parse(s)
  return Number.isFinite(t) && new Date(t).toISOString().replace('.000Z', 'Z') === s
}
const utc = z.string().regex(UTC).refine(isRealUtc)
const nutc = utc.nullable()
const ndate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((s) => isRealUtc(`${s}T00:00:00Z`)).nullable()
const int = z.number().int()
const nonNegInt = int.min(0)
const pct = z.number().min(0).max(100)

const host = z.strictObject({
  computer_name: nstr,
  domain_or_workgroup: nstr.optional(),
  join_type: z.enum(['domain', 'workgroup', 'azure_ad', 'unknown']),
  azure_ad_joined: z.boolean().nullable().optional(),
  form_factor: z.enum(['desktop', 'laptop', 'server', 'unknown']).optional(),
  manufacturer: nstr.optional(),
  model: nstr.optional(),
  serial_number: nstr.optional(),
  bios_serial: nstr.optional(),
  bios_version: nstr.optional(),
  uuid: nstr.optional(),
})

const os = z.strictObject({
  caption: nstr,
  version: nstr,
  build: nstr,
  display_version: nstr.optional(),
  edition: nstr.optional(),
  architecture: nstr.optional(),
  install_date: nutc.optional(),
  activation_state: z.enum(['licensed', 'unlicensed', 'grace_oob', 'grace_oot', 'grace_non_genuine', 'notification', 'grace_extended', 'unavailable']).optional(),
  last_boot_utc: nutc.optional(),
  uptime_s: nonNegInt.nullable().optional(),
})

const hardware = z.strictObject({
  cpu_name: nstr,
  cpu_cores: nonNegInt.nullable().optional(),
  cpu_logical: nonNegInt.nullable().optional(),
  ram_total_mb: nonNegInt.nullable(),
  disks: z.array(z.strictObject({
    drive: str,
    label: nstr.optional(),
    fs: nstr.optional(),
    size_gb: z.number().min(0).nullable().optional(),
    free_gb: z.number().min(0).nullable().optional(),
    smart_status: z.enum(['healthy', 'warning', 'unhealthy', 'unavailable']),
  })).max(64),
  gpu: z.array(z.strictObject({
    name: nstr,
    driver_version: nstr.optional(),
    adapter_ram_mb: nonNegInt.nullable().optional(),
  })).max(16).optional(),
  macs: z.array(str).max(32).optional(),
})

const network = z.array(z.strictObject({
  adapter: nstr,
  status: str,
  link_speed_mbps: z.number().min(0).nullable().optional(),
  dhcp: z.boolean().nullable().optional(),
  ipv4: strlist.optional(),
  gateway: strlist.optional(),
  dns: strlist.optional(),
})).max(32)

const software = z.array(z.strictObject({
  name: str,
  version: nstr.optional(),
  publisher: nstr.optional(),
  install_date: ndate.optional(),
  scope: z.enum(['machine', 'user']).optional(),
})).max(2000)

const services = z.strictObject({
  required: z.array(z.strictObject({
    name: str,
    display_name: nstr.optional(),
    status: z.enum(['running', 'stopped', 'start_pending', 'stop_pending', 'paused', 'continue_pending', 'pause_pending', 'not_installed', 'unknown']),
    start_type: z.enum(['automatic', 'automatic_delayed', 'manual', 'disabled', 'unavailable']),
  })).max(64),
})

const security = z.strictObject({
  antivirus: z.union([
    z.array(z.strictObject({
      name: nstr,
      state: z.enum(['on_up_to_date', 'on_out_of_date', 'off', 'snoozed', 'expired', 'unknown']),
      signature_last_updated_utc: nutc.optional(),
    })).max(16),
    z.literal('unavailable'),
  ]).optional(),
  firewall_profiles: z.union([
    z.array(z.strictObject({ profile: z.enum(['domain', 'private', 'public']), enabled: z.boolean().nullable() })).max(8),
    z.literal('unavailable'),
  ]).optional(),
  bitlocker: z.strictObject({ system_drive: z.enum(['protected', 'off', 'unavailable']) }).optional(),
  tpm: z.union([z.strictObject({ present: z.boolean(), version: nstr }), z.literal('unavailable')]).optional(),
  secure_boot: z.enum(['on', 'off', 'unsupported', 'unavailable']).optional(),
})

const updates = z.strictObject({
  pending_reboot: z.boolean().nullable().optional(),
  pending_reboot_sources: z.array(z.enum(['component_servicing', 'windows_update', 'file_rename', 'update_exe'])).max(8).optional(),
  last_install_utc: nutc.optional(),
  last_scan_utc: nutc.optional(),
  pending_count: z.union([nonNegInt, z.literal('unavailable')]).optional(),
  hotfixes: z.array(z.strictObject({ id: str, installed_on: ndate.optional() })).max(200).optional(),
})

const metrics = z.strictObject({
  cpu_pct: pct.nullable().optional(),
  cpu_samples: int.min(0).max(3).optional(),
  ram_used_pct: pct.nullable().optional(),
  ram_used_mb: nonNegInt.nullable().optional(),
  disks: z.array(z.strictObject({ drive: str, free_pct: pct.nullable() })).max(64).optional(),
})

const collection = z.strictObject({
  duration_ms: nonNegInt,
  privilege: z.enum(['standard', 'elevated', 'system']).optional(),
  powershell_version: str.optional(),
  items: z.array(z.strictObject({
    section: z.string().max(64).regex(/^[a-z_]+(\.[a-z_0-9]+)?$/),
    status: z.enum(['ok', 'unavailable', 'error']),
    reason: nstr,
  })).max(128),
})

export const TELEMETRY_SECTIONS = ['host', 'os', 'hardware', 'network', 'software', 'services', 'security', 'updates', 'metrics'] as const
export type TelemetrySection = (typeof TELEMETRY_SECTIONS)[number]

export const telemetryDocument = z.strictObject({
  schema_version: z.literal('1.0'),
  collected_at: utc,
  collector_version: z.string().max(32),
  redacted: z.boolean().optional(),
  host: host.nullable().optional(),
  os: os.nullable().optional(),
  hardware: hardware.nullable().optional(),
  network: network.nullable().optional(),
  software: software.nullable().optional(),
  services: services.nullable().optional(),
  security: security.nullable().optional(),
  updates: updates.nullable().optional(),
  metrics: metrics.nullable().optional(),
  collection,
})

export type TelemetryDocument = z.infer<typeof telemetryDocument>

/** The paths of the first few problems (never the values: a document can carry names and serial numbers). */
export function telemetryProblems(doc: unknown, max = 5): string[] | null {
  const r = telemetryDocument.safeParse(doc)
  if (r.success) return null
  return r.error.issues.slice(0, max).map((i) => (i.path.length ? i.path.join('.') : '(document)'))
}
