-- CityKart Drishti on plain PostgreSQL (no Supabase): PART A, run ONCE by the database administrator AS A SUPERUSER.
-- DRAFT, NOT REVIEWED (feasibility proof 2026-11-26, docs/drishti/winpg-proof.md).
--
--   psql -h <db host> -U postgres -d postgres -v owner=ckdrishti_owner -v db=ckdrishti -v key_path='C:/ProgramData/CityKartDrishti/vault.key' -f bootstrap.sql
--   then, as the superuser:  \password ckdrishti_owner,  \password drishti_auth_migrator  (Supabase Auth's migrations, A2d)
--   and  \password drishti_auth  (Supabase Auth's runtime login, A2d; its password goes into auth.env)
--   (the backup login gets its password later: backup-login.sql)
--
-- Everything that does NOT need a superuser is in bootstrap-owner.sql (PART B), run as the owner login made here.
-- Needs PostgreSQL 16 or later (CREATEROLE limited to roles the creator administers) and the contrib extensions pgcrypto, btree_gist.
-- No password in this file: set it with \password (never on a command line, never in a log).
\set ON_ERROR_STOP on
-- Security review 1, SEC-4: an event trigger (a login trigger on PostgreSQL 17+, or a DDL trigger) runs its function with this
-- superuser's rights. Run every superuser step with event triggers off for the session (README.md):
--   $env:PGOPTIONS='-c event_triggers=off'     (PostgreSQL 17 or later; the setting does not exist on 16)
SELECT (pg_catalog.current_setting('server_version_num')::integer >= 170000
        AND coalesce(pg_catalog.current_setting('event_triggers', true), 'on') <> 'off') AS drishti_evt_on \gset
\if :drishti_evt_on
\echo 'Refused: PostgreSQL 17 or later and event triggers are on for this session. Set $env:PGOPTIONS=''-c event_triggers=off'' first (README.md).'
DO $$ BEGIN RAISE EXCEPTION 'event triggers are on for this superuser session'; END $$;
\endif
\if :{?owner}
\else
  \set owner ckdrishti_owner
\endif
\if :{?db}
\else
  \set db ckdrishti
\endif
\if :{?backup}
\else
  \set backup ckdrishti_backup
\endif
\if :{?key_path}
\else
  \echo 'key_path is required (absolute path of the Vault key file, readable by the PostgreSQL service account only)'
  \quit
\endif

-- A1. The application's database owner. NOT a superuser. CREATEROLE: it makes and administers the API roles itself (PART B).
-- BYPASSRLS: like Supabase's "postgres", the owner's SECURITY DEFINER functions must read auth.users / auth.mfa_factors /
-- auth.sessions, on which Supabase Auth enables row-level security with no policy. (Also needed to create the BYPASSRLS roles
-- service_role, app_web, media_service, monitor_worker: PostgreSQL 16+ lets only a BYPASSRLS role give that attribute.)
SELECT pg_catalog.format('CREATE ROLE %I LOGIN NOSUPERUSER CREATEROLE BYPASSRLS NOCREATEDB NOREPLICATION', :'owner')
 WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = :'owner') \gexec
SELECT pg_catalog.format('CREATE DATABASE %I OWNER %I ENCODING %L TEMPLATE template0', :'db', :'owner', 'UTF8')
 WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_database WHERE datname = :'db') \gexec

-- A2. The Vault key holder: owns the vault schema and is the ONLY role that can read the key file. NOLOGIN, no members, nobody may
-- SET ROLE to it (not even the owner). pg_read_server_files lets it read a file outside the data directory: that is wide (any file
-- the PostgreSQL service account can read), so it owns nothing but the vault objects below, whose bodies are fixed.
SELECT 'CREATE ROLE drishti_vault_keyholder NOLOGIN NOINHERIT NOCREATEROLE NOCREATEDB NOBYPASSRLS'
 WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'drishti_vault_keyholder') \gexec
-- WITH INHERIT TRUE: the role itself is NOINHERIT, and a NOINHERIT member does not use a membership's rights unless the grant says so.
GRANT pg_read_server_files TO drishti_vault_keyholder WITH INHERIT TRUE;

-- A2b. The backup reader role (security re-review 1, R1-N3): made HERE, by the superuser, before the application owner exists or can
-- log in, so the owner can never create it first and keep ADMIN on it. backup-login.sql (after the migrations) gives it its SELECT
-- grants and its only member, the backup login, and refuses a reader that a non-superuser created or administers.
SELECT 'CREATE ROLE drishti_backup_reader NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'
 WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'drishti_backup_reader') \gexec
-- A2c. The backup LOGIN itself (security re-review 2, R2-N3), made here as well, NOLOGIN and without a password until backup-login.sql
-- (after the migrations) gives it LOGIN and its rights: the owner can no longer create it first, keep ADMIN on it and grant it on.
SELECT pg_catalog.format('CREATE ROLE %I NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS', :'backup')
 WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = :'backup') \gexec

-- A2d. Supabase Auth's objects (security re-review 2, R2-N1). The application owner's SECURITY DEFINER functions call auth.uid() and
-- auth.jwt() and write Auth's tables: whoever owns those objects could replace auth.uid() or put a trigger on auth.users and so run
-- code as the application owner (every NVR password). Ownership and runtime use are therefore separate, as for the application:
--   drishti_auth_owner     NOLOGIN: owns schema auth and every object in it. Made here by the superuser: neither the application
--                          owner nor Supabase Auth's runtime login drishti_auth can administer it or become it.
--   drishti_auth_migrator  member of drishti_auth_owner (SET, INHERIT; every session starts AS drishti_auth_owner): used only for
--                          Supabase Auth's own migrations (`auth migrate`, at install and when auth.exe changes). NOLOGIN except
--                          while such a migrate runs (security re-review 3: ALTER ROLE ... LOGIN before, NOLOGIN after; README.md;
--                          auth-ownership.sql sets NOLOGIN again). Its password is the DBA's (\password drishti_auth_migrator),
--                          never in auth.env.
--   drishti_auth           Supabase Auth's runtime login (auth.env): USAGE on schema auth, SELECT/INSERT/UPDATE/DELETE on its
--                          tables, its sequences, EXECUTE, BYPASSRLS; it owns nothing and has no TRIGGER, REFERENCES, TRUNCATE or
--                          CREATE (auth-ownership.sql, run by the superuser after every `auth migrate`). Made HERE too (security
--                          re-review 3, R3-N1): made by the application owner, the owner held ADMIN on it and could grant it (and so
--                          DML on every Auth table) to anon.
--   postgres               Supabase Auth's migrations grant SELECT on their tables to a role named postgres (WITH GRANT OPTION)
--                          and stop when it does not exist. Usually it is the DBA's own superuser; when it is absent it is made
--                          here NOLOGIN, with no attribute and no member (check.sql 76). The application never uses it
--                          (public.db_owner_role() names the owner of public.organizations).
SELECT 'CREATE ROLE drishti_auth_owner NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'
 WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'drishti_auth_owner') \gexec
SELECT 'CREATE ROLE drishti_auth_migrator NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'
 WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'drishti_auth_migrator') \gexec
SELECT 'CREATE ROLE drishti_auth LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS'
 WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'drishti_auth') \gexec
SELECT 'CREATE ROLE postgres NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'
 WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'postgres') \gexec

-- A role made by a non-superuser with CREATEROLE carries its creator's ADMIN membership (PostgreSQL 16+); so does any ADMIN grant.
-- Whoever administers one of these roles could add members to it (or, for a login, change its password): refused.
SELECT coalesce(pg_catalog.string_agg(g.rolname || ': ' || u.rolname || ' (ADMIN, granted by ' || pg_catalog.pg_get_userbyid(m.grantor) || ')', ', '), '') AS drishti_reader_admins
FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles u ON u.oid = m.member JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
WHERE g.rolname IN ('drishti_backup_reader', :'backup', 'drishti_auth_owner', 'drishti_auth_migrator', 'drishti_auth') AND m.admin_option AND NOT u.rolsuper \gset
SELECT :'drishti_reader_admins' <> '' AS drishti_reader_taken \gset
\if :drishti_reader_taken
\echo 'Refused: a role this file makes exists and a non-superuser administers it (it made it, or was given ADMIN):' :drishti_reader_admins
\echo 'An install made before security re-review 3 (drishti_auth made by the owner in bootstrap-owner.sql): as the superuser, first look at the members of drishti_auth (check.sql 73), then'
\echo '  REVOKE drishti_auth FROM ckdrishti_owner CASCADE;   (removes the owner''s ADMIN and every grant of drishti_auth it made) and run this file again.'
\echo '  This file then also removes every per-role setting of drishti_auth, drishti_auth_migrator and drishti_auth_owner (security re-review 4,'
\echo '  R4-N1: ALTER ROLE ... RESET ALL and ALTER ROLE ... IN DATABASE <db> RESET ALL, for every database) and sets its own again; check.sql 77.'
DO $$ BEGIN RAISE EXCEPTION 'a role of bootstrap.sql (drishti_backup_reader, the backup login, drishti_auth_owner, drishti_auth_migrator or drishti_auth) is administered by a non-superuser: see above; nothing was changed'; END $$;
\endif
-- Security re-review 4, R4-N1: on an install made before re-review 3 the owner administered drishti_auth and could give it settings
-- (ALTER ROLE drishti_auth [IN DATABASE ...] SET search_path = public, ...: the owner's functions would then run inside Auth's
-- sessions, with BYPASSRLS). Every per-role setting of the three Auth roles is removed, in every database, and this file's own are
-- set again below (check.sql 77). Safe to repeat.
ALTER ROLE drishti_auth_owner RESET ALL;
ALTER ROLE drishti_auth_migrator RESET ALL;
ALTER ROLE drishti_auth RESET ALL;
SELECT pg_catalog.format('ALTER ROLE %I IN DATABASE %I RESET ALL', u.rolname, b.datname)
  FROM pg_catalog.pg_db_role_setting s JOIN pg_catalog.pg_roles u ON u.oid = s.setrole JOIN pg_catalog.pg_database b ON b.oid = s.setdatabase
 WHERE u.rolname IN ('drishti_auth', 'drishti_auth_migrator', 'drishti_auth_owner') \gexec
ALTER ROLE drishti_auth_owner NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
-- LOGIN or not is left as it is (NOLOGIN when made; the DBA switches it on only for a migrate).
ALTER ROLE drishti_auth_migrator NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE drishti_auth LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS;
ALTER ROLE drishti_auth SET search_path = auth;
ALTER ROLE drishti_auth SET idle_in_transaction_session_timeout = 60000;
GRANT drishti_auth_owner TO drishti_auth_migrator WITH INHERIT TRUE, SET TRUE, ADMIN FALSE;
-- Every session of the migrator runs as drishti_auth_owner, so what Supabase Auth's migrations create belongs to it directly.
ALTER ROLE drishti_auth_migrator SET role = drishti_auth_owner;
ALTER ROLE drishti_auth_migrator SET search_path = auth;

\connect :db
\set ON_ERROR_STOP on
-- The new connection gets PGOPTIONS again; checked once more (an event trigger is per database).
SELECT (pg_catalog.current_setting('server_version_num')::integer >= 170000
        AND coalesce(pg_catalog.current_setting('event_triggers', true), 'on') <> 'off') AS drishti_evt_on \gset
\if :drishti_evt_on
DO $$ BEGIN RAISE EXCEPTION 'event triggers are on for this superuser session'; END $$;
\endif
REVOKE CONNECT, TEMPORARY ON DATABASE :"db" FROM PUBLIC;
-- pg_read_file is superuser-only by default; this database's copy is opened to the key holder only.
GRANT EXECUTE ON FUNCTION pg_catalog.pg_read_file(text) TO drishti_vault_keyholder;

-- A3. Extensions in their own schema, as on Supabase (the migrations call extensions.digest). Security review 1, SEC-1: the schema and
-- both extensions belong to THIS SUPERUSER, never to the application owner. The Vault's key-holder functions call pgcrypto there
-- (extensions.hmac / encrypt_iv / decrypt_iv / gen_random_bytes) with the root key as an argument: whoever could create or replace a
-- function in this schema (or rename it) would receive the key and run code as the key holder. Nobody but this superuser may create
-- in it; everyone may use it (USAGE to PUBLIC: pgcrypto's functions are executable by PUBLIC anyway, as on Supabase). vault.sql
-- (included below, and run alone for upgrades) repeats these steps on an existing install and refuses a schema that holds anything
-- but the extensions' own functions.
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA extensions;

-- A3b. Schema auth (security re-review 2, R2-N1): made here, owned by drishti_auth_owner (A2d). Supabase Auth's migrations run as
-- drishti_auth_migrator and create their objects in it; auth-ownership.sql then gives the runtime login drishti_auth and the
-- application owner their rights.
CREATE SCHEMA IF NOT EXISTS auth AUTHORIZATION drishti_auth_owner;
SELECT pg_catalog.format('GRANT CONNECT ON DATABASE %I TO drishti_auth_migrator, drishti_auth', :'db') \gexec

-- A4. Search path of the owner in this database (migrations and their SECURITY DEFINER functions set their own where it matters).
SELECT pg_catalog.format('ALTER ROLE %I IN DATABASE %I SET search_path = "$user", public, extensions', :'owner', :'db') \gexec

-- A5. The Vault replacement (vault.sql): same objects and signatures as supabase_vault 0.3.1, on pgcrypto, key in a file.
\ir vault.sql
