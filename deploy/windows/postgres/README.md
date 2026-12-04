# Drishti on a plain PostgreSQL server: database install

**DRAFT, NOT REVIEWED.** These files stay drafts until the security review of the Vault layer and the role design by someone other
than the author (docs/drishti/winpg-proof.md section 8). Nothing here has been run on the CityKart servers; it was proved on a
throwaway PostgreSQL 17 cluster on the development PC (docs/drishti/winpg-proof.md sections 2, 4 and 11).

Target (owner decision 2026-12-04, docs/drishti/deployment-citykart.md): Drishti's OWN PostgreSQL 16+ instance on 10.0.0.205,
database `ckdrishti`. Passwords are set with `\password` and never written in a file, a command line or a chat.

| File | Run by | What |
|---|---|---|
| `bootstrap.sql` (includes `vault.sql`) | the DBA, superuser | owner login, database, Vault key holder, extensions, the Vault replacement |
| `bootstrap-owner.sql` | the application owner | API roles, schema `auth`, `supabase_migrations`, default privileges |
| `bootstrap-owner-after-auth.sql` | the application owner | the owner's rights on Supabase Auth's tables |
| `check.sql` | the DBA, superuser | read-only check of the whole install (exit code 3 when a check fails) |
| `vault.sql` | the DBA, superuser | also on its own: upgrade of the Vault functions (rows kept) |
| `backup-login.sql` | the DBA, superuser | DW-2: the backup login `ckdrishti_backup` for the app server's `backup.ps1` (after step 5) |

## Install order

1. **DBA (superuser)**: the key file first: 64 hexadecimal characters (32 random bytes), outside the data folder, readable by the
   PostgreSQL service account only (and the administrators). An encrypted copy goes somewhere apart from the database backups.
   ```
   psql -h <host> -p <port> -U postgres -d postgres -v owner=ckdrishti_owner -v db=ckdrishti -v key_path='C:/ProgramData/CityKartDrishti/vault.key' -f bootstrap.sql
   psql -h <host> -p <port> -U postgres -d postgres -c "\password ckdrishti_owner"
   ```
2. **Owner**: `psql -h <host> -p <port> -U ckdrishti_owner -d ckdrishti -f bootstrap-owner.sql`, then `\password authenticator` and
   `\password drishti_auth`.
3. **Supabase Auth**, first start (or `auth migrate`) as `drishti_auth`: it creates its tables in schema `auth`.
4. **Owner**: `psql ... -U ckdrishti_owner -d ckdrishti -f bootstrap-owner-after-auth.sql`.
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
5b. **DBA** (DW-2): `psql -h <host> -p <port> -U postgres -d ckdrishti -v backup=ckdrishti_backup -f backup-login.sql`, then
   `\password ckdrishti_backup`. The login reads every table with row-level security bypassed (pg_dump), records its run in
   `housekeeping_runs`, and nothing else: it owns nothing and cannot call the Vault's key functions, so it cannot decrypt an NVR
   password (checked in the DW-2 rehearsal: permission denied on `vault._decrypt` and `vault._key`). Safe to repeat. The whole
   install of both servers: `docs/drishti/runbooks/install-citykart.md`.
6. **DBA**: `psql -h <host> -p <port> -U postgres -d ckdrishti -v owner=ckdrishti_owner -f check.sql` must end with
   `RESULT: every check passed`. Then PostgREST starts as `authenticator`.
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

## Rotating the Vault key

The DBA (superuser), with no Drishti service writing NVR logins at that moment (writes wait for the lock anyway):

1. Make the new key file (64 hexadecimal characters) next to the old one, with the same access rules. Keep the old file.
2. `psql ... -U postgres -d ckdrishti -c "SELECT vault.rotate_key('C:/ProgramData/CityKartDrishti/vault-2027.key')"`: every secret is
   decrypted with the old key and encrypted with the new one, `vault._key()` is pointed at the new file and every secret is read back,
   in one transaction (a wrong file or a secret that does not decrypt changes nothing). It answers the number of secrets. Every
   stored text changes, so each NVR's shared login state starts again once (one login attempt each; the refusal times are kept).
3. `check.sql` again (check 38: every secret decrypts).
4. Back up the new key file (encrypted, apart from the dumps). Keep the old key file as long as backups made with it are kept: a
   restore of an older dump needs the key it was written with (then rotate again).

## What is still open

- The security review (the whole folder; the Vault crypto composition is the author's own, section 4 of the proof lists its limits).
- The key file's access rules are set by hand by the DBA (Windows ACL on the file: the PostgreSQL service account read, the
  administrators full, nobody else).
- Restores are a superuser task (`pg_restore` of the vault schema, the grant on `pg_read_file`, the auth schema).
