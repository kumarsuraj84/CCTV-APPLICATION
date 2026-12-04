# CityKart Drishti: deployment on CityKart servers (draft, not yet executed)

Written 2026-11-25. Nothing below has been installed or changed on any server.

## 1. Given by the owner

| Item | Value |
|---|---|
| Application server | 10.0.1.98 (`ckho-smallapps-srv`), folder `D:\Citykart_Applications\Citykart_Drishti_App` |
| Database server | 10.0.0.205 (`ckho-database-srv`), existing PostgreSQL, database `ckdrishti` |
| Storage (NAS) | `\\10.0.0.25\ckapplications_data\CKDRISHTI_DATA` |

No password belongs in this file or in the repository.

**Decision (owner, 2026-11-26):** deploy on the Windows servers above, using the existing PostgreSQL database `ckdrishti`. The Linux
host alternative is not taken.

**Decision (owner, 2026-12-04):** Drishti gets its OWN PostgreSQL instance on 10.0.0.205 (a separate Windows service and data
folder, its own port), holding the database `ckdrishti`. Reason (docs/drishti/winpg-proof.md section 9, risks 1, 2, 4): the API roles
(`anon`, `authenticated`, `service_role`, `authenticator` and the service roles) are server-wide and could clash with other
applications; only that instance's superusers can read the Vault key file (Windows administrators of 10.0.0.205 still can); the version can be 16 or later
whatever the shared server runs. It needs its own backups.

The owner states that the NAS is accessible from 10.0.1.98 and from 10.0.0.205 (not verified here).

## 2. Checked on 2026-11-25 (ping and port tests from the development PC, no sign-in to the servers)

| Check | Result |
|---|---|
| App server | answers; looks like Windows; Caddy already serves ports 80/443 (redirects to 8081) |
| Database server | answers; looks like Windows; port 5432 open from the development PC (not yet tested from the app server) |
| NAS | port 445 open; the share and folder were **not visible** to the development PC's Windows user (rights or name: unknown) |

## 3. What the application needs and plain PostgreSQL does not give

Counted in `supabase/migrations` and `lib`, `app`, `services`: the app uses the data API (`.from()` / `.rpc()`, several hundred calls),
the Supabase sign-in service (password, two-step codes, user administration; tables `auth.users`, `auth.sessions`, `auth.mfa_factors`,
`auth.refresh_tokens`) and Supabase Vault for NVR passwords (`vault.create_secret`, `vault.update_secret`, `vault.secrets`,
`vault.decrypted_secrets`). It does not use Supabase Storage or Realtime. Extensions: `supabase_vault`, `btree_gist`, and `digest` from
`pgcrypto`.

| Part | On this layout | Status |
|---|---|---|
| Data API (PostgREST) | official Windows x64 program (release v16.6 seen), a service on the app server | not tried |
| Sign-in service (Supabase Auth) | **no official Windows build** (release v2.198.0 assets seen); build from source for Windows, or run the Linux build under WSL2 with Docker Engine | unproven: the main risk |
| Vault | **no documented Windows support** (C extension, needs libsodium); replace the four `vault` objects with a compatible layer on `pgcrypto`, encryption key kept outside the database, security reviewed | drafted (`deploy/windows/postgres/vault.sql`, DW-1: key rotation, constant-time check); proved on a throwaway cluster on the development PC only; DRAFT, NOT REVIEWED |
| Roles and schemas | `anon`, `authenticated`, `service_role`, `authenticator` and the service roles are server-wide in PostgreSQL | check for clashes with other applications on 10.0.0.205 |
| Backups | `backup.ps1` Direct mode plus a copy to the NAS; the key copy encrypted and kept apart from the dumps | script change needed |

The supported alternative (runbook `runbooks/windows-services.md` section 1) remains a Linux host running self-hosted Supabase.

## 4. Folders on the application server

`InstallRoot = D:\Citykart_Applications\Citykart_Drishti_App` (releases, service host, config, data, logs under it). The install refuses
an existing folder not owned by SYSTEM, the Administrators or TrustedInstaller, and locks it. Releases, configuration and logs stay on the
local disk; the NAS receives backups (and, once built, exports). Camera recordings stay on the NVRs: Drishti does not record video.
A Windows service's network access to the NAS needs an account the NAS accepts (a named account, or the computer account when the NAS is
domain-joined).

## 5. Needed before an install

1. Database administrator: PostgreSQL version; a login owning `ckdrishti` with `CREATEROLE`; `pgcrypto` and `btree_gist` available;
   connections from 10.0.1.98 allowed; who backs the server up.
2. NAS: confirm the exact path; the account that may write to it.
3. App server: Windows version, CPU, memory, free space on D:, the other applications and who manages the existing Caddy.
4. A host name and HTTPS certificate for Drishti.
5. App server reaches the NVRs (RTSP and web port) over the VPN.
6. Location list, view-only NVR users, the pilot location, an administrator to run the install.

## 6. Request to the database administrator (separate instance)

1. A new PostgreSQL instance, version **16 or later** (17 preferred, matching the proof), on 10.0.0.205: its own Windows service,
   data folder and port (for example 5433), UTF-8, time zone Asia/Kolkata, with the contrib extensions `pgcrypto` and `btree_gist`.
2. Network, with TLS (security review 1, SEC-3: NVR passwords and the sign-in traffic cross the routed network between the two
   servers, and the password-based login protects only the login itself):
   - a server certificate for this instance whose name is the name or address the app server connects to (10.0.0.205 or its DNS
     name), from CityKart's own certificate authority if there is one (we need that CA's certificate, not its key), and in
     `postgresql.conf`: `ssl = on`, `ssl_cert_file` / `ssl_key_file` (the key readable by the service account only),
     `ssl_min_protocol_version = TLSv1.2` or higher;
   - `pg_hba.conf`: the app server only, over TLS only:
     `hostssl ckdrishti ckdrishti_owner,authenticator,drishti_auth,drishti_auth_migrator,ckdrishti_backup 10.0.1.98/32 scram-sha-256`
     (`drishti_auth_migrator`: Supabase Auth's migrations, run from the app server at install and upgrades), and NO `host`
     (non-TLS) line that lets 10.0.1.98 or any other address reach `ckdrishti`; `host` lines on the loopback address
     (127.0.0.1/32, ::1/128) are allowed for the DBA's own work on the server;
   - superuser logins only from the server itself (`host all postgres 127.0.0.1/32 scram-sha-256`), with a long random password
     (security review 1, SEC-2: a stolen password verifier must not be crackable);
   - the Windows firewall rule for that port, from 10.0.1.98 only.
   check.sql (item 4) FAILs when `ssl` is off (check 60) or when a `pg_hba.conf` line for this database and a Drishti role is
   not `hostssl` (or loopback `host`), or uses `trust`, `password`, `md5` or `ident` (check 61). The Drishti
   services connect with `sslmode=verify-full` and the CA certificate.
3. Logging. NVR passwords reach the database as function arguments, through the data API as bind parameters, which PostgreSQL writes
   into its log with slow, sampled or failing statements. In `postgresql.conf` of this instance, and with NO per-role or per-database
   override (`ALTER ROLE ... SET` / `ALTER DATABASE ... SET`, table `pg_db_role_setting`) for the database `ckdrishti` or any Drishti
   role (`ckdrishti_owner`, `drishti_vault_keyholder`, `authenticator`, `anon`, `authenticated`, `service_role`, `drishti_auth`,
   `drishti_auth_owner`, `drishti_auth_migrator`,
   `app_web`, `media_service`, `monitor_worker`, `video_gateway`, `agent_service`, `fleet_signer`):
   - `log_statement` = `none` or `ddl` (never `mod` or `all`);
   - `log_parameter_max_length` = `0` and `log_parameter_max_length_on_error` = `0` (no bind parameters in any log line);
   - `log_min_duration_statement` = `-1`, `log_min_duration_sample` = `-1`, `log_transaction_sample_rate` = `0` (no slow or sampled
     statement logging; if the DBA needs it, the two parameter lengths above must stay 0);
   - `log_min_error_statement` = `panic` preferred (the text of failing statements; parameters are already covered by the line above);
   - `auto_explain` not loaded (`shared_preload_libraries`, `session_preload_libraries`, `local_preload_libraries`), or loaded with
     `auto_explain.log_parameter_max_length` = `0`;
   - `debug_print_parse`, `debug_print_rewritten` and `debug_print_plan` = `off` (a printed plan shows the bound values, passwords
     included, whatever the parameter lengths above).
   The read-only `deploy/windows/postgres/check.sql` (item 4) checks all of these, overrides included (checks 11 to 19), not only the
   values of the session that runs it.
3b. No event triggers in the database `ckdrishti` (security review 1, SEC-4): an event trigger runs its code with the rights of
   the superuser who fires it (a login trigger, PostgreSQL 17+, at every superuser connection). Drishti needs none. Every superuser
   step of the install, the checks, a key rotation and a restore runs with `$env:PGOPTIONS='-c event_triggers=off'` (PostgreSQL
   17+; `deploy/windows/postgres/README.md`); `bootstrap.sql`, `vault.sql`, `auth-ownership.sql` and `backup-login.sql` refuse to run
   without it, and check.sql stops (FAIL 1 and 2) when the database has any event trigger or the setting is not off.
4. The superuser runs `deploy/windows/postgres/bootstrap.sql` (DRAFT, NOT REVIEWED until the review in docs/drishti/winpg-proof.md
   section 8): it creates `ckdrishti_owner` and the database `ckdrishti` in this instance. If `ckdrishti` was already made in the
   SHARED instance, it is not used for Drishti. The whole install order (bootstrap, Supabase Auth, the migrations with
   `scripts/db-migrate.mjs`, then the read-only `check.sql` the superuser runs) is in `deploy/windows/postgres/README.md` (DRAFT). `bootstrap.sql` also makes the
   server-wide roles `drishti_vault_keyholder` and `drishti_backup_reader` as the superuser, before the application owner can log in
   (security re-review 1, R1-N3), and also (security re-review 2, R2-N1 and R2-N3) the backup login `ckdrishti_backup` (NOLOGIN until
   `backup-login.sql`), `drishti_auth_owner` (owns Supabase Auth's schema `auth`; nobody logs in as it), `drishti_auth_migrator`
   (the login for Supabase Auth's migrations only; its password is the DBA's, set with `\password drishti_auth_migrator` and typed
   for each `auth migrate`, never stored in `auth.env`; NOLOGIN except during a migrate: the superuser runs
   `ALTER ROLE drishti_auth_migrator LOGIN` before it and `NOLOGIN` after it, even when it fails) and, since security re-review 3
   (R3-N1), Supabase Auth's runtime login `drishti_auth` (the superuser sets its password with `\password drishti_auth`; it goes into
   `auth.env`). After each `auth migrate` the superuser runs `auth-ownership.sql`. If one of these roles already exists on the
   instance and a non-superuser administers it, bootstrap.sql refuses: tell us before dropping it. Supabase Auth's migrations also
   need a role named `postgres`: the usual superuser of a Windows install is it; on an instance without one, bootstrap.sql makes a
   `postgres` role that cannot log in and holds nothing (check 76). Do not make `postgres` a non-superuser that can log in.
5. The Vault key file (64 hex characters), readable only by this instance's service account, and an encrypted copy kept apart
   from the database backups.
6. Backups of this instance (who, how often, where on the NAS) and the restore owner (restores need a superuser).
7. Tell us: the port, the PostgreSQL version, the key file path, and the CA certificate (or the server certificate) the app server checks. Passwords are set with `password` and never sent by chat.
8. Who can still read NVR passwords (security review 1, SEC-9; the full text is in `deploy/windows/postgres/README.md`, "Who can
   read NVR passwords"):
   - the application owner login `ckdrishti_owner` and the Drishti services, by design (the Vault decrypts for them; they never
     get the root key);
   - a DBA with a superuser login (can read the key and change any function);
   - a Windows administrator of 10.0.0.205 (the key file, the data folder, the PostgreSQL programs and `pgcrypto.dll`, the
     service's memory, any log);
   - NOT Supabase Auth's runtime login `drishti_auth` (its password is in `auth.env` on the app server): it owns nothing in the
     database since security re-review 2 (R2-N1), so it can no longer run code as the application owner; the migration login
     `drishti_auth_migrator` can (it becomes the owner of Auth's objects): keep its password like the owner's;
   - whoever holds a database backup AND a copy of the key file. The backup login alone reads NVR ciphertext only, and no password
     verifier of a database role (it is not a member of `pg_read_all_data`: `backup-login.sql`), but it reads ALL of Supabase Auth's
     data: the users' password hashes, two-step secrets, sessions and refresh tokens. So every dump that leaves the server is
     encrypted, and the backup login's password file is kept like a secret.
   Keep the superuser and administrator accounts few, and the key-file copy apart from the dumps.
