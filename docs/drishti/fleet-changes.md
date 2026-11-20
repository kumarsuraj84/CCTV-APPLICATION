# Controlled fleet changes on Windows PCs (package F-1)

**Status.** Server side, database, signer, worker driver, agent protocol, screens and the simulated computers are built and verified on
the local stack (tests below). The Windows executor (`agent/windows/agent/Drishti.Agent.Fleet.ps1`) is checked by static rules, the
PowerShell parser and its pure functions run in PowerShell 5.1 (signature verification with Windows CNG included); **nothing of it has run
as SYSTEM on a real PC: every Windows runtime behaviour is UNVERIFIED** until the opt-in lab suite (`tests/windows-lab/fleet.lab.test.ts`)
and the manual lab steps below have run on a lab PC. Nothing here is "production ready".

## 1. What it does

IT runs **approved, versioned actions** on enrolled Windows PCs: install / remove software (`.msi`, `.exe`), approved scripts (`.ps1`,
`.cmd`), configuration deployment, read-only diagnostics, a **controlled restart** and **Windows Updates**. Each change is:

1. taken from the **approved library** (immutable versions, SHA-256, author, a reviewer other than the author, declared parameters, run /
   uninstall / detection definition);
2. planned as a **rollout** (exact parameters checked against the schema, target computers with exclusions, maintenance window, canary,
   batches, stop rules), whose immutable plan is hashed (`payload_hash`) and whose targets, exclusions, impact and risk form the
   **approval subject**;
3. **approved by people other than its authors** against that subject (every change one approver; high risk two, in sessions confirmed
   with the authenticator app), each approval written to an append-only ledger **as the person** by the database;
4. **signed per computer by a separate authority** (the signer service, ECDSA P-256) after the database re-checked it;
5. delivered through the check-in, **verified by the agent before anything runs**, executed once under a journal, **verified by a
   detection rule** (never by an exit code alone), reported, and **reconciled** from the journal after a crash or a lost answer.

A device credential can never create, approve or sign anything: the agent's database role (`agent_service`) has exactly two fleet
functions, both about its own jobs (tests: `tests/integration/fleet-e2e.test.ts` "who may do what").

## 2. Parts

| Part | Where | Role (database identity) |
|---|---|---|
| Durable job store | `lib/fleet/pg-store.ts` over migration `20261021000058_f1_fleet_changes.sql` | web app (`app_web`), worker (`monitor_worker`, fenced) |
| Engine (unchanged, the single source of behaviour) | `lib/jobs/engine.ts`, configured in `lib/fleet/engine.ts` | — |
| Library, rollouts, approvals (screens + actions) | `/admin/fleet`, `lib/fleet/admin.ts`, `lib/actions/admin/fleet.ts` | the person (`authenticated`) for every decision; `app_web` for the store |
| Rollout driver | `lib/fleet/worker.ts`, `lib/fleet/loop.ts`, wired in `services/worker/index.ts` | `monitor_worker`, worker lease `fleet` |
| Signer | `services/signer/index.ts`, `lib/fleet/signer-core.ts`, `lib/fleet/signer-http.ts`, `lib/fleet/signer-key.ts` | `fleet_signer` (its own role) |
| Agent protocol | `lib/agent/service.ts` (check-in `fleet` part, `/api/agent/artifact`), `lib/fleet/agent-protocol.ts` | `agent_service` |
| Windows executor | `agent/windows/agent/Drishti.Agent.Fleet.ps1` (+ wiring in `Drishti-Agent.ps1`, `Install-DrishtiAgent.ps1`) | the device credential |
| Simulator | `lib/fleet/agent-sim.ts` (with `lib/agent/simulator.ts`) | — |
| LAPS read path (interface + fake) | `lib/fleet/laps.ts` | — |

## 3. Durable engine (brief decision 1)

`PgJobStore` implements the engine's `JobStore` contract on new tables: `fleet_store_ns` (one engine namespace per organisation,
`org:<id>`, with its event and rollout sequences), `fleet_rollouts` and `fleet_jobs` (the engine records as jsonb with their version),
`fleet_slots` (counter slots), `fleet_engine_leases` (fencing leases), `fleet_events` (append-only; a trigger refuses updates; gapless
sequence per namespace). `fleet_store_apply` is the atomic commit: it locks the namespace row (commits of one engine are serialised), checks
the fence (lease token), the guards (versions read by the caller) and the record versions (compare-and-set), and only then writes records
at version + 1, bumps slots and appends events — all in one transaction; any refusal writes nothing. On top of the engine's own rules the
database enforces:

- a **partial unique index**: never two active jobs (offered, acked, running, verifying, unknown, reconciling) for one computer;
- a started rollout's **plan never changes**, a finished rollout **stays finished** (trigger `fleet_rollout_guard`);
- every author of every version goes into **`fleet_rollout_authors`**, which only grows.

**Contract tests.** `tests/integration/fleet-store-contract.test.ts` runs the engine's own suites (store, lifecycle, protocol, scenarios,
review probes, and the property test with 6 random worlds) against the database store; the same files run against the in-memory store in
the unit suite (`lib/jobs/testing.ts` `useStoreFactory`). Result: 154/154.

**Driver: a worker tick, not the check-in** (decision recorded). The check-in runs as the agent's role, which must have no path to the
store (it could otherwise write any record); the worker already holds a fenced lease, and deadlines (offer and run leases, reconcile
backoff, verification deadline, approval window) must advance whether or not a computer checks in. The worker runs the fleet loop under its
**own worker lease `fleet`** (separate from `monitor`); every fleet write of the worker carries that lease's fencing token
(`fleet_worker_*` call `worker_fence`), and offers additionally carry the engine's own offering lease. One cycle (every 10 s): the agents'
reports → engine; tick (only when the signer answers its health check) → sign each new offer; open read-only requests (reconcile for due
unknown jobs, verify for jobs in verification, stop for a cancelled restart).

Leases sized for agents that check in every 5 minutes (every 60 s while they have fleet work): offer 30 min, run 3 h (longest package
timeout 2 h), reconcile 30 min with backoff 10 min doubling to 6 h, 6 automatic tries, verification deadline 2 h.

**Lease sizes from the real sequence (fix round 1, review I-4).** The agent journals the intent and then sends a check-in **at once**
carrying the acknowledgement and "started" (the engine moves the job to running with the 3 h run lease) **before** it starts the action, and
keeps checking in every 60 s while the action runs. So: the offer lease (30 min) covers only "signed → delivered → acknowledged" (at most a
few check-ins); the run lease (3 h) covers the longest run (package timeout at most 2 h; Windows Updates bounded by the same 2 h deadline in
a background job) plus the result's check-in. A long run no longer goes unknown because its acknowledgement waited for the run's end.

**Fencing tests (fix round 1, review I-6).** The engine's two-writers race ("two engines writing at once with the same fence ...") and
the event-order probe now take their store from the factory, so the contract file runs them against the database too; a new e2e makes
worker A lose its worker lease to B between its read and its writes and shows every fenced write (commit, report, request, offer lease, a
whole cycle) refused with `WL001` and no row changed.

## 4. Permissions and approvals (brief decision 7)

| Action | Capability at every target computer's scope |
|---|---|
| Install / remove software | `it.software.manage` |
| Approved script | `it.script.run` |
| Controlled restart | `it.script.run` (no restart capability exists for computers; a restart is an approved operational action like a script; `wifi.device.reboot_upgrade` is Wi-Fi only) |
| Configuration | `it.config.deploy` |
| Windows Updates | `it.patch.manage` |
| Diagnostics | `it.diagnostics` |

`it.os.deploy` is not used. Camera rights give nothing here.

- **Creating** a rollout: administrative role + the capability (Server Action guard `requireFreshFleet`, fresh sign-in); the computers are
  decided **as the person** by `fleet_target_preview` (their grants at each computer's scope, MFA counted as the session has it); every
  other computer is listed as excluded with the reason.
- **Approving**: `fleet_approval_record` runs as the person (`auth.uid()`): administrative role, the capability on **every** target
  computer, signed in within the last hour (the action's guard enforces the configured fresh window first), a session confirmed with the
  authenticator app for **high** risk, never an author of any version (ledger), never twice, only the **current** subject. Rules: every
  fleet change needs one such approver; high risk needs two. The engine then records the approval and checks the same four-eyes rules on its
  record; once enough approvals count, the rollout is scheduled.
- **Requester's confirmation (fix round 1, review I-2)**: after submitting, the requester confirms the **current version** as the
  signed-in person (`fleet_rollout_claim`, `auth.uid()`: they must be the plan's requester and in its author record and hold the capability
  on every target). Their id joins the author ledger. `fleet_approval_record` refuses an approval and `fleet_signer_prepare` refuses to sign
  (`authorship_unclaimed`) until that confirmation exists for the current subject. Fix round 2 (re-review N-3): the creation is audited
  before the confirmation; if the confirmation fails (a transient error, a right lost in between), the wizard says so and links the
  rollout, whose page shows "the requester has not confirmed this version yet" to everyone and a **Confirm this version as mine** button to
  the requester (audited `fleet_rollout_confirmed`). Any administrator who may operate it (`fleet_may_operate`) can also cancel it from its page while it waits for approval, confirmed or not (audited `fleet_rollout_cancelled`; re-review 2 P-2).
- **Library**: an administrator holding the action's capability for the whole organisation adds a version; **another** such administrator
  reviews it (as the person, fresh sign-in; a **high-risk** version only in a session confirmed with the authenticator app, review M-2)
  before it can be used. Fix round 1 (review I-2): the uploader first asks for an **upload ticket as the signed-in person**
  (`fleet_upload_ticket`: their role, their organisation-wide capability counted with their session's MFA, fresh sign-in; bound to the
  package's SHA-256 and action, 15 minutes, used once); the web app's upload consumes it, so `created_by` is the person, never a value the web
  app passes.
- **Operating** (pause, resume, cancel, settle a job by hand): `fleet_may_operate` as the person.
- **Audit** (`admin_audit_log`): library created / approved / rejected / archived; rollout created / approved / rejected / paused / resumed
  / cancelled; job settled by hand; every **signature** (`fleet_command_signed`, with envelope hash, counter, key, approvers) and every
  **refusal to sign** (`fleet_sign_refused`); every **execution result** a computer reported (`fleet_job_executed`); the requester's
  confirmation (`fleet_rollout_confirmed`); signing keys confirmed / rejected by an administrator and restored by the database owner.

**Trust boundary (stated honestly; corrected in fix round 2, re-review N-4).** The web app's role writes the engine store after the person
checks, as every other action of the web app does. Two cases differ:

- **A leaked web app database key** (`SUPABASE_APP_WEB_KEY`, without any person's session): it can forge engine records, but **cannot
  forge approvals** (written only by a person's own session), **cannot sign** (the signer counts approvals from the ledger, never from the
  record: test "approvals forged into the engine record ... are refused") and, since fix round 1, **cannot move authorship** (a rollout
  naming someone else cannot be approved or signed until that person confirms it as themselves, and a library upload is recorded under
  the person who took the ticket: test "authorship comes from the signed-in person ..."). It cannot confirm signing keys either.
- **A compromised running web process** sees the cookies and tokens of everyone signed in through it, and can call the person functions
  (`fleet_rollout_claim`, `fleet_upload_ticket`, `fleet_approval_record`, `fleet_key_decide`) **as those people** while their sessions
  last. The database still limits it to what each of them may do: a sign-in within the hour for approvals, reviews, uploads and key
  decisions, and an authenticator-app (aal2) session for high-risk approvals, high-risk reviews and every key decision. Separation of duties
  then holds only as far as two such sessions are not both in the attacker's hands.

What remains in every case: two people acting together (a requester who confirms and an approver) can still ship a change — that is the
four-eyes rule itself. Archiving a library version is still on the web app's word (it only takes a version out of use).

## 5. Library (brief decision 4)

`fleet_artifacts` (+ `fleet_artifact_blobs`, at most 10 MB, read only by the database and the service key). A version is immutable but for
its review / archive marks (trigger); a change is a new version. Definition (`lib/fleet/library.ts`, validated before it reaches the
database and again by the signer and the agent):

- `params_schema`: declared parameters only (string with length / enum / anchored pattern, integer with range, boolean). **No free-form
  command line from a screen.** Every string value: letters, digits, space and `. _ : / \ @ = , + { } # -` only (no quote, no shell or
  cmd.exe metacharacter), and never starting with `-` or `/` (a value never becomes a switch).
- `run`: argument templates with `{param}` placeholders (same safe characters), timeout (30 s – 2 h), success and restart-pending exit codes.
  Fix round 1 (review I-5): an **msi** takes only `PROPERTY=value` arguments (never `REBOOT` / `REBOOTPROMPT`, never a switch): the agent
  itself runs it `/qn /norestart`; an **exe** must declare its reviewed silent switches (`silent_args`, placed first) and its restart
  behaviour (`restart`: none or may_request); a restart switch (`/forcerestart`, `/promptrestart`, `/restart`, `/reboot` ...) is refused
  everywhere. A restart is only ever a controlled restart rollout. Uninstall and diagnostics items need a package (review M-8: the agent has
  no built-in for them). A parameter pattern is at most 100 characters without nested repetition, back-references or lookarounds (M-12).
- `detection`: `msi_product` (product code, present, minimum version), `file_sha256`, `file_version`, `file_absent`, `registry_value`
  (HKLM only), `service_state`, `boot_after_command` (restart), `no_missing_updates` (patching), or — for read-only diagnostics only —
  `none` (the job then ends "accepted but not verified": never "verified" by an exit code).
- the **rollback** item: another library family (an uninstall or restore) that is run as **its own approved rollout** (the rollout page
  links a recovery rollout preset with the failed computers).
- `risk` never below the action's minimum (scripts are high; diagnostics low; the rest medium).

Upload discipline as for wallpapers: the declared size is checked before the file is read (10 MB; the page's body limit is 11 MB), the bytes
must be what the name says (`.msi` OLE header, `.exe` MZ, scripts plain text), scripts with `Invoke-Expression`, encoded commands or
`-ExecutionPolicy Bypass` are refused (a speed bump only, review M-7: a script can still build code at run time; the **review** of the
version by another administrator is the real control), the database re-checks the SHA-256, fresh sign-in. Built-in actions (restart, Windows Updates) have no
package; their SHA-256 is the definition's. **Deviation**: packages are capped at 10 MB because they are stored in the database like the
wallpapers; larger installers need an object store with the same hash and approval rules (not built).

## 6. Signing authority (brief decision 2, D-9)

The **signer** is its own Node process (`npm run signer`), with its own database role `fleet_signer` (EXECUTE on the five
`fleet_signer_*` functions only, no table) and the **private key**, which never enters the web app, the worker, the agent's role, the
database or the repository. It offers **one operation** to the worker on `127.0.0.1` behind the client token `SIGNER_SECRET`
(constant-time compare, strict 4 KB body): sign the offer of job J with lease token T.

For each request the database re-checks in `fleet_signer_prepare`: the job is **offered with this lease**, the rollout is running, **not
before its start, not expired, not superseded** by a started newer rollout of the same key, the payload and per-target effective hash are
consistent, the computer is enrolled, active and fleet-ready, the artifact version is **approved** (not archived) and is exactly the plan's
(id, version, SHA-256, action), there is no rejection, and **enough approvals of the current subject exist in the ledger by people who
never authored the rollout** (one, two at high risk — the higher of the rollout's and the artifact's risk). Then the signer re-computes in
code the plan's payload hash, the approval subject, the definition hash, checks the parameters against the schema and that the maintenance
window is open, builds the envelope **from the database's facts** and signs it; `fleet_signer_store` re-checks that the job is still offered
with that lease and that the envelope names this job, computer, counter, key and payload, and stores it. Refusals are audited; a final
refusal fails the job (nothing was delivered), a transient one leaves the offer to run out (unknown → reconcile, never a blind re-send).

Keys: per organisation, `fleet_signing_keys` (active / retiring until a bound end / revoked), each with a **generation** (1 for the first
key, +1 per rotation; fix round 1, review I-1). The first key of an organisation is published bare (the signer publishes to every
organisation without a key at start and every 5 minutes); agents receive it in the **enrolment answer** (or their first fleet check-in) over
the authenticated TLS channel (trust on first use: see the signer runbook). A new key is accepted by agents **only through a rotation
message signed by the ACTIVE key of the newest generation**, introducing exactly the next generation and bounding the old key's acceptance
(at most 30 days) — or, in a **compromise rotation** (`--compromise`), revoking the old key in the same message. A **retiring** key may
neither rotate nor revoke, and a key may revoke **only an older generation**: a stolen old key can no longer revoke the new key or rotate
in a key of the thief's choosing (agent, simulator and database apply the same rules; tests in `fleet-core`, `fleet-ps` and `fleet-e2e`).
Residual: a thief who holds the active key **before** the operator rotates can rotate first; only an offline root key or an
installer-pinned key would close that (not built).

**Who decides which key is trusted (fix round 2, re-review N-1).** The signer only **proposes** a key (status `pending`): a first key or a
rotation. A proposal signs nothing (`fleet_signer_store` needs the active key), is never handed to a computer (bootstrap lists and
rotation messages carry confirmed keys only) and leaves the active key as it is. An administrator holding `it.script.run` for the whole
organisation confirms it **as the person** on Fleet changes > Signing keys (`fleet_key_decide`: a session confirmed with the
authenticator app, signed in within the hour; recorded on the key and audited). The web app offers "confirm" only when the rotation's
ECDSA signature verifies with the active key and the end for the old key the proposal gave the database equals the signed one, to the second (re-review 2 P-4; the database cannot verify ECDSA; the database re-checks that the proposal rotates from the
active key to the next generation). The signer's database identity can no longer revoke or replace the active key: it may revoke only an
older **retiring** key. Recovery: reject forged proposals; if a wrong key was ever confirmed, the database owner's
`fleet_key_owner_restore` (no API role may call it) makes the right key active again and withdraws every later one (signer runbook).
**Catch-up (re-review N-2):** a computer that missed rotations receives every confirmed rotation message after the newest key it holds,
revoked intermediates included, oldest generation first (at most 50), and the revocations of keys in that chain; it still verifies each
link with the key before it. Production key store: see `signer-runbook.md` (the Windows CNG store is the design; it is **not built**: production
refuses a file key unless `DRISHTI_SIGNER_ALLOW_FILE_KEY=1` records the accepted risk).

## 7. Command envelope (brief decision 3)

Canonical JSON (`lib/jobs/canonical.ts`), signed as `"drishti.command.v1\n" + text` with ECDSA P-256 / SHA-256, IEEE P1363 signature,
base64url. Transmitted **as that exact text**: the agent verifies the signature over the bytes it received and only then parses them (no
canonicalisation in PowerShell). Fields: `command_id`, `org_id`, `device_id`, `job_id`, `rollout_id`, `idempotency_key` (job id + payload
hash), `attempt`, `action`, `artifact` {id, family, immutable version, SHA-256, size, package type, file name}, the library `definition`
and its hash, the exact `params`, `policy_version`, `payload_hash`, `effective_hash`, `approval` {subject, approver ids, approval ids},
`not_before` / `not_after` (the action's own validity, the plan's end and the end of the open maintenance window — UTC instants, so the
agent needs no time-zone rules), `issued_at`, `nonce`, per-device `counter`, `key_id`.

The agent refuses (and reports the reason): unknown, revoked or retired key; bad signature; malformed; **wrong device**; not yet;
**expired**; **replayed** (a seen command id; a re-delivery of a command it already handled is answered from the journal, never run
twice); a counter at or below its **replay floor** (seen ids are forgotten after expiry, raising the floor, so an old command can never come
back); an artifact hash not in the library's form; parameters that do not satisfy the declared schema; and, after the download, an
**artifact whose SHA-256 differs** (`artifact_hash_mismatch`).

## 8. Agent executor (brief decision 5)

Agent 0.4.0 declares `X-Drishti-Features: branding,fleet`. The check-in body carries `fleet` = {has_keys, key_ids, up to 50 unacknowledged
reports}; the answer carries `commands` (signed envelopes of jobs still offered, not past their end) and `fleet` = {acked, withdrawn,
requests, keys (bootstrap only), key_messages}. Like the W-1 report, `fleet` is checked entry by entry and never fails a check-in; an older
server that refuses the field is retried once without it (the reports stay on the PC until acknowledged). While a computer has fleet work
it checks in every 60 s.

Per command (Drishti.Agent.Fleet.ps1): verify (above) → queue (state.json) → before running, re-check its end and the server's
**withdrawn** list (cancelled / superseded / expired) and stop requests → stage: download through `/api/agent/artifact` (only the package of
one of the computer's own live commands; 404 otherwise), check SHA-256, keep it as `<sha256>.<type>` in `C:\ProgramData\Drishti\Agent\fleet\staging`
(SYSTEM and Administrators only; never a user-writable path) → decide the process plan (a refused argument runs nothing) → **journal the
intent** (with the envelope and attempt) **before acting** → acknowledge and "started" **in a check-in sent at once** → mark the intent
"launched" → execute with a timeout, **checking in every 60 s while it runs**, output to files in the private work folder of which only the
tail (16 KB) is read back, 4 KB sent, scrubbed; a program writing more than 64 MB of output is ended → journal the outcome → **verify with
the detection rule** → report (`report_id` per report; the server stores each once per computer).

- msi `msiexec.exe /i|/x <staged> /qn /norestart PROPERTY="value"...` (always silent, never restarting by itself; 3010 / 1641 are reported
  as success with a **pending restart**, which only a controlled restart rollout acts on); exe `<staged> <silent switches> <args>`; ps1
  `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File <staged> <args>`; cmd `cmd.exe /d /c <staged> <args>`.
  Never `Invoke-Expression`, never an encoded command, never `-ExecutionPolicy Bypass`. A package past its timeout is ended with its children
  (`taskkill /T /F`) and reported **unknown** (verified later, never assumed).
- **Controlled restart**: `shutdown.exe /r /t <delay> /c "<message>"` with a delay of at least 5 minutes (or the library's / the parameter's
  larger warning), which must end before the signed end; signed-in users see Windows' own warning; the administrator's cancel sends a stop
  request and the agent runs `shutdown.exe /a`. Never an immediate restart. Verified after boot (`boot_after_command`).
- **Windows Updates** through the Windows Update Agent API (`Microsoft.Update.Session`: search, download, install the chosen classes) in a
  **background PowerShell job with a deadline** (fix round 1, review I-4): the agent keeps checking in while it runs; past the deadline the
  job is stopped and the outcome is **unknown** (some updates may have installed; the detection rule decides). Updates that need a licence
  acceptance are left out with a reason; the result code and **pending restart** are reported; this action never restarts (a restart is
  its own approved rollout).
- **Reconciliation** (fix round 1, review I-3): on the server's reconcile request the journal answers — a recorded **applied** as applied;
  any other recorded outcome (timed out, failed, partial) **by the detection rule** (match: applied; a recorded partial stays partial;
  otherwise **unknown**, so a person decides — never "not applied" for a run that started); an **intent** by the detection rule (match:
  applied; mismatch: **not applied only when the action was never launched**, and the entry is marked so that only a LATER attempt may run;
  otherwise unknown). A later attempt over a recorded outcome is answered from the journal **against the command now delivered** (never the
  old command id), so the engine settles the job instead of looping to "failed, attempts exhausted". Nothing is ever re-run blindly (tests:
  "a crash after the intent record ...", "a lost result after the change ran ...", "lost result after a timed-out run ...").
- No user sign-in secret is asked for or handled, and the agent itself never enables or changes a local administrator account or antivirus
  settings (static rules on the agent's own source in `tests/unit/fleet-ps.test.ts`). Review M-7: these rules check the agent, not the
  scripts it runs — an approved script could still change an account; the library review is the control for that.
- Replay floor (review M-11): the highest counter ever accepted is kept in its own file (`accepted-counter.txt`); if `state.json` is
  damaged the floor is raised to it and to the journal's highest counter.

## 9. Rollout controls (brief decision 6)

From the engine (now durable): zone-explicit maintenance windows (daily in a named IANA zone, or an absolute period), canary (first N or
per location) with soak, bounded batches with an overall and a per-location cap (counted across rollouts), "unknown blocks the location",
pause / resume / cancel (cancel writes the rollout first so no offer can land after it; waiting jobs cancelled; in-flight jobs get a stop
request), failure-stop thresholds (count, percentage, in a row, since the last human decision), post-action verification, supersession of
queued jobs by a started newer rollout of the same library item, expiry. Recovery: the rollback item as its own approved rollout.

## 10. Screens

`/admin/fleet` (menu "Fleet changes" under Device Monitoring, for holders of a fleet capability): rollouts (unfinished first) and the
library (add a version: action, package, risk, rollback item, definition JSON; archive). `/admin/fleet/artifacts/[id]`: the version, its
hashes, declared parameters, how it runs and is verified; review (approve / reject) for another administrator. `/admin/fleet/rollouts/new`:
the wizard (approved version, parameters generated from the schema, computers by location / cluster / region / single / organisation,
when and the window, canary / batches / stop rules, risk) with a **preview** of the plan as it will be approved, the included and excluded
computers with reasons and the impact; "Create and ask for approval" only after a preview. `/admin/fleet/rollouts/[id]`: counts per
state, pause reason, controls, the approval panel (subject shown; impact acknowledgement), what was approved (hashes, window, spread, the
**redacted parameter diff** against the previous rollout of the same item), the approval ledger, per-computer state and verification with
"settle by hand", exclusions, recovery link, events. Endpoint detail: "Fleet changes on this computer" and "Fleet ready". Offline notice in
the forms; the app's loading and error boundaries apply. The screens were type-checked, linted and built; their queries run as people in
the integration tests; **they were not opened in a browser** (no visual check at desktop or phone width).

## 11. LAPS (RM-13 / RM-14)

`lib/fleet/laps.ts`: the eligible-domain **read path as an adapter interface** with a fake and an honest "not configured" production
adapter. Eligibility: domain / Entra / hybrid joined, Windows build with Windows LAPS, policy seen. **Workgroup computers have no directory:
their local administrator secret needs a separate design that does not exist yet.** No real directory reader (Graph
`deviceLocalCredentials`, LDAP `msLAPS-Password` decryption), no read screen, no credentials for it are built. Drishti never generates,
rotates or stores a local administrator secret and has **no "enable local administrator" action** (the library has no such action type;
the static rules check that the agent's own code has no local-account commands — they do not stop an approved script from running one,
review M-7; the library review is the control).

## 12. Tests

- Fix round 1 adds (each fails on the code before the fix): key generations and the stolen-old-key sequences in TypeScript, PowerShell and
  the database; authorship as the person (rollout confirmation, upload tickets); a timed-out run with a lost result reconciled to unknown and
  never re-run; the heartbeat carrying ack/start; silent msi / exe plans and refused restart switches; a worker losing its lease mid-cycle;
  the old signer really refused (`key_not_active`) and its command refused by the agent (`revoked_key`); policy change refused by the
  signer; tail reads and the accepted-counter file.
- `tests/integration/fleet-e2e.test.ts` (18): the happy path (library → review → rollout → approval → canary → batches; signed, verified,
  executed once, events consistent, audit); who may do what (device and signer roles cannot create / approve / sign; people never read
  commands, bytes, requests or reports; `privilege_violations()` empty); four-eyes, camera rights, location scope, stale subject; high risk
  needs MFA; forged approvals refused by the signer; tampered / wrong device / expired / unknown key / replay / counter / foreign download;
  crash after intent and lost result (reconciled, executed once); cancel with a command waiting on the PC; offline return past the end;
  canary failure stop and partial failure with redacted output; pause / resume; supersession; two workers with fencing; key rotation and
  revocation.
- `tests/integration/fleet-store-contract.test.ts` (154): the engine suites against the database store.
- `tests/integration/fleet-perf.test.ts`: one rollout to 500 simulated computers (numbers in the F-1 report and the evidence log).
- `tests/unit/fleet-core.test.ts`, `tests/unit/fleet-ps.test.ts`: library rules, envelope and key messages, sanitiser, signer interface and
  key store, environment, LAPS; the PowerShell executor's static rules and pure functions (CNG signature verification with Node-made
  signatures, envelope checks, parameters and arguments, journal and reconcile decisions, restart plan, redaction, key messages).
- `tests/windows-lab/fleet.lab.test.ts` (opt-in, **not run**).

## 13. Lab validation (to do on a lab PC; UNVERIFIED until recorded here)

1. Install agent 0.4.0 on a lab PC (domain-joined and workgroup), confirm "Fleet ready" on its endpoint page.
2. Run `DRISHTI_WINDOWS_LAB=1 npm run test:windows-lab` (fleet folders' ACLs, a harmless signed script end to end on the PC, journal
   idempotency); with `DRISHTI_WINDOWS_LAB_RESTART=1` the restart warning and abort; with `DRISHTI_WINDOWS_LAB_WU=1` the update search.
3. A lab `.msi` rollout from a dev server with a dev signer: install, detection verified, uninstall rollback rollout.
4. Power off the PC right after "started": after boot the job is reconciled, never re-run.
5. A signed-in user sees the restart warning; cancel the rollout; the restart is aborted.
6. Windows Updates on a PC with missing updates: installed, pending restart reported, no restart.
7. Defender / AMSI: note any detection of the agent's CNG verification or the RemoteSigned script runs.

## 14. Known limits

- Packages at most 10 MB (database storage).
- One signer process; its CNG key store is not built (file key in development).
- The agent runs one command at a time; while it runs, the agent still checks in every minute (fix round 1), but new commands and requests
  wait until it ends (bounded by the 2 h timeout and the 3 h run lease). That includes an administrator's **stop request** for the running
  job itself: a hung installer or Windows Update is ended only at its deadline (re-review N-5, documented, not changed; the lab suite
  should cover it). UNVERIFIED on a real PC.
- Key trust (re-review N-1): an administrator's confirmation decides which key is trusted; a deceived administrator or a stolen MFA
  session can still confirm a wrong key (then the owner's restore and reinstalling the affected computers); no offline root key.
- Delivery tokens (the offer's lease token, the reconcile / verification tokens) are kept raw in `fleet_commands` / `fleet_requests`,
  readable only by the database, the worker's fenced functions and the service key; they never go to the device.
- A rollout targets at most 5,000 computers.
