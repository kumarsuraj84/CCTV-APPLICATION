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
   CLI does; it refuses a gap, a file out of order or a changed file before changing anything. Later updates: `update.ps1` with
   `MigrationMode = 'Runner'` (docs/drishti/runbooks/windows-services.md).
6. **DBA**: `psql -h <host> -p <port> -U postgres -d ckdrishti -v owner=ckdrishti_owner -f check.sql` must end with
   `RESULT: every check passed`. Then PostgREST starts as `authenticator`.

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
