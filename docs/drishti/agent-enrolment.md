# Drishti Windows agent: enrolment, device identity and check-in (package E-1)

This is the foundation for everything Drishti does on Windows PCs: a PC is enrolled once by an administrator, gets its own identity and
credential, checks in outward over HTTPS, sends validated inventory and health telemetry, and can be rotated or revoked. It is machine to
server only: no browser session is involved. Signed commands, approvals and jobs come later (E-2, D-9). Until then the device credential
can report data and nothing else.

Status words below: **verified locally** means a test on the development PC and the local database proves it; **UNVERIFIED** means the
code exists but has not run on a real (lab) Windows PC yet.

## 1. Design

| Part | Where | What |
|---|---|---|
| Inventory | `assets` (type `windows_pc`) + `endpoints` (1:1) | An enrolled PC IS an assets row (shared inventory, stable id, history kept; revoking keeps every row, archiving uses the existing audited archive). `endpoints` holds its state (active / revoked), form factor (desktop / laptop / server / unknown), Windows caption and build, agent version, last check-in, next interval, and the latest value of every telemetry section. An inventory document also fills the asset's maker, model, serial number and first MAC. |
| Enrolment tokens | `endpoint_enrolment_tokens` | 256 random bits (`dke1_` + 43 characters), stored only as a domain-separated SHA-256; single use; valid 1 hour to 7 days (database check); optional location; creator; revoked. Shown once on the Endpoints page with the exact install command. |
| Credentials | `endpoint_credentials` | One 256-bit secret per device, stored only as a SHA-256; generation + status `active` / `retired` (24-hour grace window) / `revoked`; at most one active. |
| Check-ins | `endpoint_checkins` | One row per accepted check-in, unique per (endpoint, journal id, sequence number): a replay stores nothing. Kept 14 days and at most 4,000 rows per endpoint. |
| Telemetry | `endpoint_telemetry` | Validated documents, unique per (endpoint, SHA-256 of the document text). Bounded history per endpoint: the newest 48 health and 10 inventory documents. |
| Audit | `admin_audit_log` | `endpoint_enrolment_token_created`, `_revoked`, `endpoint_enrolled`, `endpoint_enrolment_refused` (with the reason: used, revoked, expired, wrong location, archived location), `endpoint_revoked`, `endpoint_rotation_requested`, `endpoint_credential_rotated`. Written by the database functions in the same transaction as the change. |
| Database role | `agent_service` (`SUPABASE_AGENT_SERVICE_KEY`) | EXECUTE on `agent_enrol`, `agent_authenticate`, `agent_checkin`, `agent_rotate` (W-1: and `agent_branding_desired`, `agent_branding_asset`, `agent_branding_report`, `docs/drishti/wallpaper-screensaver.md`) and nothing else: no table, column, sequence or other function (`privilege_violations()` names any drift). There is no approval, command or job table yet; when E-2 adds them, this role must stay away from them (the test lists every relation and proves it reaches none). |
| Routes | `app/api/agent/enrol`, `app/api/agent/checkin` (`lib/agent/service.ts`) | Machine auth, limits, validation, idempotency, uniform errors (section 2). |
| Screens | `/admin/endpoints`, `/admin/endpoints/[id]` | Section 5. |
| Agent | `agent/windows/agent/` | PowerShell 5.1, a scheduled task as SYSTEM (section 3). |
| Simulator | `lib/agent/simulator.ts` | The same protocol in TypeScript, used by the tests (journal, outbox, crash, rotation). |

Migration `supabase/migrations/20261021000053_e1_endpoint_enrolment.sql`; rollback `supabase/rollback/20261021000053_e1_endpoint_enrolment_rollback.sql`
(dry run `psql -v ON_ERROR_STOP=1 -v drishti_dry_run=1 -f ...`; the enum value `windows_pc` and the assets rows of enrolled PCs stay). Review fix round 1: `supabase/migrations/20261021000054_e1_review_fixes.sql` (+ rollback): an enrolled PC keeps its asset type and management mode against every direct write (trigger `assets_endpoint_guard`, DR053; the Assets screen keeps them too), the endpoint row is locked first in `agent_auth`, a presented revoked credential is audited.

## 2. Protocol

```
POST /api/agent/enrol                       (no credential; the token is the proof)
  {"protocol":1,"token":"dke1_...","computer_name":"PC-01","agent_version":"0.2.0","os_caption":"...","form_factor":"desktop","location_code":"PTN1"?}
  200 {"protocol":1,"endpoint_id":"<uuid>","secret":"<43 chars, shown once>","credential_generation":1,"next_checkin_sec":300,"environment":"production|development","server_time":"..."}
  403 {"error":"Enrolment refused."}        unknown, used, revoked or expired token, wrong location, archived location (one answer for all)

POST /api/agent/checkin
  Authorization: Bearer <endpoint-id>.<secret>
  {"protocol":1,"journal_id":"<uuid>","seq":17,"agent_version":"0.2.0","sent_at":"...",
   "telemetry":{"kind":"health|inventory","sha256":"<hex of the document text>","document":"<the collector's JSON, as text>"}?}
  200 {"protocol":1,"accepted":true,"duplicate":false,"telemetry":"stored|duplicate|stale|none","next_checkin_sec":300,
       "inventory_due":false,"rotation":{"secret":"...","generation":2}?,"commands":[],"server_time":"..."}
```

- **Machine authentication.** `Authorization: Bearer <endpoint-id>.<secret>` only; a cookie is never a credential (the proxy removes every
  cookie from these two routes, and the routes read none). The secret is 256 bits; the server keeps SHA-256 hashes only. The database
  compares the hash against every live credential of the endpoint with a "double hash" (both sides hashed again with a fresh random key),
  so the time a comparison takes says nothing about the stored value. An unknown endpoint costs one hash and a known one a few more: the
  difference reveals only whether a random 122-bit endpoint id exists (fix round 1, M-5). The endpoint row is locked first in every
  agent and administration function (no deadlock between a first use and a revocation, M-4).
- **Revocation counts from the next request** (no cache anywhere: every request asks the database; measured well under 1 s in
  `tests/integration/agent-enrolment-db.test.ts`).
- **Rotation with grace.** When an administrator asks for it (or the credential is 90 days old), the next check-in answers a new secret
  once. The old generation is retired with a 24-hour grace window, and its grace ends at once when the device first uses the new one. If
  the answer was lost (the device keeps using the old one), the unreceived new generation is revoked and another is issued; the grace is
  never extended. Rotation is routine care, not the answer to a copied credential (whoever uses the new secret first keeps the
  identity): for a suspected copy, revoke and enrol again. Presenting a revoked or superseded credential is audited as
  `endpoint_revoked_credential_presented` (fix round 1, M-2; W-1 / re-review N-4: at most once a DAY per credential, the row carrying how often it was presented since the previous one; the agent itself waits 1, 2, 4 ... hours, at most a day, after refused credentials in a row).
- **Limits** (the shared limiter, `lib/rate-limit-shared.ts`; keys are hashes): every agent request of one known client address 6,000 an
  hour (W-1: was 3,000; during a branding rollout PCs check in every 60 s); enrolment 60 an hour per address (no global count: one could be used up by anybody without a token, fix round 1, I-4); check-ins 360 an hour per device (one per 10 s, so an offline outbox
  drains); failed credentials 60 per 10 minutes per address. A client address is known only behind `TRUSTED_PROXY_HOPS` (production: 1,
  behind Caddy); without it only the per-device count applies (the start-up check warns). The limiter unreachable: 503 (fail closed).
- **Body cap 256 KB** (the proxy refuses a larger declared length; the route counts while reading; a body without a length is refused).
  The body is read only after the credential was accepted. The agent never queues a larger body: an inventory that would not fit
  leaves out its application list (then its hotfixes), reported as `unavailable` with the reason (fix round 1, I-1; a 2,000-application
  inventory is about 290 KB before the JSON escaping).
- **Validation.** The telemetry document must hash to `telemetry.sha256` and pass `lib/agent/telemetry-schema.ts`, the zod mirror of
  `docs/drishti/agent-telemetry-schema.json` (kept equal by a test that runs both on thousands of mutations). The zod mirror is stricter on one point: every time and date must
  be a real calendar one (2026-02-30 is refused), and a database date error is a 400 too, so such a document is never retried. A
  document sent as `inventory` must carry the host, os, hardware and software sections (each may be null; M-9). Anything else is 400.
- **Idempotency.** (endpoint, journal id, sequence number) is accepted once: a replay answers `duplicate: true` and stores nothing. A
  document already stored (same SHA-256) is not stored again. A document older than the kept history is not stored (`stale`). The latest
  value of each section follows the newest `collected_at`, so an offline PC returning with old documents never overwrites newer ones.
- **Errors** are fixed sentences: 400 "The request is not valid.", 401 "Not authorised.", 403 "Enrolment refused.", 413, 415, 429 (with
  Retry-After), 503 "Try again later.". Log lines name the event and a reason word only (never a secret, token, address or database
  message; a schema refusal logs the paths, not the values).
- **`commands`** is reserved for signed commands (E-2) and is always empty. A device credential executes only the four agent functions:
  it can never create, approve or sign anything (EA-6).
- **Production refuses plain http** on the agent side: the enrolment answer says `environment`, and the agent drops a plain http address
  for a production server even when the development switch was given.

## 3. The agent on the PC

Files (copied by the installer to `C:\Program Files\Drishti\Agent`): `Drishti-Agent.ps1` (the loop), `Drishti.Agent.Common.ps1` (shared
functions), `Collect-DrishtiInventory.ps1` (the existing read-only collector), `Uninstall-DrishtiAgent.ps1`, and (W-1)
`Drishti.Agent.Branding.ps1` and `Drishti-UserHelper.ps1` (wallpaper and screensaver: `docs/drishti/wallpaper-screensaver.md`).

Data (`C:\ProgramData\Drishti\Agent`, SYSTEM and Administrators only, inheritance off, set by SID so it works in any Windows language):
`config.json` (server address, development switch, environment), `credential.bin` (the endpoint id and secret, DPAPI machine scope with an
entropy value, plus the ACL), `journal.json` (journal id, next sequence number, whether an inventory is due, last inventory time, next
interval), `outbox\<seq>.json` (check-ins not yet accepted, bounded to 200 entries and 20 MB, the oldest health check-ins dropped first),
`work\telemetry.json` (the collector's output), `logs\agent.log` (rolled at 1 MB, three kept; no secrets).

The loop: collect in-process (the full inventory when the server says one is due or once a day, else the health sections network,
services, security, updates, metrics) → save the next sequence number first, then write the check-in to the outbox (atomic replace) →
send the outbox oldest first (200: apply the answer and remove the entry; a new credential is saved before anything else; 400, 413, 415:
drop the entry, it can never be accepted (a dropped inventory: no full inventory for an hour, re-review N-2); no answer, 401, 429, 502, 503,
504: keep everything and try later, never counted against the entry (re-review N-3: a server outage of hours never dead-letters a valid
check-in; 401: 1, 2, 4 ... hours, at most a day, N-4); any other answer for the
same entry the 30th time: move it to `dead\` (the newest 20 kept) so the queue behind it moves; otherwise back off 30 s doubling to 15
minutes, random 50-100 percent) → wait for the server's interval (60-3600 s) plus up to 10 percent jitter. After a crash the outbox is sent again
with its own sequence numbers; the server recognises what it already has. The upgrade hook only reports the version (`agent_version` in
every check-in); nothing is downloaded or replaced.

Fix round 1: before it reads or writes anything the agent checks every folder it uses (`C:\ProgramData\Drishti`, `...\Agent`,
`outbox`, `work`, `logs`, `dead`, and since W-1 `assets`, `branding`, `results`): owned by SYSTEM or the Administrators, writable by nobody
else (in `results` the Users group may only create files), not a junction or link; otherwise
it stops (exit 3) and logs why when its log folder is safe (I-2). A damaged `journal.json` (power cut during a write) is kept as
`journal.json.corrupt-<time>` and a new journal starts, which is safe because the server keys check-ins on journal id AND sequence;
every file is written to disk (flushed) before it replaces the old one (I-5).

### Troubleshooting

| `logs\agent.log` says | Meaning and fix |
|---|---|
| `cannot start: credential.bin cannot be read ...` | The credential is damaged or the folder was copied from another PC (DPAPI is per machine). Revoke the PC on the Endpoints page, uninstall, install with a new token. |
| `cannot start: config.json cannot be read ...` | Damaged configuration: uninstall and install again with a new token. |
| `refused to run: ... is owned by another account / can be changed by another account / is a junction or link` | Someone changed the agent's folders: treat it as a security incident, check who, then uninstall and install. |
| `journal.json was damaged ...: a new journal starts` | Nothing to do (a power cut during a write). |
| `check-in N refused 30 times ...: moved to dead` | The server kept refusing that check-in; the file is in `dead\` for a look; the agent goes on. |
| `document too large to send: left out software` | An inventory with very many applications; the Endpoints page shows the application list as unavailable with the reason. |

Trust: only the configured server address, HTTPS with certificate validation on (no certificate callback is ever installed), TLS 1.2, no
redirect followed. Plain http only with `-AllowInsecureDevHttp` for `localhost`, `127.0.0.1`, `::1`, `*.localhost` or `*.test`, and never
for a server that says it is production. No `Invoke-Expression`, no encoded commands, no user password asked for or handled, no antivirus
setting touched.

### Install, uninstall, start-up

```
REM elevated PowerShell, in the folder with the agent files (the Endpoints page shows this line with a new token)
REM files from a download carry the internet mark, which RemoteSigned refuses: unblock them first (never a weaker policy)
Get-ChildItem *.ps1 | Unblock-File
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\Install-DrishtiAgent.ps1 -ServerUrl "https://drishti.example" -EnrolmentToken "dke1_..."
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\Install-DrishtiAgent.ps1 ... -WhatIf      (dry run, changes nothing)
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\Install-DrishtiAgent.ps1 -ServerUrl "https://..." -EnrolmentTokenFile .\token.txt
      (the token from a file: keeps it out of the PowerShell history and the process-creation audit; it works once and for 7 days at most;
       the installer deletes the file once the PC is enrolled, re-review N-5; after a failed run the file stays for the next try: delete it
       yourself when you give up)
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File "C:\Program Files\Drishti\Agent\Uninstall-DrishtiAgent.ps1"
```

The installer needs an elevated administrator (a dry run with `-WhatIf` works without), refuses to run twice (or after a partial
install), refuses any agent folder that already exists and is not safe (fix round 1, I-2: a standard user may create folders in
`C:\ProgramData`), creates each folder without `-Force`, locks it and checks it AGAIN before anything is written into it (W-1, re-review
N-1: a junction or folder that appears in between stops the installation; the ACL is never set through a reparse point), creates and locks `C:\ProgramData\Drishti`, `C:\Program Files\Drishti` and both agent folders before writing into them, enrols once, saves the credential and registers the scheduled task `\Drishti\DrishtiAgent`: run as
SYSTEM (S-1-5-18, highest privileges) at start-up and every 5 minutes if not running (`MultipleInstances IgnoreNew`, no time limit,
restart on failure every minute up to 999 times), started at once. **Why a task and not the service host** of
`deploy/windows/service-host`: that host is compiled with `csc.exe` on each PC at install time (an unsigned program built on every office
PC, which endpoint antivirus flags), while the Task Scheduler is built in, runs as SYSTEM at boot without a password, restarts the agent,
and is removed with one command. The uninstaller stops and removes the task and deletes both folders with everything in them (credential
file included); revoke the PC on the Endpoints page as well, so a copy of its credential is refused.

### Signing (production)

Process-scoped `RemoteSigned` runs these local, unsigned files (never a policy that switches script checks off). For production, sign the
four scripts with the organisation's Authenticode code-signing certificate (`Set-AuthenticodeSignature -TimestampServer ...`), distribute
the signed files, and change the task's argument to `-ExecutionPolicy AllSigned`. Group Policy can then require signed scripts machine-wide.


### 3.x F-1: fleet changes (agent 0.4.0)

Agent 0.4.0 adds `Drishti.Agent.Fleet.ps1` and declares `X-Drishti-Features: branding,fleet`. The enrolment answer now carries the signer's
public keys (`signing_keys`), which the installer stores in `C:\ProgramData\Drishti\Agent\fleet\keys.json` (SYSTEM and Administrators
only); later keys arrive only as signed rotation messages. The check-in body carries a `fleet` part (keys held, unacknowledged reports) and
the answer carries signed `commands` and a `fleet` part (acknowledgements, withdrawn commands, read-only requests, key messages). New
folders under `fleet\` (`staging`, `journal`, `work`) are SYSTEM and Administrators only and are checked at every start like the others. An
older server that refuses the `fleet` part gets the check-in once more without it. Everything about fleet changes:
`docs/drishti/fleet-changes.md`. UNVERIFIED on a real PC.

## 4. Who may do what

| Operation | Needs | Enforced |
|---|---|---|
| See endpoints, their telemetry and check-ins (`/admin/endpoints`, `/admin/endpoints/[id]`, menu "Endpoints" under Device Monitoring) | `it.inventory.view` or `it.monitoring.view`, scope-checked as the person through the database | row-level security on `endpoints`, `endpoint_checkins`, `endpoint_telemetry` (`it_view_asset_ids()`); camera-only people see nothing; tokens and credentials are not readable by any signed-in person |
| Make or revoke an enrolment token, revoke an endpoint, rotate its credential | administrative role AND `admin.inventory` for the whole organisation, fresh sign-in | `requireFreshAdministration` in `lib/actions/admin/endpoints.ts` (guard test) and `inventory_check_admin` in each database function, audited |
| Enrol, authenticate, check in, rotate (the device); W-1: its desired branding state, its own images, its own results | the token / the device credential | the agent functions, role `agent_service` only |

## 5. Screens

`/admin/endpoints`: counts (Online, Not checked in lately, Never checked in, Revoked; "online" = last check-in within two intervals plus two
minutes), the list (computer, location, status, last check-in, agent version, Windows), and for administrators: "Enrol a computer"
(location, validity, note; the token and the exact install command shown once), the tokens of the last 30 days with Revoke, and per
computer "Rotate credential" and "Revoke" (with a reason). `/admin/endpoints/[id]`: identity and state, the latest telemetry per section
(Computer, Windows, Hardware, Network, Software, Services, Security, Updates, Performance; every unavailable or unreported value shows its
reason from the collector, else a plain sentence; never shown as healthy), and the recent check-ins. Enrolled PCs are not listed on the
Device Dashboard (they report by check-in, not by ping).

## 6. Verified locally vs UNVERIFIED

| Claim | Status | Evidence |
|---|---|---|
| Migration, role, grants, privilege checks, rollback dry run | verified locally | `tests/integration/agent-enrolment-db.test.ts`, `service-roles-round1.test.ts`, `access-model.test.ts`; rollback dry run (`-v drishti_dry_run=1`) clean |
| Enrolment happy path and every refusal; credential auth; rotation and grace; revocation; replay, idempotency, crash replay, offline ordering; schema refusal; RLS and negative permissions; no secret in logs | verified locally (simulator against the real route code and the local database) | `tests/integration/agent-enrolment-db.test.ts` |
| Route rules: uniform errors, 256 KB, auth before body, the four limits, fail closed, rotation shown once, empty commands | verified locally | `tests/unit/agent-service.test.ts`, `tests/unit/agent-routes.test.ts` |
| zod mirror equals the JSON schema | verified locally | `tests/unit/agent-telemetry-schema.test.ts` |
| PowerShell rules (no Bypass, no dynamic code, no password, no AV change, one network call, DPAPI and SID ACL code present, -WhatIf, admin check), parser, pure functions (address policy, back-off, interval, outbox bound, SHA-256 equal to the server's) | verified locally (static and pure only) | `tests/unit/agent-ps.test.ts` |
| Install, ACLs on real folders, DPAPI round trip, -WhatIf dry runs | UNVERIFIED (opt-in lab test written, not run) | `tests/windows-lab/agent.lab.test.ts` (`DRISHTI_WINDOWS_LAB=1 npm run test:windows-lab`) |
| The agent loop as SYSTEM, the scheduled task (boot start, repetition trigger without an end on Windows 10/11, restart on failure), real HTTPS with a real certificate, the collector in-process as SYSTEM, uninstall | UNVERIFIED | Lab validation below |
| Domain-joined PCs, Windows 10, proxies between PC and server | UNVERIFIED | Lab validation below |

### Lab validation (manual, on lab PCs, before any rollout)

1. On a lab Windows 10 and a Windows 11 PC (one domain-joined), run `DRISHTI_WINDOWS_LAB=1 npm run test:windows-lab` from a clone.
2. Make a token on a development or staging server with a real HTTPS certificate; run the install command elevated; confirm the task in
   Task Scheduler (`\Drishti\DrishtiAgent`, SYSTEM), the ACLs of both folders (`Get-Acl`), that `credential.bin` holds no clear text, and
   that the PC shows "Online" with an inventory within a few minutes.
3. Restart the PC (the agent comes back), kill the PowerShell process (the task starts it again within 5 minutes), unplug the network for
   an hour (the outbox fills, then drains in order on return; nothing is shown twice).
4. Rotate the credential and revoke it on the Endpoints page; check the log lines and the 401 after revocation.
5. Uninstall; confirm the task and both folders are gone.
Record the results here and update the tracker rows EA-1 and EA-3.
