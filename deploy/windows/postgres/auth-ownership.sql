-- CityKart Drishti on plain PostgreSQL: Supabase Auth's objects, run by the database administrator AS A SUPERUSER after EVERY
-- `auth migrate` (at install, and whenever auth.exe changes). DRAFT, NOT REVIEWED (with the rest of this folder).
--
--   $env:PGOPTIONS='-c event_triggers=off'     (PostgreSQL 17 or later: README.md)
--   psql -h <db host> -p <port> -U <superuser> -d ckdrishti -v owner=ckdrishti_owner -f auth-ownership.sql
--
-- Security re-review 2, R2-N1. The application owner's SECURITY DEFINER functions call auth.uid() / auth.jwt() and write Auth's tables.
-- Whoever owns those objects can replace auth.uid() or put a trigger on auth.users, and so run code as the application owner, who can
-- read every NVR password. Ownership and runtime use are therefore separate (as for the application itself):
--   - drishti_auth_owner (NOLOGIN, made by bootstrap.sql A2d) owns schema auth and every object in it. This file moves to it anything
--     in schema auth that another role owns (Auth's migrations run by drishti_auth itself in earlier installs, or by
--     drishti_auth_migrator without its default role).
--   - drishti_auth, Supabase Auth's runtime login (auth.env): USAGE on schema auth; SELECT, INSERT, UPDATE, DELETE on its tables;
--     USAGE, SELECT, UPDATE on its sequences; EXECUTE on its functions; BYPASSRLS (step 0). It owns nothing; no TRIGGER, REFERENCES,
--     TRUNCATE, CREATE.
--   - the application owner: USAGE; SELECT, INSERT, UPDATE, DELETE, REFERENCES (its foreign keys to auth.users) and TRIGGER (its
--     trigger drishti_users_role_check on auth.users) on the tables; USAGE, SELECT on the sequences.
--   - anon, authenticated, service_role: USAGE on the schema (row-level security policies call auth.uid()).
--   - drishti_backup_reader: SELECT on the tables and sequences, once backup-login.sql has given it the schema (USAGE).
-- Supabase Auth v2.197.0 runs no DDL when it serves (verified 2026-12-04 with log_statement=all: its only runtime statements are DML
-- and SHOW). Its optional index worker (GOTRUE_INDEX_WORKER_ENSURE_USER_SEARCH_INDEXES_EXIST, off unless set) creates indexes on
-- auth.users at start-up and needs ownership: leave it off (auth.env). This is stricter than Supabase's own model, where Auth's
-- login (supabase_auth_admin) owns its schema.
-- Safe to repeat. One transaction: nothing changes unless all of it succeeds. Changes nothing outside schema auth (and the default
-- privileges of drishti_auth / drishti_auth_migrator in it). No secret.
\set ON_ERROR_STOP on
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

-- The roles must be as bootstrap.sql A2d makes them (a superuser's; nobody else administers them) and drishti_auth must exist.
SELECT coalesce(pg_catalog.string_agg(g.rolname || ': ' || u.rolname || ' (ADMIN, granted by ' || pg_catalog.pg_get_userbyid(m.grantor) || ')', ', '), '') AS drishti_auth_admins
FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles u ON u.oid = m.member JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
WHERE g.rolname IN ('drishti_auth_owner', 'drishti_auth_migrator', 'drishti_auth') AND m.admin_option AND NOT u.rolsuper \gset
SELECT NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'drishti_auth_owner')
    OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'drishti_auth')
    OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = :'owner')
    OR pg_catalog.to_regnamespace('auth') IS NULL AS drishti_auth_missing,
       :'drishti_auth_admins' <> '' AS drishti_auth_taken \gset
\if :drishti_auth_missing
DO $$ BEGIN RAISE EXCEPTION 'auth-ownership.sql: drishti_auth_owner (bootstrap.sql A2d), drishti_auth (bootstrap-owner.sql), the owner or schema auth is missing; nothing was changed'; END $$;
\endif
\if :drishti_auth_taken
\echo 'Refused: a non-superuser administers drishti_auth_owner, drishti_auth_migrator or drishti_auth (bootstrap.sql explains the conversion of an earlier install):' :drishti_auth_admins
DO $$ BEGIN RAISE EXCEPTION 'auth-ownership.sql: drishti_auth_owner, drishti_auth_migrator or drishti_auth is administered by a non-superuser (see above); nothing was changed'; END $$;
\endif

-- The backup reader keeps its reading rights on Auth's tables when backup-login.sql has already given it the schema.
SELECT coalesce(pg_catalog.has_schema_privilege('drishti_backup_reader', 'auth', 'USAGE'), false) AS drishti_reader_auth
WHERE EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'drishti_backup_reader') \gset
\if :{?drishti_reader_auth}
\else
\set drishti_reader_auth false
\endif

BEGIN;
-- 0. Supabase Auth enables row-level security, with no policy, on 16 of its tables. Their owner was exempt; the runtime login no
-- longer owns them, so it gets BYPASSRLS (as Supabase's supabase_auth_admin effectively has, by owning them). It has rights on
-- schema auth only (check.sql 73), so the attribute reaches no other table.
ALTER ROLE drishti_auth BYPASSRLS;
-- 1. Ownership: the schema, then every relation, routine and type in it that drishti_auth_owner does not own (a superuser's objects
-- are left alone). Indexes and the sequences of identity / serial columns follow their table; array types follow their element type.
ALTER SCHEMA auth OWNER TO drishti_auth_owner;
DO $$
DECLARE
  o record;
  ao oid := (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'drishti_auth_owner');
  na oid := pg_catalog.to_regnamespace('auth');
BEGIN
  FOR o IN
    SELECT 1 AS ord, pg_catalog.format('ALTER %s %s OWNER TO drishti_auth_owner',
             CASE c.relkind WHEN 'S' THEN 'SEQUENCE' WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'f' THEN 'FOREIGN TABLE'
                            WHEN 'c' THEN 'TYPE' ELSE 'TABLE' END, c.oid::pg_catalog.regclass::text) AS stmt
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_roles w ON w.oid = c.relowner
    WHERE c.relnamespace = na AND c.relowner <> ao AND NOT w.rolsuper AND c.relkind IN ('r', 'p', 'S', 'v', 'm', 'f', 'c')
      AND NOT (c.relkind = 'S' AND EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass
                                           AND d.objid = c.oid AND d.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.deptype IN ('a', 'i')))
    UNION ALL
    SELECT 2, pg_catalog.format('ALTER %s %s OWNER TO drishti_auth_owner',
             CASE p.prokind WHEN 'p' THEN 'PROCEDURE' WHEN 'a' THEN 'AGGREGATE' ELSE 'FUNCTION' END, p.oid::pg_catalog.regprocedure::text)
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_roles w ON w.oid = p.proowner
    WHERE p.pronamespace = na AND p.proowner <> ao AND NOT w.rolsuper
    UNION ALL
    SELECT 3, pg_catalog.format('ALTER %s %s OWNER TO drishti_auth_owner', CASE t.typtype WHEN 'd' THEN 'DOMAIN' ELSE 'TYPE' END, t.oid::pg_catalog.regtype::text)
    FROM pg_catalog.pg_type t JOIN pg_catalog.pg_roles w ON w.oid = t.typowner
    WHERE t.typnamespace = na AND t.typowner <> ao AND NOT w.rolsuper AND t.typrelid = 0 AND t.typtype IN ('b', 'd', 'e', 'r')
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_type e WHERE e.typarray = t.oid)
    ORDER BY 1, 2
  LOOP
    RAISE NOTICE '%', o.stmt;
    EXECUTE o.stmt;
  END LOOP;
END $$;

-- 2. Rights. Everything the runtime login and the owner hold in schema auth is taken back first, then given exactly as listed above.
REVOKE ALL ON SCHEMA auth FROM PUBLIC;
SELECT pg_catalog.format('REVOKE ALL ON SCHEMA auth FROM %I', pg_catalog.pg_get_userbyid(a.grantee))
FROM pg_catalog.pg_namespace n CROSS JOIN LATERAL pg_catalog.aclexplode(n.nspacl) a
WHERE n.nspname = 'auth' AND a.grantee <> 0 AND a.grantee <> n.nspowner
GROUP BY a.grantee \gexec
SELECT pg_catalog.format('REVOKE ALL ON ALL %s IN SCHEMA auth FROM drishti_auth, %I', k, :'owner')
FROM pg_catalog.unnest(ARRAY['TABLES', 'SEQUENCES', 'FUNCTIONS']) k \gexec
GRANT USAGE ON SCHEMA auth TO drishti_auth, anon, authenticated, service_role;
SELECT pg_catalog.format('GRANT USAGE ON SCHEMA auth TO %I', :'owner') \gexec
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA auth TO drishti_auth;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA auth TO drishti_auth;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA auth TO drishti_auth;
SELECT pg_catalog.format('GRANT SELECT, INSERT, UPDATE, DELETE, REFERENCES, TRIGGER ON ALL TABLES IN SCHEMA auth TO %I', :'owner') \gexec
SELECT pg_catalog.format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA auth TO %I', :'owner') \gexec
-- The backup reader (made by bootstrap.sql A2b) reads Auth's tables once backup-login.sql has given it the schema; before that
-- (a new install, migrations not yet applied) it gets nothing here.
\if :drishti_reader_auth
GRANT USAGE ON SCHEMA auth TO drishti_backup_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA auth TO drishti_backup_reader;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA auth TO drishti_backup_reader;
ALTER DEFAULT PRIVILEGES FOR ROLE drishti_auth_owner IN SCHEMA auth GRANT SELECT ON TABLES TO drishti_backup_reader;
ALTER DEFAULT PRIVILEGES FOR ROLE drishti_auth_owner IN SCHEMA auth GRANT SELECT ON SEQUENCES TO drishti_backup_reader;
\endif

-- 3. Default privileges. Objects a later `auth migrate` creates (as drishti_auth_owner) get the same rights; this file is still run
-- after every migrate. The default privileges of earlier installs (FOR ROLE drishti_auth) and any of the migrator are removed.
ALTER DEFAULT PRIVILEGES FOR ROLE drishti_auth_owner IN SCHEMA auth GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO drishti_auth;
ALTER DEFAULT PRIVILEGES FOR ROLE drishti_auth_owner IN SCHEMA auth GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO drishti_auth;
SELECT pg_catalog.format('ALTER DEFAULT PRIVILEGES FOR ROLE drishti_auth_owner IN SCHEMA auth GRANT SELECT, INSERT, UPDATE, DELETE, REFERENCES, TRIGGER ON TABLES TO %I', :'owner') \gexec
SELECT pg_catalog.format('ALTER DEFAULT PRIVILEGES FOR ROLE drishti_auth_owner IN SCHEMA auth GRANT USAGE, SELECT ON SEQUENCES TO %I', :'owner') \gexec
SELECT pg_catalog.format('ALTER DEFAULT PRIVILEGES FOR ROLE %I%s REVOKE ALL ON %s FROM %s', pg_catalog.pg_get_userbyid(d.defaclrole),
         CASE WHEN d.defaclnamespace = 0 THEN '' ELSE pg_catalog.format(' IN SCHEMA %I', (SELECT n.nspname FROM pg_catalog.pg_namespace n WHERE n.oid = d.defaclnamespace)) END,
         CASE d.defaclobjtype WHEN 'r' THEN 'TABLES' WHEN 'S' THEN 'SEQUENCES' WHEN 'f' THEN 'FUNCTIONS' WHEN 'T' THEN 'TYPES' WHEN 'n' THEN 'SCHEMAS' END,
         pg_catalog.string_agg(DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.quote_ident(pg_catalog.pg_get_userbyid(a.grantee)) END, ', '))
FROM pg_catalog.pg_default_acl d CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) a
WHERE pg_catalog.pg_get_userbyid(d.defaclrole) IN ('drishti_auth', 'drishti_auth_migrator')
GROUP BY d.defaclrole, d.defaclnamespace, d.defaclobjtype \gexec
-- Security re-review 3: the migration login is switched off again (NOLOGIN except while auth migrate runs; README.md). The DBA
-- switches it off as well when a migrate fails before this file runs.
ALTER ROLE drishti_auth_migrator NOLOGIN;
COMMIT;

-- What it ended up with (no secret): owners of the objects in schema auth, and the runtime login's rights.
SELECT 'owner of schema auth' AS what, pg_catalog.pg_get_userbyid(n.nspowner) AS value FROM pg_catalog.pg_namespace n WHERE n.nspname = 'auth'
UNION ALL
SELECT 'owners of relations / routines / types in auth',
       (SELECT pg_catalog.string_agg(DISTINCT pg_catalog.pg_get_userbyid(x.own), ', ') FROM (
          SELECT c.relowner AS own FROM pg_catalog.pg_class c WHERE c.relnamespace = pg_catalog.to_regnamespace('auth')
          UNION ALL SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.pronamespace = pg_catalog.to_regnamespace('auth')
          UNION ALL SELECT t.typowner FROM pg_catalog.pg_type t WHERE t.typnamespace = pg_catalog.to_regnamespace('auth')) x)
UNION ALL
SELECT 'drishti_auth: table rights in auth',
       (SELECT pg_catalog.string_agg(DISTINCT a.privilege_type, ', ') FROM pg_catalog.pg_class c CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
        WHERE c.relnamespace = pg_catalog.to_regnamespace('auth') AND c.relkind IN ('r', 'p') AND a.grantee = 'drishti_auth'::pg_catalog.regrole);
