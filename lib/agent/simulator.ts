import { randomUUID } from 'node:crypto'
import { AGENT_PROTOCOL, bearerOf, documentHash, fitDocument, type CheckinResponse, type EnrolResponse } from '@/lib/agent/protocol'
import type { TelemetryDocument } from '@/lib/agent/telemetry-schema'
import type { BrandingReport } from '@/lib/branding/protocol'

// E-1 brief item 7: a TypeScript stand-in for the Windows agent (agent/windows/agent/Drishti-Agent.ps1) that speaks exactly the same
// protocol (lib/agent/protocol.ts): enrolment, check-ins with a persistent journal (journal id + sequence number), an offline outbox
// with a bound, replay after a "crash", credential rotation. Used by the tests; it never touches a real PC and writes no file: its
// "disk" is a plain object the test can keep across a simulated crash.

export type AgentPath = '/api/agent/enrol' | '/api/agent/checkin' | '/api/agent/asset' | '/api/agent/artifact'
export type Transport = (path: AgentPath, init: { method: 'POST'; headers: Record<string, string>; body: string }) => Promise<Response>

/** What the agent keeps on disk (C:\ProgramData\Drishti\Agent: config, credential, journal, outbox). */
export type SimDisk = {
  endpointId: string | null
  secret: string | null
  generation: number
  journalId: string
  nextSeq: number
  /** Check-ins not yet accepted by the server, oldest first; bounded like the real outbox. */
  outbox: { seq: number; body: string }[]
  nextCheckinSec: number
  inventoryDue: boolean
}

export type SimOptions = { transport: Transport; disk?: SimDisk; agentVersion?: string; maxOutbox?: number; computerName?: string; features?: string[] }
export type SendResult = { status: number; body: unknown; seq?: number }

export const emptyDisk = (): SimDisk => ({ endpointId: null, secret: null, generation: 0, journalId: randomUUID(), nextSeq: 1, outbox: [], nextCheckinSec: 300, inventoryDue: true })

const utc = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z')

/** A synthetic, schema-valid telemetry document (made-up values only). `kind` 'health' leaves out the inventory-only sections. */
export function sampleDocument(o: { collectedAt?: number; kind?: 'inventory' | 'health'; name?: string; cpu?: number; extra?: Partial<TelemetryDocument> } = {}): TelemetryDocument {
  const at = utc(o.collectedAt ?? Date.now())
  const health = {
    services: { required: [{ name: 'wuauserv', display_name: 'Windows Update', status: 'running' as const, start_type: 'manual' as const }] },
    security: { antivirus: [{ name: 'Example AV', state: 'on_up_to_date' as const, signature_last_updated_utc: at }], firewall_profiles: 'unavailable' as const, bitlocker: { system_drive: 'unavailable' as const }, tpm: 'unavailable' as const, secure_boot: 'on' as const },
    updates: { pending_reboot: false, pending_reboot_sources: [], last_install_utc: at, last_scan_utc: null, pending_count: 'unavailable' as const },
    metrics: { cpu_pct: o.cpu ?? 12.5, cpu_samples: 3, ram_used_pct: 41, ram_used_mb: 3300, disks: [{ drive: 'C:', free_pct: 55 }] },
    network: [{ adapter: 'Ethernet', status: 'connected', link_speed_mbps: 1000, dhcp: true, ipv4: ['192.0.2.10'], gateway: ['192.0.2.1'], dns: ['192.0.2.1'] }],
  }
  const inventory = {
    host: { computer_name: o.name ?? 'SIM-PC-01', domain_or_workgroup: 'WORKGROUP', join_type: 'workgroup' as const, azure_ad_joined: false, form_factor: 'desktop' as const, manufacturer: 'Example Maker', model: 'Model 1', serial_number: null, bios_serial: null, bios_version: '1.0', uuid: null },
    os: { caption: 'Microsoft Windows 11 Pro', version: '10.0.26200', build: '26200.1000', display_version: '25H2', edition: 'Professional', architecture: '64-bit', install_date: at, activation_state: 'licensed' as const, last_boot_utc: at, uptime_s: 3600 },
    hardware: { cpu_name: 'Example CPU', cpu_cores: 4, cpu_logical: 8, ram_total_mb: 8192, disks: [{ drive: 'C:', label: null, fs: 'NTFS', size_gb: 237.5, free_gb: 130.2, smart_status: 'healthy' as const }], gpu: [{ name: 'Example GPU', driver_version: '1.0', adapter_ram_mb: 1024 }], macs: ['00-11-22-33-44-55'] },
    software: [{ name: 'Example App', version: '1.2.3', publisher: 'Example', install_date: '2026-10-01', scope: 'machine' as const }],
  }
  const items = [
    { section: 'host', status: 'ok' as const, reason: null },
    { section: 'host.serial_number', status: 'unavailable' as const, reason: 'The firmware reports a placeholder serial number.' },
    { section: 'security.bitlocker', status: 'unavailable' as const, reason: 'Needs an elevated or SYSTEM run.' },
  ]
  return {
    schema_version: '1.0', collected_at: at, collector_version: '0.1.0',
    ...(o.kind === 'health' ? {} : inventory),
    ...health,
    collection: { duration_ms: 900, privilege: 'system', powershell_version: '5.1.26100.1', items },
    ...o.extra,
  }
}

export class AgentSimulator {
  disk: SimDisk
  offline = false
  private readonly transport: Transport
  private readonly version: string
  private readonly maxOutbox: number
  private readonly computerName: string
  /** W-1: what the agent declares (an E-1 agent: none; the W-1 agent: ['branding']). */
  private readonly features: string[]

  constructor(o: SimOptions) {
    this.transport = o.transport
    this.disk = o.disk ? structuredClone(o.disk) : emptyDisk()
    this.version = o.agentVersion ?? '0.2.0'
    this.maxOutbox = o.maxOutbox ?? 200
    this.computerName = o.computerName ?? 'SIM-PC-01'
    this.features = o.features ?? ['branding']
  }

  /** A simulated crash: what survives is the disk (the caller starts a new simulator with it). */
  crash(): SimDisk {
    return structuredClone(this.disk)
  }

  private async post(path: AgentPath, body: string, auth?: string): Promise<SendResult> {
    if (this.offline) throw new Error('offline')
    // W-1 fix round 2 (re-review N-1): the capability is a header, as the PowerShell agent sends it.
    const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(this.features.length ? { 'X-Drishti-Features': this.features.join(',') } : {}) }
    if (auth) headers.Authorization = auth
    const res = await this.transport(path, { method: 'POST', headers, body })
    const text = await res.text()
    let parsed: unknown = text
    try {
      parsed = JSON.parse(text)
    } catch {
      // not JSON
    }
    return { status: res.status, body: parsed }
  }

  async enrol(token: string, o: { locationCode?: string; computerName?: string } = {}): Promise<SendResult> {
    const body = JSON.stringify({
      protocol: AGENT_PROTOCOL, token, computer_name: o.computerName ?? this.computerName, agent_version: this.version,
      os_caption: 'Microsoft Windows 11 Pro', form_factor: 'desktop', ...(o.locationCode ? { location_code: o.locationCode } : {}),
    })
    const r = await this.post('/api/agent/enrol', body)
    if (r.status === 200) {
      const e = r.body as EnrolResponse
      this.disk.endpointId = e.endpoint_id
      this.disk.secret = e.secret
      this.disk.generation = e.credential_generation
      this.disk.nextCheckinSec = e.next_checkin_sec
    }
    return r
  }

  /** Journals one check-in (with an optional document) in the outbox, then sends the outbox oldest first. */
  async checkin(o: { doc?: TelemetryDocument; kind?: 'inventory' | 'health'; noFit?: boolean; brandingReport?: BrandingReport | Record<string, unknown>; fleet?: unknown } = {}): Promise<SendResult[]> {
    this.queue(o)
    return this.flush()
  }

  /** Journals a check-in without sending (an offline cycle); the outbox keeps at most maxOutbox, dropping the oldest. */
  queue(o: { doc?: TelemetryDocument; kind?: 'inventory' | 'health'; noFit?: boolean; brandingReport?: BrandingReport | Record<string, unknown>; fleet?: unknown } = {}): number {
    const seq = this.disk.nextSeq++
    // As the Windows agent: a document too large to send is trimmed before it is queued (noFit: send it as it is, for the tests).
    const doc = o.doc && !o.noFit ? fitDocument(o.doc as never).doc : o.doc
    const telemetry = doc ? (() => {
      const text = JSON.stringify(doc)
      return { kind: o.kind ?? 'health', sha256: documentHash(text), document: text }
    })() : undefined
    const body = JSON.stringify({ protocol: AGENT_PROTOCOL, journal_id: this.disk.journalId, seq, agent_version: this.version, sent_at: utc(Date.now()), ...(telemetry ? { telemetry } : {}), ...(o.brandingReport ? { branding_report: o.brandingReport } : {}), ...(o.fleet !== undefined ? { fleet: o.fleet } : {}) })
    this.disk.outbox.push({ seq, body })
    while (this.disk.outbox.length > this.maxOutbox) this.disk.outbox.shift()
    return seq
  }

  /** Sends the outbox in sequence order; stops at the first failure (network, 401, 429, 5xx), keeping what is left. */
  async flush(): Promise<SendResult[]> {
    const out: SendResult[] = []
    while (this.disk.outbox.length > 0) {
      const next = this.disk.outbox[0]
      let r: SendResult
      try {
        r = await this.send(next.body)
      } catch {
        break
      }
      out.push({ ...r, seq: next.seq })
      // 400, 413, 415: this check-in can never be accepted: drop it so it cannot block the rest (the real agent logs it).
      if (r.status === 200 || r.status === 400 || r.status === 413 || r.status === 415) this.disk.outbox.shift()
      else break
    }
    return out
  }

  /** W-1: downloads one image by its SHA-256 (POST /api/agent/asset with the device credential); the bytes only on 200. */
  async fetchAsset(sha256: string): Promise<{ status: number; bytes: Buffer | null }> {
    if (!this.disk.endpointId || !this.disk.secret) throw new Error('not enrolled')
    if (this.offline) throw new Error('offline')
    const res = await this.transport('/api/agent/asset', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: bearerOf(this.disk.endpointId, this.disk.secret) },
      body: JSON.stringify({ protocol: AGENT_PROTOCOL, sha256 }),
    })
    const bytes = Buffer.from(await res.arrayBuffer())
    return { status: res.status, bytes: res.status === 200 ? bytes : null }
  }

  /** F-1: downloads the package of one of this PC's live commands by its SHA-256 (POST /api/agent/artifact); the bytes only on 200. */
  async fetchArtifact(sha256: string): Promise<{ status: number; bytes: Buffer | null }> {
    if (!this.disk.endpointId || !this.disk.secret) throw new Error('not enrolled')
    if (this.offline) throw new Error('offline')
    const res = await this.transport('/api/agent/artifact', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: bearerOf(this.disk.endpointId, this.disk.secret) },
      body: JSON.stringify({ protocol: AGENT_PROTOCOL, sha256 }),
    })
    const bytes = Buffer.from(await res.arrayBuffer())
    return { status: res.status, bytes: res.status === 200 ? bytes : null }
  }

  /** Sends one exact body again (a replay of a journal entry), outside the outbox. */
  async send(body: string): Promise<SendResult> {
    if (!this.disk.endpointId || !this.disk.secret) throw new Error('not enrolled')
    const r = await this.post('/api/agent/checkin', body, bearerOf(this.disk.endpointId, this.disk.secret))
    if (r.status === 200) {
      const c = r.body as CheckinResponse
      this.disk.nextCheckinSec = c.next_checkin_sec
      this.disk.inventoryDue = c.inventory_due
      // The new credential is written first, before anything else happens (the old one keeps working 24 hours).
      if (c.rotation) {
        this.disk.secret = c.rotation.secret
        this.disk.generation = c.rotation.generation
      }
    }
    return r
  }
}
