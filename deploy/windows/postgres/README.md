# Drishti on a plain PostgreSQL server: database install

**DRAFT, NOT REVIEWED.** These files stay drafts until the security review of the Vault layer and the role design by someone other
than the author (docs/drishti/winpg-proof.md section 8). Nothing here has been run on the CityKart servers; it was proved on a
throwaway PostgreSQL 17 cluster on the development PC (docs/drishti/winpg-proof.md sections 2, 4 and 11).

Target (owner decision 2026-12-04, docs/drishti/deployment-citykart.md): Drishti's OWN PostgreSQL 16+ instance on 10.0.0.205,
database `ckdrishti`. Passwords are set with `\password` and never written in a file, a command line or a chat.

| File | Run by | What |
|---|---|---|
| `bootstrap.sql` (includes `vault.sql`) | the DBA, superuser | owner login, database, Vault key holder, backup reader and (NOLOGIN) backup login, Supabase Auth's owner role and migration login, schema `auth`, extensions, the Vault replacement |
| `bootstrap-owner.sql` | the application owner | API roles (with Auth's runtime login `drishti_auth`), `supabase_migrations`, default privileges |
| `auth-ownership.sql` | the DBA, superuser | after EVERY `auth migrate`: Supabase Auth's objects to `drishti_auth_owner`, the runtime login's and the owner's rights on them |
| `bootstrap-owner-after-auth.sql` | (nobody) | replaced by `auth-ownership.sql`: it only refuses, so an older script that still runs it stops |
| `check.sql` | the DBA, superuser | read-only check of the whole install (exit code 3 when a check fails) |
| `vault.sql` | the DBA, superuser | also on its own: upgrade of the Vault functions (rows kept) |
| `backup-login.sql` | the DBA, superuser | DW-2: the backup login `ckdrishti_backup` for the app server's `backup.ps1` (after step 5) |

## Every superuser step: event triggers off (security review 1, SEC-4)

An event trigger runs its function with the rights of the superuser who fires it: a `login` trigger (PostgreSQL 17+) as soon as the
DBA connects, a DDL trigger on any `CREATE`/`ALTER`. The Drishti database has none (the DBA request) and needs none. On PostgreSQL 17
or later, run EVERY superuser step of this folder (`bootstrap.sql`, `vault.sql`, `auth-ownership.sql`, `backup-login.sql`,
`check.sql`, `rotate_key`, a restore) with event triggers switched off for that session, set BEFORE psql connects:
```
$env:PGOPTIONS='-c event_triggers=off'
```
Only a superuser may set it (a non-superuser login with it is refused at connect). `bootstrap.sql`, `vault.sql` and
`backup-login.sql` refuse to run without it on PostgreSQL 17+; `check.sql` stops at its first line (FAIL 2), and also (FAIL 1) when
the database has any event trigger at all, enabled or not. On PostgreSQL 16 the setting does not exist and there are no login
triggers; check.sql's FAIL 1 covers the DDL triggers.

The refusal only reminds: if `PGOPTIONS` was forgotten, a login trigger has ALREADY run with the DBA's rights by the time any script
line refuses. What detects such a trigger is check.sql's FAIL 1 (it lists every event trigger of the database); if it ever shows
one, treat every superuser session since its creation as exposed.

## Install order

1. **DBA (superuser)**: the key file first: 64 hexadecimal characters (32 random bytes), outside the data folder, readable by the
   PostgreSQL service account only (and the administrators). An encrypted copy goes somewhere apart from the database backups.
   ```
   psql -h <host> -p <port> -U postgres -d postgres -v owner=ckdrishti_owner -v db=ckdrishti -v key_path='C:/ProgramData/CityKartDrishti/vault.key' -f bootstrap.sql
   psql -h <host> -p <port> -U postgres -d postgres -c "\password ckdrishti_owner"
   psql -h <host> -p <port> -U postgres -d postgres -c "\password drishti_auth_migrator"
   psql -h <host> -p <port> -U postgres -d postgres -c "\password drishti_auth"
   ```
   Besides the owner and the Vault it makes, as the superuser (security re-reviews 2 and 3, R2-N1, R2-N3, R3-N1):
   `drishti_backup_reader` and the backup login `ckdrishti_backup` (NOLOGIN, no password, until step 5b); `drishti_auth_owner`
   (NOLOGIN, owns schema `auth`); `drishti_auth_migrator` (its only member; every session of it runs as `drishti_auth_owner`;
   made NOLOGIN, see step 3); Supabase Auth's RUNTIME login `drishti_auth` (the one in `auth.env`; it owns nothing; made here and
   not by the owner since re-review 3, R3-N1: the owner kept ADMIN on a role it made, so it could grant `drishti_auth`, and with it
   DML on every Auth table, to `anon` or to itself); and, when no role of that name exists, `postgres` (NOLOGIN, no attribute, no
   privilege: Supabase Auth's migrations grant SELECT on their tables to a role named `postgres` and fail without one; check 76).
   It refuses when any of these five roles exists and a non-superuser administers it (made it, or was given ADMIN). The migrator's
   password is the DBA's: it is used only in step 3, never written in `auth.env`.
   **An install made before re-review 3** (the owner made `drishti_auth` and holds ADMIN on it): `bootstrap.sql` refuses and prints
   the step. As the superuser, `REVOKE drishti_auth FROM ckdrishti_owner CASCADE;` (CASCADE also removes every grant the owner made
   of it, such as one to `anon`), then `bootstrap.sql` again, `\password drishti_auth` (put the new password in `auth.env`) and
   `auth-ownership.sql` (step 4). Checks 23 and 73 fail until then. `bootstrap.sql` also removes every per-role setting the owner
   may have given `drishti_auth` (and those of `drishti_auth_migrator` and `drishti_auth_owner`), role-wide and per database, and
   sets its own again (security re-review 4, R4-N1: a setting such as `search_path = public, ...` would run the owner's functions
   inside Auth's sessions). By hand that is `ALTER ROLE <role> RESET ALL;` and `ALTER ROLE <role> IN DATABASE <db> RESET ALL;`
   for each of the three roles. Check 77 fails on any other setting.
2. **Owner**: `psql -h <host> -p <port> -U ckdrishti_owner -d ckdrishti -f bootstrap-owner.sql`, then `\password authenticator`.
   It refuses when `drishti_auth` or schema `auth` is missing (step 1 first).
3. **Supabase Auth's migrations**, with the migrator's login switched on for this run only (re-review 3):
   ```
   psql -h <host> -p <port> -U postgres -d postgres -c "ALTER ROLE drishti_auth_migrator LOGIN"
   auth migrate        (with the address of drishti_auth_migrator, typed for this run, not auth.env's)
   psql -h <host> -p <port> -U postgres -d postgres -c "ALTER ROLE drishti_auth_migrator NOLOGIN"
   ```
   The third line runs whether the migrate succeeded or not (step 4 also switches the login off, but only when it runs). It
   creates Auth's tables and functions in schema `auth`, owned by `drishti_auth_owner`. A migrate while the login is off fails with
   "role is not permitted to log in" (tested). Check 71 warns while the migrator can log in.
4. **DBA (superuser)**: `psql -h <host> -p <port> -U postgres -d ckdrishti -v owner=ckdrishti_owner -f auth-ownership.sql`. It
   moves to `drishti_auth_owner` anything in schema `auth` another role owns, and gives the runtime login `drishti_auth` USAGE,
   SELECT/INSERT/UPDATE/DELETE on Auth's tables, its sequences, EXECUTE and BYPASSRLS (Auth enables row-level security without
   policies on 16 of its tables; only their owner was exempt), and the owner what the migrations use (DML, REFERENCES for the foreign
   keys to `auth.users`, TRIGGER for `drishti_users_role_check`), and switches the migrator's login off. One transaction, safe to
   repeat. Steps 3 and 4 again after every change of `auth.exe` (an Auth upgrade: "Upgrading Supabase Auth" below). On an install
   made before re-review 2: `bootstrap.sql` again (it makes the roles), the migrator's password, then this file: it takes the schema
   and every object from `drishti_auth`. Such a converted install may FAIL check 75 (or 74): `drishti_auth` owned Auth's functions
   and tables until the conversion and could have changed them. Do NOT update the pins to make it pass: rebuild schema `auth` from a
   clean migrate (as the superuser: drop schema `auth` with everything in it, then steps 3 and 4; the sign-in accounts and their
   two-step enrolments are lost and are made again), because a changed body is exactly what the pin is there to catch.
   Supabase Auth v2.197.0 runs no DDL while it serves (checked with every statement logged: sign-in, refresh, two-step enrolment and
   challenge, sign-out). Its optional index worker (`GOTRUE_INDEX_WORKER_ENSURE_USER_SEARCH_INDEXES_EXIST`, off unless set) would
   create indexes on `auth.users` at start-up and needs ownership: leave it unset in `auth.env`.
5. **Owner**: the application migrations with the runner (no Supabase CLI), from the release folder:
   ```
   $env:PGHOST='<host>'; $env:PGPORT='<port>'; $env:PGUSER='ckdrishti_owner'; $env:PGDATABASE='ckdrishti'; $env:PGPASSWORD=<typed, not saved>
   node scripts\db-migrate.mjs --psql 'C:\Program Files\PostgreSQL\17\bin\psql.exe' --dry-run
   node scripts\db-migrate.mjs --psql 'C:\Program Files\PostgreSQL\17\bin\psql.exe'
   ```
   It applies the pending files in order as the owner and records them in `supabase_migrations.schema_migrations` as the Supabase
   CLI does; it refuses a gap, a file out of order, a changed file (see "Reviewed earlier texts" below), a file whose transaction
   control is not one `BEGIN` first and one `COMMIT` last, and a login that is not the owner of the application's objects (the owner of
   `public.organizations`, from the first migration on; before it, the database's owner), before changing anything. The database's
   own owner does not count once the objects exist: after a restore made by another login, set `PGUSER` to the objects' owner.
   Later updates: `update.ps1` with `MigrationMode = 'Runner'` (docs/drishti/runbooks/windows-services.md); its dry run reads the
   same plan and fails when the runner would refuse.
5b. **DBA** (DW-2): `psql -h <host> -p <port> -U postgres -d ckdrishti -v owner=ckdrishti_owner -v backup=ckdrishti_backup -f backup-login.sql`,
   then `\password ckdrishti_backup` (needs migration level 20261021000071 or later; it refuses before). It gives LOGIN to the
   login `bootstrap.sql` made, and refuses a login (or reader) that a non-superuser created or administers (security re-review 2,
   R2-N3: the owner could otherwise make the login first, keep ADMIN on it, change its password and grant it to `anon`); it also
   removes every member of the login. Security review 1, SEC-2:
   the login reads only what `pg_dump` of THIS database needs, through the NOLOGIN role `drishti_backup_reader` (made by `bootstrap.sql` A2b as the superuser, so the owner can never make or administer it; its only member):
   SELECT on the tables and sequences of `public`, `auth`, `supabase_migrations` and on `vault.secrets` (ciphertext; the key is a
   file, never in a dump), with row-level security bypassed, plus default privileges for later tables. It is NOT a member of
   `pg_read_all_data` (that reads `pg_authid`, every role's password verifier), writes nothing (it no longer records "Last backup"
   in the owner's `housekeeping_runs`: a trigger there would run as the backup login), owns nothing and cannot call the Vault's key
   functions, so it cannot decrypt an NVR password. Proved on the throwaway cluster (docs/drishti/winpg-proof.md section 15):
   permission denied on `pg_authid`, `housekeeping_runs`, `vault._decrypt`, `vault._key` and `vault.decrypted_secrets`; `pg_dump`
   as the login succeeds. Safe to repeat (an existing login loses `pg_read_all_data` and every direct grant). The whole install of
   both servers: `docs/drishti/runbooks/install-citykart.md`.
6. **DBA**: `$env:PGOPTIONS='-c event_triggers=off'; psql -h <host> -p <port> -U postgres -d ckdrishti -v owner=ckdrishti_owner -v backup=ckdrishti_backup -f check.sql`
   must end with `RESULT: every check passed`. Then PostgREST starts as `authenticator`. Besides the roles, logging and the Vault,
   it checks (security review 1): schema `extensions` belongs to a superuser and nobody else may create in it, every function in
   it belongs to an extension and a superuser (24, 25), every SECURITY DEFINER function of another role than the owner has
   `search_path = pg_catalog, pg_temp` exactly (26, security re-review 2, R2-N2: another schema in the path would let whoever may
   create in it plant a function; 35 for the Vault), only the owner may create temporary objects (27), nobody but the key holder may
   create in `vault` (29), the backup login and its reader (44 to 46; 44 also fails when the login has any member or a non-superuser
   holds ADMIN on the login or the reader, R2-N3), no trigger or rule on `housekeeping_runs` (51), `ssl = on` (60), every
   `pg_hba.conf` line for this database and a Drishti role is `hostssl` (or `host` on the loopback address only), with
   `scram-sha-256`, `cert` or `reject` (61), and Supabase Auth's objects (security re-reviews 2 and 3): `drishti_auth_owner` and the
   migrator as `bootstrap.sql` makes them, administered by superusers only (70, 71; 71 warns while the migrator can log in), schema
   `auth` and everything in it owned by `drishti_auth_owner` (72), the runtime login `drishti_auth` owns nothing, holds no role, has
   no member and no non-superuser holding ADMIN on it (R3-N1), no CREATE and no TRIGGER / REFERENCES / TRUNCATE anywhere and no
   table rights outside `auth` (73; 23 also fails when the owner may SET ROLE to any role), no trigger or rule on Auth's tables but
   its foreign keys' internal triggers and the owner's `drishti_users_role_check`, and no constraint, column default, index
   expression or policy on them, nor any constraint of a domain their columns use, that reaches a function outside `pg_catalog`,
   directly or through an operator (74; operators and domains since re-review 4, R4-N2), exactly the four functions
   `auth.email/jwt/role/uid` with the bodies of Supabase Auth v2.197.0 (md5 of the body without carriage returns, pinned in
   check.sql; "Upgrading Supabase Auth" below) (75), and the role `postgres` a superuser or NOLOGIN with no attribute, no
   membership and no member (76), and no per-role setting of `drishti_auth`, the migrator or `drishti_auth_owner` but
   `bootstrap.sql`'s role-wide ones (77, R4-N1).
   The role `postgres` does not clash with the application: since P2 (migration 20261021000066) no migration names `postgres`, and
   `public.db_owner_role()` returns the owner of `public.organizations` (`ckdrishti_owner`), never `postgres`. On the usual Windows
   install `postgres` is the DBA's superuser and `bootstrap.sql` leaves it alone; never make it a non-superuser that can log in
   (Auth's migrations gave it SELECT, with grant option, on Auth's tables).
7. **The application's data**: this release supports only this fresh install. Moving a copy of the current (Supabase) database
   onto the new instance is NOT supported: its NVR passwords are Supabase Vault ciphertexts that this Vault replacement cannot read,
   and its objects belong to Supabase's `postgres` role. After the install, import the location list (locations, NVRs and cameras)
   with the application's import, then enter the NVR logins again.

## Reviewed earlier texts (`scripts/lib/migration-accepted-edits.json`)

The runner compares every recorded migration text with the file of the same version (line endings ignored), so that a database
migrated from an older text is not reported as up to date by mistake. Some files were edited after they were applied to the
development database (comments, and the reviewed DW-1 changes that keep a migrated database correct, docs/drishti/winpg-proof.md
sections 11 and 12). Each such earlier text is listed under its version with two SHA-256 fingerprints (`statementsHash()` of
`scripts/lib/migration-runner.mjs`: each statement with LF line endings followed by a NUL byte): `sha256`, of the statements the
database recorded, and `fileSha256`, of the file text the entry was reviewed against. The runner accepts the record only when BOTH
match, and reports it as `accepted edit`; a file edited after its review is refused as changed until its entry is reviewed again (a
unit test fails in development first). There is no flag to skip the check. The list protects later updates of a database migrated
from those earlier texts.

Adding or renewing an entry (review required, like a migration): only when the database that recorded the earlier text already has
what the newer text creates (a schema comparison, as in winpg-proof section 12, or the change is comments only). Add
`{ "file": ..., "sha256": ..., "fileSha256": ..., "why": ... }` under the version and commit it with the reason in the commit message.
When the newer text adds code (not only comments), the entry also gets `requires`: one read-only condition that is true only when the
database has that code (as for 0017, 0019 and 0034). The runner refuses a condition that is not a single expression of string
literals, the catalog functions it allows (`pg_get_functiondef`, `to_regprocedure`, `to_regclass`, ...), `AND`/`OR`/`NOT`/`LIKE`/
`IS NULL` and brackets (no `;`, no `\`, no `$`, no comments); it evaluates the condition in a read-only session and refuses the
record when it is not true. A text not in the list is still refused.

## Schema `extensions` and the Vault (security review 1, SEC-1)

The key holder's functions call pgcrypto (`extensions.hmac`, `encrypt_iv`, `decrypt_iv`, `gen_random_bytes`) with the root key as an
argument. Whoever could create, replace or rename a function in schema `extensions` would receive the key and run code as the key
holder. So the schema and both extensions belong to the DBA's superuser (`bootstrap.sql` A3); nobody else may create in it (USAGE is
granted to PUBLIC, as on Supabase); every key-holder function has `search_path = pg_catalog, pg_temp` (vault.sql version 5) and
schema-qualifies every call. With pg_temp named explicitly and LAST, names resolve in `pg_catalog` before the caller's temporary
schema: functions and operators are never looked up there, and a temporary TYPE can no longer shadow a built-in one (security
re-review 1, R1-N1: with `search_path = ''` the caller's temporary schema was searched FIRST for types, and a temporary domain
`pg_temp.bytea` with a CHECK calling the caller's function ran that function as the key holder with the root key as its value).
`vault.sql` (version 4 and later) takes the schema back from the application owner on an install made before this fix, revokes
every role's rights on it (PUBLIC, the owner and any other grantee; then USAGE to PUBLIC again) and refuses to continue when the schema holds a function that belongs to no extension (look at
it before anything else). The migrations do not need CREATE there (they call `extensions.digest`; `CREATE EXTENSION IF NOT EXISTS
btree_gist` is skipped because it exists). check.sql 24, 25 and 29 report the state, and check 38 does not call the Vault at all while
24 or 25 fails.

## Who can read NVR passwords (security review 1, SEC-9)

The NVR passwords are encrypted with the root key in the key file. Besides the Vault key holder (which nobody can log in as):

- **The application owner** (`ckdrishti_owner`, the migrations and the app server's services through their roles) decrypts every NVR
  password BY DESIGN: `vault._decrypt` and `vault.decrypted_secrets` are granted to it, without the key. The services that monitor and
  show the NVRs (`service_role`, `monitor_worker`, `media_service`) receive plaintext passwords through the audited functions. With
  vault.sql version 5 the owner has no known way to read the root key or run code as the key holder: it can neither create in
  `extensions` or `vault` (SEC-1) nor shadow a type the key holder's functions use (R1-N1), and checks 24 to 29 and 35 report the
  state. (Up to version 4 it could, through a temporary type: R1-N1.) It is still the one role that decrypts everything.
- **Supabase Auth's runtime login** (`drishti_auth`, whose password is in `auth.env` on the app server) can NO LONGER reach them
  through the owner (security re-review 2, R2-N1). Before, it owned schema `auth`, `auth.uid()`, `auth.jwt()` and Auth's tables: it
  could replace `auth.uid()` (which the owner's SECURITY DEFINER functions call 107 times) or put a trigger on `auth.users`, and the
  next call ran its code as the owner, reading every NVR password with no `vault_reads` row. Now those objects belong to
  `drishti_auth_owner`, which only the migration login (the DBA's password) can become; the runtime login has DML on Auth's tables
  only (it owns nothing; no TRIGGER, CREATE, REFERENCES or TRUNCATE), and check.sql 70 to 75 pin the ownership, the triggers and the
  four functions' bodies. Proved on the throwaway cluster with Supabase Auth started (winpg-proof section 17): both routes are
  refused. It can still do what an authentication service does: change accounts, sessions and two-step factors in `auth`. This is
  stricter than Supabase's own model, where Auth's login `supabase_auth_admin` owns its schema.
- **Whoever holds the migration login** (`drishti_auth_migrator`, the DBA's password, used only to run `auth migrate`) can become
  `drishti_auth_owner` and so replace `auth.uid()`: treat its password like the owner's, and check.sql 74 and 75 after every Auth
  upgrade.
- **A DBA with a superuser login** can do anything: `SET ROLE drishti_vault_keyholder` and select `vault._key()`, read the key file
  (`pg_read_file`), replace any function, read the data folder. Superuser logins are only for the DBA, only from the server itself.
- **A Windows administrator of the database server** can read the key file and the data folder, replace `pgcrypto.dll` or the
  PostgreSQL programs, read the PostgreSQL service's memory, and read any plaintext a log setting lets through (check.sql 11 to 19).
- **Whoever holds a backup AND a copy of the key file** decrypts everything: keep the encrypted key-file copy apart from the dumps.
  The backup login alone reads only NVR ciphertext, but it reads ALL of Supabase Auth's data: users' password hashes, two-step
  (TOTP) secrets, sessions and refresh tokens. That is why every dump that leaves the server is encrypted, and why the backup
  login's password file is locked down like a secret.
- The key file's path is not a secret (security review 1, SEC-7): it is written in `vault._key()`'s body, which every role can read
  in the catalog, and in `pg_read_file` errors. Reading the FILE needs the PostgreSQL service account's file rights (or a superuser,
  or an administrator), so the path alone gives nothing; keeping it out of the catalog would need a setting or a table, which are
  easier to read than a function body. check.sql 32 names every role granted to the key holder beyond `pg_read_server_files` (the
  owner, with CREATEROLE, can grant one of its own roles TO the key holder: that only adds rights to the key holder, but it is not as
  installed).
- Between the servers: only with TLS (`ssl = on`, `hostssl` lines, clients with `sslmode=verify-full`, security review 1, SEC-3),
  NVR passwords and Auth traffic are not readable on the network.

## Rotating the Vault key

The DBA (superuser, with `$env:PGOPTIONS='-c event_triggers=off'`), with no Drishti service writing NVR logins at that moment (writes
wait for the lock anyway):

1. Make the new key file (64 hexadecimal characters) next to the old one, with the same access rules. Keep the old file.
2. `psql ... -U postgres -d ckdrishti -c "SELECT vault.rotate_key('C:/ProgramData/CityKartDrishti/vault-2027.key')"`: every secret is
   decrypted with the old key and encrypted with the new one, `vault._key()` is pointed at the new file and every secret is read back,
   in one transaction (a wrong file or a secret that does not decrypt changes nothing). It answers the number of secrets. Every
   stored text changes, so each NVR's shared login state starts again once (one login attempt each; the refusal times are kept).
3. `check.sql` again (check 38: every secret decrypts).

Vault version 4 and later (security review 1, SEC-6) fails closed: `create_secret`, `update_secret` (when it writes a secret) and `rotate_key`
first check that the key in use decrypts the canary secret (made by migration 20261021000041) and raise "the key in use does not
decrypt the canary secret (wrong key file?): nothing was written" otherwise. A wrong key file after a restore can no longer re-encrypt
an NVR password under the wrong key. Without a canary (before that migration) `update_secret` raises when the stored value does not
decrypt.
4. Back up the new key file (encrypted, apart from the dumps). Keep the old key file as long as backups made with it are kept: a
   restore of an older dump needs the key it was written with (then rotate again).

## Upgrading Supabase Auth (security re-review 3)

Check 75 pins the bodies of `auth.email/jwt/role/uid` of v2.197.0, and check 74 allows no trigger, rule or expression on Auth's
tables that Auth does not ship. A new `auth.exe` may change both, so it is tried on a throwaway copy first, never straight on the
production database:

1. On a throwaway PostgreSQL 17 cluster (not the production server): a fresh install as above (steps 1 to 4) with the NEW
   `auth.exe`, or a restored copy of production migrated with it (steps 3 and 4).
2. As the superuser there, list what the pins and check 74 compare:
   ```
   SELECT p.proname, pg_catalog.md5(replace(p.prosrc, chr(13), '')), p.prosecdef, p.proconfig, l.lanname, p.prosrc
     FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace JOIN pg_catalog.pg_language l ON l.oid = p.prolang
    WHERE n.nspname = 'auth' ORDER BY 1;
   SELECT c.relname, t.tgname, t.tgisinternal FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'auth' AND NOT t.tgisinternal ORDER BY 1, 2;
   ```
   and run `check.sql`: a FAIL on 74 or 75 shows what changed.
3. Review the difference against the old version's bodies (the release notes and the migrations in Auth's source): a new or changed
   function must stay SECURITY INVOKER, without a setting, reading only the request's settings or Auth's own tables; a new trigger
   or expression must call `pg_catalog` functions only. Anything else is a security review, not a pin update.
4. Only then update the pinned md5 values (and, if a function was added or removed, the list) in `check.sql` check 75, and check 74
   if Auth now ships a trigger, in a reviewed change of this file; `check.sql` passes on the throwaway cluster.
5. Then production: the backup, steps 3 and 4 with the new `auth.exe`, `check.sql`. A FAIL on 74 or 75 here, with the new pins,
   means production's schema `auth` differs from a clean migrate: stop and rebuild it as in step 4 of the install, do not re-pin.

## What is still open

- Security review 1 (`.superpowers/sdd/drishti2/dwsec-review.md`) found SEC-1 to SEC-9; the SQL side is fixed (winpg-proof section
  15); re-reviews 1 to 4 found R1-N1 to R1-N3, R2-N1 to R2-N3, R3-N1, R4-N1 and R4-N2, fixed on the SQL side (sections 16 to 19). The script side
  (TLS in every connection string, PGOPTIONS in the scripts, the backup run no longer written by the backup login; `auth migrate`
  as the migrator with its login switched on for the run and off afterwards even on failure, then `auth-ownership.sql` as a
  superuser, and `auth.env` with `drishti_auth` only; the runbook's `\password drishti_auth` now the superuser's step 1, the
  conversion of an earlier install, and the `postgres` role note) is DW-2's.
- Known residual, R5-N1 (Low, accepted for the pilot; security re-review 5, `dwsec-review.md`): check 74 does not follow a domain
  used as an attribute of a composite type, nor one used as the element (subtype) of a range type, that an Auth column uses: the
  column's type is then not a domain, so `pg_temp.drishti_auth_dom` never reaches it, though its CHECK runs on insert. Only the
  table owner or a superuser can plant either, and on a converted install the planted function is still caught by check 73 or 75.
  No SQL change in DW-2; the fix, when it is made, follows `typrelid`'s attributes and `pg_range.rngsubtype` in that view.
- The key file's access rules are set by hand by the DBA (Windows ACL on the file: the PostgreSQL service account read, the
  administrators full, nobody else).
- Restores are a superuser task (`pg_restore` of the vault schema, the grant on `pg_read_file`, the auth schema). After a restore,
  `auth-ownership.sql` on the restored copy before check.sql (a dump restored by another login leaves Auth's objects to it: check 72).
