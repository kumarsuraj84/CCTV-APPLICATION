# Runbook: installing CityKart Drishti on CityKart's servers (DW-2)

**DRAFT, NOT RUN ON A CITYKART SERVER.** Written 2026-12-04 with DW-2. Every step below was rehearsed only on the development PC, on a
throwaway PostgreSQL 17.10 cluster (section 8 says exactly what was and was not rehearsed). The database files
(`deploy/windows/postgres/`) are still drafts awaiting the security review (`deploy/windows/postgres/README.md`). Do not start before
the owner inputs of section 7 are given and that review is done.

| Server | Role | Address |
|---|---|---|
| Database server | Drishti's OWN PostgreSQL 16+ instance (own Windows service, data folder and port), database `ckdrishti` | 10.0.0.205 |
| App server | the six Drishti services, the existing Caddy (80/443) | 10.0.1.98, `D:\Citykart_Applications\Citykart_Drishti_App` |
| NAS | backup copies | `\\10.0.0.25\ckapplications_data\CKDRISHTI_DATA` |

No password is ever written in this file, a ticket, a chat, a command line or the repository. Passwords are typed (`\password` in
psql, `Read-Host -AsSecureString` in PowerShell) or generated into locked files by the scripts.

## 1. What runs where

On the **app server**, six Windows services under the Drishti service host, each under its own virtual account
(`NT SERVICE\<name>`), started in this order and stopped in reverse:

| Service | Program | Listens on |
|---|---|---|
| DrishtiPostgrest | PostgREST 16.4 for Windows (`postgrest\postgrest.exe` with six PostgreSQL 17.10 DLLs beside it) | 127.0.0.1:3221 |
| DrishtiAuth | Supabase Auth v2.197.0, Windows build (`auth\auth.exe`, `deploy/windows/auth/README.md`) | 127.0.0.1:3222 |
| DrishtiGo2rtc | go2rtc 1.9.9 | loopback |
| DrishtiWorker | the monitoring worker (Node) | none |
| DrishtiGateway | the video gateway (Node) | 127.0.0.1:3412 |
| DrishtiWeb | the web app (Next.js) | 127.0.0.1:3212 |

The **existing Caddy** of the app server (another team's, 80/443) gets one import line for `drishti.caddy` (step A7): the public
Drishti site (`https://<host>/` to 3212, `/g/*` to 3412; `/auth/v1` and `/rest/v1` answer 404) and the loopback API site
`http://127.0.0.1:3220`, which stands in for Supabase's Kong (`/auth/v1/*` to 3222, `/rest/v1/*` to 3221). The app's server code
uses `SUPABASE_URL = NEXT_PUBLIC_SUPABASE_URL = http://127.0.0.1:3220`; no browser code calls Supabase. Why the API site does not
check the `apikey` header: the comment at the top of `deploy/windows/caddy/drishti.caddy`.

**Where the program files come from.** Nothing is downloaded by a script. An administrator puts checked copies into
`DataServices.ApprovedDir` (step A4); `update.ps1` copies each into place only when its SHA-256 equals the pin in the configuration
(`deploy/windows/drishti.config.citykart.example.psd1`), keeps the previous file as `.previous` and puts it back on a roll back.

| File (below ApprovedDir and InstallRoot) | Source | SHA-256 |
|---|---|---|
| `postgrest\postgrest.exe` | PostgREST v16.4 release `postgrest-v16.4-windows-x86-64.zip` (15073226 bytes, SHA-256 `29a5b56e5a09b7168bb552ef14aa7ade40bf0a81dd0687cffa86610187b89d78`) | `c4155000dfb0befb59215b65d61a621bbaea1515f36a6e758fc504c7ca0dcbee` |
| `postgrest\libpq.dll` | PostgreSQL 17.10 for Windows x64 (EDB installer), its `bin` folder | `66859f7f4b0eeb5ce50b7df8aaabb0b92c2073f584f49f15a3101f5fba167113` |
| `postgrest\libssl-3-x64.dll` | same | `0da042f7021d8910966643c1c7da86d7bb555eb1aca0fbaaaad9a30d95187dc1` |
| `postgrest\libcrypto-3-x64.dll` | same | `ef9cfc17dc0069ea86fcc731305f61540aab8078178006c62b58df729ee1f417` |
| `postgrest\libintl-9.dll` | same | `1125ac8dc0c4f5c3ed4712e0d8ad29474099fcb55bb0e563a352ce9d03ef1d78` |
| `postgrest\libiconv-2.dll` | same | `3ee9786ab3eb8dfd791bdbd17c7e791dbe025734befcded0ee4170e1089f79df` |
| `postgrest\libwinpthread-1.dll` | same | `ffe2d56375bb4e8bdee9037df6befc5016ddd8871d0d85027314dd5792f8fdc9` |
| `auth\auth.exe` | built by `deploy/windows/auth/build-auth.ps1` (recipe and inputs: `deploy/windows/auth/README.md`) | `0d935fc253bba954b72a015ddffb0b7f623996ace9e1221a8f678916498f5d2d` (the proof build; a rebuild is not proven to give the same bytes: pin the hash of the build you approve) |

The DLLs are libpq and what it loads; PostgREST finds them beside its program (the service's PATH has no PostgreSQL folder). The
same PostgreSQL 17.10 `bin` also gives `psql.exe` and `pg_dump.exe` / `pg_restore.exe` on the app server (`Database.PgBin`).

## 2. Before you start (checks, nothing changed)

1. The owner inputs of section 7 are written down (not the passwords).
2. From the app server: `Test-NetConnection 10.0.0.205 -Port <Drishti instance port>` succeeds; `Test-Path \\10.0.0.25\ckapplications_data\CKDRISHTI_DATA`
   is true when signed in as the backup account (step A10).
3. `D:\Citykart_Applications\Citykart_Drishti_App` does not exist, or is empty and belongs to the Administrators.
4. Ports 3212, 3220, 3221, 3222, 3412 are free on the app server: `Get-NetTCPConnection -State Listen | Where-Object LocalPort -in 3212,3220,3221,3222,3412` prints nothing.
5. The existing Caddyfile is saved (a copy with the date) and `caddy validate` passes on it as it is.
6. The Windows lab suite has passed on the app server (`windows-services.md` section 7.0).

## 3. Database server (the DBA, 10.0.0.205)

Follow `deploy/windows/postgres/README.md` ("Install order"); in short. Every superuser step (D1, D5, D6, and later `vault.sql`
and `vault.rotate_key`) runs in a session with `$env:PGOPTIONS = '-c event_triggers=off'` on PostgreSQL 17+ (security review 1,
SEC-4: an event trigger, also a login trigger, made by the database owner would otherwise run with the superuser's rights), removed
afterwards (`Remove-Item Env:PGOPTIONS`); never in the owner's session (D2, D3, D4). The scripts set it themselves for the superuser
login only.

- **D0 TLS** (DW-2 security round): the server listens with `ssl = on`, a server certificate whose name includes `10.0.0.205` (the
  name the app server connects to), signed by a CA the DBA keeps; `pg_hba.conf` has `hostssl` (not `host`) lines for the app
  server's address and the Drishti logins, the migration login of Supabase Auth included (security fix round 3):
  `hostssl ckdrishti ckdrishti_owner,authenticator,drishti_auth,drishti_auth_migrator,ckdrishti_backup 10.0.1.98/32 scram-sha-256`
  (`deployment-citykart.md` section 6), and no `host` line for them. The DBA gives the CA's certificate (PEM, public) to the app server administrator, who
  puts it at `Database.CaFile` (`config\db-ca.crt`). Check from the app server: `$env:PGSSLMODE='verify-full';
  $env:PGSSLROOTCERT='<CaFile>'; psql -h 10.0.0.205 -U ckdrishti_owner -d ckdrishti -c "select ssl from pg_stat_ssl where pid =
  pg_backend_pid()"` prints `t`.

- **D1** (superuser) the key file, then `bootstrap.sql` (owner login `ckdrishti_owner`, database `ckdrishti`, Vault key holder,
  extensions, Vault replacement, Supabase Auth's owner role `drishti_auth_owner`, its migration login `drishti_auth_migrator` and
  its runtime login `drishti_auth`, made by the superuser so the application owner never administers them; security re-review 3);
  `\password ckdrishti_owner`, then `\password drishti_auth_migrator` (the DBA's password, typed for each `auth migrate`, never in
  `auth.env`; the login stays NOLOGIN except while a migrate runs: `AuthMigrate` switches it on and off again). The superuser also
  sets `\password drishti_auth` (Supabase Auth's runtime login), typing the value of `auth.env` (`GOTRUE_DB_DATABASE_URL`) once the
  app server has generated it in step A5 (same screen-sharing rule as D3).
  **The role `postgres`**: either the DBA's own superuser (the usual Windows case) or the NOLOGIN role without attributes that
  `bootstrap.sql` makes when none exists (Supabase Auth's migrations grant to a role of that name). Never a non-superuser that can
  log in: check 76 fails on one.
- **D2** (owner) `bootstrap-owner.sql`. The password of `authenticator` is set in step D3, after the app server has generated it
  (`drishti_auth`'s is the superuser's, D1).
- **D3** (owner, after step A5) `\password authenticator`, typing the value the app server
  administrator reads from `postgrest.env` (`PGRST_DB_URI`) on the app server's screen (and, as the superuser, `\password drishti_auth` from `auth.env`'s `GOTRUE_DB_DATABASE_URL`, D1)
  (shared screen or both people at the console; never sent).
- **D4** (owner, after step A6) the runner: `node scripts\db-migrate.mjs --psql <PgBin>\psql.exe --dry-run`, then without
  `--dry-run` (from the release folder on the app server, as in README step 5). It must end at the release's level.
- **D5** (superuser, after D4: it refuses below migration level 20261021000071) `backup-login.sql` with `-v owner=ckdrishti_owner
  -v backup=ckdrishti_backup`, then `\password ckdrishti_backup` (the backup login: reads everything with row-level security
  bypassed, writes nothing, cannot decrypt an NVR password; each good backup is recorded for the Health page through the API as
  `service_role`, function `backup_run_record`, audited as `backup_recorded`).
- **D6** (superuser) `check.sql -v owner=ckdrishti_owner -v backup=ckdrishti_backup` must end `RESULT: every check passed` (a warning for
  `log_min_error_statement` is expected unless the DBA lowers it).

**Check:** `check.sql` passes. **Roll back:** before the app server has used the database: `DROP DATABASE ckdrishti` and the roles
(README), then start again at D1.

## 4. App server (an administrator, elevated PowerShell, 10.0.1.98)

Run the scripts from the release folder until step A6 has made `<InstallRoot>\scripts`, from there afterwards. Read every `-WhatIf` /
`-DryRun` plan before the real run.

- **A1 Folders and prerequisites.** Node.js (the release's version) at `C:\Program Files\nodejs`, Git, PostgreSQL 17.10 client
  programs (section 1). Create `D:\Citykart_Applications\Citykart_Drishti_App` as an administrator (so it belongs to the
  Administrators). Check: `(Get-Acl <folder>).Owner` is `BUILTIN\Administrators`.
- **A2 The release.** A checkout of the tag the owner approved (or a release folder built on a build computer), its SHA-256 checked,
  `Unblock-File` (`windows-services.md` section 4, "Before you start").
- **A4 The approved program files.** Put the eight files of section 1 into `<InstallRoot>\approved\postgrest\` and
  `<InstallRoot>\approved\auth\` ONLY, each checked: `(Get-FileHash <file> -Algorithm SHA256).Hash` equals the pin. Never copy
  them into `<InstallRoot>\postgrest\` or `<InstallRoot>\auth\` by hand (fix round 1, review DW2-R6): step A6 makes and locks
  those folders first, then copies the files in from `approved\` and checks every pin; it refuses a file that is not the pinned one
  (also one changed in `approved\` before A6) and any other file in those folders. The same rule as for `go2rtc.exe`
  (`windows-services.md` step 1: only into the folder the install has made and locked).
- **A5 The env files.** `$env:DRISHTI_JWT_SECRET` is NOT used here: the JWT secret is generated.
  ```
  node scripts\gen-secrets.mjs --production --data-services --out-dir D:\Citykart_Applications\Citykart_Drishti_App\config `
    --db-host 10.0.0.205 --db-port <port> --db-name ckdrishti `
    --db-ca-file D:\Citykart_Applications\Citykart_Drishti_App\config\db-ca.crt --public-url https://<host>
  ```
  `--db-ca-file` (the CA file of step D0) is required for a database server that is not this machine: both database addresses get
  `sslmode=verify-full&sslrootcert=<it>`, so PostgREST and Auth use TLS and check the server's certificate and name.
  It writes `web.env`, `worker.env`, `gateway.env`, `go2rtc.env`, `postgrest.env`, `auth.env` (locked before a secret goes in; it
  prints names only): the JWT secret, the anon and service_role keys, the per-service keys, the API address `http://127.0.0.1:3220`,
  and new passwords for `authenticator` and `drishti_auth`. Now the DBA does D3. Check: six files, `drishti-services.ps1 -Action Audit`
  after A6 reports them as secrets readable by their own service only.
- **A3 The configuration (after A5; fix round 1, review DW2-R9).** `node scripts\gen-secrets.mjs` in step A5 creates `<InstallRoot>\config` locked; now copy
  `deploy\windows\drishti.config.citykart.example.psd1` into it as `drishti.config.psd1` and fill the `<...>` (the Drishti instance's
  port, the host name). Check: `Read-DrishtiConfig` / `Assert-DrishtiConfigConsistent` pass (the install's `-WhatIf` runs them).
- **A6 The services.** `.\deploy\windows\drishti-services.ps1 -ConfigPath <config> -Action Install -WhatIf`, then without `-WhatIf`
  (folders made and locked, then the pinned program files copied from `approved\` into the locked program folders and every pin
  checked, the scripts copied to `<InstallRoot>\scripts`, the host compiled, six services created, stopped; the service host checks
  the pins again before every start of PostgREST and Auth, and `-Action Start` and `-Action Audit` check them too). Then the
  sign-in service's tables (security fix rounds 3 and 4): `<InstallRoot>\scripts\drishti-services.ps1 -Action AuthMigrate` with,
  set in this session only, `$env:DRISHTI_AUTH_MIGRATOR_PASSWORD` (the DBA types the password of `drishti_auth_migrator`) and
  `$env:DRISHTI_DBA_PASSWORD` (the superuser, `Database.RestorePasswordEnv`): as the superuser with event triggers off
  `ALTER ROLE drishti_auth_migrator LOGIN`, then `auth.exe migrate` as `drishti_auth_migrator`, then `ALTER ROLE drishti_auth_migrator
  NOLOGIN` (always, also when the migrate fails), then (only after a good migrate) `auth-ownership.sql`. The migrate gets (the
  other settings from `auth.env` in its own environment; `auth.env` itself holds only the runtime login `drishti_auth` and never
  turns on Auth's index worker); `auth-ownership.sql` runs as the superuser with event triggers off (Auth's objects to
  `drishti_auth_owner`, DML-only rights for `drishti_auth`). `bootstrap-owner-after-auth.sql` is no longer run (it only refuses).
  Remove both variables afterwards. `update.ps1` does the same when `auth.exe` changes (it refuses before anything changes unless
  both are set). Then the DBA does D4, D5 and D6. Check: `-Action Audit` says `access rules: ok`.
- **A7 Caddy.** Copy `deploy\windows\caddy\drishti.caddy` to `D:\Citykart_Applications\Citykart_Drishti_Caddy\` (with `certs\` and
  `logs\`, rights as in the file's header), replace `drishti.citykart.example` and the certificate paths, add the one `import` line
  at the end of the existing Caddyfile, `caddy validate`, then the reload their service uses. Check: `https://<host>/` answers (502
  until A8 is fine), `https://<host>/auth/v1/health` and `/rest/v1/` answer 404, the other applications still answer.
- **A8 First start and the first release.** `-Action Start -Service DrishtiPostgrest`, then `DrishtiAuth`, then `DrishtiGo2rtc`;
  check `Invoke-WebRequest http://127.0.0.1:3220/auth/v1/health` (200) and that `http://127.0.0.1:3220/rest/v1/organizations` without a
  key is refused (401). Then `<InstallRoot>\scripts\update.ps1 -SourcePath <release> -DryRun` and without `-DryRun`, with the
  restore login's password set in this session for the WHOLE update (fix round 1, review DW2-R4: the preflight refuses unless a roll
  back could restore the database, so it connects as `postgres` once, read only):
  `$env:DRISHTI_DBA_PASSWORD = [Net.NetworkCredential]::new('', (Read-Host -AsSecureString 'postgres password')).Password` and
  `$env:DRISHTI_OWNER_PASSWORD` the same way (and, when the release changes `auth.exe`, `$env:DRISHTI_AUTH_MIGRATOR_PASSWORD`: the
  update refuses before anything changes without it); when update.ps1 has ended,
  `Remove-Item Env:DRISHTI_DBA_PASSWORD, Env:DRISHTI_OWNER_PASSWORD, Env:DRISHTI_AUTH_MIGRATOR_PASSWORD -ErrorAction SilentlyContinue` and close the window
  (`windows-services.md` step 8; in Runner mode it finds nothing to apply after D4 and marks the database as a production one with the
  owner's login). Pilot without monitoring: `WorkerExpected = $false` (section 7, the pilot decision). Check: `-Action Status`, then
  the Health page after A9.
- **A9 The first super administrator.** `node scripts\create-first-admin.mjs --env-file <config>\web.env --email <owner input>
  --name "<name>"` (the organisation CityKart is created). It claims the first super administrator in the database first (migration
  20261021000070: never two); a run that stopped half way is completed by running the same command again (with the same address; a
  new one-time password while the person has not chosen their own); another address, or a super administrator that exists already,
  is refused. It prints a one-time password ONCE: hand it over in person. At the first sign-in the person chooses their own password, then sets up the two-step code (`/mfa/enrol`).
  Check: sign-in with the code works; Admin > Health shows every check OK (or the expected pilot warnings).
- **A10 The data.** The location list with the application's import (Admin > Import; `admin-guide.md`), then each pilot NVR's login
  again (the view-only users of section 7): Admin > Locations > the NVR > Save, then "Test connection" and "Find cameras". The
  current Supabase database is NOT moved (`deploy/windows/postgres/README.md` step 7).
- **A11 The nightly backup**, a scheduled task under a NAMED account, not SYSTEM: SYSTEM reaches the NAS as the computer account, which
  the NAS may not accept (deployment-citykart.md section 4). The account (section 7) is a local administrator of the app server (the
  backup folders and the password file are locked to the Administrators) and may write the NAS folder. The backup login's password is
  in `Database.PassFile` (a libpq password file, one line `10.0.0.205:<port>:ckdrishti:ckdrishti_backup:<password>`, created in the
  locked config folder by an administrator with an editor, never on a command line; the install locks it and the Audit checks it).
  ```
  $a = New-ScheduledTaskAction -Execute 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' -Argument '-NoProfile -NonInteractive -File D:\Citykart_Applications\Citykart_Drishti_App\scripts\backup.ps1 -ConfigPath D:\Citykart_Applications\Citykart_Drishti_App\config\drishti.config.psd1 -Tag nightly -CopyToNas -ApplyRetention'
  $t = New-ScheduledTaskTrigger -Daily -At 02:00
  Register-ScheduledTask -TaskName 'Drishti nightly backup' -Action $a -Trigger $t -User '<DOMAIN\account>' -RunLevel Highest -Password ([Net.NetworkCredential]::new('', (Read-Host -AsSecureString '<DOMAIN\account> password')).Password)
  ```
  (The password typed is the Windows account's, stored by Task Scheduler; the scripts are signed or the machine policy allows them:
  never `-ExecutionPolicy Bypass` in a stored task.) Before the first run, the NAS encryption key (fix round 1, review DW2-R1: the NAS
  never holds a plain dump, which carries the sign-in system's two-step secrets): `<InstallRoot>\scripts\backup.ps1 -ConfigPath <config>
  -CreateEncryptionKey` makes `Nas.EncryptionKeyFile` (`config\backup-nas.key`, locked before the key goes in; it prints the key
  id only). Copy that file at once to the offline medium that holds the Vault key's copy (never next to the dumps, never on the NAS;
  without it no NAS copy can be restored) and note its key id with it. Run the task once by hand. Check: a new folder under
  `backups\`, the same folder on the NAS holding `db.dump.enc` and `manifest.json` (no `db.dump`; the log says the SHA-256 of
  `db.dump.enc` was checked there; a failed copy is removed, or left named `.partial`, which the retention never counts), the task's
  last result 0, Health "Last backup" OK. Then a restore rehearsal from the NAS copy (section 5).
- **Yearly: the API keys.** The anon and service_role keys live one year (a leaked service_role key stops working by itself). The
  Health page warns 60 days before (check "API keys") and fails once they expired. Renew both:
  `node scripts\gen-secrets.mjs --rotate-service-keys --config-dir <config> --dry-run`, then without `--dry-run` (names and dates
  printed only; the new web.env, with web.env's own access rules, replaces the old one by an atomic rename; a key line
  that is missing or doubled is refused and nothing changes), then `update.ps1` with the running release (the anon key is built into the pages; it
  restarts the services). `secret-rotation.md`, "API keys of a self-run data API".

## 5. Restore (Direct mode, a superuser for that run only)

```
$env:DRISHTI_DBA_PASSWORD = [Net.NetworkCredential]::new('', (Read-Host -AsSecureString 'postgres password')).Password
$env:DRISHTI_OWNER_PASSWORD = [Net.NetworkCredential]::new('', (Read-Host -AsSecureString 'ckdrishti_owner password')).Password
<InstallRoot>\scripts\restore.ps1 -BackupPath <backups\folder or the NAS copy> -TargetDatabase drishti_restore_test -CreateDatabase `
  -SourcePath <the release> -DryRun
# after the run (also after update.ps1, which needs both set for its whole run):
Remove-Item Env:DRISHTI_DBA_PASSWORD, Env:DRISHTI_OWNER_PASSWORD
```
then without `-DryRun`, then remove the two variables and close the window: the superuser's password is in this session only while
the run lasts (fix round 1, review DW2-R9). A NAS copy (`db.dump.enc`) is decrypted first with `Nas.EncryptionKeyFile`, or with
`-EncryptionKeyFile <the offline copy>` on another server; a wrong key or a changed file stops it before anything is done. The restore runs as `Database.RestoreUser` (`postgres`, password from `Database.RestorePasswordEnv`) or
`-DbUser` / `-DbPasswordEnv`; it creates the database owned by `ckdrishti_owner`, sets its rights (PUBLIC may not connect;
CONNECT for `authenticator`, `drishti_auth` and the backup login), restores, proves counts, migration level, owner and Vault
(every secret decrypts, the canary), then the release's runner (its plan; `-ApplyMigrations` applies) and `check.sql` on the restored
copy: a failing check fails the restore. On the restored copy, in this order (DW-2 security round, all as the superuser with
event triggers off): `vault.sql` (the Vault at version 5; its key path from `Database.VaultKeyPath`, else the live database's
`vault._key()`), `auth-ownership.sql -v owner=...` (security fix round 3: Supabase Auth's objects to `drishti_auth_owner`),
`backup-login.sql` (at migration level 20261021000071 or later), then `check.sql -v owner=... -v backup=...`. A NAS
copy of format `DRBKENC2` carries its database, date, migration level and folder name inside the authenticated part: the restore
shows and uses those, refuses a `manifest.json` that differs, and names a renamed folder by its true name and date. On the live path (fix round 1, review DW2-R2) the runner and `check.sql` run on the
restored copy BEFORE the swap, with the live database's owner, rights and settings copied onto it; the swap happens only when both
pass, so a failing check leaves the live database exactly as it was. The real restore of the live database: `backup-restore.md` section 5b (`-AllowLiveDatabase`, all
services stopped).

## 5a. Existing installs: the DBA's steps once (DW-2 security round)

An installation made before security review 1 needs these once, by the DBA as a superuser in a session with
`$env:PGOPTIONS = '-c event_triggers=off'` (removed afterwards), BEFORE the next `update.ps1` (its preflight refuses while the Vault is
below version 5 and points here):

0. Security fix rounds 3 and 4 (R2-N1, R3-N1), the conversion of an earlier install, in this order:
   - Look at the members of `drishti_auth` first (check.sql 73). In the earlier layout the owner made `drishti_auth` and administers
     it; `bootstrap.sql` refuses that and prints the step: `REVOKE drishti_auth FROM ckdrishti_owner CASCADE;` (removes the owner's
     ADMIN and every grant of `drishti_auth` it made).
   - `bootstrap.sql` again as in D1 (it makes `drishti_auth_owner`, `drishti_auth_migrator` (NOLOGIN) and the role `postgres` when
     absent, and puts `drishti_auth` under the superuser's guard; it leaves what exists).
   - `\password drishti_auth` with a NEW password (the owner knew the old one), and the same new value written into `auth.env`
     (`GOTRUE_DB_DATABASE_URL`, between `drishti_auth:` and `@`, URI-escaped) on the app server, which stays locked as before. Then
     `\password drishti_auth_migrator` and the migrator's `hostssl` line (D0).
   - `psql ... -d ckdrishti -v owner=ckdrishti_owner -f deploy\windows\postgres\auth-ownership.sql`: Supabase Auth's objects, made by
     `drishti_auth` in the earlier install, move to `drishti_auth_owner` (check 72). Then restart `DrishtiAuth` (the new password).
1. `psql -v ON_ERROR_STOP=1 -h 10.0.0.205 -U postgres -d ckdrishti -v owner=ckdrishti_owner -v key_path=<the key file's path, as in
   D1> -f deploy\windows\postgres\vault.sql` (`deploy/windows/postgres/README.md`): the Vault to version 5. Check:
   `select obj_description('vault'::regnamespace)` ends `version 5`.
2. The update (`update.ps1`) applies the migrations to the release's level; at level 20261021000071 or later it runs
   `backup-login.sql` with `-v owner= -v backup=` itself, as the restore login with event triggers off (a failure there is a warning,
   never a roll back). Without update.ps1: `psql ... -v owner=ckdrishti_owner -v backup=ckdrishti_backup -f
   deploy\windows\postgres\backup-login.sql`.
3. `check.sql -v owner=ckdrishti_owner -v backup=ckdrishti_backup` must end `RESULT: every check passed`.
4. TLS: step D0, then `Database.CaFile` in `drishti.config.psd1`. `gen-secrets --data-services` is not run again (it never
   overwrites). Instead, in an elevated PowerShell on the app server (DW-2 fix round 2, RR2-N2):
   `node scripts\gen-secrets.mjs --set-db-ca-file <Database.CaFile> --config-dir <InstallRoot>\config --dry-run`, then without
   `--dry-run`. It sets `sslmode=verify-full&sslrootcert=<the CA file>` in `PGRST_DB_URI` (`postgrest.env`) and
   `GOTRUE_DB_DATABASE_URL` (`auth.env`), keeping the logins and passwords, each file replaced atomically with its access rules, and
   prints names only (no hand edit). Then `drishti-services.ps1 -Action RepairAcl` (the data services may read the CA file) and
   restart them. `-Action Audit`, the update preflight and `AuthMigrate` refuse a remote database whose addresses lack these
   settings. Check: `select usename, ssl from pg_stat_ssl join pg_stat_activity using (pid)` on the server shows
   `t` for `authenticator`, `drishti_auth` and the backup login.

## 6. Roll back

| After | Roll back |
|---|---|
| D1 to D6 | drop the database and roles on Drishti's own instance (nothing else uses it) |
| A4 / A5 | delete `<InstallRoot>` (no service exists yet); the DBA drops the logins' passwords |
| A6 | `drishti-services.ps1 -Action Uninstall`, then as above |
| A7 | remove the `import` line, `caddy validate`, reload: the other applications are as before |
| A8 (an update) | `update.ps1` rolls back itself on a failed check: first exactly the program files it replaced (kept in `<InstallRoot>\program-backup\<build id>\`), then the database from its pre-update backup, then the junction; if any of these fails, nothing is started and it says exactly what changed (`update-rollback.md`) |
| A8, the FIRST release | there is no earlier release to go back to: `update.ps1` puts the program files and the database back, then leaves every service STOPPED (exit code 2, "no earlier release"). Read its lines, fix the cause and run `update.ps1` again with the same (or a fixed) release; to give up, `-Action Uninstall` and the rows above (the database: the D1 to D6 row) |
| A11 | `Unregister-ScheduledTask 'Drishti nightly backup'` |

## 7. Owner inputs still missing (nothing can be installed without them)

1. The **host name** of the Drishti site (a DNS name for 10.0.1.98) and its **certificate** (company CA or another issuer), with the
   key's file permissions on the app server.
2. The **app server's specification**: CPU, memory, free space on D:, Windows version; who administers it; whether the other team
   agrees to the import line in their Caddyfile and to a reload.
3. The **NAS account**: the named Windows account for the nightly task (A11), its rights on `CKDRISHTI_DATA`, and the NAS's own
   retention or snapshots (the script keeps 90 days, at least 14 copies).
4. The **pilot location**: which store(s), whether monitoring (the worker) runs in the pilot.
5. The **view-only NVR users** for the pilot NVRs (a read-only user on each NVR; the passwords are typed in the app, step A10).
6. The Drishti PostgreSQL instance's **port** and the DBA who runs section 3; the e-mail address and name of the first super
   administrator (A9).

## 8. What was rehearsed (development PC, 2026-12-04) and what was not

Rehearsed on a throwaway PostgreSQL 17.10 cluster (127.0.0.1:55450) with the pinned programs (the proof's PostgREST 16.4 with its six
DLLs and the proof's `auth.exe`, both copied by the binary plan from an "approved" folder and checked by SHA-256): D1, D2, D3, A5
(`gen-secrets --data-services`), `AuthMigrate` (75 Auth migrations, then the owner's grants; since security fix round 3 as `drishti_auth_migrator`, then `auth-ownership.sql`), D4 (67 migrations), D5, D6 (every check
passed); PostgREST and Auth started with the generated env files and no PostgreSQL folder on PATH; A9 (`create-first-admin`, refused
the second time); in headless Edge on a rehearsal copy of the web app: the one-time password, the own password, the two-step set-up,
sign-in again with the code, six admin screens, a region, cluster, location and an NVR (a fake NVR on loopback) saved with its login,
"Test connection" and "Find cameras" reading that login back from the Vault (two reads recorded in `vault_reads`), no plain password
stored; a Direct-mode backup as the backup login with the NAS copy (a local folder standing in for the NAS) and its retention; a
restore into a new database with the runner's plan and `check.sql` passing; 14 integration test files against this stack.

Fix round 1 (the same cluster, still at migration 67 and on the vault/bootstrap SQL of that day): `backup.ps1 -CreateEncryptionKey`
(locked key file, key id only printed), then `-CopyToNas`: the NAS folder holds `db.dump.enc` and `manifest.json` only (no plain
dump, no `.partial` folder and no staging folder left); a restore of that NAS copy into a new database (decrypted, HMAC checked, the
decrypted dump removed afterwards); the same NAS copy with one byte changed refused before anything was created; on the live path (a
disposable database configured as the live one, marked with a table): the real `check.sql` failing on the restored copy (this cluster
lacks the security review's vault v4, backup reader and TLS) left the live database untouched (same database, the mark still there,
the copy dropped), and the same restore with `-SkipCheckSql` swapped (the mark gone, the old one kept as `..._before_restore_...`);
`update.ps1 -DryRun`: the roll back preflight passed with the restore login's variable set and refused without it. A restore with the
real `check.sql` passing waits for a cluster built from the security review's SQL.

NOT rehearsed: anything on 10.0.0.205, 10.0.1.98 or the NAS; Windows services (no service was created on the development PC: the
programs ran as plain processes with the services' settings); Caddy (not on the development PC: the proof's small path proxy stood in
for the API site, and `drishti.caddy` is not validated); a real NAS share and a named account; the scheduled task; certificates;
`update.ps1` as a whole (its binary preflight and copy are unit-tested); the monitoring worker; video through go2rtc and the gateway.

## 9. Residual risks

1. The database files and the Vault replacement are not yet reviewed by someone other than the author (README); N7 and the event
   trigger item of DW-1 are open for that review.
2. The API site at 127.0.0.1:3220 does not check `apikey` (by design, `drishti.caddy`): a local user or program on the app server can
   call Auth's public routes (password sign-in, with Auth's rate limits) and PostgREST as `anon`, as anyone could through Supabase's
   Kong.
3. The Windows Auth build is not proven reproducible: the pin is the hash of the build that was approved, not a rebuild.
4. The backup account is a local administrator of the app server (needed for the locked folders); its password lives in Task
   Scheduler. The backup login's password is in a file readable by the Administrators.
5. The NAS copy is checked by the dump's SHA-256 only after it was written; the NAS's own protection (snapshots, who may delete) is
   the NAS team's.
