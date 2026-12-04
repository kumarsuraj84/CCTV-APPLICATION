# Runbook: update and roll back (P5.4)

Applies to: a Windows installation made as in `windows-services.md`. Script: `deploy/windows/update.ps1` (`-DryRun` / `-WhatIf`).
**Verification status:** the plan, its order and the roll-back plans (health, start, a failed restore that ends STOPPED, migrate) are
tested as dry runs through the real calls to the services script (`tests/unit/windows-scripts.test.ts`); the live restore path on a
disposable database (`tests/integration/backup-restore.test.ts`). A real update has not been run on a production-like server yet
(record the first one in the tracker, LG-37).

## 1. One command

```powershell
# from an elevated PowerShell on the server; the new source is a checkout of the release branch or an unpacked release
# (the admin-only copy of the scripts; the update refreshes it from the new release once that release is healthy)
C:\Drishti\scripts\update.ps1 -SourcePath C:\Drishti\incoming\drishti-<version> -DryRun   # read the plan
C:\Drishti\scripts\update.ps1 -SourcePath C:\Drishti\incoming\drishti-<version>
```

What it does, in order (and why):

| Step | What | If it fails |
|---|---|---|
| 1 Preflight | administrator, configuration, source (`package.json`), 5 GB free, the build id `yyyyMMdd-HHmm-<git sha>` (or `-BuildId`) | nothing changed |
| 2 Build | copy the source to `app\releases\<id>` (without `.git`, `node_modules`, `.next`, `.env*`), `npm ci`, `npm run build` with `CK_BUILD_ID=<id>` and the `NEXT_PUBLIC_*` lines of `web.env` (they are built into the pages: HSTS, the gateway address), copy `public\` and `.next\static\` next to the standalone server, write `release.json` (build id, migration level it needs: the Health page compares it with the database) | nothing that runs is changed; remove the half-made release folder |
| 3 Back up | `backup.ps1 -Tag pre-update-<id>` (dump in one snapshot, manifest, Vault key hash) | nothing stopped |
| 4 Stop | web app, gateway, worker (go2rtc keeps running; `-RestartGo2rtc` to include it) | roll back |
| 5 Migrate | `npx supabase migration up` of the new release (forward migrations only; each has its rollback script in `supabase/rollback/`) | roll back |
| 6 Switch | `app\current` → the new release (a junction) | roll back |
| 7 Start | worker, gateway, web app | roll back |
| 8 Check | the new release (final review C-I5): `/api/version` = the new build id within `HealthTimeoutSec` (180 s), every started service running (a start-up self-check that refused stops its service), the gateway answering `/g/health`, the database at the level the release needs | roll back |
| 8b Health | `/api/health`: `ok`; `degraded` for a reason of the server (disk, a worker stopped or in standby, the Vault canary, the clocks, a missed backup) | **no roll back**: the new release is kept, the update says so and ends with exit code 3; look at the Health page |

After a good update the newest `KeepReleases` (3) releases are kept; the open pages show "A new version is available" (the version
banner compares their build id with `/api/version`) and people refresh.

Only one update (or live restore) runs at a time: the script holds `C:\Drishti\drishti.lock` and a second run refuses (and an install
that was never done is refused: the lock is never made in an unlocked new folder). It also refuses while `drishti.config.psd1` or
`C:\Drishti\scripts` may be written by non-administrators (`drishti-services.ps1 -Action RepairAcl`), when the database mode and the
migration mode do not fit (review M-13), and, fix round 2 (re-review N-2), while the database's test fixture switch is on: that
database was seeded for tests (`supabase/seed.sql`), which a production database must never be; the test helpers would run on it.
Nothing is changed then; the message gives the statement to switch it off as the database owner, and asks you to find out how the
seed was applied. After the migrations, the update marks the database as a production one (`test_fixture_switch.production`, migration
0046): from then on the switch cannot be turned on there by anybody's UPDATE, so `seed.sql` fails loudly on it, and the mark cannot be
taken back. The production web app also refuses to start, and the Health page shows "Test fixture switch: Problem", while it is on.
The Supabase CLI reads the password from `PGPASSWORD` with a password-free `--db-url` (verified with the pinned CLI 2.121.0 against
the local stack, read only: `migration list` with the right `PGPASSWORD` connects, with a wrong one it fails with "password
authentication failed"; the CLI's own `SUPABASE_DB_PASSWORD` would also work).
**DW-2 security round and re-review 1 (plain PostgreSQL, MigrationMode Runner):**

- Preflight: the update refuses before anything changes while the live database's Vault is below version 5. Existing installs: the
  DBA runs `vault.sql` once as a superuser with event triggers off (`install-citykart.md` section 5a, "Existing installs: the DBA's
  steps once"), then the update is run again. The restore login's check (the roll back must be able to restore) also runs with
  `PGOPTIONS='-c event_triggers=off'`.
- Every client connection uses TLS with `sslmode=verify-full` and `Database.CaFile` when the server is not this machine (the runner
  too); a superuser call adds the event-trigger option, the owner's and the backup login's never.
- DW-2 fix round 2 (re-review 2, RR2-N2): when the database server is not on loopback, the preflight (and `-Action Audit`, and
  `AuthMigrate`) refuses unless `PGRST_DB_URI` in `postgrest.env` and `GOTRUE_DB_DATABASE_URL` in `auth.env` have
  `sslmode=verify-full` and `sslrootcert` = `Database.CaFile`; `gen-secrets --set-db-ca-file` sets them (`install-citykart.md` 5a).
- Security fix rounds 3 and 4 (R2-N1, R3-N1): when the release changes `auth.exe`, the restore login (event triggers off) runs
  `ALTER ROLE drishti_auth_migrator LOGIN`, Auth's migrations run as `drishti_auth_migrator` (password in
  `$env:DRISHTI_AUTH_MIGRATOR_PASSWORD`, typed by the DBA, never in `auth.env`), `ALTER ROLE drishti_auth_migrator NOLOGIN` follows
  always (also after a failed migrate), then `auth-ownership.sql` as the restore login with event triggers off; the update refuses before anything changes when either is missing. `bootstrap-owner-after-auth.sql` is no
  longer run. Existing installs first do `install-citykart.md` section 5a step 0.
- After the migrations, at level 20261021000071 or later, `backup-login.sql -v owner= -v backup=` runs as the restore login; a
  failure is a warning (the DBA runs it), never a roll back.
- Re-review RR1-N1, one source of truth for the data services' pins: `DataServices.Files` of the configuration is the approval; at run
  time the service host reads the pins from `<InstallRoot>\services\<name>.conf`. When PostgREST, Auth or one of their files changes
  (or the `.conf` does not match the configuration), the update rewrites that `.conf` from the configuration in the same stopped
  window as the program files, after keeping the old one with them (`program-backup\<build id>\services\<name>.conf`, kind
  `settings` in `replaced.json`). The roll back puts back the program files and the `.conf` together. A service whose files do not
  match its pins never shows Running: the host stops it (exit code 13 to the service manager) and it is not retried.
- DW-2 fix round 2 (re-review 2, RR2-N1): Windows' recovery actions (restart after 5 s, 10 s, 60 s, set by `-Action Install`) still
  queue a restart after exit code 13. So for its whole window the update sets every Drishti service it stops to `start= disabled`
  (`sc.exe config`; its start type recorded first), and the roll back does the same for every service before it stops them: a
  disabled service cannot be started, a queued restart included. The recorded start type is put back only when the release and the
  database match: the new release switched in on the migrated database (just before its services start), or a completed roll back
  (just before the previous release starts). After a roll back that could not be completed the services STAY disabled; the last
  lines name the `sc.exe config <name> start= <type>` commands to run once section 3 is done. Outside an update, Windows may still
  restart a refused service after exit code 13: the host checks the pins again before every start and refuses again, so the program
  never runs; `-Action Audit` and the event log show it. Fix round 3 (RR3-N1): the start types are on disk
  (`<InstallRoot>\update-state\service-start-types.json`) before the first change and come back exactly; a service disabled before
  the update stays disabled and is not started (section 3, "An interrupted update").
- Before declaring success the update waits (its own limit `DataHealthTimeoutSec`, default 90 s, after the version check) for each data service it restarted to answer on the loopback
  API site: Auth `/auth/v1/health` and PostgREST `/rest/v1/` with 200; otherwise it rolls back.

The services are stopped and started by calling `drishti-services.ps1` inside the same PowerShell (review C-1), and for `DbUrl`
migrations the password goes to the Supabase CLI as `PGPASSWORD` of that one child process, never on its command line (review I-2).

## 2. The automatic roll back

A worker kept stopped on purpose (a pilot without monitoring): `WorkerExpected = $false` in the configuration; the update then
neither starts nor counts it (and `DRISHTI_WORKER_EXPECTED=false` in `web.env` makes the Health page say "stopped on purpose").
`app\current` is taken as the running release only when it is a junction to a folder directly under `app\releases`; anything else
is refused before anything changes (review 2 N-3). `MigrationMode = 'Local'` (the Supabase CLI's seeded stack) is refused by the
update even on a test server (review 2 m1): there, apply the migrations by hand (`npx supabase migration up --local`) and point
`app\current` at the new release; never switch the test fixture switch off to get past the refusal (the update would then mark the
test database as a production one for good). Fix round 4 (re-review 3): a roll back never starts a worker kept stopped on purpose (m-a); and when the database does not answer after the update (its level cannot be read after three tries), that is a problem of the server, not of the release: the update reports it (with whatever else it saw, which may only be the outage's effect) and rolls back and restores nothing (a restore would need that very database; exit code 3). The NEW release stays switched in (`app\current`) and its services stay started (running, or restarted by the service host until the database answers); the scripts copy and the release retention still run, and the previous release is always kept. What to do: bring the database back (incidents.md), then open the Health page: if it is ok, nothing more; if the release itself fails, roll back by hand to the previous release (section 3) (m-b; re-review 4 o-4). Verification status: verified by design and unit-tested; the behaviour on real folders (locks, junctions, hard links) is checked by the Windows lab suite on the production server before the install (`windows-services.md` section 7.0), not yet run there.

On a failure in steps 4–8 the script (fix round 1, reviews DW2-R2 and R3: each step on its own; one that fails does not stop the
others, and then nothing is started):

1. stops **every** Drishti service, go2rtc included (a restore refuses while anything runs);
1a. puts back exactly the data-service program files this update replaced (DW-2: kept in `<InstallRoot>\program-backup\<build id>\`
   with `replaced.json`, each checked against its recorded SHA-256; a file that did not exist before is removed). This runs before the
   database restore, so it happens even when the restore fails. Those folders are removed with their releases (KeepReleases);
2. when the database level changed (migrations applied, even part of them), restores the step 3 backup with
   `restore.ps1 -AllowLiveDatabase -PreRestoreBackup`:
   - first a backup of the database as it is now (`before-restore-…`, so nothing written since step 3 is thrown away for good);
   - the backup is restored into a NEW database (`<name>_restored_<time>`), with every `pg_restore` error stopping it;
   - that copy is proven (row counts against the manifest, migration level, Vault canary, root key hash);
   - on a plain PostgreSQL server (MigrationMode Runner) the release's runner, then `vault.sql`, `auth-ownership.sql`, `backup-login.sql` (level
     20261021000071 or later) and `check.sql` run on that copy too, as the restore login with event triggers off, before the swap;
   - only then the two are swapped by renaming: the live database becomes `<name>_before_restore_<time>` (kept, never dropped) and the
     proven copy takes its name, owner, rights and settings. If anything fails before the swap, the live database is not changed;
3. points `app\current` back to the previous release, starts every service and checks it the same way.

Exit code 1 when the roll back worked. When any part of the roll back fails (the program files, the restore, the switch back, or
there is no earlier release: the first release), the script still does every other step (the program files and the junction go back
even after a failed restore), stops everything again and prints what was put back, **THE SYSTEM IS STOPPED**, exactly what the restore
changed (read from its result file: "the database was NOT changed: it is still on the NEW release's level", "WAS replaced …, kept as …",
or "THERE IS NO DATABASE NAMED …"), the reason, each service's real state as Windows
reports it (and "NOT stopped: …" with what to do when a stop timed out; re-review M-new-4), the restore's own lines on where the
databases are, and the folder of the pre-update backup, then ends with exit code 2. It never starts the old release on the new
database level in that case: follow section 3 by hand.

`-RollbackDatabase None` skips the database restore and starts the old release on the new level, with a loud WARNING: use it only when
the new migrations are additive.

**What is lost (review M-2).** The database goes back to the moment of the step 3 snapshot. Everything written after it is not in the
restored database: what people and the worker wrote while the services were still running between steps 3 and 4 (seconds to a minute:
sign-ins, audit rows, monitoring results), and anything written after step 7. It is not gone: it is in the `before-restore-…` backup and
in the kept `<name>_before_restore_<time>` database, from which a person can copy rows back if one matters.

**Verification status.** The copy, prove and swap restore is tested end to end on a disposable database of the local server
(`tests/integration/backup-restore.test.ts`: swapped, counts back, the kept database holds what was written after the backup, the
before-restore backup exists; a forged manifest is refused and leaves the live database unchanged). It has **not** been run against a
live production database. Rehearse it once on the test server (section 7 of `windows-services.md`).

**Before the update (fix round 1, review DW2-R4).** On a plain PostgreSQL server with `-RollbackDatabase Restore` (the default) the
preflight refuses, before anything is built or changed, unless the roll back could run: `Database.RestoreUser` and
`Database.RestorePasswordEnv` are configured, that variable is set in this session (keep it set for the WHOLE update, then
`Remove-Item Env:DRISHTI_DBA_PASSWORD, Env:DRISHTI_OWNER_PASSWORD`), and that login connects as a superuser. After the backup step the
backup is checked again (manifest, the dump's SHA-256) before anything is stopped.

## 3. Rolling back by hand (after THE SYSTEM IS STOPPED, or a "good" update that turns out bad later)

1. `drishti-services.ps1 -Action Stop` (after THE SYSTEM IS STOPPED they are stopped already; leave them so). Read the update's last
   lines: they say whether the database was restored (`swapped`) or not changed.
2. Database: if the new release's migrations must go, run their rollback scripts **newest first**, each dry-run first:
   `psql -v ON_ERROR_STOP=1 -v drishti_dry_run=1 -f supabase\rollback\<file>` then without `drishti_dry_run`
   (inside the container: `docker exec -i <db container> psql -U postgres -d postgres ... < <file>`). Or restore the `pre-update-<id>`
   backup (`backup-restore.md` 5b: `restore.ps1 -AllowLiveDatabase -PreRestoreBackup`) when no data since the update matters.
3. Code: point `C:\Drishti\app\current` at the previous release folder
   (`cmd /c rmdir C:\Drishti\app\current` then `cmd /c mklink /J C:\Drishti\app\current C:\Drishti\app\releases\<previous id>`).
4. `drishti-services.ps1 -Action Start`; Health page: "Database version" OK (a database newer than the code shows "Needs attention").

### An interrupted update (the update was killed, the PC rebooted, or Ctrl+C in its window)

DW-2 fix round 3 (re-review 3, RR3-N1): before its first `sc.exe config`, `update.ps1` writes the start type each service had to
`<InstallRoot>\update-state\service-start-types.json` (a folder locked as it is made), and puts back exactly those types from it (a
service disabled before the update, such as a worker kept off on purpose, stays disabled and is never started by the update). The
file is removed only when every start type is back. If it is still there, the services may still be set to disabled: `update.ps1`
refuses to run, and `drishti-services.ps1 -Action Audit` names the file (and any Drishti service set to disabled).

1. Make the release and the database match first (steps 1 to 3 above), or confirm from the update's last lines that it completed.
2. Read the record: `Get-Content C:\Drishti\update-state\service-start-types.json`. Under `services` each Drishti service has the
   start type it had before the update.
3. As an administrator, for each service whose recorded type is **not** `disabled`: `sc.exe config <name> start= <type>` (for
   example `sc.exe config DrishtiWeb start= delayed-auto`). Leave a service recorded as `disabled` disabled: an administrator
   disabled it on purpose (above all the monitoring worker, which must not start against the NVRs without the owner's go-ahead).
4. Remove the file (`Remove-Item C:\Drishti\update-state\service-start-types.json`), run `-Action Audit`, then
   `drishti-services.ps1 -Action Start` and look at the Health page.

## 4. Migrations 0041 (P5.4) specifically

`20261021000041_p54_ops_audit.sql` adds `housekeeping_runs`, `ops_health_status()`, the Vault canary secret `drishti_vault_canary`, and
makes `admin_audit_log` append-only. Its rollback `supabase/rollback/20261021000041_p54_ops_audit_rollback.sql` (dry run as above) puts
the prune functions back, gives the service role UPDATE/DELETE/TRUNCATE on `admin_audit_log` again and removes the canary; the code of
P5.4 then reports the database part of the Health page as "could not be read".

`20261021000045_p54_review_fixes.sql` (review round 1) changes two function bodies only: `audit_purge_test_org` refuses unless the test
fixture switch is on (the local test stack) and the organisation was made as a test one (`created_as_test`, migration 0044), and
`media_sessions_prune` records its run only for the whole clean-up. Its rollback puts back the 0041 bodies (dry run as above).

`20261021000046_p54_fixture_guards.sql` (fix round 2) adds `organizations.created_as_demo` (fixed when the organisation is made; an API
role cannot rename an organisation into `demo-sample-data`), makes every test helper need the test fixture switch on AND an organisation
made as a test one (or as the demo one, for the clean-ups), adds the production mark of the switch (`test_fixture_switch.production`:
then the switch can never be turned on, and the mark and the row cannot go), `test_fixtures_enabled()` for the web app, and the switch
in `ops_health_status()`. Its rollback (dry run as above) puts back the earlier bodies and drops what it added. Roll back 0046 before
0045, and both before 0044.
