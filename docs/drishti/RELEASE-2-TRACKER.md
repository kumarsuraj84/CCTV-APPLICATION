# CityKart Drishti: Release 2 requirements-to-evidence tracker

Started 2026-11-20 on branch `feat/drishti-release-2` (cut from `feat/drishti-p2-access-location` at `10cbb3b`; local only, nothing pushed to `main`).
This file tracks the **integrated completion brief** (endpoint agent, wallpaper/screensaver, fleet changes, remote support, Wi-Fi, central IT
monitoring, alerts, Windows deployment). The Release 1 rows stay in `DELIVERY-STATUS.md` (its Evidence log is authoritative for them); where a
row here extends one there, the old id is named. Release 1 CCTV is protected: every package runs the existing regression suites.

**Status words** (exactly these): *Implemented and locally verified* · *Implemented, awaiting hardware/Windows validation* · *Partially implemented* ·
*Blocked by a named external dependency* · *Not implemented*. Anything proven only with fakes or seeded data says so in the evidence column.

**Readiness words** (per area, at the end): *locally functional* · *ready for a supervised pilot* · *production ready*. Nothing is "production ready" until a
real Windows lab or pilot has run it.

## 0. Current state found on 2026-11-20 (reconciled against code, not only documents)

| Area | What actually exists | What does not |
|---|---|---|
| CCTV Release 1 | Built, reviewed, gate green at `85fd55f`; live video verified on a real NVR after the RTSP same-connection fix (`de1c037`); left menu in two sections (`10cbb3b`) | Export jobs, recording health, retention (Release 1.1) |
| Endpoint | Read-only PowerShell collector + schema + static tests (`agent/windows/collector/`) | No enrolment, no device identity, no service, no check-in, no screens, no tables |
| Job engine | Deterministic in-memory state machine with fakes (`lib/jobs/`, `job-engine.md`) | No database persistence, no agent, no signing, no screens |
| Wi-Fi | Inventory of APs/switches/routers as shared assets, per-location network definitions, capability research, CSV import | No profiles, no adapters, no drift, no rollout screens |
| Monitoring | Device TCP/ICMP, NVR/camera checks, honest states, Device Dashboard (OK / NOT OK) | Correlation of parent/child incidents, SNMP/WinRM/SSH adapters, proactive endpoint checks |
| Alerts/reports | None | All of it |
| Remote support / deployment | None | All of it |

## 1. Delivery order and packages

| Package | Scope | Owner | Status |
|---|---|---|---|
| E-1 | Endpoint enrolment, device identity, credentials, authenticated check-in, telemetry ingest, admin screens, Windows agent + installer (PowerShell 5.1) | builder (background) | In progress |
| W-1 | Wallpaper and screensaver: policy model, asset library, machine service staging, per-user helper, logon task, session read-back, verification states, screens | builder | Built, awaiting review (server and screens locally verified; Windows side UNVERIFIED) |
| F-1 | Signed commands, durable jobs/leases/journal, approved script/package library, canaries, verification, recovery | builder | Implemented and locally verified; Windows runtime awaiting validation (review approved after fix rounds 1-3: `f1-review.md`; migrations 0058-0060) |
| M-1 | Central monitoring: parent/child correlation, stale/unknown/maintenance states, proactive checks, availability/unknown/coverage reports | builder | Fix round 1 done, awaiting re-review (review `m1-review.md`: CHANGES REQUIRED, 1 Critical, 3 Important, 8 Minor; all addressed, see `m1-report.md` "Fix round 1"; database, worker tick, engine and screens locally verified with fakes and test organisations; no real device contacted; the loop not run inside the owner's running worker): `docs/drishti/central-monitoring.md`, migrations 0061-0062 |
| C-1 | CCTV: export jobs, quotas/retention, recording health/gaps, codec honesty | not started | Not started |
| R-1 | Remote support (view/control separation, protocol enforcement, audit) | not started | Not started |
| WF-1 | Wi-Fi: capability matrix, profiles (baseline/location/device), drift, rollout via the job engine | not started | Not started |
| A-1 | Incidents, acknowledgement, escalation, maintenance suppression, reports, local notification sink | not started | Not started |
| D-1 | Windows deployment catalogue/readiness/approvals; destructive execution disabled | not started | Not started |
| Z | Integrated tests, visual review at 1366x768 / 1920x1080 / mobile, docs, handover | not started | Not started |

Only one builder owns a migration or a shared screen at a time. Migration numbers continue from 0053.

## 2. Requirements

Implementation files are filled in when a package is integrated. "Dependency" is the exact external thing still needed.

### 2.1 Endpoint agent foundation (H)
| Id | Requirement | Status | Evidence | Remaining dependency |
|---|---|---|---|---|
| H-1 | Administrator-installed machine service | Not implemented (E-1 building) | | A Windows machine to run the installer (lab) |
| H-2 | Secure enrolment (one-time, expiring, scoped token) | Not implemented (E-1) | | |
| H-3 | Per-device identity; credential rotation and revocation | Not implemented (E-1) | | |
| H-4 | Authenticated outbound check-in over TLS | Not implemented (E-1) | | A certificate for the server (Caddy) |
| H-5 | Inventory scheduling and telemetry ingestion | Partially implemented: collector exists (EA-2) | collector tests | Ingestion, E-1 |
| H-6 | Persistent local journal and offline cache | Not implemented (E-1) | | Windows lab for the real file/ACL behaviour |
| H-7 | Health, upgrade and recovery behaviour | Not implemented (E-1 reports version; upgrade later) | | |
| H-8 | Endpoint inventory and management screens | Not implemented (E-1) | | |
| H-9 | Workgroup and domain-joined machines without employee passwords | Partially implemented: collector reads join type | | Lab: one domain PC, one workgroup PC |

### 2.2 Wallpaper and screensavers (I), priority workflow
| Id | Requirement | Status | Evidence | Remaining dependency |
|---|---|---|---|---|
| I-1 | Upload, validate, preview, version wallpaper images; display style | Implemented and locally verified | `lib/branding/image.ts` (PNG/JPEG/BMP by content, 10 MB, real dimensions, animated and polyglot refused, metadata removed), migration 0055 (SHA-256 re-checked by the database, versions, immutable), `/admin/branding`, signed-in preview route; `tests/unit/branding-image.test.ts`, `tests/integration/branding-db.test.ts` (synthetic pictures only) | Screens not opened in a browser in this package; owner decision pending (review M-4): policy names, scope names and pictures are visible to anyone with an IT view anywhere in the organisation (states stay scoped) |
| I-2 | Machine service stages assets locally (no SD-WAN needed at apply time) | Implemented, awaiting hardware/Windows validation | `Drishti.Agent.Branding.ps1` (download once by SHA-256, verify, `assets\`, `policy.json` last, offline cache), `/api/agent/asset` (own images only); simulator + integration (`branding-db`, `branding-perf`), PowerShell pure functions | Windows lab: staging as SYSTEM, folder ACLs |
| I-3 | Unprivileged per-user helper applies settings inside each user's own session (SID/session identity, not names) | Implemented, awaiting hardware/Windows validation | `Drishti-UserHelper.ps1` (SID + session id, own HKCU only, SystemParametersInfo with update/broadcast via Reflection.Emit, read-back, create-only results); static rules + pure functions (`tests/unit/branding-ps.test.ts`); simulator with SID-only accounts | Windows lab (`tests/windows-lab/branding.lab.test.ts`) |
| I-4 | Registered logon mechanism for signed-out and newly created users | Implemented, awaiting hardware/Windows validation | Task `\Drishti\DrishtiUserHelper`: Users group by SID, limited, at sign-in / unlock / console / remote connect (justified over the Run key); removed by the uninstaller; static rules; simulator "new user signs in later" | Windows lab |
| I-5 | Current console/RDP sessions updated without logoff or Explorer restart | Implemented, awaiting hardware/Windows validation | The SYSTEM agent starts the group task on demand (deviation from a WTS token route, justified in `wallpaper-screensaver.md` 4.3); sessions enumerated by SID (CIM) + state (`query user`); static rules forbid logoff / Explorer restart; simulator console + RDP + locked | Windows lab (multi-session): that the on-demand start reaches every signed-in session |
| I-6 | Screensaver: approved installed saver, enabled, idle timeout, resume behaviour; .scr treated as an executable package | Partially implemented | Allow-list (blank, Bubbles, Mystify, Ribbons, Photos slideshow of the branded folder) in UI, server and helper; idle time, secure resume; never started by a change; `.scr` refused on upload and in the policy | Photos route (`EncryptedPIDL`) UNVERIFIED; a vetted branded .scr needs the signing authority (F-1) |
| I-7 | Policy scope, precedence, supersession, latest version after offline return, drift, default vs enforced | Implemented, awaiting hardware/Windows validation | Fix round 1 (review M-13): scope, precedence, supersession and offline return are locally verified; drift and default/enforced only in the simulator's TypeScript twin of the helper. `branding_resolve_set` (endpoint > location > cluster > region > organisation, unique active policy per scope, archived scopes skipped), immutable versions, superseded reports ignored, default (drift reported) / enforced (back-off, stop after 5); `tests/integration/branding-db.test.ts` with the simulator | The Windows behaviour behind drift and enforcement: lab |
| I-8 | Per computer/user/session states: waiting for device, downloading, staged, applied-awaiting-verification, verified, waiting for login, policy conflict, failed | Implemented and locally verified | `branding_endpoint_state`, `branding_session_state` (per SID with session id), status functions as the person, status board and endpoint section; integration tests (simulated PCs) | Real PCs: lab |
| I-9 | Read-back in the user's session; no automatic desktop screenshots; supervised visual pilot | Implemented, awaiting hardware/Windows validation | Helper read-back (SPI_GET* + registry); the database re-checks every "verified" read-back against the version (`branding_readback_problem`); no screenshot code anywhere; pilot checklist on `/admin/branding` and in the doc; test "a read-back that does not match is never verified" | Supervised pilot PC |
| I-10 | GPO/MDM conflict reported, never fought | Implemented, awaiting hardware/Windows validation | 15 policy values (GPO and PersonalizationCSP) read, never written; `policy_conflict`; enforced mode stops after 5 tries; same list in TypeScript and PowerShell (parity test); simulator test | Domain lab |
| I-11 | Measured online delivery target (60 s plus download/apply) | Partially implemented | `delivery_target_sec` (default 60) as the check-in hint while a PC's rollout is open; `branding_deliveries` (effective, received, staged, verified, online at publish); p50/p95 on the screens; local 500-PC check (p95 40 ms per check-in) | First receipt is bounded by the regular 300 s interval (documented, not hidden); real network numbers need a pilot |

### 2.3 Controlled fleet changes (J)
| Id | Requirement | Status | Evidence | Remaining dependency |
|---|---|---|---|---|
| J-1 | Separate asymmetric command-signing authority; device credential cannot create or approve commands | Partially implemented | F-1 (`.superpowers/sdd/drishti2/f1-report.md`, `docs/drishti/fleet-changes.md`): signer service (`services/signer`, role `fleet_signer`, ECDSA P-256, one operation, database re-check `fleet_signer_prepare`); per-organisation keys, signed rotation and revocation; `agent_service` has only `agent_fleet_exchange` / `agent_fleet_artifact` (`tests/integration/fleet-e2e.test.ts` "who may do what", "approvals forged into the engine record ... are refused"). Missing: the production CNG key container (documented, refused without an explicit accepted risk); agent-side verification UNVERIFIED on Windows. | CNG signing helper; Windows lab |
| J-2 | Commands bound to device, job, immutable artifact version, parameters, policy version, timing, approver | Implemented, awaiting hardware/Windows validation | F-1 (`.superpowers/sdd/drishti2/f1-report.md`, `docs/drishti/fleet-changes.md`): canonical envelope with device, job, artifact id/version/SHA-256, definition hash, exact parameters, policy version, payload and effective hash, approval subject and approvers, not before / not after, nonce, per-device counter; refusals tested in TypeScript (`tests/unit/fleet-core.test.ts`, e2e) and in PowerShell with Windows CNG (`tests/unit/fleet-ps.test.ts`). The Windows executor (`agent/windows/agent/Drishti.Agent.Fleet.ps1`) is checked by static rules and its pure functions in PowerShell 5.1 only: UNVERIFIED on a real PC (opt-in `tests/windows-lab/fleet.lab.test.ts`, not run). | Windows lab |
| J-3 | Approved versioned script/package library | Implemented and locally verified | F-1 (`.superpowers/sdd/drishti2/f1-report.md`, `docs/drishti/fleet-changes.md`): `fleet_artifacts` (immutable versions, SHA-256, author, reviewer other than the author as the person, risk, declared parameter schema, run / uninstall / detection definition), upload checks (size before buffering, type by content, fresh sign-in), `/admin/fleet`. Screens type-checked, built and their queries run as people; not opened in a browser. | — |
| J-4 | Persistent jobs, leases, fencing; endpoint replay journal; lost-ack reconciliation; no blind rerun | Implemented, awaiting hardware/Windows validation | F-1 (`.superpowers/sdd/drishti2/f1-report.md`, `docs/drishti/fleet-changes.md`): database JobStore (`lib/fleet/pg-store.ts`, atomic commit, CAS, guards, slots, fencing leases, append-only events, per-target unique index), engine suites against it (`tests/integration/fleet-store-contract.test.ts` 154/154), worker lease `fleet`; agent journal (intent before acting, reconcile from journal + detection rule, never re-run): e2e "a crash after the intent record ...", "a lost result after the change ran ..." with the simulator. The Windows executor (`agent/windows/agent/Drishti.Agent.Fleet.ps1`) is checked by static rules and its pure functions in PowerShell 5.1 only: UNVERIFIED on a real PC (opt-in `tests/windows-lab/fleet.lab.test.ts`, not run). | Windows lab |
| J-5 | Revalidation on return, expiry, maintenance windows, canaries, bounded batches, pause/cancel, failure stop, verification, recovery | Implemented, awaiting hardware/Windows validation | F-1 (`.superpowers/sdd/drishti2/f1-report.md`, `docs/drishti/fleet-changes.md`): durable engine with the worker driver; e2e: canary stop, partial failure, pause/resume, cancel with a command waiting on the PC (stop request), offline return past the end, supersession, two workers with fencing; detection-rule verification; recovery as the rollback item's own approved rollout. 500 simulated computers: `tests/integration/fleet-perf.test.ts`. The Windows executor (`agent/windows/agent/Drishti.Agent.Fleet.ps1`) is checked by static rules and its pure functions in PowerShell 5.1 only: UNVERIFIED on a real PC (opt-in `tests/windows-lab/fleet.lab.test.ts`, not run). | Windows lab |
| J-6 | Software install/uninstall, batch/PowerShell, configuration, diagnostics, controlled restart, Windows patching | Implemented, awaiting hardware/Windows validation | F-1 (`.superpowers/sdd/drishti2/f1-report.md`, `docs/drishti/fleet-changes.md`): msi/exe/ps1/cmd from the admin-only staging folder with timeouts, bounded scrubbed output; controlled restart (warning of at least 5 minutes, inside the window, aborted on stop); Windows Update Agent API (pending restart reported, never restarts). The Windows executor (`agent/windows/agent/Drishti.Agent.Fleet.ps1`) is checked by static rules and its pure functions in PowerShell 5.1 only: UNVERIFIED on a real PC (opt-in `tests/windows-lab/fleet.lab.test.ts`, not run). | Windows lab, lab packages |
| J-7 | Windows LAPS where eligible; workgroup credential handling separate; no default local-admin enablement | Partially implemented | F-1 (`.superpowers/sdd/drishti2/f1-report.md`, `docs/drishti/fleet-changes.md`): `lib/fleet/laps.ts` read-path adapter interface, eligibility, fake and an honest "not configured" adapter (`tests/unit/fleet-core.test.ts` "LAPS"); no action type enables or changes a local account (static rules). Missing: a real directory reader (Graph / LDAP), its screen; workgroup credential design. | Domain with LAPS; workgroup credential design |

### 2.4 Central monitoring (G) and CCTV completion (F)
| Id | Requirement | Status | Evidence | Remaining dependency |
|---|---|---|---|---|
| G-1 | Separate states: confirmed failure / unreachable from HO / unknown (parent down) / stale / maintenance / healthy | Partially implemented | M-1 (`docs/drishti/central-monitoring.md` section 2, migrations 0061-0062; fix round 1: incidents close only on positive evidence, back-off capped by freshness): IT devices show OK / NOT OK (cause host, agent or check) / UNKNOWN (never checked, no check, cannot run, agent silent, suppressed by a parent with the root named) / STALE (evidence past its freshness window, or the evaluation itself silent, decided at read time too) / MAINTENANCE, each with reason and evidence time; `tests/unit/central-engine.test.ts` (state machine, every transition), `tests/integration/central-monitoring-db.test.ts`. Release 1 camera words unchanged (`live-rollups`, `monitor-db` tests). Fakes only. | "Failed" versus "unreachable from head office" needs a second vantage point (not available) |
| G-2 | Correlate location, SD-WAN, switch, NVR, child incidents; suppress duplicates, keep observations | Partially implemented | M-1 (`lib/central/correlate.ts`, `mon_incidents`; fix round 1 after review finding 1): explicit network parents and the location uplink (SD-WAN edge / router as a device), multi-level, shared parents, cycles refused (also through uplinks); children held while a parent is in doubt, re-checked when it recovers, a settle time before a root opens; one incident per root cause, closed only on positive evidence. Seeded jitter simulations at 15 s ticks (`tests/unit/central-outage-sim.test.ts`: 40 seeds, onset and recovery of a 200-device outage, multi-level, the reviewer's simulation) and the jittered 5,000-device database test: exactly one incident ever opened per outage. Fakes only. Missing: NVR -> camera correlation is still Release 1 code (unchanged); power / recording dependencies not evaluated; notification suppression is A-1. | Real network validation (pilot) |
| G-3 | Observed availability, unknown time and coverage reported separately | Implemented and locally verified | M-1 (`lib/central/availability.ts`, `mon_periods`, `mon_eval_gaps`, `/devices/availability`): availability over known time only, coverage and unknown per location; unknown, stale, evaluation gaps and uncovered time never counted as up; maintenance separate. Unit and integration tests; synthetic data only. Release 1 camera / NVR uptime unchanged. | |
| G-4 | Proactive checks: disk, CPU/RAM, services, AV/firewall/update, pending reboot, recording gaps, WAN latency/loss, data freshness, drift | Partially implemented | M-1 (`lib/central/checks.ts`, worker lease `central`): reachability (the existing probes), agent check-in freshness, disk free, pending restart, patch age, certificate expiry, NVR recording-health hook (UNKNOWN until C-1); per-check interval, timeout, freshness, hysteresis, bounded concurrency, per-location caps, jitter, back-off; no credential or outside text in a result; only administrator-enabled checks contact devices. Fakes only in tests. Missing: CPU/RAM, services, AV/firewall, recording gaps (C-1), WAN latency/loss, drift. | Agent (E-1) data on real PCs, SNMP/vendor adapters, C-1 |
| G-5 | Adapters: ICMP/TCP, vendor API, SNMPv3, controlled WinRM, SSH, agent | Partially implemented: ICMP/TCP, ISAPI/RTSP | probes tests | |
| F-1 | Export jobs with progress, cancel, expiring downloads, quotas, retention | Not implemented (Release 1.1) | | ffmpeg on the server |
| F-2 | Recording gaps, storage errors, clock drift | Partially implemented (clock offsets, gaps in the worker) | | Real NVR validation |
| F-3 | Codec honesty (missing ffmpeg/H.265 = unavailable) | Partially implemented | | ffmpeg on the server |

### 2.5 Remote support (K), Wi-Fi (L), deployment (M), alerts (N)
| Id | Requirement | Status | Evidence | Remaining dependency |
|---|---|---|---|---|
| K-1 | Permission-controlled screen view and control, view-only enforced in the protocol path, concurrency, idle timeout, termination, audit | Not implemented | | A remote-control stack decision and lab PCs |
| K-2 | Honest wording for downloaded RDP files | Not implemented | | |
| L-1 | Inventory of model/firmware/serial/MAC/address/VLAN/mode/interfaces | Partially implemented (WF-1..4) | migrations 0018-0020 | Real AP data |
| L-2 | Evidence-based capability matrix; Insight access/licensing confirmed before dependence | Partially implemented (research doc) | `wifi-capability-research.md` | NETGEAR documentation/Insight account |
| L-3 | Versioned profiles (baseline, location, device overrides); supported settings; drift; rollout via the job engine | Not implemented | | A real NETGEAR AP per model for any real adapter |
| M-1 | In-place repair kept separate from clean install; catalogue, readiness, approvals, scheduling, staging, events; destructive execution disabled | Not implemented | | Lab hardware, images, licences |
| N-1 | Incident acknowledgement, escalation, recovery, maintenance suppression; local notification sink only | Not implemented | | |
| N-2 | Authorised reports and exports (CSV/Excel) | Not implemented | | |
| N-3 | Privileged MFA, least-privilege roles, redaction, rate limits, bounded queues, audit, backup/restore incl. Vault key | Partially implemented (Release 1) | handover | |

## 3. Evidence rules for this release
- A package counts as complete only after an independent review and a green regression run (typecheck, lint, unit, the integration files it touches, and the files that depend on role/privilege lists).
- Windows runtime behaviour (services, ACLs, scheduled tasks, per-user sessions, wallpaper read-back) is **unverified** until an authorised Windows lab or supervised pilot PC runs it. No real endpoint or AP is touched without device-specific authorisation.
- The development PC's antivirus quarantines throwaway scripts/executables: default tests never write them; real Windows execution lives in the opt-in `tests/windows-lab/` suite.
