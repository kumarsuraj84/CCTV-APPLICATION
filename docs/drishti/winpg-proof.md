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
- Home-made crypto composition in PL/pgSQL (pgcrypto primitives, encrypt-then-MAC, HMAC key derivation). Reviewed only by its author;
  the MAC comparison is not constant-time (a remote timing attack through SQL is not realistic, but it is not best practice).
- One root key, no rotation function yet (rotation = decrypt all and re-encrypt under a new file in one transaction; not written).
- Plaintext passes as a function argument: `log_statement = all` or `auto_explain` with parameters on the shared server would log NVR
  passwords (equally true on Supabase). The DBA must keep `log_statement` at `none`/`ddl` for these roles.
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
| 1 | inal-cleanup-db Y-R1 (1) | the test expects the audit row to name the role postgres; here the owner is ckdrishti_owner (patch P2) | proof setup: test fixture names Supabase's owner |
| 2 | inal-fix-y-db M-3 (1) | its psql session (as the owner) runs SET ROLE authenticated; Supabase's postgres is a member of the API roles, ckdrishti_owner is not (only ADMIN, by design) | proof setup; a test-only need (grant the owner SET on the API roles in a TEST database) |
| 3 | ccess-migration "revoked grant stays revoked ... for everybody" (1) | ccess_migrate_legacy_test refuses ("visible stores would change for person ...") because of a person left behind by the first, interrupted run of the day before | proof setup (left-over test data) |
| 4 | contract-p2-5b stale-name scan (1), p2-5c-2-import same scan (1) | inventory_stale_name_scan() names mon_window_create, mon_worker_apply, mon_worker_snapshot (M-1 central monitoring) | **the same on the dev Supabase database** (read-only check): a repository issue of M-1, not of this layout |
| 5 | contract-p2-5b code guard (1) | the grep of application code for the legacy shape finds one hit | not database related (reads the copy's source); same cause expected on the dev stack |
| 6 | entry-points playback, fast playback, separate counts (3) | the fast-playback stream answers 502 through the fake go2rtc/remux path | **not explained yet**; repeated once with the same result; may be the test environment (fakes, no .env.local values such as DEMO_VIDEO), may be real |
| 7 | 
vr-login-state-db "a new saved password starts again at once" (1) | the login gate answers differently after a new password is saved (expected efused) | **not explained yet**; repeated once with the same result; touches the saved-login version kept with the Vault secret, so it may be a real difference of the Vault layer (to check first) |

Not run: ackup-restore.test.ts (dev container hard-coded; section 7 is the manual equivalent), unit tests, 
pm run dev against the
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
| Review and finish `deploy/windows/postgres/*.sql` (DRAFT now): key rotation function, the key file ACL steps, a check script for the DBA | 1.5 |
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
