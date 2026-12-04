-- CityKart Drishti on plain PostgreSQL: the BACKUP login (DW-2). DRAFT, NOT REVIEWED (with the rest of this folder).
--
--   psql -h <db host> -p <port> -U <superuser> -d ckdrishti -v backup=ckdrishti_backup -f backup-login.sql
--   then, in the same psql:  \password ckdrishti_backup      (the password is typed, never written in a file or on a command line)
--
-- Run it as a superuser, connected to the application database, after step 5 of README.md. Safe to repeat.
-- What the login may do, and nothing else:
--   - read every table, view and sequence (the predefined role pg_read_all_data) with row-level security bypassed (BYPASSRLS), so
--     pg_dump (backup.ps1, custom format) sees every row: auth.*, vault.secrets (ciphertext only: the Vault root key is a FILE on this
--     server, readable by the PostgreSQL service only, never in a dump), supabase_migrations.*, public.*;
--   - record its own run for the Health page's "Last backup": INSERT and UPDATE on public.housekeeping_runs (one row per task).
-- It is not a superuser, owns nothing, cannot create databases or roles, cannot replicate, and cannot call the Vault's key functions
-- (vault._key() / vault._decrypt() are executable by their owners only: vault.sql), so it cannot decrypt an NVR password.
-- The app server's scheduled backup reads its password from a libpq password file in the locked configuration folder
-- (Database.PassFile, install-citykart.md); people use the variable named by Database.PasswordEnv.
\set ON_ERROR_STOP on
\if :{?backup}
\else
  \set backup ckdrishti_backup
\endif
SET search_path = pg_catalog, pg_temp;

SELECT pg_catalog.format('CREATE ROLE %I LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS', :'backup')
WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = :'backup') \gexec
-- An existing role is brought to exactly these attributes (never a superuser).
SELECT pg_catalog.format('ALTER ROLE %I LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS', :'backup') \gexec
SELECT pg_catalog.format('GRANT pg_read_all_data TO %I', :'backup') \gexec
SELECT pg_catalog.format('GRANT CONNECT ON DATABASE %I TO %I', pg_catalog.current_database(), :'backup') \gexec
SELECT pg_catalog.format('GRANT INSERT, UPDATE ON public.housekeeping_runs TO %I', :'backup') \gexec

-- What it ended up with (no secret).
SELECT r.rolname, r.rolcanlogin AS login, r.rolsuper AS superuser, r.rolbypassrls AS bypassrls, r.rolcreatedb AS createdb, r.rolcreaterole AS createrole,
       (SELECT pg_catalog.string_agg(g.rolname, ', ') FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles g ON g.oid = m.roleid WHERE m.member = r.oid) AS member_of
FROM pg_catalog.pg_roles r WHERE r.rolname = :'backup';
