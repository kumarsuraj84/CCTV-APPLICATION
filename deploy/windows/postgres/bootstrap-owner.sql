-- CityKart Drishti on plain PostgreSQL (no Supabase): PART B, run by the APPLICATION OWNER (not a superuser), after bootstrap.sql.
-- DRAFT, NOT REVIEWED (feasibility proof 2026-11-26, docs/drishti/winpg-proof.md).
--
--   psql -h <db host> -U ckdrishti_owner -d ckdrishti -f bootstrap-owner.sql
--   then set PostgREST's login password:  \password authenticator   (drishti_auth's is the superuser's step: bootstrap.sql)
--
-- Order of the whole install: bootstrap.sql (superuser) -> this file (PART B1) -> `auth migrate` as drishti_auth_migrator (Supabase
-- Auth creates its tables in schema auth) -> auth-ownership.sql (superuser) -> the application migrations (owner) -> PostgREST.
\set ON_ERROR_STOP on
SELECT current_user AS owner, current_database() AS db \gset

-- B1. The API roles PostgREST switches to (names fixed by the application and by Supabase Auth's JWTs). They are server-wide in
-- PostgreSQL: on a shared server, check first that no other application uses these names.
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
      ('anon', 'NOLOGIN NOINHERIT'),
      ('authenticated', 'NOLOGIN NOINHERIT'),
      ('service_role', 'NOLOGIN NOINHERIT BYPASSRLS'),
      ('authenticator', 'LOGIN NOINHERIT')           -- PostgREST's login
      -- Supabase Auth's runtime login drishti_auth is NOT made here any more (security re-review 3, R3-N1): bootstrap.sql A2d makes
      -- it as the superuser, so this owner never administers it and cannot grant it (DML on every Auth table) to another role.
    ) AS t(name, attrs) LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = r.name) THEN
      EXECUTE pg_catalog.format('CREATE ROLE %I %s', r.name, r.attrs);
    END IF;
  END LOOP;
END $$;
GRANT anon, authenticated, service_role TO authenticator;
-- As on Supabase: short statement timeouts for the API roles.
ALTER ROLE anon SET statement_timeout = '3s';
ALTER ROLE authenticated SET statement_timeout = '8s';
ALTER ROLE authenticator SET statement_timeout = '8s';
ALTER ROLE authenticator SET lock_timeout = '8s';
SELECT pg_catalog.format('GRANT CONNECT ON DATABASE %I TO authenticator', :'db') \gexec

-- Security re-review 2, R2-N1: drishti_auth is Supabase Auth's RUNTIME login only. It owns nothing: schema auth and every object in
-- it belong to drishti_auth_owner (bootstrap.sql A2d/A3b, made by the superuser); Auth's migrations run as drishti_auth_migrator;
-- auth-ownership.sql (superuser, after every `auth migrate`) grants drishti_auth and this owner their rights on Auth's tables. The
-- owner neither administers nor may act as drishti_auth (check.sql 23 and 73; security re-review 3, R3-N1).

-- B2. Schemas. (Schema auth: bootstrap.sql A3b.)
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'drishti_auth') THEN
    RAISE EXCEPTION 'role drishti_auth is missing: run bootstrap.sql (A2d makes it) first';
  END IF;
  IF pg_catalog.to_regnamespace('auth') IS NULL THEN
    RAISE EXCEPTION 'schema auth is missing: run bootstrap.sql (A3b makes it, owned by drishti_auth_owner) first';
  END IF;
END $$;
-- Schema extensions belongs to the DBA's superuser and is usable by every role (bootstrap.sql A3, security review 1 SEC-1): nothing
-- to grant here, and the owner may not create in it.
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
-- Migration bookkeeping, same table as the Supabase CLI (the app reads its level: ops_audit, release checks, backup.ps1).
CREATE SCHEMA IF NOT EXISTS supabase_migrations;
CREATE TABLE IF NOT EXISTS supabase_migrations.schema_migrations (version text PRIMARY KEY, statements text[], name text);

-- B3. Default privileges, as Supabase gives "postgres" in public: the service role gets everything new in public; nobody else.
SELECT pg_catalog.format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT ALL ON TABLES TO service_role', :'owner') \gexec
SELECT pg_catalog.format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT ALL ON SEQUENCES TO service_role', :'owner') \gexec
SELECT pg_catalog.format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO service_role', :'owner') \gexec
