// The showcase estate (npm run demo:showcase): a believable, entirely fictional organisation for a management presentation, in the
// one DEMO organisation of the LOCAL database (slug demo-sample-data, the same one `npm run demo:seed` uses). Pure data and pure
// functions, so it can be read and tested without a database.
//
// Rules: every name says "Demo"; every address the application may contact is 127.0.0.1 (this computer: the pretend NVRs and devices
// of `npm run demo:showcase:live` listen there, or nothing listens so the target shows as down); the only other addresses are the
// documentation range 192.0.2.0/24 inside the simulated PC telemetry (never contacted). No real location, NVR, PC or AP is named here.
import { deflateSync } from 'node:zlib'
import { LOCATION_KINDS, type LocationKind } from '../../lib/inventory/forms'
import { DEMO_NVR_PASSWORD, DEMO_NVR_USER } from './demo'

export { DEMO_NVR_PASSWORD, DEMO_NVR_USER }

/** Marks the demo organisation as built by the showcase (a location with this code exists). */
export const SHOWCASE_MARKER_CODE = 'DMHO'
/** The worker-lease holder of the showcase scripts ("fleet:showcase", "central:showcase"): fixed, so a rerun can take its own leases again. */
export const SHOWCASE_HOLDER = '5c0ca5e0-0000-4000-8000-000000000001'

/** Port blocks on 127.0.0.1. NVR web ports, NVR video ports, device ports. The live script listens only on the ports of things that are up. */
export const NVR_HTTP_BASE = 18601
export const NVR_RTSP_BASE = 18701
export const DEVICE_BASE = 18801

export type Region = { code: string; name: string }
export type Cluster = { code: string; name: string; region: string }
export type Kind = Exclude<LocationKind, 'warehouse' | 'other'>
/** The kind of a retail location (its stored value comes from the inventory's list of kinds, the only place that spells it). */
export const SHOP: Kind = LOCATION_KINDS[0] as Kind
export type NvrPlan = { name: string; cameras: number; up: boolean; offlineChannels: number[]; httpPort: number; rtspPort: number }
export type DeviceType = 'router' | 'switch' | 'access_point' | 'attendance' | 'footfall' | 'server' | 'ups' | 'printer'
/**
 * How a device behaves on its loopback port: up (listening), down (nothing listens), flap (the live script opens and closes it),
 * stale (listening, but the showcase monitor's check of it stops being able to run after its first pass), noaddress (no address at all).
 */
export type Behaviour = 'up' | 'down' | 'flap' | 'stale' | 'noaddress'
export type DevicePlan = {
  key: string; location: string; type: DeviceType; name: string; behaviour: Behaviour; port: number | null; parent: string | null
  vendor?: string; model?: string; firmware?: string; serial?: string; criticality?: 'low' | 'medium' | 'high' | 'critical'; managementMode?: string
  /** A certificate check on this device (the showcase monitor answers with this many days left). */
  certDaysLeft?: number
}
export type LocationPlan = { code: string; name: string; city: string; state: string; cluster: string; kind: Kind; nvrs: NvrPlan[] }

export const REGIONS: Region[] = [
  { code: 'DEMO-EAST', name: 'Demo East region' },
  { code: 'DEMO-NORTH', name: 'Demo North region' },
]
export const CLUSTERS: Cluster[] = [
  { code: 'DEMO-BIH', name: 'Demo Bihar cluster', region: 'DEMO-EAST' },
  { code: 'DEMO-JHK', name: 'Demo Jharkhand cluster', region: 'DEMO-EAST' },
  { code: 'DEMO-UPW', name: 'Demo UP West cluster', region: 'DEMO-NORTH' },
  { code: 'DEMO-NCR', name: 'Demo Delhi NCR cluster', region: 'DEMO-NORTH' },
]

export const CAMERA_NAMES = ['Entrance', 'Billing counter', 'Cash office', 'Stockroom', 'Trial rooms', 'Back door', 'Parking', 'Floor 1 aisle']

type RawNvr = { name: string; cameras: number; up: boolean; offlineChannels?: number[] }
const RAW_LOCATIONS: { code: string; name: string; city: string; state: string; cluster: string; kind: Kind; nvrs: RawNvr[] }[] = [
  { code: 'DM01', name: 'Demo Patna Boring Road', city: 'Patna', state: 'Bihar', cluster: 'DEMO-BIH', kind: SHOP, nvrs: [{ name: 'Ground floor NVR', cameras: 8, up: true, offlineChannels: [3] }] },
  { code: 'DM02', name: 'Demo Patna Bailey Road', city: 'Patna', state: 'Bihar', cluster: 'DEMO-BIH', kind: SHOP, nvrs: [{ name: 'Main NVR', cameras: 6, up: true }] },
  {
    code: 'DM03', name: 'Demo Gaya Station Road', city: 'Gaya', state: 'Bihar', cluster: 'DEMO-BIH', kind: SHOP,
    nvrs: [{ name: 'Ground floor NVR', cameras: 4, up: true }, { name: 'First floor NVR', cameras: 3, up: false }],
  },
  { code: 'DM04', name: 'Demo Muzaffarpur Club Road', city: 'Muzaffarpur', state: 'Bihar', cluster: 'DEMO-BIH', kind: SHOP, nvrs: [{ name: 'Main NVR', cameras: 4, up: true, offlineChannels: [2] }] },
  { code: 'DMDC', name: 'Demo Distribution Centre Patna', city: 'Patna', state: 'Bihar', cluster: 'DEMO-BIH', kind: 'dc', nvrs: [{ name: 'Warehouse NVR', cameras: 6, up: true }] },
  // The location-wide outage: its router, everything behind it and its NVR are down.
  { code: 'DM05', name: 'Demo Ranchi Main Road', city: 'Ranchi', state: 'Jharkhand', cluster: 'DEMO-JHK', kind: SHOP, nvrs: [{ name: 'Main NVR', cameras: 6, up: false }] },
  { code: 'DM06', name: 'Demo Jamshedpur Bistupur', city: 'Jamshedpur', state: 'Jharkhand', cluster: 'DEMO-JHK', kind: SHOP, nvrs: [{ name: 'Main NVR', cameras: 6, up: true }] },
  { code: 'DM07', name: 'Demo Dhanbad Bank More', city: 'Dhanbad', state: 'Jharkhand', cluster: 'DEMO-JHK', kind: SHOP, nvrs: [{ name: 'Main NVR', cameras: 4, up: true }] },
  { code: 'DM08', name: 'Demo Lucknow Hazratganj', city: 'Lucknow', state: 'Uttar Pradesh', cluster: 'DEMO-UPW', kind: SHOP, nvrs: [{ name: 'Main NVR', cameras: 8, up: true }] },
  { code: 'DM09', name: 'Demo Kanpur Mall Road', city: 'Kanpur', state: 'Uttar Pradesh', cluster: 'DEMO-UPW', kind: SHOP, nvrs: [{ name: 'Main NVR', cameras: 4, up: true }] },
  { code: 'DM10', name: 'Demo Agra Sanjay Place', city: 'Agra', state: 'Uttar Pradesh', cluster: 'DEMO-UPW', kind: SHOP, nvrs: [{ name: 'Main NVR', cameras: 4, up: true }] },
  { code: 'DM11', name: 'Demo Noida Sector 18', city: 'Noida', state: 'Uttar Pradesh', cluster: 'DEMO-NCR', kind: SHOP, nvrs: [{ name: 'Main NVR', cameras: 6, up: true }] },
  { code: 'DM12', name: 'Demo Gurugram MG Road', city: 'Gurugram', state: 'Haryana', cluster: 'DEMO-NCR', kind: SHOP, nvrs: [{ name: 'Main NVR', cameras: 4, up: true }] },
  { code: 'DMHO', name: 'Demo Head Office', city: 'New Delhi', state: 'Delhi', cluster: 'DEMO-NCR', kind: 'head_office', nvrs: [{ name: 'Reception NVR', cameras: 4, up: true }] },
]

/** The locations with their NVRs and the loopback ports each NVR uses (NVRs numbered in plan order). */
export const LOCATIONS: LocationPlan[] = (() => {
  let n = 0
  return RAW_LOCATIONS.map((l) => ({
    ...l,
    nvrs: l.nvrs.map((r) => {
      const i = n++
      return { name: r.name, cameras: r.cameras, up: r.up, offlineChannels: r.offlineChannels ?? [], httpPort: NVR_HTTP_BASE + i, rtspPort: NVR_RTSP_BASE + i }
    }),
  }))
})()

const short = (code: string) => code.replace(/^DM/, '')

/** The devices: per store a router (the location's uplink), a switch behind it, access points, an attendance machine and a footfall counter. */
export const DEVICES: DevicePlan[] = (() => {
  const out: Omit<DevicePlan, 'port'>[] = []
  const special: Record<string, Behaviour> = {
    // DM05: the whole location is cut off (router down, every device behind it down too).
    'DM05:router': 'down', 'DM05:switch': 'down', 'DM05:ap1': 'down', 'DM05:attendance': 'down', 'DM05:footfall': 'down',
    // One device down on its own (its siblings are fine): judged on its own, its own incident.
    'DM08:attendance': 'down',
    // A footfall counter whose port the live script opens and closes (flapping).
    'DM09:footfall': 'flap',
    // An access point whose check stops being able to run after it passed once: STALE.
    'DM10:ap1': 'stale',
  }
  for (const l of LOCATIONS) {
    const s = short(l.code)
    const b = (k: string): Behaviour => special[`${l.code}:${k}`] ?? 'up'
    const crit = l.kind === SHOP ? 'medium' : 'high'
    out.push({ key: `${l.code}:router`, location: l.code, type: 'router', name: `Demo ${s} router`, behaviour: b('router'), parent: null, vendor: 'Demo Networks', model: 'DR-4400', firmware: '7.2.1', criticality: 'critical' })
    out.push({ key: `${l.code}:switch`, location: l.code, type: 'switch', name: l.kind === SHOP ? `Demo ${s} switch` : `Demo ${s} core switch`, behaviour: b('switch'), parent: `${l.code}:router`, vendor: 'NETGEAR', model: 'GS728TP', firmware: '6.0.8.2', criticality: 'high' })
    const aps = l.kind === SHOP ? (['DM01', 'DM08'].includes(l.code) ? 2 : 1) : 2
    for (let i = 1; i <= aps; i++) {
      const model = l.kind === 'dc' ? 'WAX214' : l.kind === 'head_office' ? 'WAX620' : 'WAX615'
      out.push({ key: `${l.code}:ap${i}`, location: l.code, type: 'access_point', name: `Demo ${s} Wi-Fi AP ${i}`, behaviour: b(`ap${i}`), parent: `${l.code}:switch`, vendor: 'NETGEAR', model, firmware: model === 'WAX214' ? '2.1.1.3' : '10.5.1', managementMode: 'standalone', criticality: 'medium', serial: `DEMO${s}AP${i}000${i}` })
    }
    if (l.kind === SHOP) {
      out.push({ key: `${l.code}:attendance`, location: l.code, type: 'attendance', name: `Demo ${s} attendance machine`, behaviour: b('attendance'), parent: `${l.code}:switch`, vendor: 'Demo Biometrics', model: 'BT-200', criticality: crit })
      out.push({ key: `${l.code}:footfall`, location: l.code, type: 'footfall', name: `Demo ${s} footfall counter`, behaviour: b('footfall'), parent: `${l.code}:switch`, vendor: 'Demo Counters', model: 'FC-2', criticality: 'low' })
    }
    if (l.kind === 'head_office') {
      out.push({ key: `${l.code}:erp`, location: l.code, type: 'server', name: 'Demo ERP server', behaviour: 'up', parent: `${l.code}:switch`, vendor: 'Demo Servers', model: 'R-650', criticality: 'critical', certDaysLeft: 9 })
      out.push({ key: `${l.code}:files`, location: l.code, type: 'server', name: 'Demo file server', behaviour: 'up', parent: `${l.code}:switch`, vendor: 'Demo Servers', model: 'R-350', criticality: 'high' })
      out.push({ key: `${l.code}:printer`, location: l.code, type: 'printer', name: 'Demo HO printer', behaviour: 'up', parent: `${l.code}:switch`, vendor: 'Demo Print', model: 'LJ-500', criticality: 'low' })
      // A UPS recorded in the inventory without a network address: its check cannot run (UNKNOWN).
      out.push({ key: `${l.code}:ups`, location: l.code, type: 'ups', name: 'Demo HO UPS', behaviour: 'noaddress', parent: null, vendor: 'Demo Power', model: 'UPS-3K', criticality: 'high' })
    }
    if (l.kind === 'dc') {
      out.push({ key: `${l.code}:wms`, location: l.code, type: 'server', name: 'Demo WMS server', behaviour: 'up', parent: `${l.code}:switch`, vendor: 'Demo Servers', model: 'R-450', criticality: 'critical' })
    }
  }
  let p = DEVICE_BASE
  return out.map((d) => ({ ...d, port: d.behaviour === 'noaddress' ? null : p++ }))
})()

/** The ports the live script must keep closed (down devices and down NVRs). */
export function closedPorts(): number[] {
  return [
    ...DEVICES.filter((d) => d.behaviour === 'down' && d.port !== null).map((d) => d.port!),
    ...LOCATIONS.flatMap((l) => l.nvrs.filter((r) => !r.up).flatMap((r) => [r.httpPort, r.rtspPort])),
  ]
}

// ── People ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

export type PersonKey = 'owner' | 'admin' | 'operator' | 'manager_bihar' | 'manager_upw' | 'viewer' | 'auditor'
export type Grant = { capabilities: string[]; scope: { kind: 'organization' } | { kind: 'cluster' | 'location'; codes: string[] } }
export type Person = { key: PersonKey; name: string; email: string; role: 'user' | 'operator' | 'manager' | 'admin' | 'platform_owner'; home: string | null; grants: Grant[] | 'platform_owner_all' }

export const FLEET_CAPABILITIES = ['it.software.manage', 'it.script.run', 'it.config.deploy', 'it.patch.manage', 'it.diagnostics']
const ADMIN_SET = [
  'cctv.live', 'cctv.playback', 'cctv.export', 'it.inventory.view', 'it.monitoring.view', 'it.monitoring.operate', 'wifi.inventory.view',
  'wifi.config.view_redacted', 'admin.users', 'admin.access', 'admin.inventory', 'admin.alerts', 'admin.audit.read',
]

export const showcaseEmail = (key: PersonKey) => `showcase.${key.replace('_', '-')}@demo.example.test`

export const PEOPLE: Person[] = [
  { key: 'owner', name: 'Demo Platform Owner', email: showcaseEmail('owner'), role: 'platform_owner', home: 'DMHO', grants: 'platform_owner_all' },
  { key: 'admin', name: 'Demo Administrator', email: showcaseEmail('admin'), role: 'admin', home: 'DMHO', grants: [{ capabilities: [...ADMIN_SET, ...FLEET_CAPABILITIES], scope: { kind: 'organization' } }] },
  {
    key: 'operator', name: 'Demo IT Operator', email: showcaseEmail('operator'), role: 'operator', home: 'DMHO',
    grants: [{ capabilities: ['cctv.live', 'cctv.playback', 'it.inventory.view', 'it.monitoring.view', 'it.monitoring.operate', 'wifi.inventory.view'], scope: { kind: 'organization' } }],
  },
  {
    key: 'manager_bihar', name: 'Demo Area Manager Bihar', email: showcaseEmail('manager_bihar'), role: 'manager', home: 'DM01',
    grants: [{ capabilities: ['cctv.live', 'cctv.playback', 'it.inventory.view', 'it.monitoring.view', 'wifi.inventory.view'], scope: { kind: 'cluster', codes: ['DEMO-BIH'] } }],
  },
  {
    key: 'manager_upw', name: 'Demo Area Manager UP West', email: showcaseEmail('manager_upw'), role: 'manager', home: 'DM08',
    grants: [{ capabilities: ['cctv.live', 'cctv.playback', 'it.inventory.view', 'it.monitoring.view', 'wifi.inventory.view'], scope: { kind: 'cluster', codes: ['DEMO-UPW'] } }],
  },
  { key: 'viewer', name: 'Demo Location Viewer', email: showcaseEmail('viewer'), role: 'user', home: 'DM01', grants: [{ capabilities: ['cctv.live', 'cctv.playback'], scope: { kind: 'location', codes: ['DM01', 'DM02'] } }] },
  // An auditor: the administrative role, but the only right is to read the audit log (and see the IT inventory it talks about).
  { key: 'auditor', name: 'Demo Auditor', email: showcaseEmail('auditor'), role: 'admin', home: 'DMHO', grants: [{ capabilities: ['admin.audit.read', 'it.inventory.view'], scope: { kind: 'organization' } }] },
]

// ── Windows endpoints (simulated agents) ────────────────────────────────────────────────────────────────────────────────────────────

export type BrandingOutcome = 'verified' | 'waiting_for_login' | 'policy_conflict' | 'failed' | 'staged' | 'downloading' | 'awaiting_verification' | 'none'
export type PcPlan = {
  name: string; location: string; formFactor: 'desktop' | 'laptop'
  os: 'win10' | 'win11_23h2' | 'win11_24h2'
  maker: 'dell' | 'hp' | 'lenovo' | 'hp_laptop'
  /** never: enrolled but never checked in. silent: checked in at the seed, then the live script lets it go quiet. live: keeps checking in. revoked: removed after enrolment. */
  presence: 'live' | 'silent' | 'never' | 'revoked'
  diskFreePct: number; pendingReboot: boolean; patchDaysAgo: number
  branding: BrandingOutcome
  /** Takes part in the fleet rollouts of its cluster; 'fail' makes the simulated package fail on it. */
  fleet: 'ok' | 'fail' | 'none'
}

const pc = (name: string, location: string, o: Partial<PcPlan> = {}): PcPlan => ({
  name, location, formFactor: 'desktop', os: 'win11_23h2', maker: 'dell', presence: 'live', diskFreePct: 48, pendingReboot: false, patchDaysAgo: 12,
  branding: 'verified', fleet: 'ok', ...o,
})

export const PCS: PcPlan[] = [
  pc('DEMO-PAT-POS-01', 'DM01', { os: 'win11_24h2' }),
  pc('DEMO-PAT-POS-02', 'DM01', { branding: 'waiting_for_login', maker: 'hp' }),
  pc('DEMO-PAT-BO-01', 'DM01', { os: 'win10', maker: 'lenovo', diskFreePct: 31 }),
  pc('DEMO-PTB-POS-01', 'DM02', { maker: 'hp', fleet: 'fail' }),
  pc('DEMO-PTB-POS-02', 'DM02', { os: 'win11_24h2' }),
  pc('DEMO-GAY-POS-01', 'DM03', { os: 'win10', maker: 'lenovo' }),
  pc('DEMO-GAY-BO-01', 'DM03', { maker: 'hp', branding: 'awaiting_verification' }),
  pc('DEMO-MZP-POS-01', 'DM04', { os: 'win11_24h2' }),
  pc('DEMO-DC-WMS-01', 'DMDC', { maker: 'hp', diskFreePct: 22 }),
  pc('DEMO-DC-GATE-01', 'DMDC', { os: 'win10', maker: 'lenovo' }),
  pc('DEMO-DC-GATE-02', 'DMDC', { presence: 'never', branding: 'none', fleet: 'none' }),
  pc('DEMO-RNC-POS-01', 'DM05', { presence: 'silent', fleet: 'none' }),
  pc('DEMO-RNC-BO-01', 'DM05', { presence: 'silent', os: 'win10', maker: 'lenovo', fleet: 'none' }),
  pc('DEMO-JSR-POS-01', 'DM06', { branding: 'staged', fleet: 'none' }),
  pc('DEMO-JSR-POS-02', 'DM06', { pendingReboot: true, maker: 'hp', fleet: 'none' }),
  pc('DEMO-DHN-POS-01', 'DM07', { patchDaysAgo: 71, os: 'win10', fleet: 'none' }),
  pc('DEMO-LKO-POS-01', 'DM08', { os: 'win11_24h2' }),
  pc('DEMO-LKO-POS-02', 'DM08', { branding: 'policy_conflict', maker: 'hp' }),
  pc('DEMO-LKO-BO-01', 'DM08', { diskFreePct: 6, maker: 'lenovo' }),
  pc('DEMO-KNP-POS-01', 'DM09', { branding: 'failed', os: 'win10' }),
  pc('DEMO-AGR-POS-01', 'DM10', { maker: 'hp' }),
  pc('DEMO-AGR-OLD-01', 'DM10', { presence: 'revoked', os: 'win10', branding: 'none', fleet: 'none' }),
  pc('DEMO-NOI-POS-01', 'DM11'),
  pc('DEMO-NOI-POS-02', 'DM11', { branding: 'downloading', maker: 'hp' }),
  pc('DEMO-GGN-POS-01', 'DM12', { os: 'win11_24h2' }),
  pc('DEMO-GGN-BO-01', 'DM12', { presence: 'never', branding: 'none', fleet: 'none' }),
  pc('DEMO-HO-FIN-01', 'DMHO', { os: 'win11_24h2', fleet: 'none' }),
  pc('DEMO-HO-HR-01', 'DMHO', { pendingReboot: true, maker: 'hp', fleet: 'none' }),
  pc('DEMO-HO-IT-01', 'DMHO', { fleet: 'none', branding: 'awaiting_verification' }),
  pc('DEMO-HO-MD-01', 'DMHO', { formFactor: 'laptop', maker: 'hp_laptop', os: 'win11_24h2', fleet: 'none' }),
]

export const OS_INFO: Record<PcPlan['os'], { caption: string; version: string; build: string; display: string }> = {
  win10: { caption: 'Microsoft Windows 10 Pro', version: '10.0.19045', build: '19045.5131', display: '22H2' },
  win11_23h2: { caption: 'Microsoft Windows 11 Pro', version: '10.0.22631', build: '22631.4460', display: '23H2' },
  win11_24h2: { caption: 'Microsoft Windows 11 Pro', version: '10.0.26100', build: '26100.2314', display: '24H2' },
}
export const MAKER_INFO: Record<PcPlan['maker'], { manufacturer: string; model: string; cpu: string; ramMb: number }> = {
  dell: { manufacturer: 'Dell Inc.', model: 'OptiPlex 3000 (demo)', cpu: 'Demo 6-core CPU 2.5 GHz', ramMb: 8192 },
  hp: { manufacturer: 'HP', model: 'ProDesk 400 G7 (demo)', cpu: 'Demo 4-core CPU 3.1 GHz', ramMb: 8192 },
  lenovo: { manufacturer: 'Lenovo', model: 'ThinkCentre M70q (demo)', cpu: 'Demo 6-core CPU 2.1 GHz', ramMb: 16384 },
  hp_laptop: { manufacturer: 'HP', model: 'ProBook 440 G9 (demo)', cpu: 'Demo 10-core CPU 1.3 GHz', ramMb: 16384 },
}

/** A Windows user SID for the simulated sessions (made up; the documented "local account" shape S-1-5-21-...). */
export const demoSid = (i: number) => `S-1-5-21-1000000001-2000000002-3000000003-${1101 + i}`

// ── The branding image ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

// 5x7 block letters for the words on the demo wallpapers.
const GLYPHS: Record<string, string[]> = {
  D: ['1110 ', '1  1 ', '1  1 ', '1  1 ', '1  1 ', '1  1 ', '1110 '].map((r) => r.padEnd(5)),
  R: ['1110 ', '1  1 ', '1  1 ', '1110 ', '1 1  ', '1  1 ', '1  1 '],
  I: ['111  ', ' 1   ', ' 1   ', ' 1   ', ' 1   ', ' 1   ', '111  '],
  S: [' 111 ', '1    ', '1    ', ' 11  ', '   1 ', '   1 ', '111  '],
  H: ['1  1 ', '1  1 ', '1  1 ', '1111 ', '1  1 ', '1  1 ', '1  1 '],
  T: ['11111', '  1  ', '  1  ', '  1  ', '  1  ', '  1  ', '  1  '],
  E: ['1111 ', '1    ', '1    ', '111  ', '1    ', '1    ', '1111 '],
  M: ['1   1', '11 11', '1 1 1', '1   1', '1   1', '1   1', '1   1'],
  O: [' 11  ', '1  1 ', '1  1 ', '1  1 ', '1  1 ', '1  1 ', ' 11  '],
  F: ['1111 ', '1    ', '1    ', '111  ', '1    ', '1    ', '1    '],
  C: [' 111 ', '1    ', '1    ', '1    ', '1    ', '1    ', ' 111 '],
  ' ': ['     ', '     ', '     ', '     ', '     ', '     ', '     '],
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()
function crc32(b: Buffer): number {
  let c = 0xffffffff
  for (const x of b) c = CRC_TABLE[(c ^ x) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(td))
  return Buffer.concat([len, td, crc])
}

/**
 * A simple PNG: a vertical two-colour gradient with words in large block letters (made here, no image library). 1280 x 720, a few
 * kilobytes, well under the 200 KB the brief asks for.
 */
export function brandingPng(words: string[], top: [number, number, number], bottom: [number, number, number], w = 1280, h = 720): Buffer {
  const px = Buffer.alloc(w * h * 3)
  for (let y = 0; y < h; y++) {
    const t = y / (h - 1)
    const c = [0, 1, 2].map((i) => Math.round(top[i] + (bottom[i] - top[i]) * t))
    for (let x = 0; x < w; x++) px.set(c, (y * w + x) * 3)
  }
  const scale = 14
  const lineH = 7 * scale + 40
  const startY = Math.round((h - words.length * lineH) / 2)
  words.forEach((word, li) => {
    const wordW = word.length * 6 * scale
    const x0 = Math.round((w - wordW) / 2)
    const y0 = startY + li * lineH
    ;[...word].forEach((ch, ci) => {
      const g = GLYPHS[ch] ?? GLYPHS[' ']
      for (let gy = 0; gy < 7; gy++) for (let gx = 0; gx < 5; gx++) {
        if (g[gy][gx] !== '1') continue
        for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
          const x = x0 + (ci * 6 + gx) * scale + dx
          const y = y0 + gy * scale + dy
          if (x >= 0 && x < w && y >= 0 && y < h) px.set([255, 255, 255], (y * w + x) * 3)
        }
      }
    })
  })
  const raw = Buffer.alloc((w * 3 + 1) * h)
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0
    px.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))])
}

/** Recordings the pretend NVRs report for playback: the last 7 days, all day, with one gap of 25 minutes on the day before yesterday. */
export function demoRecordings(now = Date.now()): { start: string; end: string }[] {
  const out: { start: string; end: string }[] = []
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)
  for (let d = 6; d >= 0; d--) {
    const date = day(now - d * 86_400_000)
    const end = d === 0 ? new Date(now - 60_000).toISOString().slice(0, 19) : `${date}T23:59:59`
    if (d === 2) {
      out.push({ start: `${date}T00:00:00`, end: `${date}T03:10:00` }, { start: `${date}T03:35:00`, end })
    } else out.push({ start: `${date}T00:00:00`, end })
  }
  return out
}
