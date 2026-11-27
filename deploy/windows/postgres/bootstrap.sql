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

\connect :db
\set ON_ERROR_STOP on
REVOKE CONNECT, TEMPORARY ON DATABASE :"db" FROM PUBLIC;
-- pg_read_file is superuser-only by default; this database's copy is opened to the key holder only.
GRANT EXECUTE ON FUNCTION pg_catalog.pg_read_file(text) TO drishti_vault_keyholder;

-- A3. Extensions in their own schema, as on Supabase (the migrations call extensions.digest). Both are "trusted" extensions, so the
-- owner could create them itself; they are made here so the Vault functions below find them.
CREATE SCHEMA IF NOT EXISTS extensions AUTHORIZATION :"owner";
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA extensions;
GRANT USAGE ON SCHEMA extensions TO drishti_vault_keyholder;

-- A4. Search path of the owner in this database (migrations and their SECURITY DEFINER functions set their own where it matters).
SELECT pg_catalog.format('ALTER ROLE %I IN DATABASE %I SET search_path = "$user", public, extensions', :'owner', :'db') \gexec

-- A5. The Vault replacement (vault.sql): same objects and signatures as supabase_vault 0.3.1, on pgcrypto, key in a file.
\ir vault.sql
