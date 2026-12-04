-- CityKart Drishti on plain PostgreSQL: the BACKUP login (DW-2). DRAFT, NOT REVIEWED (with the rest of this folder).
--
--   $env:PGOPTIONS='-c event_triggers=off'     (PostgreSQL 17 or later: README.md)
--   psql -h <db host> -p <port> -U <superuser> -d ckdrishti -v owner=ckdrishti_owner -v backup=ckdrishti_backup -f backup-login.sql
--   then, in the same psql:  \password ckdrishti_backup      (the password is typed, never written in a file or on a command line)
--
-- Run it as a superuser, connected to the application database, after step 5 of README.md (the migrations), and again after an
-- update that adds a schema. Safe to repeat.
-- Security review 1, SEC-2. What the login may do, and nothing else:
--   - read the rows pg_dump of THIS database needs, through the NOLOGIN role drishti_backup_reader (its only member): SELECT on the
--     tables and sequences of the schemas public, auth and supabase_migrations, and on the table vault.secrets (ciphertext only; the
--     Vault root key is a FILE on this server, never in a dump; not the view vault.decrypted_secrets), plus default privileges for the
--     tables made later. The login itself has BYPASSRLS (an attribute is not inherited), so row-level security does not hide rows.
--     The application's privilege_violations() allows drishti_backup_reader SELECT and nothing else (migrations 20261021000069 and 0071: it also reports any member but the backup login).
--   - nothing server-wide: NOT pg_read_all_data (that reads pg_catalog.pg_authid, i.e. every role's password verifier, the DBA's
--     included); a dump of one database never needs pg_authid;
--   - no write at all. It no longer records "Last backup" in public.housekeeping_runs: that table belongs to the application owner,
--     who could put a trigger on it and so run code with this login's rights (check.sql checks 45 and 51).
-- It is not a superuser, owns nothing, cannot create databases or roles, cannot replicate, and cannot call the Vault's key functions
-- (vault._key() / vault._decrypt() are executable by their owners only: vault.sql), so it cannot decrypt an NVR password.
-- The application owner cannot add a member to drishti_backup_reader (a superuser made it; the owner has no ADMIN on it).
-- The app server's scheduled backup reads its password from a libpq password file in the locked configuration folder
-- (Database.PassFile, install-citykart.md); people use the variable named by Database.PasswordEnv.
\set ON_ERROR_STOP on
\if :{?backup}
\else
  \set backup ckdrishti_backup
\endif
\if :{?owner}
\else
  \set owner ckdrishti_owner
\endif
SET search_path = pg_catalog, pg_temp;
-- Security review 1, SEC-4: refused with event triggers on (PostgreSQL 17+).
SELECT (pg_catalog.current_setting('server_version_num')::integer >= 170000
        AND coalesce(pg_catalog.current_setting('event_triggers', true), 'on') <> 'off') AS drishti_evt_on \gset
\if :drishti_evt_on
DO $$ BEGIN RAISE EXCEPTION 'event triggers are on for this superuser session: set PGOPTIONS=-c event_triggers=off (README.md)'; END $$;
\endif

-- Only at migration level 20261021000071 or later: before it, privilege_violations() (and so the self-test of every later migration)
-- reports the reader's SELECT grants. Read from the catalog only (the migration table is the owner's).
SELECT coalesce((SELECT pg_catalog.strpos(p.prosrc, 'only the backup login may be') > 0 FROM pg_catalog.pg_proc p
                 WHERE p.oid = pg_catalog.to_regprocedure('public.privilege_violations()')), false) AS drishti_level_ok \gset
\if :drishti_level_ok
\else
DO $$ BEGIN RAISE EXCEPTION 'backup-login.sql: apply the migrations first (level 20261021000071 or later: README.md step 5)'; END $$;
\endif

-- The reader role (server-wide name, like drishti_vault_keyholder; bootstrap.sql A2b makes it) and the login. Security re-review 1,
-- R1-N3: a reader that a non-superuser created (PostgreSQL 16+ gives the creator ADMIN) or administers is refused before anything
-- changes: whoever administers it could add members to it once it holds the SELECT grants.
SELECT coalesce(pg_catalog.string_agg(u.rolname || ' (ADMIN, granted by ' || pg_catalog.pg_get_userbyid(m.grantor) || ')', ', '), '') AS drishti_reader_admins
FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles u ON u.oid = m.member
WHERE m.roleid = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'drishti_backup_reader') AND m.admin_option AND NOT u.rolsuper \gset
-- Security re-review 2, R2-N3: the same for the backup LOGIN (bootstrap.sql A2c makes it, NOLOGIN, as the superuser). A login that a
-- non-superuser created or administers is refused: whoever administers it could change its password, log in as it, or grant it on.
SELECT coalesce(pg_catalog.string_agg(u.rolname || ' (ADMIN, granted by ' || pg_catalog.pg_get_userbyid(m.grantor) || ')', ', '), '') AS drishti_login_admins
FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles u ON u.oid = m.member
WHERE m.roleid = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = :'backup') AND m.admin_option AND NOT u.rolsuper \gset
SELECT :'drishti_reader_admins' <> '' AS drishti_reader_taken, :'drishti_login_admins' <> '' AS drishti_login_taken \gset
\if :drishti_login_taken
\echo 'Refused: the backup login' :backup 'is administered by a non-superuser (it made the role, or was given ADMIN):' :drishti_login_admins
\echo 'It was not made by bootstrap.sql (A2c). Look at who made it and what it did; then, as a superuser: REASSIGN/DROP OWNED BY the login; DROP ROLE it; run bootstrap.sql (it makes the login again) and this file again.'
DO $$ BEGIN RAISE EXCEPTION 'backup-login.sql: the backup login is administered by a non-superuser (see above); nothing was changed'; END $$;
\endif
\if :drishti_reader_taken
\echo 'Refused: the role drishti_backup_reader is administered by a non-superuser (it made the role, or was given ADMIN):' :drishti_reader_admins
\echo 'It was not made by bootstrap.sql. Look at who made it; then, as a superuser: REASSIGN/DROP OWNED BY drishti_backup_reader; DROP ROLE drishti_backup_reader; and run this file again.'
DO $$ BEGIN RAISE EXCEPTION 'backup-login.sql: drishti_backup_reader is administered by a non-superuser (see above); nothing was changed'; END $$;
\endif
SELECT 'CREATE ROLE drishti_backup_reader NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'
WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'drishti_backup_reader') \gexec
ALTER ROLE drishti_backup_reader NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
SELECT pg_catalog.format('CREATE ROLE %I LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS', :'backup')
WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = :'backup') \gexec
-- An existing login is brought to exactly these attributes (never a superuser) and loses every other membership and every direct
-- grant (pg_read_all_data and the housekeeping_runs write of the first version of this file included).
SELECT pg_catalog.format('ALTER ROLE %I LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS', :'backup') \gexec
SELECT pg_catalog.format('REVOKE %I FROM %I', g.rolname, u.rolname)
FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles g ON g.oid = m.roleid JOIN pg_catalog.pg_roles u ON u.oid = m.member
WHERE (u.rolname = :'backup' AND g.rolname <> 'drishti_backup_reader') OR u.rolname = 'drishti_backup_reader'
   OR (g.rolname = 'drishti_backup_reader' AND u.rolname <> :'backup')
   -- R2-N3: nobody is a member of the login itself.
   OR g.rolname = :'backup' \gexec
SELECT pg_catalog.format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM %I, drishti_backup_reader', n.nspname, :'backup')
FROM pg_catalog.pg_namespace n WHERE n.nspname IN ('public', 'auth', 'vault', 'supabase_migrations', 'extensions') \gexec
SELECT pg_catalog.format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM %I, drishti_backup_reader', n.nspname, :'backup')
FROM pg_catalog.pg_namespace n WHERE n.nspname IN ('public', 'auth', 'vault', 'supabase_migrations', 'extensions') \gexec
SELECT pg_catalog.format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA %I FROM %I, drishti_backup_reader', n.nspname, :'backup')
FROM pg_catalog.pg_namespace n WHERE n.nspname IN ('public', 'auth', 'vault', 'supabase_migrations') \gexec
-- Default privileges that name the login itself (none is made by this version) are removed.
SELECT pg_catalog.format('ALTER DEFAULT PRIVILEGES FOR ROLE %I%s REVOKE ALL ON %s FROM %I', pg_catalog.pg_get_userbyid(d.defaclrole),
         CASE WHEN d.defaclnamespace = 0 THEN '' ELSE pg_catalog.format(' IN SCHEMA %I', (SELECT n.nspname FROM pg_catalog.pg_namespace n WHERE n.oid = d.defaclnamespace)) END,
         CASE d.defaclobjtype WHEN 'r' THEN 'TABLES' WHEN 'S' THEN 'SEQUENCES' WHEN 'f' THEN 'FUNCTIONS' WHEN 'T' THEN 'TYPES' WHEN 'n' THEN 'SCHEMAS' END, :'backup')
FROM pg_catalog.pg_default_acl d CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) a
WHERE a.grantee = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = :'backup')
GROUP BY d.defaclrole, d.defaclnamespace, d.defaclobjtype \gexec
SELECT pg_catalog.format('GRANT drishti_backup_reader TO %I WITH INHERIT TRUE, SET FALSE, ADMIN FALSE', :'backup') \gexec

SELECT pg_catalog.format('GRANT CONNECT ON DATABASE %I TO %I', pg_catalog.current_database(), :'backup') \gexec
SELECT pg_catalog.format('GRANT USAGE ON SCHEMA %I TO drishti_backup_reader', n.nspname)
FROM pg_catalog.pg_namespace n WHERE n.nspname IN ('public', 'auth', 'vault', 'supabase_migrations') \gexec
-- Tables (ordinary and partitioned), materialized views and sequences only: no view (pg_dump does not read rows from a view).
SELECT pg_catalog.format('GRANT SELECT ON %I.%I TO drishti_backup_reader', n.nspname, c.relname)
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname IN ('public', 'auth', 'supabase_migrations') AND c.relkind IN ('r', 'p', 'm', 'S') \gexec
GRANT SELECT ON vault.secrets TO drishti_backup_reader;
-- Tables made later by the migrations (the owner) and by Supabase Auth's migrations (drishti_auth_owner: security re-review 2, R2-N1;
-- auth-ownership.sql removes the default privileges that earlier versions of this file made FOR ROLE drishti_auth).
SELECT pg_catalog.format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT SELECT ON TABLES TO drishti_backup_reader', :'owner', s)
FROM pg_catalog.unnest(ARRAY['public', 'supabase_migrations']) s \gexec
SELECT pg_catalog.format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT SELECT ON SEQUENCES TO drishti_backup_reader', :'owner', s)
FROM pg_catalog.unnest(ARRAY['public', 'supabase_migrations']) s \gexec
ALTER DEFAULT PRIVILEGES FOR ROLE drishti_auth_owner IN SCHEMA auth GRANT SELECT ON TABLES TO drishti_backup_reader;
ALTER DEFAULT PRIVILEGES FOR ROLE drishti_auth_owner IN SCHEMA auth GRANT SELECT ON SEQUENCES TO drishti_backup_reader;

-- What it ended up with (no secret).
SELECT r.rolname, r.rolcanlogin AS login, r.rolsuper AS superuser, r.rolbypassrls AS bypassrls, r.rolcreatedb AS createdb, r.rolcreaterole AS createrole,
       (SELECT pg_catalog.string_agg(g.rolname, ', ') FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles g ON g.oid = m.roleid WHERE m.member = r.oid) AS member_of,
       pg_catalog.has_table_privilege(r.oid, 'pg_catalog.pg_authid', 'SELECT') AS reads_pg_authid
FROM pg_catalog.pg_roles r WHERE r.rolname = :'backup';
