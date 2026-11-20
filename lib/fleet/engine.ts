// F-1: the job engine as the fleet uses it: the shared engine (lib/jobs/engine.ts, unchanged) with the Windows agent's capabilities,
// the fleet's approval rule (every change one approver who is not an author; high risk two), leases sized for agents that check in
// every few minutes, and an environment built from the database's snapshot of the organisation's computers.
import { randomUUID } from 'node:crypto'
import type { AdapterCapabilities } from '@/lib/jobs/adapter'
import { JobEngine, type EngineEnvironment } from '@/lib/jobs/engine'
import { systemClock, type Clock, type IdGenerator } from '@/lib/jobs/engine-deps'
import type { JobStore } from '@/lib/jobs/store'
import type { Plan } from '@/lib/jobs/types'
import { ACTIONS, ACTION_MIN_RISK, type FleetAction } from '@/lib/fleet/library'

export const WINDOWS_AGENT_ADAPTER = 'windows-agent'
/** Raised when the agent protocol for commands changes (plans name it; a change blocks waiting jobs: adapter_changed). */
export const WINDOWS_AGENT_ADAPTER_VERSION = '1.0.0'
/** The agent version that executes signed commands (older agents are ineligible). */
export const FLEET_MIN_AGENT_VERSION = '0.4.0'

export const WINDOWS_AGENT_CAPABILITIES: AdapterCapabilities = {
  adapter_id: WINDOWS_AGENT_ADAPTER,
  version: WINDOWS_AGENT_ADAPTER_VERSION,
  // Unvalidated on real Windows PCs (antivirus rule on the build PC): every Windows behaviour is UNVERIFIED until the lab suite runs.
  maturity: 'experimental',
  kinds: Object.fromEntries(ACTIONS.map((a) => [a, { required_target_capabilities: ['fleet'], min_risk: ACTION_MIN_RISK[a] }])),
  // No configuration snapshot: recovery is an approved rollback artifact run as its own rollout. stop: only a scheduled restart can be
  // aborted (shutdown /a); other actions in flight are left to complete (recorded).
  operations: { snapshot: false, rollback: false, stop: true, verify: true, reconcile: true },
  describeSettingPaths(plan: Plan): string[] {
    switch (plan.kind as FleetAction) {
      case 'device.restart': return ['os.power']
      case 'windows.patch': return ['os.updates']
      case 'diagnostics.run': return [`diagnostics.${plan.artifact.id}`]
      // Install and uninstall of one product touch the same setting (the supersede key names the library family).
      case 'software.install':
      case 'software.uninstall': return [`software.${(plan.supersedes_key ?? plan.artifact.id).replace(/^fleet:[a-z.]+:/, '')}`]
      default: return [`${plan.kind}.${plan.artifact.id}`]
    }
  },
}

/** Every fleet change needs one approver who is not an author; high risk needs two (fleet_required_approvals says the same). */
export const FLEET_APPROVAL_RULES = { low: 'one', medium: 'one', high: 'two' } as const

/** Production ids: plain random UUIDs (rollout and job ids are uuids, so audit rows can name them; lease tokens are unguessable). */
export const fleetIds: IdGenerator = { next: () => randomUUID() }

export function createFleetEngine(o: { store: JobStore; env: EngineEnvironment; clock?: Clock; ids?: IdGenerator }): JobEngine {
  return new JobEngine({
    store: o.store,
    clock: o.clock ?? systemClock,
    ids: o.ids ?? fleetIds,
    env: o.env,
    adapters: { [WINDOWS_AGENT_ADAPTER]: WINDOWS_AGENT_CAPABILITIES },
    approval_rules: { ...FLEET_APPROVAL_RULES },
    // An offer waits for the next check-ins (every 5 minutes, 60 s while the computer has work).
    offer_lease_ms: 30 * 60_000,
    // Longest run (2 h timeout) plus two check-ins.
    run_lease_ms: 3 * 3_600_000,
    reconcile_lease_ms: 30 * 60_000,
    reconcile_backoff_ms: 10 * 60_000,
    reconcile_backoff_max_ms: 6 * 3_600_000,
    max_reconcile_attempts: 6,
    verify_deadline_ms: 2 * 3_600_000,
    max_pending_approval_ms: 7 * 86_400_000,
    max_horizon_ms: 30 * 86_400_000,
    system_actor: 'system:fleet',
  })
}

export type SnapshotEndpoint = {
  id: string; location_id: string | null; state: string; archived: boolean; last_checkin_ms: number | null; next_checkin_sec: number
  fleet_ready: boolean; agent_version: string | null
}
export type FleetSnapshot = { policy_version: number; online_window_sec: number; now_ms: number; endpoints: SnapshotEndpoint[] }

/** a >= b for dotted numeric versions ("0.10.0" >= "0.4.0"). */
export function versionAtLeast(a: string | null, b: string): boolean {
  if (!a) return false
  const pa = a.split(/[.+-]/).map((x) => Number.parseInt(x, 10) || 0)
  const pb = b.split('.').map((x) => Number.parseInt(x, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d !== 0) return d > 0
  }
  return true
}

/**
 * The engine's view of the world from one database snapshot (presence, readiness, policy version). Fleet plans have no base version.
 * Presence is judged on the DATABASE's clock (snap.now_ms, the same clock that stamped the check-ins), never the worker's.
 */
export function snapshotEnvironment(snap: FleetSnapshot): EngineEnvironment {
  const byId = new Map(snap.endpoints.map((e) => [e.id, e]))
  return {
    currentPolicyVersion: () => snap.policy_version,
    currentBaseVersion: () => null,
    isOnline(id) {
      const e = byId.get(id)
      if (!e || e.last_checkin_ms === null) return false
      const window = Math.max(snap.online_window_sec, 2 * e.next_checkin_sec + 60) * 1000
      return snap.now_ms - e.last_checkin_ms <= window
    },
    async eligibility(id) {
      const e = byId.get(id)
      const reasons: string[] = []
      if (!e) reasons.push('not an enrolled computer of this organisation')
      else {
        if (e.state !== 'active') reasons.push('the computer was revoked')
        if (e.archived) reasons.push('the computer is archived')
        if (!versionAtLeast(e.agent_version, FLEET_MIN_AGENT_VERSION)) reasons.push(`agent ${e.agent_version ?? 'unknown'} is too old for signed commands (${FLEET_MIN_AGENT_VERSION} or later)`)
        else if (!e.fleet_ready) reasons.push('the agent has not received the signing keys yet')
      }
      return { eligible: reasons.length === 0, reasons }
    },
    // No hub-side read-back: the agent verifies on the computer; an "already satisfied" probe would need a device round trip.
    desiredState: async () => 'unknown',
  }
}
