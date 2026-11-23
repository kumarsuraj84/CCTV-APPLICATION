// The simulated Windows agents of the showcase (shared by scripts/seed-showcase.ts and scripts/showcase-live.ts). Each one is the
// project's own protocol simulator (lib/agent/simulator.ts) talking to the REAL agent routes of the running app over HTTP
// (http://localhost:3212/api/agent/...). Nothing here runs on, or reaches, a real PC: the telemetry is made up (documentation addresses
// 192.0.2.x only) and the "disk" of each simulated agent is a JSON file in the git-ignored .superpowers folder.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { AgentSimulator, sampleDocument, type SimDisk, type Transport } from '@/lib/agent/simulator'
import type { TelemetryDocument } from '@/lib/agent/telemetry-schema'
import { MAKER_INFO, OS_INFO, PCS, type PcPlan } from './showcase'

export const SHOWCASE_APP = process.env.SHOWCASE_APP ?? 'http://localhost:3212'
export const STATE_DIR = path.resolve(__dirname, '../../.superpowers/sdd/drishti2')
export const AGENT_STATE_FILE = path.join(STATE_DIR, 'showcase-agents.local.json')
export const CREDENTIALS_FILE = path.join(STATE_DIR, 'showcase-credentials.local.txt')

/**
 * The agent routes. Over HTTP to the running app when it has its agent database key (SHOWCASE_AGENT_HTTP=1); otherwise the SAME route
 * handlers (lib/agent/service.ts: handleEnrol / handleCheckin / handleAsset / handleArtifact, exactly what app/api/agent/* call) in this
 * process, with the agent's own database role agent_service and the shared rate limiter, as the integration tests do. Reason: a dev app
 * whose .env.local has no SUPABASE_AGENT_SERVICE_KEY answers every agent request with 503 (its fallback service key may not call the
 * agent functions), and the app must not be restarted for the showcase.
 */
export const httpTransport: Transport = async (p, init) => {
  if (process.env.SHOWCASE_AGENT_HTTP === '1') {
    const u = new URL(SHOWCASE_APP)
    if (!['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) throw new Error('The showcase agents only talk to an app on this computer.')
    return fetch(`${SHOWCASE_APP}${p}`, init)
  }
  const { asAgentDb, handleArtifact, handleAsset, handleCheckin, handleEnrol } = await import('@/lib/agent/service')
  const { sharedLimiter } = await import('@/lib/rate-limit-shared')
  const { serviceClient } = await import('../../tests/setup/service-keys')
  const deps = { db: () => asAgentDb(serviceClient('agent_service', { realRun: true })), limiter: sharedLimiter(), env: {} }
  const req = new Request(`http://localhost${p}`, init)
  if (p === '/api/agent/enrol') return handleEnrol(req, deps)
  if (p === '/api/agent/asset') return handleAsset(req, deps)
  if (p === '/api/agent/artifact') return handleArtifact(req, deps)
  return handleCheckin(req, deps)
}

export type AgentState = { orgId: string; pcs: { name: string; endpointId: string | null; disk: SimDisk | null }[] }

export function readAgentState(): AgentState | null {
  if (!existsSync(AGENT_STATE_FILE)) return null
  return JSON.parse(readFileSync(AGENT_STATE_FILE, 'utf8')) as AgentState
}
export function writeAgentState(s: AgentState): void {
  writeFileSync(AGENT_STATE_FILE, JSON.stringify(s, null, 1))
}

export const newSim = (pc: PcPlan, disk?: SimDisk) =>
  new AgentSimulator({ transport: httpTransport, computerName: pc.name, agentVersion: '0.4.0', features: ['branding', 'fleet'], disk })

const utc = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z')

/** A plausible, schema-valid telemetry document for one simulated PC (made-up values; addresses from 192.0.2.0/24 only). */
export function telemetryFor(pc: PcPlan, kind: 'inventory' | 'health', now = Date.now()): TelemetryDocument {
  const i = PCS.findIndex((p) => p.name === pc.name)
  const doc = sampleDocument({ collectedAt: now, kind, name: pc.name, cpu: 6 + ((i * 7) % 40) }) as Record<string, unknown> & TelemetryDocument
  const os = OS_INFO[pc.os]
  const maker = MAKER_INFO[pc.maker]
  const ip = `192.0.2.${20 + i}`
  const d = doc as unknown as Record<string, Record<string, unknown>>
  const lastInstall = utc(now - pc.patchDaysAgo * 86_400_000)
  d.updates = {
    pending_reboot: pc.pendingReboot, pending_reboot_sources: pc.pendingReboot ? ['windows_update'] : [], last_install_utc: lastInstall,
    last_scan_utc: utc(now - 3_600_000), pending_count: pc.patchDaysAgo > 45 ? 7 : pc.pendingReboot ? 1 : 0,
    hotfixes: [{ id: 'KB5000001', installed_on: lastInstall.slice(0, 10) }],
  }
  d.metrics = { cpu_pct: 6 + ((i * 7) % 40), cpu_samples: 3, ram_used_pct: 35 + ((i * 11) % 45), ram_used_mb: Math.round((maker.ramMb * (35 + ((i * 11) % 45))) / 100), disks: [{ drive: 'C:', free_pct: pc.diskFreePct }] }
  d.network = [{ adapter: pc.formFactor === 'laptop' ? 'Wi-Fi' : 'Ethernet', status: 'connected', link_speed_mbps: pc.formFactor === 'laptop' ? 433 : 1000, dhcp: true, ipv4: [ip], gateway: ['192.0.2.1'], dns: ['192.0.2.1'] }] as never
  d.security = { ...d.security, antivirus: [{ name: 'Microsoft Defender Antivirus', state: 'on_up_to_date', signature_last_updated_utc: utc(now - 6 * 3_600_000) }], firewall_profiles: [{ profile: 'domain', enabled: true }, { profile: 'private', enabled: true }, { profile: 'public', enabled: true }], bitlocker: { system_drive: pc.formFactor === 'laptop' ? 'protected' : 'off' } }
  if (kind === 'inventory') {
    d.host = { ...d.host, computer_name: pc.name, domain_or_workgroup: 'DEMO', join_type: 'domain', form_factor: pc.formFactor, manufacturer: maker.manufacturer, model: maker.model, serial_number: `DEMO${String(1000 + i)}SN` }
    d.os = { ...d.os, caption: os.caption, version: os.version, build: os.build, display_version: os.display, uptime_s: 3600 * (2 + (i % 30)) }
    const sizeGb = pc.maker === 'lenovo' ? 476.9 : 237.5
    d.hardware = { ...d.hardware, cpu_name: maker.cpu, ram_total_mb: maker.ramMb, disks: [{ drive: 'C:', label: null, fs: 'NTFS', size_gb: sizeGb, free_gb: Math.round(sizeGb * pc.diskFreePct) / 100, smart_status: 'healthy' }], gpu: [{ name: 'Demo integrated graphics', driver_version: '31.0.101', adapter_ram_mb: 1024 }], macs: [`00-00-5E-00-53-${(16 + i).toString(16).toUpperCase().padStart(2, '0')}`] }
    ;(doc as unknown as { software: unknown[] }).software = [
      { name: 'Demo POS client', version: '4.1.3', publisher: 'Demo Retail Software', install_date: '2026-09-14', scope: 'machine' },
      { name: 'Microsoft Edge', version: '131.0.2903.70', publisher: 'Microsoft Corporation', install_date: '2026-11-10', scope: 'machine' },
      { name: 'Demo Office suite', version: '16.0.18129', publisher: 'Demo Software', install_date: '2026-08-02', scope: 'machine' },
      { name: 'Drishti agent', version: '0.4.0', publisher: 'Drishti (demo)', install_date: '2026-11-21', scope: 'machine' },
    ]
  }
  return doc
}
