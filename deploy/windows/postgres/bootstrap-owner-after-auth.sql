-- CityKart Drishti on plain PostgreSQL: REPLACED by auth-ownership.sql (security re-review 2, R2-N1). Kept only so that an older
-- install script that still runs it stops with a clear message instead of granting the old way.
--
-- Earlier versions ran here as the APPLICATION OWNER, used SET ROLE drishti_auth and granted the owner ALL on Auth's tables, while
-- drishti_auth (Supabase Auth's runtime login) owned schema auth, auth.uid() / auth.jwt() and every Auth table: that login could then
-- run code as the application owner. Now:
--   1. `auth migrate` runs as drishti_auth_migrator (bootstrap.sql A2d; its sessions run as drishti_auth_owner);
--   2. then, AS A SUPERUSER:  psql ... -U <superuser> -d ckdrishti -v owner=ckdrishti_owner -f auth-ownership.sql
\set ON_ERROR_STOP on
DO $$ BEGIN
  RAISE EXCEPTION 'bootstrap-owner-after-auth.sql is replaced by auth-ownership.sql, run as a superuser after auth migrate (README.md); nothing was changed';
END $$;
