# CityKart Drishti on plain Windows PostgreSQL: feasibility proof

Run 2026-11-26 on the development PC (Windows 11 Pro 10.0.26200), in a throwaway PostgreSQL cluster of its own (127.0.0.1:55440).
Nothing was installed: no service, PATH, registry or firewall change. The installed `postgresql-x64-17` / `-18` services, the local
Supabase stack (55321/55322), the dev app on 3212, the 10.0.x servers and the NAS were not touched (the Supabase database on 55322 was
read with read-only sessions for the baseline only). No NVR was contacted. No secret is in this file.

Question: does the app work with an EXISTING Windows PostgreSQL database (`ckdrishti`) plus PostgREST (Windows exe) plus Supabase Auth
built natively for Windows plus a replacement for Supabase Vault, with no Docker and no Linux?

## Verdict per part

| Part | Result | One line |
|---|---|---|
| Database: roles, schemas, all 65 migrations as a NON-superuser owner | **works with limits** | 65/65 applied by `ckdrishti_owner` (CREATEROLE, BYPASSRLS, not superuser) after a small superuser bootstrap; 3 mechanical apply-time patches (1 + 76 + 6 replacements); the app's own `privilege_violations()` reports 0 problems |
| Vault replacement (pgcrypto, key in a file) | **works with limits** | same objects and signatures; save / read / update / delete of NVR passwords through the app's functions pass; key and plaintext absent from pg_dump; weaker than supabase_vault in the ways listed in section 4 |
| PostgREST 16.4 Windows exe | **works** | official zip; needs `libpq.dll` from the PostgreSQL `bin` folder on its PATH; same version as the dev stack |
| Supabase Auth v2.197.0 built for Windows | **works with limits** | builds with Go 1.27.4 (CGO off) after a 3-line patch (SO_REUSEPORT does not exist on Windows); its 75 migrations run as a plain login; sign-in, refresh, TOTP, admin API pass. Unofficial build: CityKart owns building and patching it |
| Integration tests against this stack | **works with limits** | 101 files, 1,329 tests: 1,298 pass, 10 fail, 21 skipped; 6 failures come from the proof setup or are the same on the dev stack, 4 are not yet explained (section 6) |
| Backups (pg_dump / pg_restore) | **works with limits** | dump restores into a second database with 0 errors and the secrets decrypt with the same key file; the restore must be run by a superuser (as today with `supabase_admin`) |

Overall: **feasible**. Nothing found needs Docker, Linux, a C compiler or libsodium. The work is in packaging, the migration patches,
the deploy scripts and running Supabase Auth as our own build.

## 1. Baseline: what Supabase provides that the app relies on

Read from the migrations, the app and (read-only) the dev database `supabase/postgres:17.11.0.004`, `postgrest:v16.4`, `gotrue:v2.197.0`.

| Supabase gives | Used by | On plain PostgreSQL |
|---|---|---|
| roles `anon`, `authenticated`, `service_role` (BYPASSRLS), `authenticator` (login, member of all API roles) | PostgREST role switching; hundreds of GRANTs | created by the owner (`bootstrap-owner.sql`) |
| the app's service roles `app_web`, `media_service`, `monitor_worker` (BYPASSRLS), `video_gateway`, `agent_service`, `fleet_signer` | migrations 33, 53, 58 create them | created by the migrations as the owner (owner needs CREATEROLE + BYPASSRLS) |
| `postgres` = migration owner, NOT a superuser, BYPASSRLS, `search_path "$user", public, extensions`, member of the API roles | `ALTER DEFAULT PRIVILEGES FOR ROLE postgres`, the literal `'postgres'` in role checks (credential purposes, break-glass, `privilege_violations`) | owner is `ckdrishti_owner`; patch P2 |
| default privileges of `postgres` in `public`: ALL on tables / sequences / EXECUTE on functions to `service_role` | the service key reaches new objects without explicit grants | reproduced in `bootstrap-owner.sql` B3 |
| schema `extensions` with `pgcrypto`, `btree_gist` | `extensions.digest`, GiST exclusion | both are "trusted": owner or DBA creates them |
| schema `auth` (owner `supabase_auth_admin`), `auth.uid()`, `auth.jwt()`; `postgres` has all rights on auth tables | FK to `auth.users`, trigger on `auth.users`, reads of `auth.users` / `auth.mfa_factors` / `auth.sessions`, deletes of `auth.sessions` / `auth.refresh_tokens`; RLS policies call `auth.uid()` / `auth.jwt()` | Auth's own migrations create the tables and the four helper functions; `bootstrap-owner-after-auth.sql` grants the owner what Supabase gives `postgres` |
| `supabase_vault` 0.3.1 (C, libsodium): `vault.secrets`, `vault.decrypted_secrets`, `vault.create_secret`, `vault.update_secret` | NVR passwords, the Vault canary (migration 41) | `vault.sql` (section 4) |
| `supabase_migrations.schema_migrations` | migration level in ops audit, `backup.ps1`, `restore.ps1`, `update.ps1` | same table created by the owner; the runner records versions |
| `authenticator` settings: `statement_timeout 8s`, `lock_timeout 8s`; `anon` 3s, `authenticated` 8s; `session_preload_libraries = supautils, safeupdate` | API timeouts; `safeupdate` refuses a DELETE / UPDATE without WHERE through the API | timeouts reproduced; **supautils and safeupdate are not available** (a guard only: no app code relies on it, see risks) |
| `supabase_admin` (superuser) | named in a few role checks only | absent; checks simply never match |

Not used: Storage, Realtime, GraphQL, pg_net, pg_cron, `uuid-ossp`, any other schema than `public` through the API.

## 2. What the DBA runs as superuser, and what the owner runs

Files: `deploy/windows/postgres/` (DRAFT, NOT REVIEWED): `bootstrap.sql` (+ `vault.sql`), `bootstrap-owner.sql`,
`bootstrap-owner-after-auth.sql`. Install order:

1. **DBA, superuser** (`bootstrap.sql`, about 15 statements): role `ckdrishti_owner` LOGIN CREATEROLE BYPASSRLS (not superuser, no
   CREATEDB); database `ckdrishti` owned by it, CONNECT revoked from PUBLIC; role `drishti_vault_keyholder` (NOLOGIN) with
   `pg_read_server_files` WITH INHERIT TRUE and EXECUTE on `pg_read_file(text)`; schema `extensions` with `pgcrypto`, `btree_gist`;
   the owner's search path; the `vault` schema and functions (owned by the key holder). Then `\password ckdrishti_owner`. The key file
   (64 hex characters) is created by the DBA, readable only by the PostgreSQL service account.
2. **Owner** (`bootstrap-owner.sql`): roles `anon`, `authenticated`, `service_role`, `authenticator`, `drishti_auth` (Auth's login),
   their memberships and timeouts, schema `auth` (owned by `drishti_auth`), `supabase_migrations`, default privileges. Then
   `\password authenticator` and `\password drishti_auth`.
3. **Supabase Auth** first start (or `auth.exe migrate`) as `drishti_auth`: its 75 migrations ran as a plain login, no CREATEROLE.
4. **Owner** (`bootstrap-owner-after-auth.sql`): grants on the auth schema.
5. **Owner**: the 65 migrations (patched, below), then PostgREST starts as `authenticator`.

Why the superuser part cannot be smaller (each proved by running it as the owner): PostgreSQL 16+ lets only a BYPASSRLS role give
BYPASSRLS and only a CREATEDB role create a database; the owner must not be able to become the key holder; `pg_read_file` and
`pg_read_server_files` are superuser-granted. Needs **PostgreSQL 16 or later** on the server (CREATEROLE limited to roles one
administers; per-grant INHERIT/SET); 17.10 here. `btree_gist` and `pgcrypto` are trusted: proved the owner can create them itself.

Statements in the migrations that needed more than the owner has (all handled by the apply-time patches; the repository's migrations
were not changed):

| Patch | Where | Statement | Error as owner | Fix |
|---|---|---|---|---|
| P1 | 0002 (1 line) | `CREATE EXTENSION IF NOT EXISTS supabase_vault CASCADE` | extension "supabase_vault" is not available | line dropped; `vault.sql` instead |
| P2 | 0004, 0033, 0035, 0036, 0039, 0044, 0048-0051, 0053-0055, 0058-0061 (76 replacements) | `ALTER DEFAULT PRIVILEGES FOR ROLE postgres ...` and the literal `'postgres'` in role checks | permission denied to change default privileges (not a member of the superuser `postgres`); the checks would name the wrong role | `postgres` -> the owner's name |
| P3 | 0033 (4), 0053 (1), 0058 (1) | `ALTER ROLE app_web ... BYPASSRLS NOCREATEDB NOCREATEROLE` | permission denied to alter role: only roles with CREATEDB may change the CREATEDB attribute | `NOCREATEDB` dropped (roles the owner creates never have it); or give the owner CREATEDB |

Result: 65/65 migrations, then `supabase/seed.sql` (test database only), as `ckdrishti_owner`; `public.privilege_violations()`
returned 0 rows; PostgREST's schema cache loaded 88 relations and 312 functions.

## 3. PostgREST and Supabase Auth on Windows

- **PostgREST 16.4** (`postgrest-v16.4-windows-x86-64.zip`): fails to start with `0xC0000135` (DLL not found) until the PostgreSQL
  `bin` folder (`libpq.dll`, OpenSSL, libintl) is on ITS PATH; then works with the same settings as the dev stack (`db-schemas public`,
  `db-anon-role anon`, `db-extra-search-path public,extensions`, `db-max-rows 1000`, the JWT secret). For a service: copy those DLLs
  next to `postgrest.exe` or set PATH in its env file.
- **Supabase Auth v2.197.0** from the source zip, `go build` with Go 1.27.4, `CGO_ENABLED=0`, modules from proxy.golang.org with
  checksum verification on (`go mod verify`: all modules verified). Upstream does not build on Windows: `cmd/serve_cmd.go` sets
  `SO_REUSEPORT` through `golang.org/x/sys/unix`. Patch (applied to a copy): the call moved into `setReusePort(fd)`, with the upstream
  body in `reuseport_unix.go` (`//go:build !windows`) and a no-op in `reuseport_windows.go`. 53.9 MB exe; Seqrite did not quarantine it
  (nor the test-only shim below). Settings mirror the dev stack's auth container (signup off, TOTP on, one factor, password 10+
  letters and digits, refresh rotation with 10 s reuse, sessions 12 h / 8 h inactivity, same rate limits).
- A loopback path proxy (`/auth/v1` -> Auth, `/rest/v1` -> PostgREST, 40 lines of Node) stood in for Kong. In production Caddy can do
  this (`handle_path /auth/v1/*` and `/rest/v1/*`).

## 4. Vault replacement

`vault.sql`: `vault.secrets` (same columns), `vault.decrypted_secrets` (same columns plus `decrypted_secret`), `create_secret` and
`update_secret` with the supabase_vault 0.3.1 signatures and behaviour. AES-256-CBC with a random IV per write, then HMAC-SHA-256 over
IV, ciphertext and the row id (encrypt-then-MAC; a value moved to another row or changed fails). The 32-byte root key is a FILE outside
the data directory read with `pg_read_file` by `vault._key()`, owned by `drishti_vault_keyholder` (NOLOGIN, no members), SECURITY
DEFINER, `search_path = ''`, executable by nobody else. Unlike supabase_vault, the plain value never reaches the table or WAL
(supabase_vault inserts it and encrypts it with an UPDATE).

Checks (all as real logins or as each role):

| Check | Result |
|---|---|
| `vault._key()`, `pg_read_file(<key path>)`, `vault._encrypt` by anon, authenticated, service_role, authenticator, the six service roles, drishti_auth, the owner | refused for every role |
| `vault.secrets` / `vault.decrypted_secrets` read | owner only (its SECURITY DEFINER functions need it); every API role refused |
| INSERT / UPDATE on `vault.secrets` directly | refused for everyone, owner included (values are written only encrypted, by the functions) |
| replace a vault function; `SET ROLE drishti_vault_keyholder`; `GRANT drishti_vault_keyholder` to itself; `ALTER ROLE drishti_vault_keyholder LOGIN` | refused (owner, authenticator, drishti_auth logged in) |
| key in `pg_settings`, role/database settings, function bodies | 0 / 0 / 0 |
| plain `pg_dump`, custom dump uncompressed, `pg_dumpall --globals-only`: the key (hex, either case) or a known plaintext | not found in any; 2 ciphertexts (`v1:...`) present as expected |
| tamper: a ciphertext copied to another row; one byte appended | both refused: "failed its integrity check" |
| same value written twice | different ciphertexts |
| through the app (proof script): `recorder_store_credential` -> `recorder_credential_read` by media_service = same value; update; delete -> null; monitor_worker refused for `live`, app_web and a signed-in person refused | pass |
| speed | about 0.09 ms per decrypt (1,000 decrypts in 93 ms) |

Weaknesses versus supabase_vault, honestly:
- The key file is readable by the PostgreSQL service account and therefore by **any superuser of that server** (and any role a
  superuser gives `pg_read_server_files`), i.e. by the administrators of the OTHER applications on 10.0.0.205. supabase_vault has the
  same property for its root key file, but there the server is Drishti's own.
- Home-made crypto composition in PL/pgSQL (pgcrypto primitives, encrypt-then-MAC, HMAC key derivation). Reviewed only by its author
  (DRAFT until the security review of section 8). Since DW-1 part 1 (`vault.sql` version 3) the MAC is compared without an early exit
  (every byte is compared; constant-time as far as PL/pgSQL allows, not a guarantee of the language).
- One root key at a time. Rotation exists since DW-1 part 1 (DRAFT, not reviewed): `vault.rotate_key(path)`, a superuser only,
  decrypts every secret with the current key and encrypts it again under the new key file in one transaction (README.md, "Rotating the
  Vault key"). A dump keeps the ciphertexts: restoring an older dump needs the key it was written with.
- Plaintext passes as a function argument: through the data API it is a bind parameter, which the server logs with slow, sampled or
  failing statements unless `log_parameter_max_length` and `log_parameter_max_length_on_error` are 0; `log_statement = all`, or
  `auto_explain` with parameters, would log it too (equally true on Supabase). The DBA settings are in deployment-citykart.md section 6
  item 3; `check.sql` checks them, including per-role and per-database overrides (DW-1 fix round 1).
- The key holder role holds `pg_read_server_files` (any file the service account can read); its only objects are the fixed vault
  functions, and nobody can log in as it or become it.

## 5. Proof script (auth, RLS, service roles, NVR passwords)

`work/proof.mjs` through the proxy with supabase-js from the repository: **33/33 pass**: admin create user (service key), profile
insert, password sign-in, wrong password refused, refresh (new token; old one within the reuse interval answered), TOTP enrol, wrong
code refused, verify -> `aal2`, anon refused on `organizations` and `profiles` (401), a person sees only their own organisation, a
forged JWT refused (401), `vault_reads` refused to a person (403), `app_web` key reads (role switch works), `video_gateway` key refused
(403), and the NVR password cases of section 4.

## 6. The project's integration tests against this stack

How: a COPY of the repository taken at 13:07 (before the M-1 fix round 5 changes; migrations up to 0065), with one change: the
isolation gate in `tests/setup/fixtures.ts` accepts port 55441 (the proof proxy) instead of 55321. No `.env.local` in the copy: the
Supabase variables, the JWT secret and freshly generated app secrets came from the test process's environment only. Before more than one
file ran, a single file was run and checked: the proof database's auth audit rows rose (13 -> 19) and the dev database's did not
(177,805 before and after). The tests that drive the database with `docker exec ... psql -U postgres` used a test-only `docker.exe`
shim (Go, `work/dockershim`) that answers ONLY for the container name `ckpg_proof_db` and runs the local `psql.exe` on the proof cluster
as `ckdrishti_owner`; it never calls Docker. `backup-restore.test.ts` was excluded (it hard-codes the dev container and creates a
database there). Unit tests were not run (they do not touch the database).

Run 2026-11-27 in seven foreground batches (the first batch of the day before was repeated as it was). Totals: **101 files, 1,329
tests: 1,298 passed, 10 failed, 21 skipped** (the skips are the tests' own conditions, for example real-hardware or Docker-only
cases). Raw results: ckpg\logs\int-b*.json.

| # | Failing test(s) | Cause | Kind |
|---|---|---|---|
| 1 | `final-cleanup-db` Y-R1 (1) | the test expects the audit row to name the role postgres; here the owner is ckdrishti_owner (patch P2) | proof setup: test fixture names Supabase's owner |
| 2 | `final-fix-y-db` M-3 (1) | its psql session (as the owner) runs SET ROLE authenticated; Supabase's postgres is a member of the API roles, ckdrishti_owner is not (only ADMIN, by design) | proof setup; a test-only need (grant the owner SET on the API roles in a TEST database) |
| 3 | `access-migration` "revoked grant stays revoked ... for everybody" (1) | `access_migrate_legacy_test` refuses ("visible stores would change for person ...") because of a person left behind by the first, interrupted run of the day before | proof setup (left-over test data) |
| 4 | contract-p2-5b stale-name scan (1), p2-5c-2-import same scan (1) | inventory_stale_name_scan() names mon_window_create, mon_worker_apply, mon_worker_snapshot (M-1 central monitoring) | **the same on the dev Supabase database** (read-only check): a repository issue of M-1, not of this layout |
| 5 | contract-p2-5b code guard (1) | the grep of application code for the legacy shape finds one hit | not database related (reads the copy's source); same cause expected on the dev stack |
| 6 | entry-points playback, fast playback, separate counts (3) | the fast-playback stream answers 502 through the fake go2rtc/remux path | **explained in DW-1 (section 11): test environment** (the test relies on `DEMO_VIDEO=1` from the dev `.env.local`; not a database difference) |
| 7 | `nvr-login-state-db` "a new saved password starts again at once" (1) | the login gate answers differently after a new password is saved (expected `refused`) | **explained and fixed in DW-1 (section 11)**: a real difference of the Vault layer (`vault.update_secret` re-encrypted an unchanged password) |

Not run: `backup-restore.test.ts` (dev container hard-coded; section 7 is the manual equivalent), unit tests, `npm run dev` against the
stack (optional; skipped to keep within the time). Central monitoring results (central-*, monitor-*) were taken with the copy from
before the M-1 fix round 5 and without migration 0066: they may change.

## 7. Backups

`pg_dump -Fc` of the proof database (superuser), then `pg_restore --exit-on-error` into a new database `ckdrishti_restore`: exit 0;
65 migrations, 75 auth migrations, `privilege_violations()` 0 rows, the vault schema still owned by the key holder, the grant on
`pg_read_file` restored, both secrets decrypt to their original values with the same key file (canary and a known value). A restore as
the owner fails (332 errors: auth schema, vault ownership, `pg_read_file`, default privileges): **restores are a DBA (superuser) task**,
as today with `supabase_admin`. The key file must be backed up separately and encrypted, apart from the dumps (as `KeyBackupDir` today).

## 8. Changes needed, with effort (working days)

| Change | Effort |
|---|---|
| Migrations: make P1-P3 permanent (P1: create `supabase_vault` only when there is no `vault` schema; P2: a function naming the database owner instead of `'postgres'`, used by the role checks and `privilege_violations`; P3: drop `NOCREATEDB`). Re-test on the Supabase stack too | 1.5 |
| Migration runner for plain PostgreSQL (the Supabase CLI `migration up` assumes its own roles): a small runner that applies pending files and records `supabase_migrations.schema_migrations`; update.ps1 / restore.ps1 to use it | 1.5 |
| Review and finish `deploy/windows/postgres/*.sql` (DRAFT now): key rotation function, the key file ACL steps, a check script for the DBA (written in DW-1 part 1, still DRAFT; the review remains) | 1.5 |
| Supabase Auth: build pipeline for our patched exe (pinned source hash, `go mod verify`, our checksum), its env file, a service under DrishtiServiceHost; plan for upgrades | 1.5 |
| PostgREST: service, env file, its DLLs | 0.5 |
| Caddy routes `/auth/v1`, `/rest/v1` (instead of Kong) | 0.5 |
| backup.ps1 / restore.ps1 Direct mode: no Docker, the key file instead of the pgsodium key, restore as the DBA | 1.5 |
| Health page: Vault check reads the new layer (canary already works); `supabase_migrations` level works as is | 0.5 |
| Install runbook and a first rehearsal on a test VM with the DBA | 2 |
| Security review of the Vault layer and the role design by someone other than the author | 1 |
| **Total** | **about 12 days** |

## 9. Risks

1. **Shared server, server-wide roles.** `anon`, `authenticated`, `service_role`, `authenticator` and the service roles are cluster-wide;
   another application on 10.0.0.205 may already use these names (other Supabase-style apps do). Renaming them is a large change
   (hundreds of grants, the JWT role claims). Check before anything else.
2. **Superusers of that server can read every NVR password** (they can read the key file and the data). Accept, or give Drishti its
   own PostgreSQL cluster/instance on that server (a second port; also removes risk 1 and the PG-version dependency).
3. **Our own build of Supabase Auth**: no upstream Windows support; every upgrade is a rebuild and a retest; the patch is small but
   ours. Upstream could add Unix-only code again.
4. **PostgreSQL version** on 10.0.0.205 is unknown: 16+ is required by this design.
5. **No `safeupdate`**: a bug that sends an unfiltered DELETE/UPDATE through the API would not be stopped by the server (RLS and the
   grants still apply; the app's own writes go through functions).
6. Integration results that involve central monitoring (`central-*`, M-1) were taken with the copy from before the M-1 fix round 5;
   they may change with migration 0066.

## 10. Versions

PostgreSQL 17.10 (Windows, EnterpriseDB build, local binaries; dev stack 17.11), PostgREST 16.4, Supabase Auth v2.197.0
(`2.197.0-win-proof`, Go 1.27.4 windows/amd64, CGO off), Node.js 24.14.0, supabase-js from the repository, Next.js 16.3.8 (not run).
Files of the proof (kept outside the repository): the scratch `ckpg` folder (bootstrap, vault, runner, proof, proxy, shim, logs).

## 11. DW-1 part 1 (2026-12-04): what is now permanent, and the re-run

Status: done on the development PC only (the throwaway cluster on 127.0.0.1:55440 and disposable databases of the dev stack). **Nothing
here is verified on the CityKart servers**; the `deploy/windows/postgres` files stay DRAFT, NOT REVIEWED (section 8: the security
review).

**Patches P1-P3 are now in the repository** (no apply-time patch any more):

- P1: migration 0002 creates `supabase_vault` only when there is no `vault` schema and the extension is available; with neither it
  stops with a message naming `deploy/windows/postgres/vault.sql`.
- P2: `public.db_owner_role()` (the owner of the current database, from `pg_database.datdba`) replaces the literal `'postgres'` in the
  role checks, `privilege_violations()` and its self-test, `credential_purpose_allowed`, the MFA owner functions and the inventory and
  endpoint guards; default privileges are set `FOR ROLE` the current owner. The edited old files (0002, 0004, 0033, 0035, 0036, 0039,
  0044, 0048-0051, 0053-0055, 0058-0061) are only those that could not run on plain PostgreSQL; the latest definitions are re-applied by
  **migration 0066** (`20261021000066_dw1_plain_postgres.sql`, rollback in `supabase/rollback`), so a database migrated with the old
  texts (the dev database) ends with the same functions as a new one.
- P3: no `NOCREATEDB` in 0033, 0053 and 0058; a DO block sets it only on a role that has CREATEDB.
- Proof that the Supabase result is unchanged: two disposable databases on the dev stack (old texts + 0066, against new texts + 0066,
  applied by the runner as `postgres`): `pg_dump -s` identical (except the random restrict keys), data identical after the uuids and
  times are normalised, row counts equal, `privilege_violations()` empty on both, the Vault reported as `supabase_vault`. The dev
  database itself took 0066 with `npx supabase migration up --local`.

**Migration runner** `scripts/db-migrate.mjs` (`scripts/lib/migration-runner.mjs`): applies the pending files in order as the database
owner (refuses any other login) and records them in `supabase_migrations.schema_migrations` as the Supabase CLI does (the split
statements were compared with the dev database's records: identical for every file that was not edited after it was applied, and for
0066 applied by the CLI). It refuses a gap, a file out of order, a changed file, a bad name or a duplicate version before changing
anything; `--dry-run` prints the plan. Each file is one transaction with its record. `update.ps1` and `restore.ps1` use it with
`MigrationMode = 'Runner'` (`Database.Mode = 'Direct'`, `PgBin`): the update reads its plan in the preflight, before anything is built
or stopped. Note: on a database migrated before DW-1 the runner refuses the edited files as "changed"; it is meant for Drishti's own new
server, where every file is applied by it.

**deploy/windows/postgres**: `vault.sql` version 3 (key rotation `vault.rotate_key(path)` in one transaction; the MAC compared without
an early exit; an unchanged value saved again keeps its stored text, see below); `check.sql` (read-only check for the DBA, exit code 3
on a failure); `README.md` (install order, key rotation). The Health page's Vault check names the implementation and its version
(`ops_health_status()` from 0066; "Drishti Vault on pgcrypto, root key in a file (version 3)" here, "Supabase Vault (supabase_vault
0.3.1)" on the dev stack).

**The four unexplained failures of section 6:**

- #7 nvr-login-state-db "a new saved password starts again at once; re-saving the same password does not": **ours, fixed**.
  `nvr_login_version()` (0048) hashes the stored text of the secret. supabase_vault encrypts with the secret's own fixed nonce, so the
  same password gives the same text; the replacement used a new random IV on every save, so re-saving the same password looked like a
  new login. `vault.update_secret` now keeps the stored text when the value is unchanged (a stored text that does not decrypt is
  replaced). Side effect recorded in README.md: a key rotation changes every text, so each NVR's login state starts again once.
- #6 entry-points (3 tests): **test environment, not a database difference**. The test's NVR is on 127.0.0.1 and the test relies on
  `DEMO_VIDEO=1` from the dev `.env.local` (a loopback NVR is then a demo source). Without it the live test claims the shared login
  attempt (go2rtc never reports it in the fake), so the playback tests wait for it ("cannot be reached right now"; 502). With
  `DEMO_VIDEO=1` in the test process all 7 pass on this stack.

**Re-run** (2026-12-04, PostgreSQL 17.10 throwaway cluster, fresh database from the bootstrap template, all **66 migrations applied by
the runner with no patch**, then `supabase/seed.sql`, then `check.sql`: "RESULT: every check passed"; `privilege_violations()` 0 rows;
a second runner run: nothing to apply). Integration suite from a repository copy as in section 6 (port 55441, the docker shim,
`backup-restore` excluded, `DEMO_VIDEO=1` as on the dev stack), 8 foreground batches: **101 files, 1,329 tests: 1,299 passed, 9 failed,
21 skipped**. The dev database's auth audit rows did not change during the batches. The 9:

| Test | Cause |
|---|---|
| final-cleanup-db Y-R1, final-fix-y-db M-3 | proof setup, as section 6 #1 and #2 (the owner is not `postgres` and is not a member of the API roles) |
| contract-p2-5b (2), p2-5c-2-import (1) | as section 6 #4 and #5 (M-1 function names in the stale-name scan; the code guard): the same on the dev stack |
| service-roles-round1 M-10 | `docker logs --since` returns nothing here (environment, as on the dev stack) |
| ops-audit-db ops_health_status | the test expected `vault` to be `{ ok: true }`; updated for 0066 (passes now) |
| release1-exit EX-3.2 | the copy was made without the PNG screenshots; passes with them |
| central-monitoring-perf | **new finding, not fixed (lib/central is out of scope)**: the M-1 dashboard query exceeds its 1 s budget (3.5 s, then the 8 s statement timeout) with PostgreSQL's default `effective_cache_size` (4 GB); with the dev stack's value (128 MB) it takes 49 ms. A plan that depends on this setting is a risk on the CityKart server (default settings); to be looked at with M-1 |

Raw results: ckpg\logs\int-dw1-*.json (outside the repository).

## 12. DW-1 fix round 1 (2026-12-04): review DW1-R1 to R7, and the schema diffs

What changed (all DRAFT, not run on a CityKart server):

- **Owner of the objects, not of the database (R1).** `public.db_owner_role()` (0004, and migration 0067 for databases already
  migrated) names the owner of `public.organizations` (created by 0001 as the applying login), no longer `datdba`; 0004 refuses to
  run as anyone else, and the default privileges it sets are for that role. `inventory_write_guard` and `assets_endpoint_guard`
  (from 0066) use the same owner. `scripts/db-migrate.mjs` refuses a login that is not that owner (before 0001: the database's owner),
  before anything changes; `restore.ps1` in Runner mode creates the new database owned by the migration login and refuses the copy
  unless `public.organizations` belongs to it. Dev stack (read only): `db_owner_role()` = `postgres` (= `datdba`, nothing else
  changed; 0 privilege violations). Plain PostgreSQL cluster: `ckdrishti_owner`. Test: a disposable database on the dev cluster
  whose tables changed owner (`tests/integration/dw1-runner-db.test.ts`): the function follows the table owner and the runner refuses
  the database owner.
- **Reviewed earlier texts (R2).** `scripts/lib/migration-accepted-edits.json`: the 26 files the dev database recorded with
  an earlier text, by SHA-256 of the recorded statements; the runner reports each as `accepted edit`; no override flag. How to add an
  entry: `deploy/windows/postgres/README.md`, "Reviewed earlier texts".
- **Transactions (R5).** The runner refuses a pending file whose transaction control is not exactly one `BEGIN` first and one
  `COMMIT` last (an unbalanced file, or one that commits partway), and a `CASE` inside a `BEGIN ATOMIC` body (how the Supabase CLI
  splits it is not proven here; none of the 67 files has one). Each record is read back after its file.
- **Dry run (R4).** `update.ps1 -DryRun` in Runner mode reads the runner's plan (read only) and fails when the runner would refuse.
- **DBA logging (R3).** deployment-citykart.md section 6 item 3 and `check.sql` checks 11 to 19: `log_statement`,
  `log_parameter_max_length` and `log_parameter_max_length_on_error` (0), duration and sampling logging, `log_min_error_statement`,
  `auto_explain`, and the per-role and per-database overrides (`pg_db_role_setting`) of the database and every Drishti role.
- **check.sql reports instead of stopping (R7).** The Vault is read one secret at a time before the checks (errors kept as a count
  and the first message); a missing vault schema is a FAIL line.

**Schema diff 1: the recorded earlier texts against the files now.** Two disposable databases on the dev cluster (`dw1_before`,
`dw1_after`, dropped afterwards), both migrated with the runner: `dw1_before` from the 66 texts the dev database recorded plus 0067,
`dw1_after` from the 67 files. `pg_dump -s -n public -n vault` differs in 5 functions and 1 new one: `access_review_keep` (the
manager check `access_check_manager`, 0017), `access_legacy_camera_ids`, `access_legacy_device_ids`, `access_legacy_store_grants`,
`access_legacy_store_ids`, `access_migrate_legacy` (archived stores, cameras and devices left out, 0019), and `mfa_factor_people`
(0034). The other 23 listed files differ in comments only, or what they added is redefined by a later file (0022, 0023).
So a database migrated from those three earlier texts ALONE lacks a permission check and a function: accepting its records would
hide that. Those three entries therefore carry `requires`, a reviewed read-only condition (the manager check is in
`access_review_keep`, the archived filters are in the five functions, `mfa_factor_people` exists) that the runner evaluates before
it accepts the record; when it is false the runner refuses ("does not have what the file adds since then"). Proved: the runner's
dry run refuses `dw1_before` for exactly 0017, 0019 and 0034, and plans nothing on `dw1_after` and on the dev database.

**Schema diff 2: the dev database against a fresh apply.** `pg_dump -s -n public -n vault` of the dev database against `dw1_after`:
no application object differs. The only lines are the Supabase platform's own default privileges for `supabase_admin` and its
`GRANT USAGE ON SCHEMA public TO postgres`, which a database created by hand does not get. The corrections that were applied to the
dev database by hand are all there. (There is no separate HO database: HO is a location inside this one database; fix round 2.) A
database that lacks them is refused by the runner (above) instead of accepted.

**Re-run on the throwaway PostgreSQL 17 cluster** (`ckdrishti` reset from its template, then the runner as `ckdrishti_owner`): 67
migrations applied, level 0067, no patch; `db_owner_role()` = `ckdrishti_owner`; the runner signed in as the superuser refuses
("applied by the owner of the application's objects (ckdrishti_owner ...), not postgres"). `check.sql`: first FAIL on check 15
(`log_parameter_max_length` = -1, PostgreSQL's default), then, with `ALTER SYSTEM SET log_parameter_max_length = 0` on the throwaway
cluster (what the DBA request asks for), `RESULT: every check passed` (one warn: `log_min_error_statement` = `error`). R7 proved
on a disposable copy: with a damaged stored secret and two logging overrides (`ALTER ROLE authenticated IN DATABASE ... SET
log_min_duration_statement = 0`, `ALTER DATABASE ... SET auto_explain.log_parameter_max_length = -1`) check.sql prints FAIL on
checks 19 and 38 with the reason and ends `NOT READY` (exit code 3) instead of stopping; on a database without the vault schema check
38 is a FAIL line too.

## 13. DW-1 fix round 2 (2026-12-04): re-review DW1-N1 to N5

- **N1, both texts pinned.** Each entry of `scripts/lib/migration-accepted-edits.json` now holds `sha256` (the recorded earlier text)
  AND `fileSha256` (the file text it was reviewed against). The runner accepts the record only when both match; a file edited after
  its review is refused ("changed since its accepted edit was reviewed"). A unit test pins every entry to the file on disk, so an edit
  of a listed migration fails in development until its entry is reviewed again.
- **N2, the two function calls (partly fixed: re-review 2 found a third path, N6, fixed in section 14).** Names resolve in `pg_catalog` and `pg_temp` only. `vault._decrypt` and
  `public.privilege_violations()` are called only from two temporary SECURITY DEFINER functions owned by the application owner, inside
  the rolled-back transaction, so they run with the owner's rights; PostgreSQL refuses `SET ROLE` and `SET SESSION AUTHORIZATION`
  inside a SECURITY DEFINER function, so that code cannot return to the superuser. A plain `SET LOCAL ROLE` was not used alone: the
  session user stays the superuser, so any code it runs may `RESET ROLE` (shown below with the round-1 script). Before the Vault read,
  the vault schema, `vault.secrets` and `vault._decrypt` must belong to the key holder, `_decrypt` must be SECURITY DEFINER with
  `search_path=""`, and the owner may not create in the schema; otherwise check 38 is a FAIL line and nothing is called.
  `privilege_violations()` is called only when the application owner owns it (otherwise a FAIL); the owner can of course still make its
  own function answer 0 rows: it is the owner's own check, not a guarantee against the owner. This round still read
  `supabase_migrations.schema_migrations` directly as the superuser (N6, section 14).
  Proof on the throwaway cluster (disposable database `ckdrishti_n2`, dropped): the superuser dropped the vault schema; the owner then
  created its own `vault` schema, `vault.secrets` and a non-definer `vault._decrypt`, and replaced `privilege_violations()` with a
  SECURITY INVOKER function that reports who runs it and tries `RESET ROLE`, `SET SESSION AUTHORIZATION DEFAULT` and
  `ALTER ROLE ckdrishti_owner SUPERUSER`. The round-1 check.sql ran both planted functions as `postgres` (superuser), and all three
  escalations worked (inside its rolled-back transaction). With the round-2 check.sql, exactly this was observed: the planted
  `_decrypt` was not called (checks 34 to 38 FAIL, "not called"); the planted `privilege_violations()` ran as `ckdrishti_owner` (not a
  superuser), and inside it the three attempts named above were refused ("cannot set parameter "role" within security-definer
  function", the same for "session_authorization", "permission denied to alter role"). After the run `ckdrishti_owner` was not a
  superuser. Nothing more was proved in this round: other owner-made objects that the script read as the superuser were not tested,
  and one of them was open (N6).
- **N3, no move of the current database.** There is no separate HO database (HO is a location in the one database). Moving a copy of
  the current Supabase database onto the new instance is not supported in this release; the supported path is a fresh install, the
  location list imported with the application's import, and the NVR logins entered again (`deploy/windows/postgres/README.md` step 7,
  runbook). The list of reviewed earlier texts stays: it protects later updates of a database migrated from those texts.
- **N4, requires checked by the runner.** The runner refuses a `requires` condition that is not one expression of string literals,
  the allowed catalog functions, `AND`/`OR`/`NOT`/`LIKE`/`IS NULL`/`=`/`<>` and brackets (no `;`, `\`, `$`, quoted identifiers or
  comments), in the plan and again before sending it; it sends `SET default_transaction_read_only = on` as its own command first.
- **N5, debug output.** check.sql check 14: `debug_print_parse`, `debug_print_rewritten`, `debug_print_plan` off (server-wide); check
  19 already covers per-role and per-database `debug_*` overrides. deployment-citykart section 6 item 3 lists them. The check of the
  `supabase_vault` extension was numbered 13 here (two checks numbered 13); it is check 39 since fix round 3.

Re-run on the throwaway PostgreSQL 17 cluster: `ckdrishti` reset, the runner applied 67 migrations as `ckdrishti_owner` (no patch),
check.sql `RESULT: every check passed` (one warn, `log_min_error_statement`), privilege_violations() 0 rows with the owner's rights.

## 14. DW-1 fix round 3 (2026-12-04): re-review DW1-N6 and three small items

- **N6, the migration level.** check.sql no longer reads `supabase_migrations.schema_migrations` as the superuser. It first checks in
  `pg_catalog` that it is an ordinary table (`relkind = 'r'`) of the application owner, in a schema of the owner, with no rule
  (`pg_rewrite`) and no trigger (`pg_trigger`); only then does it read it, through a third temporary SECURITY DEFINER function owned by
  the application owner (`pg_temp.drishti_level_read()`). Otherwise check 50 is a FAIL line ("not read") and the table is not read. The
  level is now part of check 50.
- **The rule, tested.** Outside the bodies of the three temporary functions, check.sql references only `pg_catalog.*` and `pg_temp.*`
  relations and functions (application object names appear only inside string literals, for `to_regclass` / `to_regprocedure`).
  `tests/unit/migration-runner.test.ts` reads the script and fails on any other qualified name and when `SET LOCAL search_path =
  pg_catalog, pg_temp` is not the first statement after `BEGIN`. Security review 1 (SEC-5) showed the first version of that test
  could be evaded; it now uses the reviewer's scanner (section 15). The test catches the usual forms; check.sql's runtime guards (the
  owner and attribute checks before each call, the owner-owned definers) are the real defence.
- **Event triggers.** Before its first DDL statement, check.sql stops (a FAIL line, `NOT READY`, exit code 3) when an enabled event
  trigger runs a function that a non-superuser owns: such a trigger would fire on the script's own `CREATE TEMP` / `ALTER FUNCTION` with
  the superuser's rights.
- **Numbering.** The `supabase_vault` extension check is 39 (Vault part); no two checks share a number.

Proof on the throwaway PostgreSQL 17 cluster (two disposable databases, dropped afterwards; `ckdrishti_owner` was not a superuser
afterwards). Exactly what was observed:

1. `ckdrishti` (reset, 67 migrations by the runner): check.sql `RESULT: every check passed`, one warn (`log_min_error_statement`),
   check 50 "level 20261021000067, 67 applied", privilege_violations() 0 rows with the owner's rights.
2. `ckdrishti_n6`: the section 13 plants (own vault schema and `_decrypt`, an invoker `privilege_violations()`), plus, as the owner,
   the table renamed and replaced by a view `supabase_migrations.schema_migrations` that calls an owner function reporting who runs it
   and trying `ALTER ROLE ckdrishti_owner SUPERUSER`.
   - The round-2 check.sql: the view's function ran as `postgres` (superuser), once per row, and `ALTER ROLE ... SUPERUSER` worked
     (rolled back with the script's transaction; the later planted `privilege_violations()` then also reported it worked, because the
     owner was a superuser inside that transaction).
   - The round-3 check.sql: the view was not read (check 50 FAIL, "not read: ... not an ordinary table"), `_decrypt` not called
     (check 38 FAIL), the planted `privilege_violations()` ran as `ckdrishti_owner`, and its `RESET ROLE`, `SET SESSION AUTHORIZATION`
     and `ALTER ROLE ... SUPERUSER` were refused.
3. `ckdrishti_evt`: an owner-owned event trigger function, and (as the superuser) an event trigger `ON ddl_command_start` using it.
   The round-2 check.sql fired it as `postgres` (superuser) on its first DDL. The round-3 check.sql stopped before any DDL: FAIL "no
   enabled event trigger runs a function that a non-superuser owns", `NOT READY`, exit code 3; the trigger function did not run.

Not proved: other kinds of owner-made objects than these, and nothing on a CityKart server. The script remains DRAFT until the
security review (section 8).

## 15. Security review 1 (2026-12-04): the SQL side of SEC-1 to SEC-9

The review: `.superpowers/sdd/drishti2/dwsec-review.md` ("Security review 1"). The script side (`backup.ps1`, `restore.ps1`,
`update.ps1`, the services, the runbook) is DW-2's and is not in this section.

- **SEC-1 (Critical), schema `extensions`.** `bootstrap.sql` A3 creates it without `AUTHORIZATION`: the superuser owns the schema and
  both extensions. `vault.sql` version 4 takes the schema back on an older install (`ALTER SCHEMA extensions OWNER TO CURRENT_USER`),
  revokes everything from PUBLIC and the owner, grants USAGE to PUBLIC, and refuses to continue when a function in it belongs to no
  extension or pgcrypto is not a superuser's. `bootstrap-owner.sql` no longer grants on it. Every key-holder function already had
  `search_path = ''` and schema-qualified pgcrypto calls (operators then resolve in `pg_catalog` only). check.sql: 24 (owner a
  superuser, nobody else CREATE), 25 (every function and operator in `extensions` an extension's and a superuser's; the five pgcrypto
  names pgcrypto's; both extensions a superuser's), 29 (CREATE on `vault`: the key holder only); while 24 or 25 fails the Vault is
  not called (38). The migrations need no CREATE in `extensions`: all 69 applied as the owner (below).
- **SEC-2, the backup login.** `backup-login.sql`: no `pg_read_all_data`; SELECT through the NOLOGIN role `drishti_backup_reader`
  (tables and sequences of `public`, `auth`, `supabase_migrations`, the table `vault.secrets`), default privileges for later tables, no
  write, no `housekeeping_runs` grant; an existing login loses every other membership and direct grant. Migration
  `20261021000069_sec2_backup_reader` lets `privilege_violations()` accept that role's SELECT on the "read by the database and the
  service key only" tables (and reports anything else it gets); on the dev stack, where the role does not exist, the function returns
  what it returned before. check.sql 44 to 46 and 51.
- **SEC-3, TLS.** The DBA request (deployment-citykart section 6 item 2); check.sql 60 (`ssl` on) and 61 (every `pg_hba_file_rules`
  line for this database and a Drishti role: `hostssl`, `local` or `host` on loopback; no `trust`/`password`/`md5`/`ident`; no error).
- **SEC-4, event triggers.** check.sql stops before any DDL on ANY row of `pg_event_trigger` (FAIL 1) and, on PostgreSQL 17+, unless
  `event_triggers` is off for its session (FAIL 2). `bootstrap.sql` (twice: before and after `\connect`), `vault.sql` and
  `backup-login.sql` refuse without it. README: `$env:PGOPTIONS='-c event_triggers=off'` for every superuser step.
- **SEC-5.** The reviewer's scanner replaces the test (section 14), with a negative test for each evasion: quoted identifiers, a comma
  join, a DO block, a second `search_path`, a `$x$`-tagged DO block, `RESET ROLE`, `\connect` and an alias named like a schema.
- **SEC-6.** `vault._check_key(k)`: the key in use must decrypt the canary; `create_secret`, `update_secret` (when it writes a secret)
  and `rotate_key` call it first and raise otherwise.
- **SEC-7.** check 32 names every extra role granted to the key holder (and who granted it). The key path stays in `vault._key()`
  (README "Who can read NVR passwords" says why that does not matter).
- **SEC-8.** Migration `20261021000068_sec8_credential_binding`: the two credential readers refuse (and log `secret_not_bound`) when the
  NVR's `secret_id` does not name a secret called `recorder:<that NVR's id>`, and `recorder_secret_equals` compares only that secret. No
  session setting is involved. Dev stack: 231 of 231 recorders with a secret carry their own name.
- **SEC-9.** README "Who can read NVR passwords", copied into the DBA request (item 8).

Proof on the throwaway PostgreSQL 17 cluster (127.0.0.1:55440; `ssl = on` with a self-signed certificate made for this test; one
extra `hostssl` line). Exactly what was observed:

1. **Clean install** of a new database `ckdrishti_sec`: `bootstrap.sql` without `PGOPTIONS` refused ("event triggers are on for this
   superuser session", exit 3); with it, exit 0. `bootstrap-owner.sql` as the owner; schema `auth` copied from the earlier template
   with `pg_dump -n auth` (in place of Supabase Auth's first start, which is not re-run here); `bootstrap-owner-after-auth.sql`; the
   runner as `ckdrishti_owner`: 68 migrations, then 0069: "level 20261021000069". `backup-login.sql`; check.sql: `RESULT: every check
   passed`, one warn (`log_min_error_statement`), 24/25/29/37/44/45/46/51/60/61 ok, this session on TLS 1.3, privilege_violations()
   0 rows.
2. **SEC-1 attack**, as `ckdrishti_owner` (not a superuser): `ALTER SCHEMA extensions RENAME` "must be owner of schema extensions";
   a new `extensions.hmac` and `CREATE OR REPLACE` of pgcrypto's `hmac` "permission denied for schema extensions"; `DROP SCHEMA
   extensions` "must be owner"; `ALTER EXTENSION pgcrypto SET SCHEMA` "must be owner of extension pgcrypto"; a function in `vault`
   "permission denied for schema vault"; `vault._key()` "permission denied" (before and after an attempted `GRANT`); `SET ROLE
   drishti_vault_keyholder` refused. The owner still reads `vault.decrypted_secrets` (by design).
   Detection: a superuser granted CREATE on `extensions` to the owner and planted an owner-owned function there: check.sql 24 and 25
   FAIL and named both, 38 FAIL "not called"; `vault.sql` refused ("holds functions that belong to no extension") after revoking the
   owner's CREATE. After cleanup: every check passed.
   Upgrade: a database from the old template (schema `extensions` owned by `ckdrishti_owner`, owner may create: true, Vault version 3)
   after `vault.sql`: owned by `postgres`, owner may create: false, version 4.
3. **SEC-2**, as `ckdrishti_backup` (with `sslmode=require`): member of `drishti_backup_reader` only; `pg_authid` and `pg_shadow`
   "permission denied"; `INSERT INTO public.housekeeping_runs` "permission denied"; `vault._decrypt`, `vault._key` and
   `vault.decrypted_secrets` "permission denied"; reads `vault.secrets`, `auth.users`, `public.endpoint_credentials` and the
   migration table. The owner's planted trigger on `housekeeping_runs` (copying `pg_authid` into an owner table) never ran (0 rows);
   check 51 FAILed while it existed. `pg_dump -Fc` as the backup login: exit 0, 113 table-data entries (`vault.secrets`, `auth.users`,
   `endpoint_credentials` and `schema_migrations` among them).
4. **SEC-3**: a `host` line for `ckdrishti_owner` from 10.255.255.2 and a `hostssl ... md5` line: check 61 FAIL; removed: passed.
5. **SEC-4**, the reviewer's case (a superuser-owned `login` trigger calling an owner-replaceable function): check.sql WITHOUT
   `PGOPTIONS`: the trigger ran as `postgres` at connect (before any line of the script, as the review said), then check.sql stopped
   with FAIL 1 and FAIL 2. WITH `PGOPTIONS`: the trigger did not run (0 superuser rows), check.sql stopped with FAIL 1. Disabled
   trigger: FAIL 1. `vault.sql` and `backup-login.sql` without `PGOPTIONS` refused. A non-superuser connecting with it: "permission
   denied to set parameter". Dropped: every check passed.
6. **SEC-6**: another valid key in the key file: `update_secret` (new value), `create_secret` and `rotate_key` all raised "the key in
   use does not decrypt the canary secret (wrong key file?): nothing was written"; a name-only update worked. Right key back: the update
   wrote, the value read back, 2 of 2 secrets decrypted, check 38 ok.

Not proved: anything on a CityKart server; TLS with a real certificate and `verify-full` (the DBA's certificate); Supabase Auth's own
first start against the new bootstrap (its schema was copied). The folder remains DRAFT until the re-review.

## 16. Security re-review 1 (2026-12-04): R1-N1 to R1-N3

The re-review: `.superpowers/sdd/drishti2/dwsec-review.md` ("Security re-review 1").

- **R1-N1 (Critical), temporary types.** With `search_path = ''` PostgreSQL still searches the caller's temporary schema FIRST for
  type and relation names. `vault.sql` version 5 gives every function (the dynamic `_key()` of `rotate_key` included)
  `SET search_path = pg_catalog, pg_temp`: pg_temp named explicitly and last. Audit of every function owned by a role other than
  `ckdrishti_owner` on a fully migrated plain database: the 11 key-holder functions (now all set), and Supabase Auth's 4 invoker
  functions `auth.email/jwt/role/uid` (owner `drishti_auth`, not SECURITY DEFINER). **Corrected by security re-review 2 (R2-N1,
  section 17):** "they run with the caller's own rights" was the wrong conclusion. The caller is often one of the owner's SECURITY
  DEFINER functions (the migrations call `auth.uid()` 102 times and `auth.jwt()` 5 times), so these functions ran AS THE OWNER,
  and their owner `drishti_auth` (Supabase Auth's login) could replace them, or put a trigger on its own `auth.users`, and so run
  code as the owner. Section 17 gives Auth's objects to a role `drishti_auth` cannot become. bootstrap*.sql and backup-login.sql define no function; no migration gives a
  function to another owner. check.sql: 35 requires the setting on every vault function (and the Vault is not called otherwise), new
  26 FAILs on any SECURITY DEFINER function of a role other than the owner (outside pg_catalog and the extensions) whose search_path
  does not end with pg_temp, new 27 FAILs when a role other than the owner (and superusers) has TEMP on the database. The README
  sentence on the owner and the root key is corrected. A unit test checks every function of vault.sql.
- **R1-N2.** The take-back revokes everything on `extensions` from every grantee in its ACL (PUBLIC, the owner and any other), then
  gives USAGE to PUBLIC.
- **R1-N3.** `bootstrap.sql` A2b makes `drishti_backup_reader` as the superuser and refuses one that a non-superuser administers;
  `backup-login.sql` refuses such a reader before changing anything (and needs level 20261021000071); migration
  `20261021000071_r1n3_backup_reader_members`: `privilege_violations()` reports every member of the reader but one LOGIN role that is
  none of the application's roles, not a superuser, not ADMIN and has no member (and all of them when there are two or more).
- README: a forgotten `PGOPTIONS` means a login trigger has already run, and check.sql FAIL 1 is the detection; the backup login
  reads all of Supabase Auth's data (password hashes, two-step secrets, tokens): dumps that leave the server are encrypted.

Proof on the throwaway PostgreSQL 17 cluster (127.0.0.1:55440, TLS on). Exactly what was observed:

1. **R1-N1**, the reviewer's attack as `ckdrishti_owner` in one session (temporary domains `bytea`, `text`, `uuid` whose CHECK calls an
   owner function that records only who ran it and the value's length), then a read of `vault.decrypted_secrets` and a
   `create_secret`: on Vault version 4, 41 rows captured as `drishti_vault_keyholder`, seven of them 32-byte values (keys) and two
   64-character texts (the key file's text). After `vault.sql` version 5, the same steps: 0 rows; the read and the write still worked.
2. **R1-N2**: an owner-made role `x_evil` with CREATE and USAGE WITH GRANT OPTION on `extensions`: check 24 FAIL; after `vault.sql` the
   ACL was `postgres=UC/postgres =U/postgres`, `x_evil` could not create, check 24 ok.
3. **R1-N3**: the owner made `drishti_backup_reader` itself and granted it to `anon` WITH SET. `bootstrap.sql` for a new database
   refused ("administered by a non-superuser: ckdrishti_owner (ADMIN ...)"). After the owner dropped it, `bootstrap.sql` made it (no
   member; the owner then got "permission denied to grant role" and "permission denied to alter role"). On a fully migrated database,
   a reader the owner was given ADMIN on: `backup-login.sql` refused, nothing changed. `authenticated` made a member: `privilege_violations()`
   reported it (and the backup login, two members), check 46 FAIL.
4. **Fresh install** `ckdrishti_r2`: `bootstrap.sql`, `bootstrap-owner.sql`, schema `auth` copied from the template (in place of
   Supabase Auth's first start), `bootstrap-owner-after-auth.sql`, the runner as the owner: 71 migrations, level 20261021000071;
   `backup-login.sql`; check.sql `RESULT: every check passed` (one warn, `log_min_error_statement`; 26, 27, 35, 46 ok),
   privilege_violations() 0 rows. Negative: a superuser's `SECURITY DEFINER SET search_path = ''` function: check 26 FAIL; TEMP
   granted to `anon`: check 27 FAIL. `pg_dump -Fc` as `ckdrishti_backup` (`sslmode=require`) on that fully migrated database: exit 0,
   113 table-data entries.
5. Rollback dry runs of 0071 on the dev stack and on `ckdrishti_r2`: exit 0. The cluster was stopped.

Not proved: anything on a CityKart server; Supabase Auth's own first start on this bootstrap.

## 17. Security re-review 2 (2026-12-04): R2-N1 to R2-N3

The re-review: `.superpowers/sdd/drishti2/dwsec-review.md` ("Security re-review 2").

- **R2-N1 (Important): Supabase Auth's runtime login could run code as the application owner.** Ownership and runtime use are now
  separate, as for the application:
  - `bootstrap.sql` A2d (superuser) makes `drishti_auth_owner` (NOLOGIN) and `drishti_auth_migrator` (LOGIN, its only member,
    `ALTER ROLE ... SET role = drishti_auth_owner` so that what Auth's migrations create belongs to `drishti_auth_owner`); A3b makes
    schema `auth` owned by `drishti_auth_owner`. The guard refuses either role when a non-superuser administers it.
  - `bootstrap-owner.sql` no longer makes schema `auth` nor grants the owner SET on `drishti_auth`; `drishti_auth` is
    `LOGIN NOINHERIT BYPASSRLS` (Auth enables row-level security without policies on 16 of its tables; only their owner was exempt).
  - New `auth-ownership.sql` (superuser, after every `auth migrate`, one transaction, safe to repeat): everything in `auth` that
    another role owns goes to `drishti_auth_owner`; `drishti_auth` gets USAGE, SELECT/INSERT/UPDATE/DELETE on the tables, USAGE/
    SELECT/UPDATE on the sequences, EXECUTE; the owner gets DML, REFERENCES and TRIGGER (its foreign keys and
    `drishti_users_role_check`); default privileges FOR ROLE `drishti_auth_owner`; those of `drishti_auth` are removed.
    `bootstrap-owner-after-auth.sql` now only refuses (an older script that still runs it stops).
  - check.sql 70 to 75: the two roles (superuser-administered only), every object of `auth` owned by `drishti_auth_owner` (or a
    superuser), `drishti_auth` owns nothing (pg_shdepend), holds no role, no CREATE, no TRIGGER/REFERENCES/TRUNCATE, no table right
    outside `auth`; triggers and rules on Auth's tables: its foreign keys' internal triggers only plus the owner's
    `drishti_users_role_check`; exactly `auth.email/jwt/role/uid`, invoker, SQL, no setting, md5 of the body (carriage returns
    removed) as Supabase Auth v2.197.0 creates it. Check 26's comment now says what it does not cover (the code a definer calls).
  - Stricter than Supabase's model (there `supabase_auth_admin` owns its schema). The 107 `auth.uid()` / `auth.jwt()` calls are
    unchanged, so the plain-PostgreSQL and development stacks do not diverge.
  - **Runtime DDL**: Supabase Auth v2.197.0 runs none while it serves. Its source is not in the scratchpad; the binary's strings show
    one runtime DDL path, the index worker (`CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_users_email`, `idx_users_created_at_desc`,
    `idx_users_last_sign_in_at_desc`, `idx_users_name` on `auth.users`), switched on only by
    `GOTRUE_INDEX_WORKER_ENSURE_USER_SEARCH_INDEXES_EXIST`. Observed: with it unset (the rehearsal `auth.env` does not set it) and
    every statement logged, 60 s of `serve` sent only `SHOW max_connections`; with it set, the four `CREATE INDEX CONCURRENTLY`
    statements. It must stay unset.
- **R2-N2 (Minor)**: check 26 requires `search_path` to be exactly `pg_catalog, pg_temp` (was: any path ending with `pg_temp`).
- **R2-N3 (Minor)**: `bootstrap.sql` A2c makes the backup login NOLOGIN as the superuser; `backup-login.sql` refuses a login that a
  non-superuser created or administers (before any change), and removes every member of the login; check 44 FAILs when the login
  has a member or a non-superuser holds ADMIN on the login or the reader (44 to 46 are `warn` while the login is still bootstrap's
  NOLOGIN role with no membership).

Proof on the throwaway PostgreSQL 17 cluster (127.0.0.1:55440, TLS on), with the scratchpad's Supabase Auth v2.197.0 Windows build
(the rehearsal's `auth.exe`) really started. Exactly what was observed:

1. **Fresh install** `ckdrishti_r3`: `bootstrap.sql`, `bootstrap-owner.sql`, `auth migrate` as `drishti_auth_migrator` (75
   migrations, exit 0: every relation, function and type of `auth` owned by `drishti_auth_owner`), `auth-ownership.sql`, the
   runner as the owner (71 migrations, level 20261021000071; the committed files), `backup-login.sql`, check.sql: `RESULT: every
   check passed` (one warn, `log_min_error_statement`; 26, 44 to 46, 70 to 75 ok), privilege_violations() 0 rows.
2. **Supabase Auth serving as `drishti_auth`** (owns nothing), with `log_statement = ddl`: admin API user creation 200, password
   sign-in 200, `GET /user` 200, refresh 200, TOTP enrolment 200 and challenge 200 (two-step), sign-out 204; no error-level Auth
   log line; no DDL in the server log. (Before BYPASSRLS: "new row violates row-level security policy for table users", which is why
   the runtime login has it.)
3. **R2-N1 routes as `drishti_auth`**: `CREATE OR REPLACE FUNCTION auth.uid()`: "permission denied for schema auth"; `ALTER
   FUNCTION auth.uid() OWNER`: "must be owner of function uid"; a trigger function in `auth` or `public`: "permission denied for
   schema"; `CREATE TRIGGER ... ON auth.users` with an existing function: "permission denied for table users"; `ALTER TABLE`,
   `CREATE POLICY`, `CREATE RULE` on `auth.users`: "must be owner of table users"; `SET ROLE drishti_auth_owner`, granting it,
   changing the migrator's password: refused. `auth.uid()`'s body unchanged; its DML still works. As the application owner: SET ROLE
   / GRANT of `drishti_auth_owner` or the migrator, the migrator's password, creating in `auth`: all refused; it still reads
   `auth.users`.
4. **check.sql catches tampering** (planted as the superuser, then removed): a trigger on `auth.users` (74 FAIL), `auth.role()`'s
   body replaced by `drishti_auth_owner` (75 FAIL), `auth.email()` given to `drishti_auth` (72 and 73 FAIL), TRIGGER on
   `auth.sessions` and CREATE on `auth` granted to `drishti_auth` (73 FAIL); **R2-N2**: the reviewer's superuser definer with
   `search_path = public, pg_temp` (26 FAIL); **R2-N3**: ADMIN on the reader for the owner and `anon` made a member of the login
   (44 FAIL, also 43 and 46). After removal and `auth-ownership.sql` (which took `auth.email()` back): every check passed.
5. **R2-N3, the squat**: the owner made the backup login itself (`-v backup=ckdrishti_backup_sq`, LOGIN with a password).
   `backup-login.sql`: "Refused: the backup login ... is administered by a non-superuser ... ckdrishti_owner (ADMIN, granted by
   postgres)", exit 3, nothing changed (the login still had no membership); `bootstrap.sql` for the same database: refused, exit 3;
   check.sql 44 FAIL. `pg_dump -Fc` as `ckdrishti_backup` on `ckdrishti_r3`: exit 0, 113 table-data entries (27 in `auth`).
6. **An earlier install** (`ckdrishti_r2`, schema `auth` owned by `drishti_auth`): check.sql 72 and 73 FAIL; `bootstrap.sql` again,
   then `auth-ownership.sql` (40 ownership changes): every check passed, no default privilege of `drishti_auth` left; sign-in,
   refresh, two-step enrolment and challenge as `drishti_auth` all succeeded. `auth migrate` again as the migrator on both databases
   (an Auth upgrade with nothing new): exit 0.
7. Unit tests: `tests/unit/migration-runner.test.ts` (static shape of the four files and checks 26, 44, 70 to 75). The cluster was
   stopped.

Not proved: anything on a CityKart server; an Auth version upgrade that adds migrations (the migrator path is the same).

## 18. Security re-review 3 (2026-12-04): R3-N1 and the three notes

Verdict of re-review 3: safe for a supervised pilot. Fixed on the SQL side, proved on the throwaway PostgreSQL 17 cluster (port
55440 under the scratchpad, stopped afterwards; no CityKart server touched):

1. **R3-N1 (Minor)**: `bootstrap-owner.sql` made `drishti_auth`, so on PostgreSQL 16+ the owner held ADMIN on it and could grant it
   (DML on every Auth table, 11 of them without row-level security) to `anon` or to itself. Now `bootstrap.sql` makes it as the
   superuser (LOGIN, BYPASSRLS, `search_path = auth`), its admin guard covers it, `bootstrap-owner.sql` neither makes nor alters it
   (it refuses when it is missing), check 23 fails on any SET or INHERIT membership of the owner, check 73 fails on any member of
   `drishti_auth` and on a non-superuser holding ADMIN on it.
   - On the earlier layout (`ckdrishti_r3`): the owner's `GRANT drishti_auth TO anon WITH INHERIT TRUE` succeeded; check.sql 23
     FAIL ("drishti_auth (set)") and 73 FAIL ("has member anon, has member ckdrishti_owner ... ADMIN"). `bootstrap.sql` refused
     with the conversion step, exit 3. As the superuser, `REVOKE drishti_auth FROM ckdrishti_owner CASCADE`: 0 members left (the
     grant to `anon` went with it); then, as the owner, GRANT, `ALTER ROLE ... PASSWORD` and `SET ROLE drishti_auth` were all
     refused; `bootstrap.sql` again succeeded.
   - On a fresh install (`ckdrishti_r4`), as the owner: "permission denied to grant role "drishti_auth"", "permission denied to
     set role", "permission denied to alter role"; `drishti_auth` has 0 members.
2. **Check 75 on a converted install**: README says a FAIL there (or on 74) means rebuilding schema `auth` from a clean migrate,
   never updating the pin. Check 74 now also reports CHECK and other constraints, column defaults, index expressions and policies on
   Auth's tables that call a function outside `pg_catalog` (through `pg_depend`; cheap). A planted `CHECK (public.r4_evil(email))`
   on `auth.users` and a default `public.r4_evil_d()` on `auth.sessions.user_agent`: 74 FAIL naming both; removed: every check passed.
3. **Migrator login**: `bootstrap.sql` makes `drishti_auth_migrator` NOLOGIN and leaves its LOGIN state alone afterwards;
   `auth-ownership.sql` switches it off; check 71 warns while it can log in. With it NOLOGIN, `auth migrate` failed with "is not
   permitted to log in" (exit 1); switched on, migrate exit 0; after `auth-ownership.sql` it was NOLOGIN again. Switched on by hand:
   71 warn.
4. **Auth upgrades**: README "Upgrading Supabase Auth": migrate a throwaway cluster, list the `auth.*` bodies and triggers, review
   the difference, update the pins in a reviewed change, then production; a FAIL with the new pins on production means rebuild.
5. **Role `postgres`**: `bootstrap.sql` makes it NOLOGIN with no attribute and no privilege when no role of that name exists;
   check 76 accepts a superuser `postgres` (the DBA's, as on the usual Windows install and on this cluster: "superuser LOGIN") or
   that NOLOGIN role with no membership and no member, and FAILs otherwise (a non-superuser that can log in, or one another role
   holds or administers). No clash: no migration names `postgres` since P2 (0066), and `public.db_owner_role()` returns the owner of
   `public.organizations`.
6. **Fresh install `ckdrishti_r4`** (migrations of HEAD, 71 files, level 20261021000071): bootstrap, bootstrap-owner, migrator
   LOGIN, `auth migrate` as the migrator (exit 0), `auth-ownership.sql` (exit 0, migrator NOLOGIN), the runner, `backup-login.sql`,
   check.sql: "RESULT: every check passed" (one warn, 18, `log_min_error_statement`), 23 and 70 to 76 ok, `privilege_violations()` 0
   rows. Supabase Auth v2.197.0 served as `drishti_auth`: admin create user 200, password sign-in 200, `/user` 200, refresh 200,
   two-step enrolment and challenge 200, sign-out 204, no error line.
7. Tests: `tests/unit/migration-runner.test.ts` 38 passed; `tests/integration/access-model.test.ts` 26 passed (development
   database); lint and typecheck clean. The cluster was stopped.

Not proved: anything on a CityKart server; the scripts' side (switching the migrator's login on and off around `auth migrate`,
the runbook's steps) is DW-2's.

## 19. Security re-review 4 (2026-12-04): R4-N1, R4-N2 and the label of check 74

Verdict of re-review 4: safe for a supervised pilot, two Low items. Fixed on the SQL side and proved on the throwaway PostgreSQL 17
cluster (port 55440 under the scratchpad, database `ckdrishti_r4` of section 18, stopped afterwards; no CityKart server touched).
No real install of the earlier layout exists: R4-N1 protects future conversions only.

1. **R4-N1 (Low)**: settings the owner gave `drishti_auth` while it administered it survived the conversion. `bootstrap.sql` now
   removes every per-role setting of `drishti_auth`, `drishti_auth_migrator` and `drishti_auth_owner`, role-wide and in every
   database (`ALTER ROLE ... RESET ALL`, `ALTER ROLE ... IN DATABASE ... RESET ALL`), after its guard and before it sets its own
   again; its refusal message and the README say so. New check 77 FAILs on any setting of the three roles but `bootstrap.sql`'s
   role-wide ones.
   - The earlier layout rebuilt (the superuser gave the owner ADMIN on `drishti_auth`); as the owner,
     `ALTER ROLE drishti_auth IN DATABASE ckdrishti_r4 SET search_path = public, pg_catalog, auth` and a role-wide
     `statement_timeout`; as the superuser, a per-database `search_path` on `drishti_auth_owner` and `work_mem` on the migrator.
     A new `drishti_auth` session showed `public, pg_catalog, auth`. check.sql: 73 FAIL (the owner's ADMIN), 77 FAIL naming every
     setting.
   - `REVOKE drishti_auth FROM ckdrishti_owner CASCADE`, then `bootstrap.sql`: exit 0; `pg_db_role_setting` holds only
     `drishti_auth {search_path=auth, idle_in_transaction_session_timeout=60000}` and
     `drishti_auth_migrator {role=drishti_auth_owner, search_path=auth}`; a new `drishti_auth` session shows `auth`; every check
     passed.
2. **R4-N2 (Low)**: check 74 now also follows an operator to its function (`pg_operator.oprcode`) and reads the constraints of
   every domain an Auth column uses (directly, as an array element, or as the base of another domain; a recursive temporary view
   `pg_temp.drishti_auth_dom`, so the main view keeps the scanner's alias rules). Planted with a function in schema `zz`:
   `CHECK (email OPERATOR(zz.===) email)` on `auth.users` and a column of domain `zz.d1` (over `zz.d0 CHECK (zz.ok(VALUE))`) on
   `auth.sessions`: 74 FAIL, "constraint d0_check of domain zz.d0 (an Auth column uses it) calls zz.ok(text), constraint r5_op on
   table auth.users calls zz.eq(text,text) (operator zz.===(text,text))". Removed: every check passed.
3. **Cosmetic**: the detail of check 74 no longer repeats the kind ("constraint constraint ...", "default default value ...").
4. Tests: `tests/unit/migration-runner.test.ts` 41 passed (the reviewer's scanner of the superuser part included); lint and
   typecheck clean. The cluster was stopped.

Not proved: anything on a CityKart server.

Known residual after security re-review 5 (recorded in DW-2 fix round 3, documentation only):

- **R5-N1 (Low, accepted for the pilot; `dwsec-review.md`, "Security re-review 5")**: check 74 does not follow a domain used as an
  attribute of a composite type, nor one used as the element (subtype) of a range type, that an Auth column uses: the column's
  type is then not a domain, so `pg_temp.drishti_auth_dom` never reaches it, though its CHECK runs on insert. Only the table owner
  or a superuser can plant either, and on a converted install the planted function is still caught by check 73 or 75. No SQL
  change in DW-2; the fix, when it is made, follows `typrelid`'s attributes and `pg_range.rngsubtype` in that view.
