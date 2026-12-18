# CityKart Drishti (CKDRISHTI): complete application overview

A self-contained description of the application, written so that another engineer or AI assistant can understand it, evaluate it and answer
questions about it **without access to the code**. Written 2026-11-20 from the repository (branch `feat/drishti-p2-access-location`, HEAD
at the time: `10cbb3b`). It contains no passwords, keys, real addresses or personal data. Names such as "CityKart" and the counts of
locations and cameras are the owner's business context.

---

## 1. What it is

**CityKart Drishti** ("Drishti" = sight) is one internal web application for a retail company (CityKart, India) with about **216 retail
locations plus head office and distribution centres, and about 4,600 CCTV cameras** on **Hikvision NVRs** (network video recorders). It
replaces an older FastAPI + SQL Server tool ("CCTV Hub"). Its four long-term jobs:

1. **Authorised CCTV**: live viewing, recorded playback and (later) exports, each right granted separately.
2. **Central monitoring** of cameras, NVRs, servers, attendance machines, footfall counters, Wi-Fi access points and other network assets.
3. **IT remote support and endpoint administration** (later release, read-only inventory first).
4. **Proactive detection** of operational IT problems with honest states (failed vs unreachable vs unknown vs stale).

**Release 1 (built)** = camera feeds + grouping + user rights + basic monitoring + the operations needed to run it. Later releases:
1.1 (export jobs, reports, alerts, H.265 transcode), 2 (Windows endpoint agent), 3 (fleet changes, Wi-Fi rollouts, Windows deployment).

Fixed product rules (owner decisions): English only; fixed Drishti brand; the word is **"Location"**, never "Store"; tree is
**Organization → Region → Cluster → Location → NVR → Camera** (region and cluster optional); archive, never hard-delete; export only
for IT administrators; fast playback (2x–16x) is **stream only**, never a download.

---

## 2. Technology

| Layer | Choice |
|---|---|
| Web app | **Next.js 16** (App Router, Server Components, Server Actions, `proxy.ts` instead of `middleware.ts`), **React 19**, **TypeScript 5.9**, Tailwind CSS 4, shadcn/ui on `@base-ui/react`, `zod` 4 validation |
| Data | **Supabase** local stack: PostgreSQL 17, PostgREST, GoTrue auth (password + TOTP two-step, no public sign-up), **Vault** (encrypted secrets), **row-level security (RLS)** |
| Background | Node processes run with `tsx`: **monitoring worker**, **WebSocket video gateway** (`ws`) |
| Video | **go2rtc 1.9.9** in Docker (RTSP in, WebSocket/MSE out); optional **ffmpeg** for fast-playback remux (not installed on the dev PC) |
| Endpoint | PowerShell 5.1 read-only inventory collector (`agent/windows/collector/`); no agent service yet |
| Tests | **vitest 3**; 177 unit test files, 94 integration test files (integration runs against the real local Supabase stack, one file at a time; NVRs, RTSP, TCP, ffmpeg are fakes on loopback) |
| Size | about 41,000 lines of app code and 53,000 lines of tests, 52 SQL migrations (each with a rollback), 261 SQL functions |
| Target production | **Windows server**: four Windows services (web, gateway, worker, go2rtc) behind **Caddy** (TLS), PostgreSQL/Supabase; scripts for install, one-command update with automatic rollback, backup and restore |

Network context: head office reaches the locations over SD-WAN/VPN; "unreachable from head office" must never be reported as "failed".

---

## 3. Runtime architecture

```
Browser ── HTTP (session cookie) ──► Next.js app :3212 (pages, Server Actions, /api/*)
   │                                      │  person's JWT ► PostgREST ► PostgreSQL (RLS + SQL functions)
   │                                      │  service role (only after an allowed answer, scoped to the org)
   │                                      ├──► go2rtc API :1984 (register a stream by name; loopback only)
   │                                      └──► NVR (ISAPI over HTTP Digest: search/download; discovery; connection test)
   └── WebSocket + signed stream token ──► Gateway :3412 ──► go2rtc ──► RTSP ──► NVR
Worker (no port) ──► PostgREST (service role, fenced by a lease) ──► probes: ISAPI Digest, RTSP DESCRIBE, TCP, ICMP
```

- All database access is over HTTP (supabase-js / PostgREST); there is no direct Postgres connection and no LISTEN/NOTIFY, so session
  revocation is **polling by design**.
- **Per-service database roles** (JWT `role` claim): `app_web`, `media_service`, `monitor_worker`, `video_gateway`. Each has only the grants
  it needs; development falls back to the full service key with a warning, **production refuses to start** that way (`DRISHTI_ENV=production`).
- **Ports (dev):** app 3212, gateway 3412, go2rtc API 1984 (loopback), Supabase API 55321 / DB 55322 / Studio 55323 / mail catcher 55324.
- **Worker lease:** only the process holding the `monitor` lease works; every write carries a **fencing token**, so a second or restarted
  worker cannot corrupt state. Clock rules use the database clock.

### 3.1 Live video path
1. The live wall asks the server to open streams for N cameras. The server checks `cctv.live` **per camera as the person** (database
   functions), reads the NVR password from Vault (only after the allowed answer), registers `cam_<id>_sub|main` in go2rtc with an
   `rtsp://user:pass@host:port/Streaming/Channels/<ch>0<1|2>` source, creates a **media session** row and returns a **90-second HMAC
   token** (contains session id, person, camera, kind, expiry).
2. The browser connects `ws://gateway/g/ws?token=…`. The gateway checks the Origin allow-list and the token, **opens the session in the
   database registry**, pipes the socket to go2rtc, and **re-checks every open socket every 15 s** (batched). Access lost → close code 4403;
   registry unreachable for 45 s → fail closed.
3. Grid tiles use sub-streams, enlarge uses the main stream. Hidden or abandoned tiles are released; a per-person stream cap is enforced
   in the database.
4. **Revocation:** removing a right, moving a location, or deactivating a person closes open video within ~60 s (measured 13–15 s) and
   tokens issued earlier open nothing.

### 3.2 Playback
Calendar by day and day timeline; 1x playback through an app stream route (fragmented MP4 via MSE); **fast playback 2x–16x as a paced,
budgeted stream** (signed speed in the token, per-person budget 120 min/hour and 8 h/day, byte cap); `/api/vod` (saveable file) needs
`cctv.export` + `cctv.playback` + a fresh sign-in and is for IT administrators only. ffmpeg is used for remux; tested only against a fake.

### 3.3 Monitoring
The worker runs **device rounds every 60 s** (TCP/ICMP to servers, attendance and footfall machines, other devices), **NVR rounds**
(ISAPI + RTSP DESCRIBE login proof) and **camera rounds every 5 min** (per camera via the NVR's channel list). States: *Live, Offline,
Recorder not reachable, Not checked yet, Not checked lately, Switched off* (UI words); a state flips only after a fail threshold (2).
A **staggered rollout** contacts never-proven NVRs at most a few per round, doubling while they succeed. A **shared database-backed NVR
login back-off** (levels, pause windows, an "unexplained failure" fail-safe) protects real NVR accounts from lock-out: one refusal pauses
all paths (live, playback, worker) for that NVR.

---

## 4. Data model (public schema, main tables)

`organizations`, `profiles` (people; role), `regions`, `clusters`, `locations`, `recorders` (NVR specifics), `assets` (every device incl.
recorders; `ip`, `type`, `enabled`), `asset_endpoints`, `asset_dependencies`, `address_spaces`, `network_definitions`, `cameras`,
`camera_channel_mappings`, `camera_groups` / `camera_group_items` / `camera_group_rules`, `capabilities`, `access_grants` (append-only
history), `access_grant_reviews`, `check_state` / `outages` (monitoring state), `nvr_login_state` (shared back-off), `media_sessions`
(video session registry), `worker_leases` / `worker_state` / `monitor_gaps`, `rate_limit_hits`, `admin_audit_log` and `auth_events`
(durable audit), `sign_in_attempts`, `mfa_*` (TOTP), `vault_reads` (every NVR password read is logged), `discovery_findings`,
`housekeeping_runs`, `security_settings`.

Inventory rule: a recorder is also an `assets` row; its address (`assets.ip`) and login (`recorders.username` + Vault secret) are separate;
the password is **write-only** in the UI and lives only in Vault.

---

## 5. Access model (the heart of the product)

- **Roles are administrative authority only** (`user`, `operator`, `manager`, `admin`, `platform_owner` = shown as "Super administrator").
  No role gives data access by itself.
- **A grant = one capability × one scope**, optionally with a validity window. **Scopes (7):** organization, region, cluster, location,
  recorder (NVR), camera, asset. **Union only, never deny.** Granting is monotonic. History is append-only; revocation needs a reason.
- **28 capabilities:** CCTV `cctv.live`, `cctv.playback`, `cctv.export` (export = medium risk, two-step sign-in); IT `it.inventory.view`,
  `it.monitoring.view`, `it.monitoring.operate`, and eight high-risk future ones (`it.remote.view/control`, `it.diagnostics`,
  `it.script.run`, `it.software.manage`, `it.config.deploy`, `it.patch.manage`, `it.credentials.admin`, `it.os.deploy`); Wi-Fi
  `wifi.inventory.view`, `wifi.config.view_redacted` and six high-risk ones; administration `admin.users`, `admin.access`,
  `admin.inventory`, `admin.alerts`, `admin.audit.read`.
- **Live, playback and export are three separate rights.** CCTV-only people never see IT data. A group never widens anyone's access.
- **Grantor rule (three layers with identical rules):** UI editor, `lib/admin/access-rules.ts`, SQL `access_check_grantor`. Nobody changes
  their own access; a plain administrator gives only what they hold, at an equal or wider scope, for no longer; some capabilities only
  by a super administrator. The effect of a change is **previewed before saving**.
- **Enforcement:** what to *show* comes from `my_access_summary()` (fails closed); *may this person do this to that resource* is always
  asked of the database **as the person** (RLS-bound client); only after an allowed answer is the service-role client used, always scoped
  to the person's organisation. A refused camera looks exactly like a missing one.
- **Sign-in security:** TOTP two-step sign-in (Supabase MFA) required in production for administrators and sensitive rights; **fresh
  sign-in (within 10 min)** for access changes and other sensitive actions; code-guessing ceiling and lock-out; HttpOnly cookies; strict
  nonce-based CSP; 8 h idle limit for operators, 60 min for administrators.

---

## 6. Screens (App Router pages) and the left menu

Left menu (desktop sidebar; phone shows a bottom bar with a "More" disclosure). Items are shown only if the person's capabilities allow;
**hiding a link is not security: every page and action checks again.**

| Section | Items | Route |
|---|---|---|
| *Overview* | Home (status roll-ups), Locations | `/home`, `/locations`, `/locations/[id]` |
| **CCTV Monitoring** | Camera Live, Camera Playback, Camera Grouping, **Add NVR** (admin) | `/live`, `/playback`, `/groups`, `/groups/[id]`, `/admin/nvrs/new` |
| **Device Monitoring** | **Device Dashboard** (OK / NOT OK tiles, type filter), Wi-Fi inventory, **Add Device** (admin) | `/devices`, `/locations/wifi`, `/admin/devices` |
| Admin | Users (+ per-user access editor), Access review, Monitoring (+ rollout), Health, Locations and NVRs (+ NVR detail, discover cameras), Regions and clusters, Assets, Import, Audit log, Reconciliation | `/admin/users`, `/admin/users/[id]/access`, `/admin/access-review`, `/admin/monitoring`, `/admin/monitoring/rollout`, `/admin/health`, `/admin/locations…`, `/admin/regions`, `/admin/assets`, `/admin/import`, `/admin/audit`, `/admin/reconciliation` |
| Auth | login, MFA enrol / challenge, change/forgot/reset password, confirm (fresh sign-in), account security | `/login`, `/mfa`, `/mfa/enrol`, `/change-password`, … |

API routes: `/api/health`, `/api/health/detail` (super admins), `/api/version`, `/api/playback/stream` (fast/1x stream), `/api/vod` (export),
`/api/live/release`, `/api/csp-report`.

**Add NVR** (new, 2026-11-20): choose the **cluster**, then the **location** in it, then the NVR name, address, web and RTSP ports,
login, password and number of cameras (the same form and Server Action as on the location page). An NVR always belongs to one location.
**Device Dashboard** (new): summary tiles (OK / NOT OK / Not checked), each device pinged about every minute, badge reads OK or NOT OK.

---

## 7. Operations (Windows production design; built but never run on a real server)

- `deploy/windows/drishti-services.ps1` installs four Windows services via a small compiled service host (restart with back-off, log
  roll, virtual accounts per service, ACL-locked folders created before secrets are written); `update.ps1` does one-command update with
  automatic rollback (build into a release folder, back up, stop, migrate, switch the `current` junction, start, health-wait); `backup.ps1`
  / `restore.ps1` (pg_dump + manifest + Vault root key, restore into a new database and prove it); `scripts/gen-secrets.mjs --production`
  makes per-service env files; start-up self-checks refuse weak/duplicated/placeholder secrets.
- **Health** page (`/admin/health`): database, Vault canary, gateway, worker heartbeat and lease, clocks, migrations vs release, disk,
  last housekeeping run.
- Runbooks under `docs/drishti/runbooks/` (startup, update-rollback, backup-restore, secret-rotation, monitoring-rollout, windows-services,
  ffmpeg, incidents, TLS).
- Local development: `npm run db:start` (Supabase), `npm run stack:up` (go2rtc), `npm run dev` (app), `npm run gateway`, `npm run worker`;
  `npm run fake:nvr` and `npm run demo:seed` for fakes; gates: `npm run typecheck`, `lint`, `test:unit`, `test:integration`, `build`.

---

## 8. Quality process and evidence

Built in work packages by independent AI builders and reviewed by independent AI reviewers until no Critical/Important finding stayed
open (three whole-branch final reviews, a pre-handover review and further fix rounds; recorded in `docs/drishti/REVIEW-HISTORY.md`).
Last full gate at code commit `85fd55f`: typecheck + lint clean, 177 unit files / 2,248 tests, 94 integration files / 1,090 tests passed
(3 skipped, 1 todo), production build passed. Since then: still 177 unit test files, with new tests for the same-connection RTSP login, the
navigation sections and the OK / NOT OK words). One load test on one PC with fakes: 120 simultaneous video sockets for 10 minutes,
0 failures, start p95 184 ms; metadata screens at 216 locations p95 under 140 ms; worker round of 216 fake NVRs in 16 s.

---

## 9. Real-world findings so far (live NVRs, 2026-11-20)

- Live video through the real stack works on a real NVR (HO location): all 16 tiles of a page played.
- **Bug found and fixed (RTSP Digest):** every NVR showed "Login refused" although logins were correct. The cause: the app's RTSP login
  check answered the Digest challenge on a **new TCP connection**; Hikvision NVRs tie the nonce to the connection (401 on a new one,
  200 on the same one). Fixed by answering on the same connection (opening a new one only if the camera closed it). A fake that
  closes the connection after each answer had hidden it; a fake with a connection-bound nonce now covers it. Lesson: fakes must
  model the real device's quirks.
- First worker pass over the 216 real NVRs (staggered): 170 reachable, 46 "No answer in time" (likely network/VPN/firewall, not
  analysed yet), 2 refused logins (to be investigated); cameras: ~3,410 live, ~1,127 offline (1,020 of them behind the unreachable
  NVRs, 77 "answer not expected", 25 not listed by their NVR, 5 refused), ~47 not yet checked.

---

## 10. Known limits and not yet validated

Not validated on real hardware: real ffmpeg transcoding/remux, H.265 cameras, WAN/SD-WAN at scale, the Windows lab test suite
(`tests/windows-lab/`, opt-in because the owner's antivirus quarantines its helpers), a real service install and reboot, Caddy/HTTPS in
practice, restore onto another machine with the copied Vault key, go2rtc's exact refusal wording. No human security test yet (all
reviews were by AI). Residual limits: per-process (not per-NVR) caps for fast playback, idle go2rtc producers linger until pruned,
"Offline" never becomes "Not checked lately", camera uptime counts "recorder not reachable" time as downtime, "Check now" is estate-wide,
the web app still holds the full service key for auth-admin operations, a JWT cannot be revoked alone, the Vault root key is **not** in
database backups (must be backed up separately).

---

## 11. Repository map (for orientation)

```
app/            Next.js routes: (app)/… signed-in pages, (auth)/… sign-in flows, api/… route handlers
components/     UI: admin/, auth/, groups/, layout/ (Sidebar, MobileNav, AppShell), live/, monitor/, ui/ (design system), wifi/
lib/            domain code: actions/ (Server Actions), auth/, admin/, inventory/, import/, groups/, streams/ (live, playback,
                fast playback, gateway, go2rtc client, token), nvr/ (Digest, login guard/policy), rtsp/ (DESCRIBE probe),
                monitor/ (worker rounds, state machine), queries/, security/, ops/ (health), supabase/, observability/, jobs/ (engine, fakes)
services/       gateway/index.ts (video WebSocket proxy), worker/index.ts (monitoring worker)
supabase/       migrations/ (52) and rollback/, config.toml
deploy/         docker-compose (go2rtc), Windows scripts (services, update, backup, restore, Caddy example)
agent/windows/  read-only inventory collector (PowerShell 5.1)
scripts/        secrets generator, fake NVR, demo seed, CSV import, Windows lab runner
tests/          unit/, integration/, helpers/ (fake NVR/RTSP/TCP/ffmpeg servers), windows-lab/ (opt-in)
docs/drishti/   ARCHITECTURE.md, DECISIONS.md, DELIVERY-STATUS.md, RELEASE-1-HANDOVER.md, access-model.md, runbooks/…
```

---

## 12. Questions where an outside opinion would help

1. Is the **capability × scope** model (union-only, 7 scope kinds, append-only history, ≤60 s revocation through a polled session
   registry) sound for ~200 locations and a few hundred users? Anything missing for an audit?
2. **Video path:** browser ⇄ gateway ⇄ go2rtc ⇄ NVR with 90 s HMAC tokens and a 15 s re-check. Failure modes at 4,600 cameras and
   mixed H.264/H.265? Is MSE through go2rtc the right choice, or should WebRTC/HLS be considered?
3. **NVR protection:** the shared login back-off, staggered rollout and "unexplained failure" fail-safe. Are there lock-out or
   false-alarm scenarios on Hikvision firmware that this design misses (for example nonce/connection binding, account lock thresholds,
   RTSP vs ISAPI account differences)?
4. **Monitoring accuracy:** how to classify "unreachable from head office" vs "NVR down" vs "camera down" honestly over SD-WAN, and how
   to avoid the 1,000+ "Offline" camera noise when a whole location is unreachable.
5. **Operations on Windows:** four services behind Caddy, junction-based releases, ACL hardening, backup of the Vault root key. What
   would break on a real server?
6. **Security review checklist:** secrets handling (per-purpose keys, Vault reads logged), CSP, MFA enforcement, rate limits, audit
   tamper-evidence (currently no independent checkpoint).
7. **Scale and UX:** live wall performance with many tiles in a browser, tour mode, and how the device dashboard should present
   thousands of devices.

---

## 13. How to use this file with another AI

Paste this whole file first, then ask a specific question (for example one from section 12). If it needs more detail, the repository's
`docs/drishti/ARCHITECTURE.md` (about 900 lines), `access-model.md`, `DECISIONS.md` and `RELEASE-1-HANDOVER.md` hold the long versions;
they can be shared on request. Do not share `.env.local`, production env files, the Vault key file or any NVR credentials: none of them is
in this document.
