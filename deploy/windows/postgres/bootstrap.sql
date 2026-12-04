-- CityKart Drishti on plain PostgreSQL (no Supabase): PART A, run ONCE by the database administrator AS A SUPERUSER.
-- DRAFT, NOT REVIEWED (feasibility proof 2026-11-26, docs/drishti/winpg-proof.md).
--
--   psql -h <db host> -U postgres -d postgres -v owner=ckdrishti_owner -v db=ckdrishti -v key_path='C:/ProgramData/CityKartDrishti/vault.key' -f bootstrap.sql
--   then, as the superuser:  \password ckdrishti_owner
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
-- A role made by a non-superuser with CREATEROLE carries its creator's ADMIN membership (PostgreSQL 16+); so does any ADMIN grant.
SELECT coalesce(pg_catalog.string_agg(u.rolname || ' (ADMIN, granted by ' || pg_catalog.pg_get_userbyid(m.grantor) || ')', ', '), '') AS drishti_reader_admins
FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles u ON u.oid = m.member
WHERE m.roleid = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'drishti_backup_reader') AND (m.admin_option AND NOT u.rolsuper) \gset
SELECT :'drishti_reader_admins' <> '' AS drishti_reader_taken \gset
\if :drishti_reader_taken
\echo 'Refused: the role drishti_backup_reader exists and a non-superuser administers it (it made it, or was given ADMIN):' :drishti_reader_admins
DO $$ BEGIN RAISE EXCEPTION 'drishti_backup_reader is administered by a non-superuser: drop it (DROP OWNED, DROP ROLE) and run this file again'; END $$;
\endif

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

-- A4. Search path of the owner in this database (migrations and their SECURITY DEFINER functions set their own where it matters).
SELECT pg_catalog.format('ALTER ROLE %I IN DATABASE %I SET search_path = "$user", public, extensions', :'owner', :'db') \gexec

-- A5. The Vault replacement (vault.sql): same objects and signatures as supabase_vault 0.3.1, on pgcrypto, key in a file.
\ir vault.sql
