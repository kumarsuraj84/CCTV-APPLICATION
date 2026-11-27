-- CityKart Drishti on plain PostgreSQL: PART B2, run by the APPLICATION OWNER after Supabase Auth has created its tables (first start
-- of auth.exe, or `auth migrate`). DRAFT, NOT REVIEWED (feasibility proof 2026-11-26).
-- What Supabase gives "postgres" on the auth schema and what the migrations use: FK to auth.users, a trigger on auth.users, reads of
-- auth.users / auth.mfa_factors / auth.sessions, deletes of auth.sessions / auth.refresh_tokens.
\set ON_ERROR_STOP on
SELECT current_user AS owner \gset
SET ROLE drishti_auth;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
SELECT pg_catalog.format('GRANT USAGE ON SCHEMA auth TO %I', :'owner') \gexec
SELECT pg_catalog.format('GRANT ALL ON ALL TABLES IN SCHEMA auth TO %I', :'owner') \gexec
SELECT pg_catalog.format('GRANT ALL ON ALL SEQUENCES IN SCHEMA auth TO %I', :'owner') \gexec
SELECT pg_catalog.format('ALTER DEFAULT PRIVILEGES IN SCHEMA auth GRANT ALL ON TABLES TO %I', :'owner') \gexec
SELECT pg_catalog.format('ALTER DEFAULT PRIVILEGES IN SCHEMA auth GRANT ALL ON SEQUENCES TO %I', :'owner') \gexec
RESET ROLE;
