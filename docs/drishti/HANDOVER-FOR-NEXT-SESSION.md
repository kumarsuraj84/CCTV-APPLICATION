# CityKart Drishti (CKDRISHTI): complete handover for the next Claude session

Written 2026-12-17 at the end of a long session, for another Claude login that starts from nothing. Read this file first, then the
documents it points to. It holds no password and no key; where a secret lives, it says where, never what.

Honest status words used everywhere (the owner's wording): **locally functional / supervised pilot / production ready**, and for a
requirement **Implemented and locally verified / Implemented, awaiting hardware/Windows validation / Partially implemented /
Blocked by a named external dependency / Not implemented**. Nothing here is "production ready".

---

## 1. What the product is

CityKart Drishti is CityKart's central CCTV and IT monitoring hub (the old working names were "CCTV Monitoring Tool" and "network
hub"). The owner's goals (2026-10-22, `docs/drishti/REQUIREMENTS-DIRECTIVE.md`):

1. People watch CCTV feeds according to their own access (live view, playback and export are separate rights).
2. IT sees whether every CCTV camera and NVR is up or down, near real time, per Location.
3. IT monitors desktops, servers, attendance and footfall machines (ping and other checks, CPU/RAM/disk, proactive issue detection).
4. IT manages Windows machines remotely: a small outbound endpoint agent, signed scripts, wallpaper/screensaver, fleet changes,
   remote support, Wi-Fi access-point management, and (pilot only) Windows deployment.

Environment facts (memory `network-environment`): Windows 10/11 only, mixed domain and workgroup, everything on a VPN, 1000+ systems,
no server BMC, remote control is TightVNC (a shared weak password: a known risk, never stored in the repo), every location has a
50-150 Mbps link. About 216 real Locations are imported into the LOCAL development database (organisation "citykart"; never touch
it in tests, never `db:reset`).

Words: always "Location" (never "store"); English only; keep the Drishti brand and the logo files unchanged
(`public/brand/citykart-drishti-logo.png`).

## 2. Standing rules from the owner (obey these)

- **Never push or merge to `main` without an explicit instruction.** Pushing the feature branch was asked for on 2026-12-17.
- Never print a password, key or token in chat, a command line, a log or a document. Passwords are generated into locked files or
  typed by a person. A PowerShell helper must never be called `H` (alias of `Get-History`; it once echoed an NVR password).
- Never `db:reset` the local database. Do not start the monitoring worker or probe real NVRs without the owner's go-ahead (the
  owner has allowed single live checks: HO NVR 10.0.0.254 was viewed live on 2026-12-17).
- Builders (subagents) must not leave background `tsc`/`vitest`/`next` processes (they became unkillable and blocked the PC twice).
  Do not run `npm run build` in the main tree (use `NEXT_DIST_DIR=.next/build-x`).
- **Vitest hangs on the owner's PC** (prints RUN, then nothing). The workaround used so far: a small stand-in runner with `tsx`
  (`scratchpad/rr5/vshim.ts` + `runone.ts`, not in git; it lacks `vi.fn`, `it.skipIf` and some `import.meta` use). Fix or replace it
  early: about 85 unit-test files were never run after the UI work.
- The owner's antivirus (Seqrite) quarantines throwaway scripts and executables on the dev PC: default tests must not write scripts,
  compile, or run icacls/junction/ExecutionPolicy Bypass (those live in opt-in `tests/windows-lab/`).
- On the LIVE servers: never touch another team's app, database, role or Caddy site block; every Caddy change goes through
  `D:\Citykart_Tools\caddy\reload-caddy.ps1` (`-Check` first); add a line to `D:\Citykart_Applications\PORTS.md` BEFORE using a port;
  keep Drishti files only inside `D:\Citykart_Applications\Citykart_Drishti_App` and Drishti data only in the `ckdrishti` database
  of Drishti's own PostgreSQL instance. Prove after each step that the other apps are unchanged (baseline method in section 7.8).
- Do not commit `docs/drishti/APP-OVERVIEW-FOR-AI.md`, the untracked showcase PNGs, or the untracked `.claude/` folder (earlier
  instruction; the owner's "push all things" on 2026-12-17 was read as "push the branch").
- Weekly Claude usage hold: the owner once asked to hold THIS session's work at 30% weekly usage; usage reset on 16 Dec (about 3%
  then). Not an active rule now, but ask if it comes up again.

## 3. Repository, branches, how to run it locally

- Repo: `D:\ANKUR AI PROJECTS\CCTV MONITORING TOOL`; GitHub `https://github.com/kumarsuraj84/CCTV-APPLICATION.git` (remote `origin`;
  `gh` is not installed on the PC, pull requests are opened by the owner in the browser).
- Branches: `main` (old planning docs only, `9ad34d1`); `feat/drishti-p2-access-location` (Release 1, pushed 2026-11-20);
  **`feat/drishti-release-2`** (all later work; cut from the Release 1 branch at `10cbb3b`; about 400 commits in the repo, 72 since
  `f93a4aa`). Old branches `feat/plan-1-foundation` etc. are history.
- Stack: Next.js 16 (**breaking changes: read `AGENTS.md`/`CLAUDE.md` and `node_modules/next/dist/docs/` before writing code**),
  React 19, TypeScript, Tailwind v4, local Supabase (Postgres on 55322, API 55321, container `supabase_db_cctv_hub`), vitest.
  Three Node services next to the web app: `services/worker` (monitoring), `services/gateway` (live video sockets), `services/signer`
  (separate signing authority for agent commands). go2rtc is the video server.
- Local run: `npm run dev` (port **3212**), `npm run gateway` (3412), go2rtc via `npm run stack:up` (Docker) or the demo compose
  files, `npm run worker` only with the owner's go-ahead. Env files: `npm run env:local`, `npm run secrets:gen`. Tests:
  `npm run test:unit`, `npm run test:integration`, `npm run test:windows-lab` (opt-in). `npm run typecheck`, `npm run lint`.
- 74 migrations in `supabase/migrations` (the last is `20261021000074_m1_review_fixes_5.sql`). The migration runner
  `scripts/db-migrate.mjs` applies them to a plain PostgreSQL (no Supabase CLI) and records them like the CLI does.
- Local sign-in used in tests of this session: Ankur Pahwa (Super administrator). The local DB is NOT the live DB.

## 4. Architecture in one page

Docs: `docs/drishti/ARCHITECTURE.md`, `DECISIONS.md`, `access-model.md`, `locations-model.md`, `central-monitoring.md`,
`job-engine.md`, `adr-service-roles.md`, `worker-lease.md`, `agent-*.md`, `fleet-changes.md`, `wallpaper-screensaver.md`,
`signer-runbook.md`, `deployment-citykart.md`, `winpg-proof.md`.

- **Access model:** roles, scopes and capabilities are separate; a CCTV grant never gives IT rights; effective-access preview;
  active video/remote sessions end within 60 s of a revocation; MFA; "operator" (formerly "agent") role.
- **Locations:** one Location has several NVRs; parent dependencies (SD-WAN → switch → NVR). Monitoring states are honest:
  confirmed failure / unreachable from HQ / unknown (parent down) / stale / maintenance / healthy.
- **Video:** browser → Caddy → `services/gateway` (`/g/*`, WebSocket, short tokens) → go2rtc (loopback only, API login required) →
  NVR over RTSP. RTSP Digest login must stay on the SAME TCP connection (real Hikvision NVRs tie the nonce to it; fixed in `de1c037`,
  fake NVR mode `needs-auth-same-connection`).
- **Data API:** the web app and services call a loopback API site (`127.0.0.1:3220`): `/auth/v1` → Supabase Auth ("GoTrue", Windows
  build) and `/rest/v1` → PostgREST. Neither is reachable from the network.
- **Secrets:** a database-side Vault (`vault.sql`, key file outside the data folder) holds NVR passwords; NVR passwords are never
  readable by the backup login.
- **Endpoint agent (Windows, PowerShell 5.1):** outbound only; enrolment, per-device identity, signed commands (separate signer with
  public-key verification), durable job engine, wallpaper/screensaver policy, collector. The Windows side was only proved against
  fakes, never on a real Windows lab.

## 5. The plan and what is built (package by package)

The owner's integrated brief is tracked in `docs/drishti/RELEASE-2-TRACKER.md` (requirements to evidence, section 1 = packages) and
`docs/drishti/DELIVERY-STATUS.md` (Release 1 rows and the authoritative Evidence log). Order: audit and design → permissions/locations/
revocation → shell/auth/logo → CCTV + monitoring → alerts/topology → read-only agent → controlled remote/fleet → lab deployment.

| Package | Scope | State at 2026-12-17 |
|---|---|---|
| Release 1 | CCTV: sign-in, MFA, Locations/NVRs, live view, left menu in two sections (CCTV Monitoring, Device Monitoring), Add NVR, Device Dashboard OK / NOT OK, import of 216 Locations | Built, handed over locally (`RELEASE-1-HANDOVER.md`, owner decisions D1-D11). Live video verified on a real NVR (HO, 16 tiles). Export jobs, recording health, retention = Release 1.1, not built |
| E-1 | Endpoint enrolment, identity, check-in, telemetry, screens, Windows agent + installer | Built; Windows side awaiting a Windows lab |
| W-1 | Wallpaper and screensaver (policy, assets, per-user helper, logon task, verification) | Built; awaiting review and Windows validation |
| F-1 | Signed commands, durable jobs, leases, journal, approved library, canaries | Implemented, locally verified; Windows runtime awaiting validation |
| M-1 | Central monitoring: correlation (parent/child), stale/unknown/maintenance, proactive checks, availability reports, `mon_dashboard` | Fix round 5 committed (`42feb89`..`7f11a88`, migration 0074). Independent re-review round 5 ran: **CHANGES REQUIRED**, see 6.1 |
| DW-1, DW-2 | Deployment on plain Windows PostgreSQL: DB layer, Vault, runner, Auth/PostgREST services, Caddy, backup/restore, update/rollback, install runbook | Built, reviewed in several rounds ("safe for a supervised pilot"), and now **installed live for the first time** (section 7) |
| UI-1 | CK Desk look, install-as-app (PWA) | Committed (`241886a`..`55ef096`), Blue theme only; install on a real phone untested (needs HTTPS) |
| LAN-HTTP | Temporary plain http on the office network (`DRISHTI_ALLOW_HTTP_LAN=1`, private IPv4 only) | Committed `3209170`, live on 3214 |
| C-1 | CCTV export jobs, quotas/retention, recording health/gaps, codec honesty | **Not started** |
| R-1 | Remote support (view/control separation, protocol enforcement, audit) | **Not started** |
| WF-1 | Wi-Fi (NETGEAR AP module): capability matrix, profiles, drift, rollout through the job engine; fake adapters only until hardware is authorised | **Not started** (inventory and capability research exist) |
| A-1 | Incidents, acknowledgement, escalation, maintenance suppression, reports, local notification sink | **Not started**; must not be built on `notify_seq` until R5-1/R5-2 are fixed |
| D-1 | Windows deployment catalogue, readiness, approvals; destructive execution stays disabled | **Not started** |
| Z | Integrated tests, visual review (1366x768, 1920x1080, mobile), docs, handover | **Not started** |

Ideas parked for a later plan 8 (memory `project-scope`): Wake-on-LAN relay, recurring jobs, security posture, SNMP for printers and
switches, regional outage correlation, ticket integration. Also asked: serial numbers and Windows versions, change all local admin
passwords at once, install software on all machines, queue commands for offline PCs, printer/network/mapped-drive diagnostics.

## 6. Open work in the code (priority order)

### 6.1 M-1 re-review 5 result (verdict CHANGES REQUIRED, 0 Critical, 2 Important, 4 Minor)
Report appended to `.superpowers/sdd/drishti2/m1-review.md` ("Re-review 5", git-ignored folder, may not exist on another PC).
- **R5-1 (Important):** a hard-down device can wait up to about 1,545 s with no alerting incident (the docs promise 810 s);
  `lib/central/correlate.ts` around line 695 attaches to a group that disappears before opening. Fix: attach only to a root whose
  incident is open or opening.
- **R5-2 (Important):** a new hard failure during a long lossy incident is absorbed into the router's incident (switch and 12 devices
  dying 3 h into a 6 h loss, 40 of 40 seeds); cause around `correlate.ts:587-589` and `keepAttached` `:687-688`.
- R5-3 (residual-risk text understated), R5-4 (flapping WAN 10-15 incidents in 4 h; lone flaky device up to 11 in 4 h, docs say 9),
  R5-5 (A-1 text must say what does not move `notify_seq`), R5-6 (docs overstate the 4 GB `effective_cache_size` fix; the original 3.5 s
  plan never reproduced; `winpg-proof.md:278` still says "not fixed"; the stale-statistics case is real).
- Migration 0074 itself is sound (same output as 0061 for 8 people × 8 argument sets, no leak, rollback byte-identical).

### 6.2 Other pending code and documents
1. Fix R5-1/R5-2 and the minors, then a new independent review.
2. The final whole-branch deployment review (range `f93a4aa..620bc70`, plus the live-install fixes) has never been run.
3. Update the runbooks and the example config: **go2rtc must be 1.9.12 or newer** (see 7.6), PostgreSQL client/DLL pins are for 18.6 not
   17.10 (`deploy/windows/drishti.config.citykart.example.psd1` still has the 17.10 hashes and port 5432); `update.ps1` /
   `drishti-services.ps1` default health URLs still mention 3212 (the config overrides them).
4. `deploy/windows/update.ps1` prints a "FAIL ... System.Object[]" text on a failed first release (cosmetic); a failed first release leaves
   services `start= disabled` and `app\current` in place (reset by hand, 7.7); check whether `update.ps1` should do this itself.
5. Windows PowerShell 5.1 pitfalls found on the real server (the lab ran on PowerShell 7): `$x = if (...) { @() }` gives `$null`, and `.Count`
   on it stops under strict mode (fixed in `Set-DrishtiAcl`, commit `c47d873`); look for the same pattern elsewhere in
   `deploy/windows/lib/Drishti.Common.ps1`. Never merge native stderr (`2>&1`, `*>&1`) under `$ErrorActionPreference='Stop'`
   (npm warnings become errors).
6. Run the remaining unit tests (about 85 files) after making vitest work on the PC; one test file hangs and leaves an unkillable worker.
7. Stuck `node` PIDs (19336, 28960, 7908, 9000, 56556, 56612, 60312, 57736 and older 28656) cannot be killed from a normal session: restart the PC.
8. Windows lab suite (`tests/windows-lab/`) has never been run; real ffmpeg, H.265 and WAN behaviour unvalidated; install as app on a phone untested.
9. Six-theme switcher: only Blue shipped (the five other CK Desk themes fail the readable-text minimum); the owner did not answer whether
   a switcher is wanted.
10. Unanswered owner questions: whether `ckdrishti` also exists in the SHARED 5432 instance (not touched; Drishti uses its own instance),
    the DBA role, pilot Locations/users, the NAS account for backups.
11. Packages not started: C-1, R-1, WF-1, A-1, D-1, Z (section 5).

## 7. LIVE deployment (done 2026-12-17)

The owner authorised work on the live servers and gave these constraints: app files only in
`D:\Citykart_Applications\Citykart_Drishti_App` on the app server; the app's own database `ckdrishti` on the database server; the
NAS folder `\\10.0.0.25\CKAPPLICATIONS_DATA\CKDRISHTI_DATA` for storage/backups; no effect on any other app; plain **http first**
(`http://10.0.1.98:3214`, office network only), HTTPS later, DB backup after that. Ports: main port 3214, backend ports my choice.

### 7.1 Access to the servers
From the owner's PC, key-only SSH (Windows OpenSSH, administrator): `ssh -i ~/.ssh/citykart_newservers -o BatchMode=yes Administrator@10.0.1.98`
(app server) and `Administrator@10.0.0.205` (database server). WinRM and SMB from the PC fail; the NAS answered "access denied" from
SSH sessions (no NAS credentials for a network logon), so **NAS access is not yet verified**. Gotchas: multi-line scripts piped through
stdin often return nothing, so `scp` a `.ps1` and run it with `-File` in its own ssh command (a `;` after the path breaks it); use
single quotes or escaped `\$` inside `ssh "powershell -Command \"...\""`; PowerShell on the servers is Windows PowerShell 5.1.

### 7.2 The two servers
- **App server 10.0.1.98** (CKHO-SMALLAPPS-SRV, Windows Server 2022, 10 cores, about 28 GB RAM, D: 358 GB; Defender; **Windows Firewall is OFF**
  on all profiles since 17 Oct, so bind internal services to 127.0.0.1). Other apps there: CK Desk (3210, 8443, 9999, 3001, 5000),
  Asset Management/CKAM (3211 redirect, 3212 app), SkillKart (5055-5058, shared Caddy 80/443/8081), Spinwheel (3000, 4000; 3213 retired),
  MOP Finance (8091-8093, 8501). 10.0.1.12 is a different box with unrelated apps: never touch it. Load before: CPU about 5%, 22 GB free.
- **Database server 10.0.0.205** (CKHO-DATABASE-SRV, 4 cores, 24 GB; D: 1.2 TB, E: 876 GB, F: 885 GB): one SHARED PostgreSQL 18
  (`postgresql-x64-18`, port 5432, data `D:\POSTGRESQL DB`; about 62 connections of 100) for CK Desk, CKAM, SkillKart, Spinwheel, MOP and
  others. **Do not create, alter or drop any role there** and do not touch database `ckdesk` (CK Desk asked this explicitly, because
  Drishti's bootstrap creates cluster-wide roles named `authenticator`, `anon`, `authenticated`, `service_role`, `postgres`).
  That is why Drishti has its OWN instance (owner decision "own instance").

### 7.3 Database server: Drishti's own PostgreSQL 18 instance
- Service `postgresql-drishti-18` (NetworkService, Automatic), data `D:\POSTGRESQL_DRISHTI_DB`, port **5433** on 10.0.0.205 and 127.0.0.1,
  PostgreSQL 18.6 binaries from `C:\Program Files\PostgreSQL\18\bin`. TLS on (certificate for 10.0.0.205 signed by the "CityKart Drishti
  Database CA"), `password_encryption = scram-sha-256`, `shared_buffers = 1GB`, `log_parameter_max_length = 0`, timezone Asia/Kolkata.
- `pg_hba.conf`: `hostssl ckdrishti <ckdrishti_owner,authenticator,drishti_auth,drishti_auth_migrator,ckdrishti_backup> 10.0.1.98/32 scram-sha-256`
  and `hostssl all postgres 10.0.1.98/32`; local lines for 127.0.0.1. Windows Firewall rule "Drishti PostgreSQL 5433 from the app server"
  (10.0.1.98 only).
- Secrets on the database server in `E:\DrishtiKeys` (Administrators and SYSTEM only): `drishti-pg-postgres.pwd` (superuser),
  `ckdrishti_owner.pwd`, `drishti_auth_migrator.pwd`, `ckdrishti_backup.pwd`, `vault.key` (64 hex characters; NETWORK SERVICE may read
  it), `tls\server.crt` and `tls\server.key`. **`vault.key` needs an encrypted offline copy; without it the stored NVR passwords cannot
  be restored.** The password of `authenticator` and `drishti_auth` is only in the app server's env files and was set in the database
  from them.
- The CA: `C:\Users\User2\.drishti-pki\` on the owner's PC (`drishti-ca.key` 4096-bit, `drishti-ca.crt`, server key/cert, valid to
  2028-12-16). **Move `drishti-ca.key` offline; it must never be on a server.** The public CA file is on the app server as
  `config\db-ca.crt`.
- Database layer: `bootstrap.sql` (roles, database `ckdrishti`, Vault key holder, backup reader, Auth roles), `bootstrap-owner.sql`,
  74 migrations through the runner, Supabase Auth's 75 migrations (`auth.exe migrate` as `drishti_auth_migrator`, then
  `auth-ownership.sql`), `backup-login.sql`, then `check.sql`: **"every check passed"** (one expected warning about
  `log_min_error_statement`). Roles: `ckdrishti_owner` (owner, not superuser), `drishti_auth`, `drishti_auth_owner`,
  `drishti_auth_migrator` (NOLOGIN except during an Auth migrate), `authenticator`, `anon`, `authenticated`, `service_role` and the service
  roles, `ckdrishti_backup` (reads through `drishti_backup_reader`), `drishti_vault_keyholder`, `postgres` (the superuser of this instance).

### 7.4 App server: folder layout (`D:\Citykart_Applications\Citykart_Drishti_App`)
`app\releases\<build id>` (built release; `app\current` is a junction to the live one; newest 3 kept), `bin` (service host
`DrishtiServiceHost.exe`), `services` (service conf files), `scripts` (admin-only copy of `deploy/windows`), `config` (env files and
`drishti.config.psd1`, locked), `data`, `logs\<Service>`, `backups`, `go2rtc`, `postgrest`, `auth`, `approved` (pinned program files), `pgbin`
(PostgreSQL 18.6 client set copied from the database server, with SHA-256 checked; `db-ca.crt` was moved to `config`), `caddy`
(`drishti.caddy` and `logs\`), `incoming\3209170` (the source copy used for the first install), `program-backup`, `backups`.
Locked to SYSTEM and Administrators except the service folders each service account may read. `update-last.log` is the log of the last
update. The temporary folder `config\relay` is removed after each use.

### 7.5 Services (all under their own virtual accounts `NT SERVICE\<name>`, start type delayed-auto)
| Service | What | Listens |
|---|---|---|
| DrishtiPostgrest | data API (PostgREST 16.4, pinned) | 127.0.0.1:3221 |
| DrishtiAuth | sign-in service (Supabase Auth v2.197.0, a proof build made on this project; pinned hash) | 127.0.0.1:3222 |
| DrishtiGo2rtc | video server, **v1.9.15**, API login enforced | 127.0.0.1:1984 only (no RTSP, WebRTC, SRTP, RTMP) |
| DrishtiGateway | video gateway | 127.0.0.1:3412 |
| DrishtiWeb | Next.js app | 127.0.0.1:3230 |
| DrishtiWorker | monitoring worker | **stopped on purpose** (pilot without monitoring: `WorkerExpected = $false` in the config and `DRISHTI_WORKER_EXPECTED=false` in `web.env`; no NVR is contacted) |

Shared Caddy (SkillKart's, task `CitykartSkillKart-Caddy`, admin 127.0.0.1:2021): Drishti's file is
`D:\Citykart_Applications\Citykart_Drishti_App\caddy\drishti.caddy` (= `deploy/windows/caddy/drishti-lan-http.caddy`), imported by ONE line
at the end of `D:\Citykart_Tools\caddy\Caddyfile.skillkart` (backup `Caddyfile.skillkart.bak_before_drishti_20261217`). It serves
`http://10.0.1.98:3214` (web, `/g/*` to the gateway, `/auth/v1/*` and `/rest/v1/*` answer 404) and the loopback API site
`http://127.0.0.1:3220` (auth → 3222, rest → 3221). Ports are registered in `D:\Citykart_Applications\PORTS.md` (backup
`PORTS.md.bak_before_drishti_20261217`). Undo = rename `drishti.caddy` to `drishti.caddy.off` and run `reload-caddy.ps1`.

Web app environment (`config\web.env`, generated by `scripts/gen-secrets.mjs --production --data-services --out-dir ... --db-host 10.0.0.205
--db-port 5433 --db-name ckdrishti --db-ca-file ...\db-ca.crt --public-url http://10.0.1.98:3214 --allow-http-lan --web-port 3230`): production mode with
`DRISHTI_ALLOW_HTTP_LAN=1`. The app logs a warning that plain http is unencrypted. Plain http is accepted ONLY for a private IPv4 address;
a name or public address is refused even with the switch (`lib/security/production-checks.ts`, `scripts/lib/http-lan.mjs`).

### 7.6 The go2rtc finding (important)
go2rtc 1.9.9 (the pinned version in the older docs) does NOT ask for its API login when the request comes from the same computer; the web
app's start-up probe (`lib/streams/go2rtc-auth.ts`, `GET /api/streams` must answer 401) therefore refused to start. The option
`local_auth: true` exists from **1.9.12**. Tested: 1.9.15 answers 401 without and 200 with the login. Installed:
`go2rtc_win64.zip` v1.9.15 (8,123,970 bytes), `go2rtc.exe` SHA-256 `994aa42768d2d6e1bbcf561c85bf9c46cafa705a90a13537cd38be2faee287de`
(no published checksum exists on the release page to compare; the size matches the API). The owner approved the download and left the version
to me. The version is not pinned in the config (only PostgREST, its DLLs and `auth.exe` are). **TODO:** pin it and update the docs.

### 7.7 What happened, in order (so you can repeat or repair it)
1. Read-only inventory and health sampling of both servers; baseline of listeners/services saved (`baseline-app-2026-12-17.txt`, scratchpad).
2. PostgreSQL 18.6 client files copied database server → app server (`pgbin`).
3. New PostgreSQL instance on 5433 (`live-install-2026-12-17/db-setup.ps1`; the first runs failed on file permissions for the account initdb
   runs as: fixed in the script).
4. DB layer: `db-d1.ps1` (bootstrap), `db-d2.ps1` (owner), passwords for `authenticator`/`drishti_auth` taken from the generated env files and
   set with `db-d3.ps1`, runner, `AuthMigrate`, `db-d5d6.ps1` (backup login + check; one failing check, `log_parameter_max_length`, fixed by
   `db-fix15.ps1`).
5. Source copy (`git archive` of `3209170`, 96 MB tar, SHA-256 checked), pinned PostgREST and `auth.exe` plus PG 18 DLLs into `approved`,
   `drishti.config.psd1` (`live-install-2026-12-17/drishti.config.live.psd1`: PG 18 paths, port 5433, new DLL hashes, `WorkerExpected = $false`),
   `gen-secrets`, `drishti-services.ps1 -Action Install`.
6. Caddy: ports registered, inert site file, candidate Caddyfile = live file + one import line, `reload-caddy.ps1 -Check -CaddyfileCandidate`, backup,
   replace, reload; the other apps' status codes were the same before and after.
7. First release with `update.ps1 -SourcePath incoming\3209170` run as a one-time SYSTEM scheduled task (`app-update.ps1`, `app-launch.ps1`).
   Attempt 1 failed in my own wrapper (npm warnings became errors because of `*>&1`). Attempt 2 built fine but the web app refused to start
   (go2rtc 1.9.9, 7.6); `update.ps1` rolled back and left the system stopped. Reset by hand (`app-reset.ps1`: remove the `app\current` junction,
   set the six start types back to delayed-auto, delete `update-state`). Attempt 3 with go2rtc 1.9.15 succeeded (build `20261217-1717-nogit`).
   `DrishtiAuth` had to be started by hand afterwards.
8. First super administrator: `scripts/create-first-admin.mjs` run from the release folder (`app-admin.ps1`) for Ankur Pahwa,
   **ankur.pahwa@citykartstores.com** (organisation CityKart). The one-time password is ONLY in `config\first-admin-onetime.txt` on 10.0.1.98
   (Administrators and SYSTEM). It must be handed over in person and the file deleted; at the first sign-in the person chooses their own
   password and sets the two-step code (`/mfa/enrol`).

**How secrets moved (never printed):** generated into locked files on the database server, then copied through the owner's PC with `scp` into
a temporary locked `config\relay` folder on the app server, read into environment variables inside a wrapper script, and deleted in a `finally`
block. Reuse that method; never put a password on a command line or in chat.

**Proof that other apps were not affected (section 7.8 baseline method):** after the install the only listener differences on 10.0.1.98 are the new
Drishti ports (1984, 3214, 3220, 3221, 3222, 3230, 3412); CK Desk, CKAM, Spinwheel and SkillKart answered 307/200/200/302 before and after; the
Caddy reload ran SkillKart's own checks (all OK). The shared PostgreSQL (5432) was not touched. Server load after: CPU about 10%, 20.7 GB free
(Drishti's own Node memory was not measured; PostgREST about 190 MB).

### 7.8 State at the end of this session, and how to verify it quickly
- `http://10.0.1.98:3214/login` → 200; `http://127.0.0.1:3230/api/health` on the server → `{"status":"ok"}`.
- `Get-Service Drishti*` → all Running except DrishtiWorker (Stopped on purpose).
- `drishti-services.ps1 -Action Audit` reports ONE failure: `config\backup.pgpass` is missing (stage 3).
- To compare with the baseline: list listeners with `Get-NetTCPConnection -State Listen` (ports 1024-49000) and the services; probe
  `ckdesk.citykartstores.com`, `ckam.citykartstores.com`, `spinwheel.citykartstores.com`, `gurukul.citykartqrtracking.in` with
  `curl.exe -sk --resolve host:443:127.0.0.1` (307, 200, 200, 302).

## 8. What is pending on the live system (the owner's stages)

**Stage 2: HTTPS.** Not started (the owner said "not now"). Needs: a host name and certificate decision (office DNS server 10.0.0.12 needs an A
record to 10.0.1.98; public name mapping by the router owner; the app refuses http on a public address), `deploy/windows/caddy/drishti.caddy`
instead of the http file (never both: they share the 3220 API site), `NEXT_PUBLIC_APP_URL`/`GOTRUE_SITE_URL`/`GATEWAY_ALLOWED_ORIGINS` changed and
`DRISHTI_ALLOW_HTTP_LAN` removed in the env files (regenerate with `gen-secrets` or edit and run `update.ps1`), `docs/drishti/runbook-tls.md`.
HSTS and CSP follow the URL scheme. CK Desk's HTTPS pattern: `docs/CKDESK-HTTPS-SHARED-CADDY-PROPOSAL.md` in the CK Desk repo. Install-as-app (PWA)
needs HTTPS.

**Stage 3: database backup.** Needs: `config\backup.pgpass` (libpq password file for `ckdrishti_backup`, Administrators and SYSTEM only), a nightly
scheduled task with `backup.ps1`, the encryption key `config\backup-nas.key` (`backup.ps1 -CreateEncryptionKey`, offline copy kept with the Vault key
copy, never on the NAS), and the NAS copy to `\\10.0.0.25\CKAPPLICATIONS_DATA\CKDRISHTI_DATA` through a **separate NAS user for Drishti** (CK Desk
asked not to reuse their `ckappuser`). The NAS has not been reached from the servers yet (see 7.1); the scheduled task's account must be able to write the
share. Other teams' pattern: nightly dump on the database server to a local folder with 30-day retention and a check with `pg_restore --list`
(CK Desk: `CK_Backup_CKDESK` 02:30, `E:\DB BACKUP\...`); none of them has a NAS copy yet. Restore rehearsal (`restore.ps1`) has never been run on a live DB.

**Other live items:** offline copy of `vault.key` and the CA key (7.3); pin and document go2rtc 1.9.15 (7.6); the signing authority for agent commands
(`services/signer`) is not deployed; the monitoring worker stays off until the owner asks; pilot Locations and view-only users; add Locations/NVRs by
import or by hand (the 216-Location import is local only; moving the dev DB to the server is NOT supported: fresh install + import + NVR logins);
the Windows firewall on 10.0.1.98 is off: do not forward 3214 on the router; the `auth.exe` pinned is the proof build, not independently approved;
`ffmpeg` (fast playback) is not installed on the server (`D:\Citykart_Tools\ffmpeg\ffmpeg.exe` exists and may be usable, see `docs/drishti/runbooks/ffmpeg.md`).

## 9. Other Claude sessions that know the servers (ask them, read-only questions)

- **CKDESK(DEV)** (CK Desk; layout, NSSM services, shared Caddy rules, HTTPS proposal, backup task; asked: never touch role/db on 5432).
- **CK-ASSET MANAGEMENT** (CKAM: scheduled task + launcher pattern, `ckam.caddy` template, deploy scripts under `docs/security/evidence/deploy_4a5a583/scripts/`).
- **SPINWHEEL-DEV-SRV** (Spinwheel: scheduled-task pattern, Caddy `caddy-shared`, retired port 3213, nightly DB backup, `deploy\production` docs).
They answered once on 2026-12-17; their messages are summarised in section 7. Pattern shared by all: services start at boot, restart on failure, secrets only in
locked env files on the server, one `*.caddy` import per app, `reload-caddy.ps1 -Check` before every reload, a line in `PORTS.md` before a new port,
one database + one role per app with a single `pg_hba` line for 10.0.1.98.

## 10. First actions for the next session

1. Read `AGENTS.md`, this file, `docs/drishti/DELIVERY-STATUS.md` (Evidence log), `docs/drishti/RELEASE-2-TRACKER.md`, `docs/drishti/runbooks/install-citykart.md`,
   `docs/drishti/deployment-citykart.md`.
2. Ask the owner which comes next: HTTPS (stage 2), backups (stage 3), the M-1 fixes (6.1) and final reviews, or the unbuilt packages (C-1, R-1, WF-1, A-1, D-1, Z).
3. Before any live change: re-read section 2 and 7.1; take a baseline of listeners/services on the server; after the change compare and probe the other apps.
4. Keep this file and `DELIVERY-STATUS.md` honest; add what changes. The scripts used for the live install are kept in
   `docs/drishti/live-install-2026-12-17/` (no secrets in them; they read secrets from locked files). Note they contain the exact one-off paths.

## 11. Evidence and file index

| Where | What |
|---|---|
| `docs/drishti/live-install-2026-12-17/` | the scripts and the live config used for the first live install |
| `docs/drishti/runbooks/` | install-citykart, windows-services, update-rollback, backup-restore, secret-rotation, startup-shutdown, incidents, monitoring-rollout, ffmpeg |
| `docs/drishti/runbook-tls.md` (section 9: temporary plain http) | HTTPS and the http exception |
| `docs/design/CKDESK-LOOK.md`, `drishti-tokens.md` | UI look and measured contrast |
| `docs/drishti/showcase/` | screenshots (1920, 1366, 1024, 390) with capture reports |
| `deploy/windows/` | services script, update/backup/restore, Caddy files, PostgreSQL SQL, config examples, service host |
| `.superpowers/sdd/drishti2/` (git-ignored, local PC only) | builder briefs, reports and independent reviews (M-1, F-1, DW-1, DW-2, security, UI) |
| memory folder `C:\Users\User2\.claude\projects\D--ANKUR-AI-PROJECTS-CCTV-MONITORING-TOOL\memory\` (local PC only) | the owner's facts and progress notes |
