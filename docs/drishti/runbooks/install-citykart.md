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

Follow `deploy/windows/postgres/README.md` ("Install order"); in short:

- **D1** (superuser) the key file, then `bootstrap.sql` (owner login `ckdrishti_owner`, database `ckdrishti`, Vault key holder,
  extensions, Vault replacement); `\password ckdrishti_owner`.
- **D2** (owner) `bootstrap-owner.sql`. The passwords of `authenticator` and `drishti_auth` are set in step D3, after the app server
  has generated them.
- **D3** (owner, after step A5) `\password authenticator` and `\password drishti_auth`, typing the values the app server
  administrator reads from `postgrest.env` (`PGRST_DB_URI`) and `auth.env` (`GOTRUE_DB_DATABASE_URL`) on the app server's screen
  (shared screen or both people at the console; never sent).
- **D4** (owner, after step A6) the runner: `node scripts\db-migrate.mjs --psql <PgBin>\psql.exe --dry-run`, then without
  `--dry-run` (from the release folder on the app server, as in README step 5). It must end at the release's level.
- **D5** (superuser, after D4) `backup-login.sql` with `-v backup=ckdrishti_backup`, then `\password ckdrishti_backup` (the backup
  login: reads everything with row-level security bypassed, records its run in `housekeeping_runs`, cannot decrypt an NVR password).
- **D6** (superuser) `check.sql -v owner=ckdrishti_owner` must end `RESULT: every check passed` (a warning for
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
- **A3 The configuration.** `node scripts\gen-secrets.mjs` in step A5 creates `<InstallRoot>\config` locked; afterwards copy
  `deploy\windows\drishti.config.citykart.example.psd1` into it as `drishti.config.psd1` and fill the `<...>` (the Drishti instance's
  port, the host name). Check: `Read-DrishtiConfig` / `Assert-DrishtiConfigConsistent` pass (the install's `-WhatIf` runs them).
- **A4 The approved program files.** Put the eight files of section 1 into `<InstallRoot>\approved\postgrest\` and
  `<InstallRoot>\approved\auth\`, each checked: `(Get-FileHash <file> -Algorithm SHA256).Hash` equals the pin. For this first install
  also copy them, checked again, into `<InstallRoot>\postgrest\` and `<InstallRoot>\auth\` (the install needs the programs present;
  later updates copy them with `update.ps1`). `go2rtc.exe` as in `windows-services.md` step 1.
- **A5 The env files.** `$env:DRISHTI_JWT_SECRET` is NOT used here: the JWT secret is generated.
  ```
  node scripts\gen-secrets.mjs --production --data-services --out-dir D:\Citykart_Applications\Citykart_Drishti_App\config `
    --db-host 10.0.0.205 --db-port <port> --db-name ckdrishti --public-url https://<host>
  ```
  It writes `web.env`, `worker.env`, `gateway.env`, `go2rtc.env`, `postgrest.env`, `auth.env` (locked before a secret goes in; it
  prints names only): the JWT secret, the anon and service_role keys, the per-service keys, the API address `http://127.0.0.1:3220`,
  and new passwords for `authenticator` and `drishti_auth`. Now the DBA does D3. Check: six files, `drishti-services.ps1 -Action Audit`
  after A6 reports them as secrets readable by their own service only.
- **A6 The services.** `.\deploy\windows\drishti-services.ps1 -ConfigPath <config> -Action Install -WhatIf`, then without `-WhatIf`
  (folders made and locked, the scripts copied to `<InstallRoot>\scripts`, the host compiled, six services created, stopped). Then the
  sign-in service's tables: `<InstallRoot>\scripts\drishti-services.ps1 -Action AuthMigrate` with `$env:DRISHTI_OWNER_PASSWORD` (the
  name in `Database.MigratePasswordEnv`) set in this session only: `auth.exe migrate` as `drishti_auth` (its settings from
  `auth.env` in its own environment; the migrations are built into the program), then the owner's grants on them
  (`bootstrap-owner-after-auth.sql`). Then the DBA does D4, D5 and D6. Check: `-Action Audit` says `access rules: ok`.
- **A7 Caddy.** Copy `deploy\windows\caddy\drishti.caddy` to `D:\Citykart_Applications\Citykart_Drishti_Caddy\` (with `certs\` and
  `logs\`, rights as in the file's header), replace `drishti.citykart.example` and the certificate paths, add the one `import` line
  at the end of the existing Caddyfile, `caddy validate`, then the reload their service uses. Check: `https://<host>/` answers (502
  until A8 is fine), `https://<host>/auth/v1/health` and `/rest/v1/` answer 404, the other applications still answer.
- **A8 First start and the first release.** `-Action Start -Service DrishtiPostgrest`, then `DrishtiAuth`, then `DrishtiGo2rtc`;
  check `Invoke-WebRequest http://127.0.0.1:3220/auth/v1/health` (200) and that `http://127.0.0.1:3220/rest/v1/organizations` without a
  key is refused (401). Then `<InstallRoot>\scripts\update.ps1 -SourcePath <release> -DryRun` and without `-DryRun`
  (`windows-services.md` step 8; in Runner mode it finds nothing to apply after D4 and marks the database as a production one with the
  owner's login). Pilot without monitoring: `WorkerExpected = $false` (section 7, the pilot decision). Check: `-Action Status`, then
  the Health page after A9.
- **A9 The first super administrator.** `node scripts\create-first-admin.mjs --env-file <config>\web.env --email <owner input>
  --name "<name>"` (it refuses when one exists; the organisation CityKart is created). It prints a one-time password ONCE: hand it
  over in person. At the first sign-in the person chooses their own password, then sets up the two-step code (`/mfa/enrol`).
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
  Register-ScheduledTask -TaskName 'Drishti nightly backup' -Action $a -Trigger $t -User '<DOMAIN\account>' -RunLevel Highest -Password (Read-Host '<DOMAIN\account> password')
  ```
  (The password typed is the Windows account's, stored by Task Scheduler; the scripts are signed or the machine policy allows them:
  never `-ExecutionPolicy Bypass` in a stored task.) Run the task once by hand. Check: a new folder under `backups\`, the same folder
  on the NAS with its `db.dump` SHA-256 checked there (the log says so), the task's last result 0, Health "Last backup" OK. Then a
  restore rehearsal (section 5).

## 5. Restore (Direct mode, a superuser for that run only)

```
$env:DRISHTI_DBA_PASSWORD = [Net.NetworkCredential]::new('', (Read-Host -AsSecureString 'postgres password')).Password
$env:DRISHTI_OWNER_PASSWORD = [Net.NetworkCredential]::new('', (Read-Host -AsSecureString 'ckdrishti_owner password')).Password
<InstallRoot>\scripts\restore.ps1 -BackupPath <backups\folder or the NAS copy> -TargetDatabase drishti_restore_test -CreateDatabase `
  -SourcePath <the release> -DryRun
```
then without `-DryRun`. The restore runs as `Database.RestoreUser` (`postgres`, password from `Database.RestorePasswordEnv`) or
`-DbUser` / `-DbPasswordEnv`; it creates the database owned by `ckdrishti_owner`, sets its rights (PUBLIC may not connect;
CONNECT for `authenticator`, `drishti_auth` and the backup login), restores, proves counts, migration level, owner and Vault
(every secret decrypts, the canary), then the release's runner (its plan; `-ApplyMigrations` applies) and `check.sql` on the result:
a failing check fails the restore. The real restore of the live database: `backup-restore.md` section 5b (`-AllowLiveDatabase`, all
services stopped).

## 6. Roll back

| After | Roll back |
|---|---|
| D1 to D6 | drop the database and roles on Drishti's own instance (nothing else uses it) |
| A4 / A5 | delete `<InstallRoot>` (no service exists yet); the DBA drops the logins' passwords |
| A6 | `drishti-services.ps1 -Action Uninstall`, then as above |
| A7 | remove the `import` line, `caddy validate`, reload: the other applications are as before |
| A8 (an update) | `update.ps1` rolls back itself on a failed check (program files from `.previous`, the database from its pre-update backup: `update-rollback.md`) |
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
(`gen-secrets --data-services`), `AuthMigrate` (75 Auth migrations, then the owner's grants), D4 (67 migrations), D5, D6 (every check
passed); PostgREST and Auth started with the generated env files and no PostgreSQL folder on PATH; A9 (`create-first-admin`, refused
the second time); in headless Edge on a rehearsal copy of the web app: the one-time password, the own password, the two-step set-up,
sign-in again with the code, six admin screens, a region, cluster, location and an NVR (a fake NVR on loopback) saved with its login,
"Test connection" and "Find cameras" reading that login back from the Vault (two reads recorded in `vault_reads`), no plain password
stored; a Direct-mode backup as the backup login with the NAS copy (a local folder standing in for the NAS) and its retention; a
restore into a new database with the runner's plan and `check.sql` passing; 14 integration test files against this stack.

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
