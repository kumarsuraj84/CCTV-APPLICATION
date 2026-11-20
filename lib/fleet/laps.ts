// F-1 (requirement RM-13 / tracker J-7): Windows LAPS for ELIGIBLE joined computers, as an adapter interface with a fake. Drishti
// never generates, rotates or stores a local administrator secret itself, and never enables a local administrator account (RM-14):
// on a domain- or Entra-joined computer the directory (Windows LAPS) owns that secret, and Drishti only READS it for a person who holds
// it.credentials.admin for that computer, fresh-signed-in with MFA, audited, shown once.
//
// What is built: the interface, eligibility rules from the agent's inventory (join type, OS build with Windows LAPS), a fake for tests,
// and the "not configured" production adapter that refuses honestly. What is NOT built: a real directory reader (Microsoft Graph
// deviceLocalCredentials for Entra ID, or LDAP msLAPS-Password with the encrypted-attribute decryption for on-premises AD), its
// credentials and the read screen; workgroup computers (no directory) need a separate credential design that does not exist yet.
// docs/drishti/fleet-changes.md "LAPS" says the same; tracker RM-13 stays "Partially implemented", RM-14 "Not implemented" as a policy.

export type JoinType = 'domain' | 'entra' | 'hybrid' | 'workgroup' | 'unknown'

export interface LapsFacts {
  endpoint_id: string
  join_type: JoinType
  /** Windows build number (Windows LAPS is built into Windows 10/11 and Server 2019+ from the April 2023 updates). */
  os_build: number | null
  /** Whether the inventory saw the Windows LAPS policy (BackupDirectory set) on the computer. */
  laps_policy_seen: boolean | null
}

export type LapsEligibility = { eligible: true; directory: 'entra' | 'active_directory' } | { eligible: false; reason: string }

/** Windows 10 22H2 (19045), Windows 11 21H2+ (22000+) and Server 2019 (17763) carry Windows LAPS with the 2023-04 updates. */
const MIN_BUILDS = [17763, 19044, 19045, 22000]

export function lapsEligibility(f: LapsFacts): LapsEligibility {
  if (f.join_type === 'workgroup') return { eligible: false, reason: 'a workgroup computer has no directory: Windows LAPS cannot back up its secret (a separate design is needed)' }
  if (f.join_type === 'unknown') return { eligible: false, reason: 'the join type is not known yet (wait for the full inventory)' }
  if (f.os_build === null || f.os_build < Math.min(...MIN_BUILDS)) return { eligible: false, reason: 'this Windows version has no built-in Windows LAPS' }
  if (f.laps_policy_seen === false) return { eligible: false, reason: 'the Windows LAPS policy is not applied on this computer' }
  return { eligible: true, directory: f.join_type === 'domain' ? 'active_directory' : 'entra' }
}

export type LapsRead = { ok: true; account: string; secret: string; expires_at: string | null } | { ok: false; reason: string }

export interface LapsReader {
  readonly name: string
  /** Reads the current secret of an ELIGIBLE computer from its directory. The caller has checked the person and audits the read. */
  read(endpoint: LapsFacts): Promise<LapsRead>
}

/** The production adapter until a directory reader is built: it refuses with the reason (never a made-up answer). */
export const notConfiguredLaps: LapsReader = {
  name: 'not-configured',
  async read(f) {
    const e = lapsEligibility(f)
    if (!e.eligible) return { ok: false, reason: e.reason }
    return { ok: false, reason: `reading Windows LAPS from ${e.directory === 'entra' ? 'Microsoft Entra ID' : 'Active Directory'} is not built yet (docs/drishti/fleet-changes.md, LAPS)` }
  },
}

/** Tests only: a directory with made-up secrets for named computers. */
export class FakeLapsReader implements LapsReader {
  readonly name = 'fake'
  constructor(private readonly secrets: Map<string, { account: string; secret: string; expires_at: string | null }>) {}
  async read(f: LapsFacts): Promise<LapsRead> {
    const e = lapsEligibility(f)
    if (!e.eligible) return { ok: false, reason: e.reason }
    const s = this.secrets.get(f.endpoint_id)
    return s ? { ok: true, ...s } : { ok: false, reason: 'the directory holds no secret for this computer' }
  }
}
