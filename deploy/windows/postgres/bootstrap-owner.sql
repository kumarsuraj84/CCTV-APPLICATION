-- CityKart Drishti on plain PostgreSQL (no Supabase): PART B, run by the APPLICATION OWNER (not a superuser), after bootstrap.sql.
-- DRAFT, NOT REVIEWED (feasibility proof 2026-11-26, docs/drishti/winpg-proof.md).
--
--   psql -h <db host> -U ckdrishti_owner -d ckdrishti -f bootstrap-owner.sql
--   then set the two login passwords:  \password authenticator   and   \password drishti_auth
--
-- Order of the whole install: bootstrap.sql (superuser) -> this file (PART B1) -> start Supabase Auth once (it creates its tables in
-- schema auth) -> bootstrap-owner-after-auth.sql (PART B2) -> the application migrations (owner) -> PostgREST.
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
      ('authenticator', 'LOGIN NOINHERIT'),          -- PostgREST's login
      ('drishti_auth', 'LOGIN NOINHERIT')            -- Supabase Auth's login (the role supabase_auth_admin on Supabase)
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
ALTER ROLE drishti_auth SET search_path = auth;
ALTER ROLE drishti_auth SET idle_in_transaction_session_timeout = 60000;
SELECT pg_catalog.format('GRANT CONNECT ON DATABASE %I TO authenticator, drishti_auth', :'db') \gexec

-- The owner may act as Supabase Auth's role (to create its schema and to grant on its tables in B2). Without INHERIT: the owner does
-- not silently hold Auth's rights; B2 grants exactly what the migrations need.
SELECT pg_catalog.format('GRANT drishti_auth TO %I WITH INHERIT FALSE, SET TRUE', :'owner') \gexec

-- B2. Schemas.
CREATE SCHEMA IF NOT EXISTS auth AUTHORIZATION drishti_auth;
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
