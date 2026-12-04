-- CityKart Drishti on plain PostgreSQL: the READ-ONLY check the database administrator runs to verify the install (DW-1 part 1).
-- DRAFT, NOT REVIEWED (with the rest of this folder, until the security review of docs/drishti/winpg-proof.md section 8).
--
--   $env:PGOPTIONS='-c event_triggers=off'     (PostgreSQL 17 or later: README.md)
--   psql -h <db host> -p <port> -U <superuser> -d ckdrishti -v owner=ckdrishti_owner [-v backup=ckdrishti_backup] -f check.sql
--
-- Run it as a superuser, connected to the application database, after step 5 of README.md (or after any change to the server). It
-- changes nothing (one transaction, rolled back; its only objects are temporary views, one temporary table of counts and two temporary functions) and prints no secret: one line per check (ok / FAIL / warn) and a total;
-- psql exits with code 3 when a check failed. It reads the Vault key through the key holder's functions only to prove that the
-- installed key decrypts the stored secrets; the key itself is never selected.
\set ON_ERROR_STOP on
\if :{?owner}
\else
  \set owner ckdrishti_owner
\endif
\if :{?backup}
\else
  \set backup ckdrishti_backup
\endif
\pset footer off
BEGIN;
-- Fix round 2 (N2): this script runs as a superuser, so nothing in it may resolve to, or call as the superuser, an object the
-- application owner can create or replace. Names resolve in pg_catalog and pg_temp only (the owner's schemas are never searched
-- unqualified). RULE (fix round 3, tested by tests/unit/migration-runner.test.ts): outside the bodies of the temporary functions below,
-- this script references only pg_catalog.* and pg_temp.* relations and functions (and object names inside string literals). The three
-- reads of application objects (the Vault's _decrypt, public.privilege_violations() and supabase_migrations.schema_migrations) are
-- made ONLY from temporary SECURITY DEFINER functions owned by the application owner, so they run with the owner's rights: inside a SECURITY
-- DEFINER function PostgreSQL refuses SET ROLE / SET SESSION AUTHORIZATION, so the code cannot return to the superuser (a plain SET
-- LOCAL ROLE would not do: a superuser session may RESET ROLE from any code it runs). Before each call the objects' owners and
-- attributes are checked; when they are not as installed, the check is a FAIL line and nothing is called.
SET LOCAL search_path = pg_catalog, pg_temp;

-- Fix round 3, security review 1 SEC-4: an event trigger runs its function with the rights of the superuser who fires it: a login
-- trigger (PostgreSQL 17+) when this session connected, a DDL trigger on this script's CREATE TEMP / ALTER FUNCTION. The Drishti
-- database has none (the DBA request), and every superuser step runs with $env:PGOPTIONS='-c event_triggers=off' (README.md), which
-- PostgreSQL 17+ applies before the login triggers. Before the first DDL statement the script stops (lines 1 and 2, FAIL) when this
-- database has any event trigger, enabled or not, or when, on PostgreSQL 17 or later, event triggers are on for this session.
SELECT coalesce(pg_catalog.string_agg(e.evtname || ' (' || e.evtevent || ', ' || CASE e.evtenabled WHEN 'D' THEN 'disabled' ELSE 'enabled' END ||
                ', function ' || e.evtfoid::pg_catalog.regprocedure::text || ', owner ' || pg_catalog.pg_get_userbyid(e.evtowner) || ')', ', '), '')
         AS event_triggers_found
FROM pg_catalog.pg_event_trigger e \gset
SELECT :'event_triggers_found' <> '' AS has_event_triggers,
       (pg_catalog.current_setting('server_version_num')::integer >= 170000
        AND coalesce(pg_catalog.current_setting('event_triggers', true), 'on') <> 'off') AS event_triggers_on \gset
\if :has_event_triggers
\echo ' 1 | FAIL   | no event trigger in this database (the DBA request; enabled or not) | ' :event_triggers_found
\endif
\if :event_triggers_on
\echo ' 2 | FAIL   | PostgreSQL 17+: event triggers off for this superuser session (set $env:PGOPTIONS=''-c event_triggers=off'' before psql, README.md) | on'
\endif
SELECT (:'has_event_triggers'::boolean OR :'event_triggers_on'::boolean) AS stop_for_event_triggers \gset
\if :stop_for_event_triggers
\echo 'RESULT: NOT READY (stopped before any other check: this script would run event-trigger code as the superuser)'
ROLLBACK;
DO $$ BEGIN RAISE EXCEPTION 'check.sql: event triggers (see lines 1 and 2)'; END $$;
\endif

-- Fix round 1 (R7): the Vault is read one secret at a time, so a secret that does not decrypt (the wrong key file after a restore) or
-- a missing vault schema becomes a FAIL line in the table below instead of an error that stops the script. Only counts and the first
-- error message are kept (never a value).
CREATE TEMP TABLE drishti_vault (secrets bigint, decrypt bigint, has_canary boolean, canary boolean, note text);
CREATE FUNCTION pg_temp.drishti_vault_read() RETURNS TABLE (secrets bigint, decrypt bigint, has_canary boolean, canary boolean, note text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  r record;
  n bigint := 0;
  ok bigint := 0;
  has_can boolean := false;
  can boolean := false;
  first_err text;
  plain text;
BEGIN
  FOR r IN EXECUTE 'SELECT s.id, s.name, s.secret FROM vault.secrets s ORDER BY s.id' LOOP
    n := n + 1;
    IF r.name = 'drishti_vault_canary' THEN has_can := true; END IF;
    IF r.secret IS NULL THEN ok := ok + 1; CONTINUE; END IF;
    BEGIN
      EXECUTE 'SELECT vault._decrypt($1, $2)' INTO plain USING r.id, r.secret;
      IF plain IS NOT NULL THEN ok := ok + 1; END IF;
      IF r.name = 'drishti_vault_canary' AND plain = 'drishti-vault-canary-v1' THEN can := true; END IF;
    EXCEPTION WHEN OTHERS THEN
      first_err := coalesce(first_err, SQLERRM);
    END;
  END LOOP;
  plain := NULL;
  RETURN QUERY SELECT n, ok, has_can, can, first_err;
END
$$;
CREATE FUNCTION pg_temp.drishti_pv_count() RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RETURN (SELECT count(*) FROM public.privilege_violations());
END
$$;
ALTER FUNCTION pg_temp.drishti_vault_read() OWNER TO :"owner";
-- Fix round 3 (N6): the migration level, read with the owner's rights (the owner made the schema and the table, bootstrap-owner.sql).
CREATE TEMP TABLE drishti_level (level text, applied bigint, note text);
CREATE FUNCTION pg_temp.drishti_level_read() RETURNS TABLE (level text, applied bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RETURN QUERY EXECUTE 'SELECT coalesce(max(m.version)::text, ''none''), count(*) FROM supabase_migrations.schema_migrations m';
END
$$;
ALTER FUNCTION pg_temp.drishti_pv_count() OWNER TO :"owner";
ALTER FUNCTION pg_temp.drishti_level_read() OWNER TO :"owner";
REVOKE ALL ON FUNCTION pg_temp.drishti_vault_read(), pg_temp.drishti_pv_count(), pg_temp.drishti_level_read() FROM PUBLIC;

-- supabase_migrations.schema_migrations as bootstrap-owner.sql makes it: an ordinary table (not a view) of the application owner, in a
-- schema of the owner, with no rule and no trigger. Otherwise check 50 is a FAIL line and it is not read at all.
SELECT pg_catalog.to_regclass('supabase_migrations.schema_migrations') IS NOT NULL AS level_exists,
       coalesce((SELECT c.relkind = 'r' AND pg_catalog.pg_get_userbyid(c.relowner) = :'owner' AND pg_catalog.pg_get_userbyid(n.nspowner) = :'owner'
                        AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_rewrite w WHERE w.ev_class = c.oid)
                        AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger g WHERE g.tgrelid = c.oid)
                 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = 'supabase_migrations' AND c.relname = 'schema_migrations'), false) AS level_as_installed \gset
\if :level_as_installed
INSERT INTO drishti_level SELECT l.level, l.applied, NULL FROM pg_temp.drishti_level_read() l;
\elif :level_exists
INSERT INTO drishti_level VALUES (NULL, NULL, 'not read: supabase_migrations.schema_migrations is not an ordinary table of ' || :'owner' || ' in a schema of ' || :'owner' || ' without rules and triggers (a view, another owner, a rule or a trigger)');
\else
INSERT INTO drishti_level VALUES (NULL, NULL, 'missing (bootstrap-owner.sql)');
\endif

-- Security review 1, SEC-1: the schemas the key holder's functions resolve names in. vault: the key holder's, and nobody else may create
-- in it. extensions (pgcrypto, called with the root key as an argument): a superuser's, nobody but superusers may create in it, and
-- every function and operator in it belongs to an extension and to a superuser. (pg_catalog: the bootstrap superuser's.) Checks 24,
-- 25 and 29 report them; when they do not hold, the Vault is not called at all (check 38).
CREATE TEMP VIEW pg_temp.drishti_schema_create AS
  SELECT n.nspname, CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee) END AS who
  FROM pg_catalog.pg_namespace n
  CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(n.nspacl, pg_catalog.acldefault('n', n.nspowner))) a
  LEFT JOIN pg_catalog.pg_roles g ON g.oid = a.grantee
  WHERE n.nspname IN ('vault', 'extensions') AND a.privilege_type = 'CREATE' AND NOT coalesce(g.rolsuper, false)
    AND NOT (n.nspname = 'vault' AND g.rolname = 'drishti_vault_keyholder');
CREATE TEMP VIEW pg_temp.drishti_ext_foreign AS
  SELECT p.oid::pg_catalog.regprocedure::text AS what, pg_catalog.pg_get_userbyid(p.proowner) AS owner_name,
         (SELECT x.extname FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_extension x ON x.oid = d.refobjid
          WHERE d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND d.objid = p.oid AND d.refclassid = 'pg_catalog.pg_extension'::pg_catalog.regclass
            AND d.deptype = 'e') AS ext
  FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace JOIN pg_catalog.pg_roles w ON w.oid = p.proowner
  WHERE n.nspname = 'extensions'
    AND (NOT w.rolsuper
         OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND d.objid = p.oid AND d.deptype = 'e')
         OR (p.proname IN ('hmac', 'encrypt_iv', 'decrypt_iv', 'gen_random_bytes', 'digest')
             AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_extension x ON x.oid = d.refobjid
                             WHERE d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND d.objid = p.oid AND d.deptype = 'e' AND x.extname = 'pgcrypto')))
  UNION ALL
  SELECT o.oid::pg_catalog.regoperator::text, pg_catalog.pg_get_userbyid(o.oprowner), NULL
  FROM pg_catalog.pg_operator o JOIN pg_catalog.pg_namespace n ON n.oid = o.oprnamespace JOIN pg_catalog.pg_roles w ON w.oid = o.oprowner
  WHERE n.nspname = 'extensions'
    AND (NOT w.rolsuper
         OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_operator'::pg_catalog.regclass AND d.objid = o.oid AND d.deptype = 'e'));
-- Security re-review 1, R1-N1 and re-review 2, R2-N2 (check 26): SECURITY DEFINER functions of any role but the application owner
-- whose search_path is not exactly pg_catalog, pg_temp (extension members and pg_catalog excluded; the owner's temporary functions of
-- this script are the owner's).
CREATE TEMP VIEW pg_temp.drishti_foreign_definers AS
  SELECT p.oid::pg_catalog.regprocedure::text || ' (owner ' || pg_catalog.pg_get_userbyid(p.proowner) || ', ' ||
         coalesce(pg_catalog.array_to_string(p.proconfig, ' '), 'no setting') || ')' AS what
  FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  WHERE p.prosecdef AND pg_catalog.pg_get_userbyid(p.proowner) <> :'owner'
    AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_(temp|toast)'
    AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND d.objid = p.oid AND d.deptype = 'e')
    -- Security re-review 2, R2-N2: exactly pg_catalog, pg_temp. A path that ends with pg_temp but names another schema (public, ...)
    -- lets whoever may create in that schema plant a function the definer then calls with its owner's rights.
    AND NOT coalesce('search_path=pg_catalog, pg_temp' = ANY (p.proconfig), false);
SELECT coalesce((SELECT w.rolsuper FROM pg_catalog.pg_namespace n JOIN pg_catalog.pg_roles w ON w.oid = n.nspowner WHERE n.nspname = 'extensions'), false)
   AND coalesce((SELECT bool_and(w.rolsuper) FROM pg_catalog.pg_extension x JOIN pg_catalog.pg_roles w ON w.oid = x.extowner
                 JOIN pg_catalog.pg_namespace n ON n.oid = x.extnamespace WHERE x.extname = 'pgcrypto' AND n.nspname = 'extensions'), false)
   AND NOT EXISTS (SELECT 1 FROM pg_temp.drishti_schema_create)
   AND NOT EXISTS (SELECT 1 FROM pg_temp.drishti_ext_foreign) AS vault_schemas_safe \gset

-- The Vault as installed: the schema, vault.secrets (a table) and vault._decrypt (SECURITY DEFINER with search_path '') belong to the
-- key holder, the application owner cannot create objects in the schema, and the schemas it calls are safe (above).
SELECT :'vault_schemas_safe'::boolean AND coalesce((
  SELECT pg_catalog.pg_get_userbyid(n.nspowner) = 'drishti_vault_keyholder'
     AND NOT pg_catalog.has_schema_privilege(:'owner', n.oid, 'CREATE')
     AND (SELECT c.relkind = 'r' AND pg_catalog.pg_get_userbyid(c.relowner) = 'drishti_vault_keyholder'
          FROM pg_catalog.pg_class c WHERE c.relnamespace = n.oid AND c.relname = 'secrets')
     AND (SELECT p.prosecdef AND pg_catalog.pg_get_userbyid(p.proowner) = 'drishti_vault_keyholder'
          FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure('vault._decrypt(uuid, text)'))
     -- Security re-review 1, R1-N1: every vault function with pg_temp named LAST in its search_path (vault.sql version 5).
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.pronamespace = n.oid
                     AND NOT coalesce('search_path=pg_catalog, pg_temp' = ANY (p.proconfig), false))
  FROM pg_catalog.pg_namespace n WHERE n.nspname = 'vault'), false) AS vault_as_installed \gset
\if :vault_as_installed
INSERT INTO drishti_vault SELECT * FROM pg_temp.drishti_vault_read();
\else
INSERT INTO drishti_vault VALUES (NULL, NULL, false, false,
  'not called: the vault schema, vault.secrets or vault._decrypt is missing, or not owned by drishti_vault_keyholder as vault.sql installs it (or _decrypt is not SECURITY DEFINER with search_path '''', or the owner may create in the schema), or schema extensions is not as checks 24 and 25 require: run vault.sql (bootstrap.sql), after looking at checks 24, 25 and 29');
\endif

-- Fix round 1 (R3): per-role and per-database settings (ALTER ROLE / ALTER DATABASE ... SET) that could log statements or their
-- parameters, for this database or for every database, and for no role or a Drishti role.
CREATE TEMP VIEW pg_temp.drishti_overrides AS
  SELECT CASE WHEN s.setrole = 0 THEN 'database ' || coalesce(d.datname, '(all)') ELSE 'role ' || pg_catalog.pg_get_userbyid(s.setrole) ||
              CASE WHEN s.setdatabase = 0 THEN ' (all databases)' ELSE ' in ' || d.datname END END AS who, c AS setting
  FROM pg_catalog.pg_db_role_setting s
  LEFT JOIN pg_catalog.pg_database d ON d.oid = s.setdatabase
  CROSS JOIN LATERAL pg_catalog.unnest(s.setconfig) c
  WHERE (s.setdatabase = 0 OR d.datname = current_database())
    AND (s.setrole = 0 OR pg_catalog.pg_get_userbyid(s.setrole) IN (:'owner', 'drishti_vault_keyholder', 'anon', 'authenticated', 'service_role',
         'authenticator', 'drishti_auth', 'drishti_auth_owner', 'drishti_auth_migrator', 'app_web', 'media_service', 'monitor_worker', 'video_gateway',
         'agent_service', 'fleet_signer'))
    AND c ~* '^(log_|auto_explain\.|session_preload_libraries|local_preload_libraries|debug_)';

-- Security re-review 4, R4-N2 (check 74): the domains Auth columns use, directly, as an array element, or as the base of another
-- domain (recursive, so in a view of its own).
CREATE TEMP VIEW pg_temp.drishti_auth_dom AS
WITH RECURSIVE
  auth_dom (oid) AS (
    SELECT e.oid FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_type t ON t.oid = a.atttypid JOIN pg_catalog.pg_type e ON e.oid = t.oid OR e.oid = t.typelem
    WHERE n.nspname = 'auth' AND a.attnum > 0 AND NOT a.attisdropped AND e.typtype = 'd'
    UNION
    SELECT b.oid FROM auth_dom x JOIN pg_catalog.pg_type t ON t.oid = x.oid JOIN pg_catalog.pg_type b ON b.oid = t.typbasetype OR b.oid = t.typelem
    WHERE b.typtype = 'd')
SELECT oid FROM auth_dom;

CREATE TEMP VIEW pg_temp.drishti_check AS
WITH
  r AS (SELECT * FROM pg_catalog.pg_roles),
  o AS (SELECT * FROM r WHERE rolname = :'owner'),
  kh AS (SELECT * FROM r WHERE rolname = 'drishti_vault_keyholder'),
  bk AS (SELECT * FROM r WHERE rolname = :'backup'),
  bk_write AS (
    SELECT c.oid::pg_catalog.regclass::text AS rel
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace CROSS JOIN bk
    WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_toast'
      AND pg_catalog.has_table_privilege(bk.oid, c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')),
  -- The login and its reader role (backup-login.sql): together they own nothing and get only SELECT by default.
  bkr AS (SELECT oid, rolname FROM bk UNION ALL SELECT oid, rolname FROM r WHERE rolname = 'drishti_backup_reader'),
  -- Security re-review 2, R2-N3: members of the login, and non-superusers that administer the login or the reader.
  bk_bad AS (
    SELECT u.rolname || ' member of ' || g.rolname || CASE WHEN m.admin_option THEN ' (ADMIN, granted by ' || pg_catalog.pg_get_userbyid(m.grantor) || ')' ELSE '' END AS what
    FROM pg_catalog.pg_auth_members m JOIN r g ON g.oid = m.roleid JOIN r u ON u.oid = m.member
    WHERE (g.oid IN (SELECT oid FROM bk)) OR (g.rolname = 'drishti_backup_reader' AND m.admin_option AND NOT u.rolsuper)),
  -- bootstrap.sql A2c makes the login NOLOGIN, with no membership; backup-login.sql (after the migrations) completes it.
  bk_pending AS (
    SELECT b.oid FROM bk b WHERE NOT b.rolcanlogin AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member = b.oid OR m.roleid = b.oid)
      AND NOT EXISTS (SELECT 1 FROM bk_bad)),
  bk_owns AS (
    SELECT 'schema ' || n.nspname AS what FROM pg_catalog.pg_namespace n JOIN bkr ON bkr.oid = n.nspowner
    UNION ALL SELECT 'relation ' || c.oid::pg_catalog.regclass::text FROM pg_catalog.pg_class c JOIN bkr ON bkr.oid = c.relowner
    UNION ALL SELECT 'function ' || p.oid::pg_catalog.regprocedure::text FROM pg_catalog.pg_proc p JOIN bkr ON bkr.oid = p.proowner
    UNION ALL SELECT 'default privilege ' || d.defaclobjtype::text || ' ' || a.privilege_type || ' to ' || bkr.rolname FROM pg_catalog.pg_default_acl d
              CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) a JOIN bkr ON bkr.oid = a.grantee
              WHERE NOT (d.defaclobjtype IN ('r', 'S') AND a.privilege_type = 'SELECT')),
  -- Security review 1, SEC-3: the pg_hba.conf lines (as on disk) that can let a Drishti login into this database.
  hba AS (
    SELECT h.*,
           (h.address IN ('127.0.0.1', 'localhost') AND coalesce(h.netmask, '255.255.255.255') = '255.255.255.255')
           OR (h.address = '::1' AND coalesce(h.netmask, 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff') = 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff') AS loopback
    FROM pg_catalog.pg_hba_file_rules h
    WHERE h.error IS NOT NULL
       OR ((h.database && ARRAY['all', 'sameuser', 'samerole', pg_catalog.current_database()]::text[] OR EXISTS (SELECT 1 FROM pg_catalog.unnest(h.database) x WHERE x LIKE '@%'))
           AND (h.user_name && ARRAY['all', :'owner', :'backup', 'authenticator', 'drishti_auth', 'anon', 'authenticated', 'service_role', 'app_web', 'media_service',
                                     'monitor_worker', 'video_gateway', 'agent_service', 'fleet_signer', 'drishti_vault_keyholder', 'drishti_auth_migrator',
                                     'drishti_auth_owner']::text[]
                OR EXISTS (SELECT 1 FROM pg_catalog.unnest(h.user_name) x WHERE x LIKE '+%' OR x LIKE '@%')))),
  hba_bad AS (
    SELECT pg_catalog.format('line %s: %s', h.line_number, coalesce('error ' || h.error,
             h.type || ' ' || pg_catalog.array_to_string(h.database, ',') || ' ' || pg_catalog.array_to_string(h.user_name, ',') || ' ' ||
             coalesce(h.address || coalesce('/' || h.netmask, ''), '') || ' ' || h.auth_method)) AS line
    FROM hba h
    WHERE h.error IS NOT NULL
       OR (h.auth_method <> 'reject'
           AND (h.auth_method IN ('trust', 'password', 'md5', 'ident')
                OR h.type IN ('hostnossl', 'hostgssenc', 'hostnogssenc')
                OR (h.type = 'host' AND NOT h.loopback)))),
  api(name, login, bypass, members) AS (VALUES
    ('anon', false, false, NULL::text[]), ('authenticated', false, false, NULL), ('service_role', false, true, NULL),
    ('authenticator', true, false, ARRAY['anon', 'authenticated', 'service_role']),
    -- drishti_auth: BYPASSRLS since it no longer owns Auth's tables (row-level security without policies; auth-ownership.sql); check 73.
    ('drishti_auth', true, true, NULL)),
  svc(name, bypass) AS (VALUES ('app_web', true), ('media_service', true), ('monitor_worker', true), ('video_gateway', false),
                               ('agent_service', false), ('fleet_signer', false)),
  vfn AS (
    SELECT p.oid, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid) AS args, p.proowner, p.prosecdef, p.proconfig,
           coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner)) AS acl
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'vault'),
  vfn_exec AS (
    SELECT f.proname, f.args, CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee) END AS who
    FROM vfn f CROSS JOIN LATERAL pg_catalog.aclexplode(f.acl) a
    WHERE a.privilege_type = 'EXECUTE' AND a.grantee <> f.proowner),
  vrel_acl AS (
    SELECT c.relname, CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee) END AS who, a.privilege_type
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(c.relacl, pg_catalog.acldefault('r', c.relowner))) a
    WHERE n.nspname = 'vault' AND a.grantee <> c.relowner),
  -- Security re-review 2, R2-N1 (checks 70 to 75): Supabase Auth's objects, its runtime login and the two roles of bootstrap.sql A2d.
  aown AS (SELECT * FROM r WHERE rolname = 'drishti_auth_owner'),
  amig AS (SELECT * FROM r WHERE rolname = 'drishti_auth_migrator'),
  arun AS (SELECT * FROM r WHERE rolname = 'drishti_auth'),
  auth_obj AS (
    SELECT 'schema auth' AS what, n.nspowner AS own FROM pg_catalog.pg_namespace n WHERE n.nspname = 'auth'
    UNION ALL SELECT 'relation ' || c.oid::pg_catalog.regclass::text, c.relowner
              FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'auth'
    UNION ALL SELECT 'function ' || p.oid::pg_catalog.regprocedure::text, p.proowner
              FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'auth'
    UNION ALL SELECT 'type ' || t.oid::pg_catalog.regtype::text, t.typowner
              FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'auth'
    UNION ALL SELECT 'operator ' || o.oid::pg_catalog.regoperator::text, o.oprowner
              FROM pg_catalog.pg_operator o JOIN pg_catalog.pg_namespace n ON n.oid = o.oprnamespace WHERE n.nspname = 'auth'
    UNION ALL SELECT 'collation ' || l.collname, l.collowner
              FROM pg_catalog.pg_collation l JOIN pg_catalog.pg_namespace n ON n.oid = l.collnamespace WHERE n.nspname = 'auth'
    UNION ALL SELECT 'conversion ' || v.conname, v.conowner
              FROM pg_catalog.pg_conversion v JOIN pg_catalog.pg_namespace n ON n.oid = v.connamespace WHERE n.nspname = 'auth'
    UNION ALL SELECT 'statistics ' || x.stxname, x.stxowner
              FROM pg_catalog.pg_statistic_ext x JOIN pg_catalog.pg_namespace n ON n.oid = x.stxnamespace WHERE n.nspname = 'auth'),
  auth_foreign AS (
    SELECT a.what || ' (owner ' || w.rolname || ')' AS what FROM auth_obj a JOIN r w ON w.oid = a.own
    WHERE w.rolname <> 'drishti_auth_owner' AND NOT w.rolsuper),
  -- What the runtime login must not have: anything it owns (objects, default privileges, a database), a membership, CREATE on the
  -- database or a schema, TRIGGER / REFERENCES / TRUNCATE on any table (TEMP: check 27).
  arun_bad AS (
    SELECT 'owns ' || pg_catalog.pg_describe_object(d.classid, d.objid, d.objsubid) AS what
    FROM pg_catalog.pg_shdepend d JOIN arun ON arun.oid = d.refobjid
    WHERE d.refclassid = 'pg_catalog.pg_authid'::pg_catalog.regclass AND d.deptype = 'o'
      AND d.dbid IN (0, (SELECT db.oid FROM pg_catalog.pg_database db WHERE db.datname = pg_catalog.current_database()))
    UNION ALL SELECT 'member of ' || pg_catalog.pg_get_userbyid(m.roleid) FROM pg_catalog.pg_auth_members m JOIN arun ON arun.oid = m.member
    -- Security re-review 3, R3-N1: nobody may hold drishti_auth (its DML on every Auth table, 11 of them without row-level security),
    -- and no non-superuser may administer it (and so grant it, or change its password).
    UNION ALL SELECT 'has member ' || u.rolname || CASE WHEN m.admin_option THEN ' (ADMIN, granted by ' || pg_catalog.pg_get_userbyid(m.grantor) || ')' ELSE '' END
              FROM pg_catalog.pg_auth_members m JOIN arun ON arun.oid = m.roleid JOIN r u ON u.oid = m.member
              WHERE NOT (u.rolsuper AND m.admin_option AND NOT m.set_option AND NOT m.inherit_option)
    UNION ALL SELECT 'CREATE on this database' FROM arun WHERE pg_catalog.has_database_privilege(arun.oid, pg_catalog.current_database(), 'CREATE')
    UNION ALL SELECT 'CREATE on schema ' || n.nspname FROM pg_catalog.pg_namespace n CROSS JOIN arun
              WHERE pg_catalog.has_schema_privilege(arun.oid, n.oid, 'CREATE')
    UNION ALL SELECT pg_catalog.concat_ws('/', CASE WHEN pg_catalog.has_table_privilege(arun.oid, c.oid, 'TRIGGER') THEN 'TRIGGER' END,
                                          CASE WHEN pg_catalog.has_table_privilege(arun.oid, c.oid, 'REFERENCES') THEN 'REFERENCES' END,
                                          CASE WHEN pg_catalog.has_table_privilege(arun.oid, c.oid, 'TRUNCATE') THEN 'TRUNCATE' END) || ' on ' || c.oid::pg_catalog.regclass::text
              FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace CROSS JOIN arun
              WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_toast'
                AND pg_catalog.has_table_privilege(arun.oid, c.oid, 'TRIGGER, REFERENCES, TRUNCATE')
    -- It has BYPASSRLS (auth-ownership.sql): rights on tables of schema auth only.
    UNION ALL SELECT 'rights on ' || c.oid::pg_catalog.regclass::text
              FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace CROSS JOIN arun
              WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'auth') AND n.nspname !~ '^pg_toast'
                AND pg_catalog.has_table_privilege(arun.oid, c.oid, 'SELECT, INSERT, UPDATE, DELETE')),
  -- Security re-reviews 3 and 4: what runs when a row of an Auth table is written or read, besides triggers: CHECK and other
  -- constraints, column defaults (and generated columns), index expressions and policies on Auth's tables, and the constraints of
  -- every domain an Auth column uses (directly, as an array element, or as the base of another domain). They run with the rights of
  -- whoever writes or reads the row (the owner's definers included), so every function they reach, directly or through an operator
  -- (R4-N2), must be pg_catalog's. Supabase Auth v2.197.0 ships none that reaches another.
  auth_expr AS (
    SELECT d.classid, d.objid, d.objsubid, d.refclassid, d.refobjid,
           coalesce((SELECT ' of domain ' || k.contypid::pg_catalog.regtype::text || ' (an Auth column uses it)' FROM pg_catalog.pg_constraint k
                     WHERE d.classid = 'pg_catalog.pg_constraint'::pg_catalog.regclass AND k.oid = d.objid AND k.contypid <> 0), '') AS dom
    FROM pg_catalog.pg_depend d
    WHERE d.refclassid IN ('pg_catalog.pg_proc'::pg_catalog.regclass, 'pg_catalog.pg_operator'::pg_catalog.regclass)
      AND ((d.classid = 'pg_catalog.pg_constraint'::pg_catalog.regclass
            AND EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k LEFT JOIN pg_catalog.pg_class c ON c.oid = k.conrelid
                        LEFT JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                        WHERE k.oid = d.objid AND (n.nspname = 'auth' OR k.contypid IN (SELECT oid FROM pg_temp.drishti_auth_dom))))
        OR (d.classid = 'pg_catalog.pg_attrdef'::pg_catalog.regclass
            AND EXISTS (SELECT 1 FROM pg_catalog.pg_attrdef a JOIN pg_catalog.pg_class c ON c.oid = a.adrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                        WHERE a.oid = d.objid AND n.nspname = 'auth'))
        OR (d.classid = 'pg_catalog.pg_policy'::pg_catalog.regclass
            AND EXISTS (SELECT 1 FROM pg_catalog.pg_policy y JOIN pg_catalog.pg_class c ON c.oid = y.polrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                        WHERE y.oid = d.objid AND n.nspname = 'auth'))
        OR (d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass
            AND EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                        WHERE c.oid = d.objid AND c.relkind IN ('i', 'I') AND n.nspname = 'auth')))),
  auth_call AS (
    SELECT x.classid, x.objid, x.objsubid, x.dom, x.refobjid AS fn, '' AS via
    FROM auth_expr x WHERE x.refclassid = 'pg_catalog.pg_proc'::pg_catalog.regclass
    UNION ALL
    SELECT x.classid, x.objid, x.objsubid, x.dom, op.oprcode::pg_catalog.oid, ' (operator ' || op.oid::pg_catalog.regoperator::text || ')'
    FROM auth_expr x JOIN pg_catalog.pg_operator op ON op.oid = x.refobjid
    WHERE x.refclassid = 'pg_catalog.pg_operator'::pg_catalog.regclass),
  -- Security re-review 4, R4-N1: per-role settings of the three Auth roles. Only bootstrap.sql's role-wide ones are expected; any
  -- other (one the owner set while it administered drishti_auth on an earlier install, such as a search_path through public in
  -- this database) would run the owner's functions inside Auth's sessions. bootstrap.sql resets them all and sets its own again.
  auth_set_bad AS (
    SELECT u.rolname || CASE WHEN s.setdatabase = 0 THEN '' ELSE ' in database ' || coalesce((SELECT b.datname::text FROM pg_catalog.pg_database b WHERE b.oid = s.setdatabase), s.setdatabase::text) END
           || ': ' || pg_catalog.array_to_string(s.setconfig, ', ') AS what
    FROM pg_catalog.pg_db_role_setting s JOIN r u ON u.oid = s.setrole
    WHERE u.rolname IN ('drishti_auth', 'drishti_auth_migrator', 'drishti_auth_owner')
      AND NOT coalesce(s.setdatabase = 0 AND (SELECT pg_catalog.array_agg(v ORDER BY v) FROM pg_catalog.unnest(s.setconfig) v) =
                       CASE u.rolname WHEN 'drishti_auth' THEN ARRAY['idle_in_transaction_session_timeout=60000', 'search_path=auth']
                                      WHEN 'drishti_auth_migrator' THEN ARRAY['role=drishti_auth_owner', 'search_path=auth'] END, false)),
  -- Triggers and rules on Auth's tables. Supabase Auth v2.197.0 ships none of its own: only the internal triggers of its foreign keys
  -- (functions in pg_catalog). The application adds one: drishti_users_role_check on auth.users (migration 20261021000035), whose
  -- function is the owner's, in public.
  auth_trig AS (
    SELECT 'trigger ' || g.tgname || ' on ' || c.oid::pg_catalog.regclass::text || ' -> ' || g.tgfoid::pg_catalog.regprocedure::text ||
           ' (owner ' || pg_catalog.pg_get_userbyid(p.proowner) || CASE WHEN g.tgisinternal THEN ', internal' ELSE '' END || ')' AS what
    FROM pg_catalog.pg_trigger g JOIN pg_catalog.pg_class c ON c.oid = g.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_proc p ON p.oid = g.tgfoid JOIN pg_catalog.pg_namespace pn ON pn.oid = p.pronamespace
    WHERE n.nspname = 'auth'
      AND NOT (g.tgisinternal AND g.tgconstraint <> 0 AND pn.nspname = 'pg_catalog')
      AND NOT (NOT g.tgisinternal AND g.tgname = 'drishti_users_role_check' AND c.relname = 'users' AND pn.nspname = 'public'
               AND p.proowner = (SELECT o.oid FROM o) AND NOT p.prosecdef)
    UNION ALL
    SELECT 'rule ' || w.rulename || ' on ' || c.oid::pg_catalog.regclass::text
    FROM pg_catalog.pg_rewrite w JOIN pg_catalog.pg_class c ON c.oid = w.ev_class JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'auth' AND w.rulename <> '_RETURN'
    -- Security re-review 3: CHECK and other constraints, column defaults (and generated columns), index expressions and policies on
    -- Auth's tables run with the rights of whoever writes or reads the row (the owner's definers included): every function they call
    -- must be pg_catalog's. Supabase Auth v2.197.0 ships none that calls another.
    UNION ALL
    SELECT pg_catalog.pg_describe_object(x.classid, x.objid, x.objsubid) || x.dom || ' calls ' || p.oid::pg_catalog.regprocedure::text || x.via
    FROM auth_call x JOIN pg_catalog.pg_proc p ON p.oid = x.fn JOIN pg_catalog.pg_namespace pn ON pn.oid = p.pronamespace
    WHERE pn.nspname <> 'pg_catalog'),
  -- The functions in schema auth: exactly the four of Supabase Auth v2.197.0, invoker, SQL, no setting, their bodies pinned by md5 of
  -- prosrc with carriage returns removed (as `auth migrate` of that version creates them; a build from a CRLF checkout differs in line
  -- ends only). A new Auth version that changes them needs new values here.
  auth_fn AS (
    SELECT p.oid::pg_catalog.regprocedure::text AS sig, p.prosecdef, p.proconfig, l.lanname, pg_catalog.md5(pg_catalog.replace(p.prosrc, pg_catalog.chr(13), '')) AS h
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace JOIN pg_catalog.pg_language l ON l.oid = p.prolang
    WHERE n.nspname = 'auth'),
  auth_fn_pin(sig, h) AS (VALUES
    ('auth.email()', 'd83fa9609bbd5e95512922e407b4141d'), ('auth.jwt()', '2db09c3fc855ba90e71d3ae28cfadae3'),
    ('auth.role()', 'f31486fed08a7402e89d4aa71b0ad273'), ('auth.uid()', 'cdef18c69c4f4cbbced2eaf81e628b49')),
  auth_fn_bad AS (
    SELECT f.sig || ' (' || pg_catalog.concat_ws(', ', CASE WHEN x.sig IS NULL THEN 'not one of Supabase Auth''s' END,
                                                 CASE WHEN f.h <> x.h THEN 'body differs from Supabase Auth v2.197.0' END,
                                                 CASE WHEN f.prosecdef THEN 'SECURITY DEFINER' END,
                                                 CASE WHEN f.proconfig IS NOT NULL THEN 'settings ' || pg_catalog.array_to_string(f.proconfig, ' ') END,
                                                 CASE WHEN f.lanname <> 'sql' THEN 'language ' || f.lanname END) || ')' AS what
    FROM auth_fn f LEFT JOIN auth_fn_pin x ON x.sig = f.sig
    WHERE x.sig IS NULL OR f.h <> x.h OR f.prosecdef OR f.proconfig IS NOT NULL OR f.lanname <> 'sql'
    UNION ALL
    SELECT x.sig || ' (missing)' FROM auth_fn_pin x WHERE NOT EXISTS (SELECT 1 FROM auth_fn f WHERE f.sig = x.sig))
SELECT * FROM (
  -- 1. The server.
  SELECT 10 AS n, 'PostgreSQL 16 or later' AS check_name,
         CASE WHEN pg_catalog.current_setting('server_version_num')::int >= 160000 THEN 'ok' ELSE 'FAIL' END AS result,
         pg_catalog.current_setting('server_version') AS detail
  UNION ALL
  -- Logging (fix round 1, R3). NVR passwords reach the database as function arguments: through the data API they are bind
  -- PARAMETERS, which the server logs with slow, sampled or failing statements unless the parameter lengths are 0. These lines read
  -- the values in force for this database (current_setting, connected to it); check 19 reads the per-role and per-database overrides
  -- of every Drishti role, which a superuser's own session does not show.
  SELECT 11, 'log_statement none or ddl (mod and all log every statement)',
         CASE WHEN pg_catalog.current_setting('log_statement') IN ('none', 'ddl') THEN 'ok' ELSE 'FAIL' END, pg_catalog.current_setting('log_statement')
  UNION ALL
  SELECT 12, 'auto_explain not loaded, or loaded with auto_explain.log_parameter_max_length = 0 (it logs the query and its parameters)',
         CASE WHEN pg_catalog.current_setting('shared_preload_libraries') || ',' || pg_catalog.current_setting('session_preload_libraries') || ',' ||
                   pg_catalog.current_setting('local_preload_libraries') !~* 'auto_explain' THEN 'ok'
              WHEN pg_catalog.current_setting('auto_explain.log_parameter_max_length', true) = '0' THEN 'ok' ELSE 'FAIL' END,
         pg_catalog.concat_ws(' / ', nullif(pg_catalog.current_setting('shared_preload_libraries'), ''), nullif(pg_catalog.current_setting('session_preload_libraries'), ''),
                              'auto_explain.log_parameter_max_length=' || pg_catalog.current_setting('auto_explain.log_parameter_max_length', true))
  UNION ALL
  SELECT 14, 'debug_print_parse, debug_print_rewritten, debug_print_plan off (a plan printed at LOG level shows the bound values, passwords included)',
         CASE WHEN pg_catalog.current_setting('debug_print_parse') = 'off' AND pg_catalog.current_setting('debug_print_rewritten') = 'off'
                   AND pg_catalog.current_setting('debug_print_plan') = 'off' THEN 'ok' ELSE 'FAIL' END,
         pg_catalog.format('debug_print_parse=%s, debug_print_rewritten=%s, debug_print_plan=%s', pg_catalog.current_setting('debug_print_parse'),
                           pg_catalog.current_setting('debug_print_rewritten'), pg_catalog.current_setting('debug_print_plan'))
  UNION ALL
  SELECT 15, 'log_parameter_max_length = 0 (no bind parameters in the log lines of slow or sampled statements)',
         CASE WHEN pg_catalog.current_setting('log_parameter_max_length') = '0' THEN 'ok' ELSE 'FAIL' END, pg_catalog.current_setting('log_parameter_max_length')
  UNION ALL
  SELECT 16, 'log_parameter_max_length_on_error = 0 (no bind parameters in the log lines of failing statements)',
         CASE WHEN pg_catalog.current_setting('log_parameter_max_length_on_error') = '0' THEN 'ok' ELSE 'FAIL' END, pg_catalog.current_setting('log_parameter_max_length_on_error')
  UNION ALL
  SELECT 17, 'statement logging by duration or sampling off (log_min_duration_statement -1, log_min_duration_sample -1, log_transaction_sample_rate 0)',
         CASE WHEN pg_catalog.current_setting('log_min_duration_statement') = '-1' AND pg_catalog.current_setting('log_min_duration_sample') = '-1'
                   AND pg_catalog.current_setting('log_transaction_sample_rate')::float8 = 0 THEN 'ok'
              -- With the parameter lengths at 0 (checks 15 and 16) only the statement text is logged: NVR passwords are not in it.
              ELSE 'warn' END,
         pg_catalog.format('log_min_duration_statement=%s, log_min_duration_sample=%s (rate %s), log_transaction_sample_rate=%s',
                           pg_catalog.current_setting('log_min_duration_statement'), pg_catalog.current_setting('log_min_duration_sample'),
                           pg_catalog.current_setting('log_statement_sample_rate'), pg_catalog.current_setting('log_transaction_sample_rate'))
  UNION ALL
  SELECT 18, 'log_min_error_statement panic (the text of failing statements is not logged)',
         -- warn only: the data API sends passwords as parameters (check 16), not in the statement text.
         CASE WHEN pg_catalog.current_setting('log_min_error_statement') = 'panic' THEN 'ok' ELSE 'warn' END, pg_catalog.current_setting('log_min_error_statement')
  UNION ALL
  SELECT 19, 'no per-role or per-database logging override (log_*, auto_explain.*, *_preload_libraries, debug_*) for this database or any Drishti role',
         CASE WHEN EXISTS (SELECT 1 FROM pg_temp.drishti_overrides) THEN 'FAIL' ELSE 'ok' END,
         (SELECT pg_catalog.string_agg(o.who || ': ' || o.setting, '; ' ORDER BY o.who, o.setting) FROM pg_temp.drishti_overrides o)
  UNION ALL
  SELECT 13, 'extensions pgcrypto and btree_gist in schema extensions',
         CASE WHEN (SELECT count(*) FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
                    WHERE e.extname IN ('pgcrypto', 'btree_gist') AND n.nspname = 'extensions') = 2 THEN 'ok' ELSE 'FAIL' END,
         (SELECT pg_catalog.string_agg(e.extname || ' ' || e.extversion || ' in ' || n.nspname, ', ' ORDER BY e.extname)
          FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace)
  UNION ALL
  SELECT 39, 'no supabase_vault extension next to the replacement',
         CASE WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_extension WHERE extname = 'supabase_vault') THEN 'FAIL' ELSE 'ok' END, NULL
  -- 2. The application owner and its database.
  UNION ALL
  SELECT 20, 'owner ' || :'owner' || ': LOGIN CREATEROLE BYPASSRLS, not superuser, no CREATEDB, no REPLICATION',
         CASE WHEN NOT EXISTS (SELECT 1 FROM o) THEN 'FAIL'
              WHEN (SELECT rolcanlogin AND rolcreaterole AND rolbypassrls AND NOT rolsuper AND NOT rolcreatedb AND NOT rolreplication FROM o) THEN 'ok' ELSE 'FAIL' END,
         (SELECT pg_catalog.concat_ws(' ', CASE WHEN rolsuper THEN 'SUPERUSER' END, CASE WHEN rolcanlogin THEN 'LOGIN' END, CASE WHEN rolcreaterole THEN 'CREATEROLE' END,
                 CASE WHEN rolbypassrls THEN 'BYPASSRLS' END, CASE WHEN rolcreatedb THEN 'CREATEDB' END, CASE WHEN rolreplication THEN 'REPLICATION' END) FROM o)
  UNION ALL
  SELECT 21, 'the owner owns this database',
         CASE WHEN (SELECT pg_catalog.pg_get_userbyid(datdba) FROM pg_catalog.pg_database WHERE datname = current_database()) = :'owner' THEN 'ok' ELSE 'FAIL' END,
         (SELECT current_database() || ' owned by ' || pg_catalog.pg_get_userbyid(datdba) FROM pg_catalog.pg_database WHERE datname = current_database())
  UNION ALL
  SELECT 22, 'PUBLIC may not connect to this database',
         CASE WHEN pg_catalog.has_database_privilege('public', current_database(), 'CONNECT') THEN 'FAIL' ELSE 'ok' END, NULL
  UNION ALL
  -- PostgreSQL 16+ gives a CREATEROLE creator ADMIN on each role it makes (no SET, no INHERIT): that is expected. The owner may
  -- SET ROLE to no role and inherits no role's rights (security re-review 3, R3-N1: no longer even drishti_auth, which bootstrap.sql
  -- now makes; an install made earlier: REVOKE drishti_auth FROM the owner CASCADE, README.md).
  SELECT 23, 'the owner inherits no role and may SET ROLE to no role (ADMIN on the roles it made is expected)',
         CASE WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m JOIN o ON o.oid = m.member JOIN r g ON g.oid = m.roleid
                           WHERE m.inherit_option OR m.set_option) THEN 'FAIL' ELSE 'ok' END,
         (SELECT pg_catalog.string_agg(g.rolname || ' (' || pg_catalog.concat_ws(' ', CASE WHEN m.admin_option THEN 'admin' END, CASE WHEN m.set_option THEN 'set' END,
                                       CASE WHEN m.inherit_option THEN 'INHERIT' END) || ')', ', ' ORDER BY g.rolname)
          FROM pg_catalog.pg_auth_members m JOIN o ON o.oid = m.member JOIN r g ON g.oid = m.roleid
          WHERE m.inherit_option OR m.set_option)
  UNION ALL
  -- Security review 1, SEC-1: the key holder's functions call pgcrypto in schema extensions with the root key as an argument.
  SELECT 24, 'schema extensions belongs to a superuser, and nobody else may create in it (the Vault calls pgcrypto there with the root key)',
         CASE WHEN (SELECT w.rolsuper FROM pg_catalog.pg_namespace n JOIN r w ON w.oid = n.nspowner WHERE n.nspname = 'extensions')
                   AND NOT EXISTS (SELECT 1 FROM pg_temp.drishti_schema_create s WHERE s.nspname = 'extensions') THEN 'ok' ELSE 'FAIL' END,
         (SELECT pg_catalog.concat_ws('; ', 'owner ' || pg_catalog.pg_get_userbyid(n.nspowner),
                   'CREATE: ' || (SELECT pg_catalog.string_agg(s.who, ', ' ORDER BY s.who) FROM pg_temp.drishti_schema_create s WHERE s.nspname = 'extensions'))
          FROM pg_catalog.pg_namespace n WHERE n.nspname = 'extensions')
  UNION ALL
  SELECT 25, 'every function and operator in schema extensions is an extension''s and a superuser''s (hmac, encrypt_iv, decrypt_iv, gen_random_bytes, digest: pgcrypto''s); pgcrypto and btree_gist belong to a superuser',
         CASE WHEN NOT EXISTS (SELECT 1 FROM pg_temp.drishti_ext_foreign)
                   AND (SELECT count(*) FROM pg_catalog.pg_extension x JOIN r w ON w.oid = x.extowner WHERE x.extname IN ('pgcrypto', 'btree_gist') AND w.rolsuper) = 2
              THEN 'ok' ELSE 'FAIL' END,
         pg_catalog.concat_ws('; ',
           (SELECT pg_catalog.string_agg(x.extname || ' owned by ' || w.rolname, ', ' ORDER BY x.extname) FROM pg_catalog.pg_extension x JOIN r w ON w.oid = x.extowner
            WHERE x.extname IN ('pgcrypto', 'btree_gist') AND NOT w.rolsuper),
           'NOT AN EXTENSION''S OR NOT A SUPERUSER''S: ' || (SELECT pg_catalog.string_agg(f.what || ' (owner ' || f.owner_name || coalesce(', extension ' || f.ext, '') || ')', ', ' ORDER BY f.what)
                                                           FROM pg_temp.drishti_ext_foreign f))
  UNION ALL
  -- Security re-review 1, R1-N1: a SECURITY DEFINER function runs with its owner's rights in the CALLER's session, where the caller's
  -- temporary types could shadow built-ins unless pg_temp is named last. The application owner's own functions are its own rights
  -- (and only it has TEMP: check 27); every other owner's (the key holder, a superuser, any other role) must have exactly
  -- search_path = pg_catalog, pg_temp (re-review 2, R2-N2: another schema in the path lets whoever may create in it plant a function).
  -- Check 26 covers only the path of such definers. It does NOT cover the code a definer CALLS (re-review 2, R2-N1): an invoker
  -- function runs with the rights of its caller, and when the caller is one of the owner's SECURITY DEFINER functions, that is the
  -- owner. Whoever may replace such a function (auth.uid(), auth.jwt(), called by the migrations' definers 107 times) or put a trigger
  -- on a table the definers write (auth.users, auth.sessions, auth.refresh_tokens) runs code as the owner. Checks 70 to 75 cover that:
  -- Supabase Auth's objects belong to drishti_auth_owner, which neither its runtime login nor the owner can become, and their bodies
  -- and triggers are pinned.
  SELECT 26, 'every SECURITY DEFINER function of a role other than the owner (outside pg_catalog and the extensions) has search_path = pg_catalog, pg_temp exactly',
         CASE WHEN EXISTS (SELECT 1 FROM pg_temp.drishti_foreign_definers) THEN 'FAIL' ELSE 'ok' END,
         (SELECT pg_catalog.string_agg(f.what, ', ' ORDER BY f.what) FROM pg_temp.drishti_foreign_definers f)
  UNION ALL
  SELECT 27, 'only the owner (and superusers) may create temporary objects in this database (TEMP)',
         CASE WHEN EXISTS (SELECT 1 FROM r WHERE NOT r.rolsuper AND r.rolname <> :'owner'
                           AND pg_catalog.has_database_privilege(r.oid, pg_catalog.current_database(), 'TEMP')) THEN 'FAIL' ELSE 'ok' END,
         (SELECT pg_catalog.string_agg(r.rolname, ', ' ORDER BY r.rolname) FROM r WHERE NOT r.rolsuper AND r.rolname <> :'owner'
                 AND pg_catalog.has_database_privilege(r.oid, pg_catalog.current_database(), 'TEMP'))
  UNION ALL
  SELECT 29, 'nobody but the key holder (and superusers) may create in schema vault',
         CASE WHEN EXISTS (SELECT 1 FROM pg_temp.drishti_schema_create s WHERE s.nspname = 'vault') THEN 'FAIL' ELSE 'ok' END,
         (SELECT 'CREATE: ' || pg_catalog.string_agg(s.who, ', ' ORDER BY s.who) FROM pg_temp.drishti_schema_create s WHERE s.nspname = 'vault')
  -- 3. The Vault key holder.
  UNION ALL
  SELECT 30, 'key holder drishti_vault_keyholder: NOLOGIN, not superuser, no CREATEROLE/CREATEDB/BYPASSRLS',
         CASE WHEN NOT EXISTS (SELECT 1 FROM kh) THEN 'FAIL'
              WHEN (SELECT NOT rolcanlogin AND NOT rolsuper AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolbypassrls FROM kh) THEN 'ok' ELSE 'FAIL' END, NULL
  UNION ALL
  SELECT 31, 'nobody is a member of the key holder (nobody can become it)',
         CASE WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m JOIN kh ON kh.oid = m.roleid) THEN 'FAIL' ELSE 'ok' END,
         (SELECT pg_catalog.string_agg(pg_catalog.pg_get_userbyid(m.member), ', ') FROM pg_catalog.pg_auth_members m JOIN kh ON kh.oid = m.roleid)
  UNION ALL
  SELECT 32, 'the key holder reads server files (pg_read_server_files, INHERIT) and holds no other role',
         CASE WHEN (SELECT pg_catalog.string_agg(g.rolname || ':' || m.inherit_option::text, ',') FROM pg_catalog.pg_auth_members m JOIN kh ON kh.oid = m.member JOIN r g ON g.oid = m.roleid)
                   = 'pg_read_server_files:true' THEN 'ok' ELSE 'FAIL' END,
         -- Security review 1, SEC-7: the owner (CREATEROLE, ADMIN on the roles it made) can grant one of its roles TO the key holder.
         -- That only adds rights to the key holder, but it is not as installed: the detail names every role beyond pg_read_server_files.
         (SELECT pg_catalog.concat_ws('; ',
                   (SELECT 'pg_read_server_files' || CASE WHEN NOT m.inherit_option THEN ' (without INHERIT)' ELSE '' END
                    FROM pg_catalog.pg_auth_members m JOIN kh ON kh.oid = m.member JOIN r g ON g.oid = m.roleid WHERE g.rolname = 'pg_read_server_files'),
                   'NOT EXPECTED: ' || (SELECT pg_catalog.string_agg(g.rolname || ' (granted by ' || pg_catalog.pg_get_userbyid(m.grantor) || ')', ', ' ORDER BY g.rolname)
                                        FROM pg_catalog.pg_auth_members m JOIN kh ON kh.oid = m.member JOIN r g ON g.oid = m.roleid
                                        WHERE g.rolname <> 'pg_read_server_files')))
  UNION ALL
  SELECT 33, 'pg_read_file(text): executable by the key holder only (besides superusers)',
         CASE WHEN (SELECT pg_catalog.string_agg(CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee) END, ',' ORDER BY 1)
                    FROM pg_catalog.pg_proc p CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
                    WHERE p.oid = 'pg_catalog.pg_read_file(text)'::regprocedure AND a.privilege_type = 'EXECUTE' AND a.grantee <> p.proowner) = 'drishti_vault_keyholder'
              THEN 'ok' ELSE 'FAIL' END,
         (SELECT pg_catalog.string_agg(CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee) END, ', ')
          FROM pg_catalog.pg_proc p CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
          WHERE p.oid = 'pg_catalog.pg_read_file(text)'::regprocedure AND a.privilege_type = 'EXECUTE' AND a.grantee <> p.proowner)
  UNION ALL
  SELECT 34, 'the vault schema and every object in it belong to the key holder',
         CASE WHEN (SELECT pg_catalog.pg_get_userbyid(nspowner) FROM pg_catalog.pg_namespace WHERE nspname = 'vault') = 'drishti_vault_keyholder'
               AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                               WHERE n.nspname = 'vault' AND pg_catalog.pg_get_userbyid(c.relowner) <> 'drishti_vault_keyholder')
               AND NOT EXISTS (SELECT 1 FROM vfn WHERE pg_catalog.pg_get_userbyid(vfn.proowner) <> 'drishti_vault_keyholder') THEN 'ok' ELSE 'FAIL' END,
         (SELECT pg_catalog.obj_description(oid, 'pg_namespace') FROM pg_catalog.pg_namespace WHERE nspname = 'vault')
  UNION ALL
  -- Security re-review 1, R1-N1: search_path = '' still searches the caller's temporary schema FIRST for type names (a temporary
  -- domain named bytea ran the caller's code as the key holder). pg_temp must be named explicitly and LAST.
  SELECT 35, 'every vault function: SECURITY DEFINER with search_path = pg_catalog, pg_temp (pg_temp last: no temporary type can shadow a built-in)',
         CASE WHEN EXISTS (SELECT 1 FROM vfn WHERE NOT prosecdef OR NOT coalesce('search_path=pg_catalog, pg_temp' = ANY (proconfig), false)) THEN 'FAIL' ELSE 'ok' END,
         (SELECT pg_catalog.string_agg(proname || ' ' || coalesce(pg_catalog.array_to_string(proconfig, ' '), '(no setting)'), ', ')
          FROM vfn WHERE NOT prosecdef OR NOT coalesce('search_path=pg_catalog, pg_temp' = ANY (proconfig), false))
  UNION ALL
  SELECT 36, 'vault functions: only the owner may execute, and only create_secret, update_secret, _decrypt',
         CASE WHEN NOT EXISTS (SELECT 1 FROM vfn_exec WHERE NOT (who = :'owner' AND proname IN ('create_secret', 'update_secret', '_decrypt')))
               AND (SELECT count(*) FROM vfn_exec WHERE who = :'owner') = 3 THEN 'ok' ELSE 'FAIL' END,
         (SELECT pg_catalog.string_agg(proname || '(' || args || '): ' || who, '; ' ORDER BY proname) FROM vfn_exec)
  UNION ALL
  SELECT 37, 'vault.secrets: the owner may SELECT and DELETE only, drishti_backup_reader SELECT only (ciphertext, for pg_dump); decrypted_secrets: the owner may SELECT only; nobody else',
         CASE WHEN (SELECT pg_catalog.string_agg(relname || ':' || who || ':' || privilege_type, ',' ORDER BY relname, privilege_type, who) FROM vrel_acl WHERE who <> 'drishti_backup_reader')
                   = pg_catalog.format('decrypted_secrets:%s:SELECT,secrets:%s:DELETE,secrets:%s:SELECT', :'owner', :'owner', :'owner')
               AND coalesce((SELECT pg_catalog.string_agg(relname || ':' || privilege_type, ',') FROM vrel_acl WHERE who = 'drishti_backup_reader'), 'secrets:SELECT') = 'secrets:SELECT'
              THEN 'ok' ELSE 'FAIL' END,
         (SELECT pg_catalog.string_agg(relname || ' ' || who || ' ' || privilege_type, ', ' ORDER BY relname, privilege_type, who) FROM vrel_acl)
  UNION ALL
  SELECT 38, 'the key file is readable and holds a 32-byte key; every stored secret decrypts with it',
         CASE WHEN v.secrets IS NOT NULL AND v.secrets = v.decrypt THEN 'ok' ELSE 'FAIL' END,
         CASE WHEN v.secrets IS NULL THEN v.note
              ELSE pg_catalog.format('%s of %s secret(s) decrypt; canary %s%s', v.decrypt, v.secrets,
                     CASE WHEN v.canary THEN 'decrypts' WHEN v.has_canary THEN 'does NOT decrypt to its value' ELSE 'not there yet (made by migration 20261021000041)' END,
                     CASE WHEN v.note IS NOT NULL THEN '; first error: ' || v.note ELSE '' END) END
  FROM pg_temp.drishti_vault v
  -- 4. The API roles (bootstrap-owner.sql) and the service roles (the migrations).
  UNION ALL
  SELECT 40, 'API role ' || a.name || CASE WHEN a.login THEN ': LOGIN NOINHERIT' ELSE ': NOLOGIN' END || CASE WHEN a.bypass THEN ' BYPASSRLS' ELSE '' END || ', no other attribute',
         CASE WHEN x.oid IS NULL THEN 'FAIL'
              WHEN x.rolcanlogin = a.login AND x.rolbypassrls = a.bypass AND NOT x.rolsuper AND NOT x.rolcreatedb AND NOT x.rolcreaterole AND NOT x.rolreplication
                   AND (NOT a.login OR NOT x.rolinherit) THEN 'ok' ELSE 'FAIL' END,
         CASE WHEN x.oid IS NULL THEN 'missing (bootstrap-owner.sql)' END
  FROM api a LEFT JOIN r x ON x.rolname = a.name
  UNION ALL
  SELECT 41, 'authenticator may become exactly anon, authenticated, service_role and the service roles',
         CASE WHEN (SELECT pg_catalog.string_agg(g.rolname, ',' ORDER BY g.rolname) FROM pg_catalog.pg_auth_members m JOIN r g ON g.oid = m.roleid JOIN r u ON u.oid = m.member
                    WHERE u.rolname = 'authenticator')
                   = 'agent_service,anon,app_web,authenticated,fleet_signer,media_service,monitor_worker,service_role,video_gateway' THEN 'ok'
              ELSE 'FAIL' END,
         (SELECT pg_catalog.string_agg(g.rolname, ', ' ORDER BY g.rolname) FROM pg_catalog.pg_auth_members m JOIN r g ON g.oid = m.roleid JOIN r u ON u.oid = m.member
          WHERE u.rolname = 'authenticator')
  UNION ALL
  SELECT 42, 'service role ' || s.name || ': NOLOGIN NOINHERIT' || CASE WHEN s.bypass THEN ' BYPASSRLS' ELSE '' END || ', no other attribute',
         CASE WHEN x.oid IS NULL THEN 'FAIL'
              WHEN NOT x.rolcanlogin AND NOT x.rolinherit AND x.rolbypassrls = s.bypass AND NOT x.rolsuper AND NOT x.rolcreatedb AND NOT x.rolcreaterole
                   AND NOT x.rolreplication THEN 'ok' ELSE 'FAIL' END,
         CASE WHEN x.oid IS NULL THEN 'missing (made by the migrations)' END
  FROM svc s LEFT JOIN r x ON x.rolname = s.name
  UNION ALL
  SELECT 43, 'no API or service role may read the vault schema',
         CASE WHEN EXISTS (SELECT 1 FROM r JOIN pg_catalog.pg_namespace vn ON vn.nspname = 'vault' WHERE rolname IN (SELECT name FROM api UNION ALL SELECT name FROM svc)
                           AND pg_catalog.has_schema_privilege(r.oid, vn.oid, 'USAGE')) THEN 'FAIL' ELSE 'ok' END,
         (SELECT pg_catalog.string_agg(rolname, ', ') FROM r JOIN pg_catalog.pg_namespace vn ON vn.nspname = 'vault' WHERE rolname IN (SELECT name FROM api UNION ALL SELECT name FROM svc)
          AND pg_catalog.has_schema_privilege(r.oid, vn.oid, 'USAGE'))
  -- Security review 1, SEC-2: the backup login (backup-login.sql, DW-2) reads this database's tables and nothing server-wide, and writes
  -- nothing (a write would run triggers the application owner controls, with the backup login's rights).
  UNION ALL
  SELECT 44, 'backup login ' || :'backup' || ': LOGIN BYPASSRLS, not superuser, no CREATEDB/CREATEROLE/REPLICATION, member of drishti_backup_reader only (not pg_read_all_data), cannot read pg_authid; no member; no non-superuser ADMIN on it or on the reader',
         CASE WHEN NOT EXISTS (SELECT 1 FROM bk) OR EXISTS (SELECT 1 FROM bk_pending) THEN 'warn'
              WHEN (SELECT b.rolcanlogin AND b.rolbypassrls AND NOT b.rolsuper AND NOT b.rolcreatedb AND NOT b.rolcreaterole AND NOT b.rolreplication
                           AND coalesce((SELECT pg_catalog.string_agg(g.rolname, ',') FROM pg_catalog.pg_auth_members m JOIN r g ON g.oid = m.roleid WHERE m.member = b.oid), '')
                               = 'drishti_backup_reader'
                           AND NOT pg_catalog.has_table_privilege(b.oid, 'pg_catalog.pg_authid', 'SELECT') FROM bk b)
                   -- Security re-review 2, R2-N3: nobody is a member of the login, and no non-superuser administers the login or the reader.
                   AND NOT EXISTS (SELECT 1 FROM bk_bad) THEN 'ok' ELSE 'FAIL' END,
         CASE WHEN NOT EXISTS (SELECT 1 FROM bk) THEN 'not there yet (backup-login.sql, DW-2)'
              WHEN EXISTS (SELECT 1 FROM bk_pending) THEN 'made by bootstrap.sql (NOLOGIN, no membership); backup-login.sql not run yet'
              ELSE (SELECT pg_catalog.concat_ws('; ',
                             'NOT AS INSTALLED: ' || (SELECT pg_catalog.string_agg(x.what, ', ' ORDER BY x.what) FROM bk_bad x),
                             pg_catalog.concat_ws(' ', CASE WHEN b.rolsuper THEN 'SUPERUSER' END, CASE WHEN b.rolcanlogin THEN 'LOGIN' END, CASE WHEN b.rolbypassrls THEN 'BYPASSRLS' END,
                                                  CASE WHEN b.rolcreatedb THEN 'CREATEDB' END, CASE WHEN b.rolcreaterole THEN 'CREATEROLE' END, CASE WHEN b.rolreplication THEN 'REPLICATION' END),
                             'member of ' || (SELECT pg_catalog.string_agg(g.rolname, ', ' ORDER BY g.rolname) FROM pg_catalog.pg_auth_members m JOIN r g ON g.oid = m.roleid WHERE m.member = b.oid),
                             CASE WHEN pg_catalog.has_table_privilege(b.oid, 'pg_catalog.pg_authid', 'SELECT') THEN 'READS pg_authid (password verifiers)' END)
                    FROM bk b) END
  UNION ALL
  SELECT 45, 'backup login ' || :'backup' || ': writes nothing in this database and owns nothing (only SELECT default privileges)',
         CASE WHEN (NOT EXISTS (SELECT 1 FROM bk) OR EXISTS (SELECT 1 FROM bk_pending)) AND NOT EXISTS (SELECT 1 FROM bk_write) AND NOT EXISTS (SELECT 1 FROM bk_owns) THEN 'warn'
              WHEN NOT EXISTS (SELECT 1 FROM bk_write) AND NOT EXISTS (SELECT 1 FROM bk_owns) THEN 'ok' ELSE 'FAIL' END,
         pg_catalog.concat_ws('; ',
           'may write: ' || (SELECT pg_catalog.string_agg(w.rel, ', ' ORDER BY w.rel) FROM bk_write w),
           'owns: ' || (SELECT pg_catalog.string_agg(w.what, ', ' ORDER BY w.what) FROM bk_owns w))
  UNION ALL
  SELECT 46, 'drishti_backup_reader: NOLOGIN, no attribute, member of no role, and its only member is the backup login',
         CASE WHEN NOT EXISTS (SELECT 1 FROM r WHERE rolname = 'drishti_backup_reader') THEN CASE WHEN EXISTS (SELECT 1 FROM bk) AND NOT EXISTS (SELECT 1 FROM bk_pending) THEN 'FAIL' ELSE 'warn' END
              WHEN EXISTS (SELECT 1 FROM bk_pending) AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m JOIN r x ON x.oid = m.roleid OR x.oid = m.member
                                                                     WHERE x.rolname = 'drishti_backup_reader') THEN 'warn'
              WHEN (SELECT NOT x.rolcanlogin AND NOT x.rolsuper AND NOT x.rolcreatedb AND NOT x.rolcreaterole AND NOT x.rolreplication AND NOT x.rolbypassrls
                           AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member = x.oid)
                           AND coalesce((SELECT pg_catalog.string_agg(u.rolname, ',') FROM pg_catalog.pg_auth_members m JOIN r u ON u.oid = m.member WHERE m.roleid = x.oid), '') = :'backup'
                    FROM r x WHERE x.rolname = 'drishti_backup_reader') THEN 'ok' ELSE 'FAIL' END,
         (SELECT 'members: ' || coalesce(pg_catalog.string_agg(u.rolname, ', ' ORDER BY u.rolname), 'none') FROM pg_catalog.pg_auth_members m JOIN r u ON u.oid = m.member
                 JOIN r x ON x.oid = m.roleid WHERE x.rolname = 'drishti_backup_reader')
  -- 5. The application (after the migrations).
  UNION ALL
  SELECT 50, 'migrations applied (supabase_migrations.schema_migrations, an ordinary table of the owner, read with the owner''s rights)',
         CASE WHEN l.level IS NOT NULL THEN 'ok' ELSE 'FAIL' END,
         CASE WHEN l.level IS NOT NULL THEN pg_catalog.format('level %s, %s applied', l.level, l.applied) ELSE l.note END
  FROM pg_temp.drishti_level l
  UNION ALL
  -- SEC-2: an earlier backup.ps1 wrote "Last backup" into this owner table; a trigger or rule on it would run as whoever writes.
  SELECT 51, 'public.housekeeping_runs has no trigger and no rule',
         CASE WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                           WHERE n.nspname = 'public' AND c.relname = 'housekeeping_runs'
                             AND (EXISTS (SELECT 1 FROM pg_catalog.pg_trigger g WHERE g.tgrelid = c.oid) OR EXISTS (SELECT 1 FROM pg_catalog.pg_rewrite w WHERE w.ev_class = c.oid)))
              THEN 'FAIL' ELSE 'ok' END,
         (SELECT pg_catalog.string_agg(g.tgname, ', ') FROM pg_catalog.pg_trigger g JOIN pg_catalog.pg_class c ON c.oid = g.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relname = 'housekeeping_runs')
  -- 6. Connections (security review 1, SEC-3): NVR passwords cross the network between the app server and this server.
  UNION ALL
  SELECT 60, 'ssl = on (TLS between the app server and the database)',
         CASE WHEN pg_catalog.current_setting('ssl') = 'on' THEN 'ok' ELSE 'FAIL' END,
         pg_catalog.format('ssl=%s, ssl_min_protocol_version=%s, this session %s', pg_catalog.current_setting('ssl'), pg_catalog.current_setting('ssl_min_protocol_version'),
                           coalesce((SELECT CASE WHEN s.ssl THEN 'on TLS (' || s.version || ')' ELSE 'not on TLS' END FROM pg_catalog.pg_stat_ssl s WHERE s.pid = pg_catalog.pg_backend_pid()), 'unknown'))
  UNION ALL
  SELECT 61, 'pg_hba.conf: every line for this database and a Drishti role is hostssl (or local, or host on loopback), scram-sha-256/cert/reject, and the file has no error',
         CASE WHEN EXISTS (SELECT 1 FROM hba_bad) THEN 'FAIL' ELSE 'ok' END,
         (SELECT pg_catalog.string_agg(b.line, '; ') FROM hba_bad b)
  -- 7. Supabase Auth's objects (security re-review 2, R2-N1). The owner's SECURITY DEFINER functions call auth.uid() / auth.jwt() and
  -- write Auth's tables: whoever could replace those functions or add a trigger to those tables would run code as the owner.
  UNION ALL
  SELECT 70, 'drishti_auth_owner: NOLOGIN, no attribute, member of no role, its only member drishti_auth_migrator; no non-superuser holds ADMIN on it or on the migrator',
         CASE WHEN NOT EXISTS (SELECT 1 FROM aown) THEN 'FAIL'
              WHEN (SELECT NOT x.rolcanlogin AND NOT x.rolsuper AND NOT x.rolcreatedb AND NOT x.rolcreaterole AND NOT x.rolreplication AND NOT x.rolbypassrls
                           AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member = x.oid)
                           AND coalesce((SELECT pg_catalog.string_agg(u.rolname, ',') FROM pg_catalog.pg_auth_members m JOIN r u ON u.oid = m.member WHERE m.roleid = x.oid), '')
                               = 'drishti_auth_migrator'
                    FROM aown x)
                   AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m JOIN r g ON g.oid = m.roleid JOIN r u ON u.oid = m.member
                                   WHERE g.rolname IN ('drishti_auth_owner', 'drishti_auth_migrator') AND m.admin_option AND NOT u.rolsuper) THEN 'ok'
              ELSE 'FAIL' END,
         CASE WHEN NOT EXISTS (SELECT 1 FROM aown) THEN 'missing (bootstrap.sql A2d, then auth-ownership.sql)'
              ELSE (SELECT pg_catalog.string_agg(g.rolname || ': ' || u.rolname || CASE WHEN m.admin_option THEN ' (ADMIN, granted by ' || pg_catalog.pg_get_userbyid(m.grantor) || ')' ELSE '' END,
                                                 ', ' ORDER BY g.rolname, u.rolname)
                    FROM pg_catalog.pg_auth_members m JOIN r g ON g.oid = m.roleid JOIN r u ON u.oid = m.member
                    WHERE g.rolname IN ('drishti_auth_owner', 'drishti_auth_migrator') OR u.rolname = 'drishti_auth_owner') END
  UNION ALL
  -- Security re-review 3: NOLOGIN except while an Auth migrate runs (README.md); LOGIN is a warn (switch it off again).
  SELECT 71, 'drishti_auth_migrator (Supabase Auth''s migrations): no attribute, member of drishti_auth_owner only, no member; NOLOGIN except during an Auth migrate (warn)',
         CASE WHEN NOT EXISTS (SELECT 1 FROM amig) THEN 'FAIL'
              WHEN (SELECT NOT x.rolsuper AND NOT x.rolcreatedb AND NOT x.rolcreaterole AND NOT x.rolreplication AND NOT x.rolbypassrls
                           AND coalesce((SELECT pg_catalog.string_agg(g.rolname, ',') FROM pg_catalog.pg_auth_members m JOIN r g ON g.oid = m.roleid WHERE m.member = x.oid), '')
                               = 'drishti_auth_owner'
                           AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.roleid = x.oid)
                    FROM amig x) THEN CASE WHEN (SELECT x.rolcanlogin FROM amig x) THEN 'warn' ELSE 'ok' END ELSE 'FAIL' END,
         CASE WHEN NOT EXISTS (SELECT 1 FROM amig) THEN 'missing (bootstrap.sql A2d)'
              ELSE (SELECT CASE WHEN (SELECT x.rolcanlogin FROM amig x) THEN 'LOGIN (ALTER ROLE drishti_auth_migrator NOLOGIN after the migrate); ' ELSE 'NOLOGIN; ' END || 'member of ' || coalesce(pg_catalog.string_agg(g.rolname, ', ' ORDER BY g.rolname), 'nothing') FROM pg_catalog.pg_auth_members m JOIN r g ON g.oid = m.roleid
                    JOIN amig x ON x.oid = m.member) END
  UNION ALL
  SELECT 72, 'schema auth and every object in it belong to drishti_auth_owner (or a superuser)',
         CASE WHEN NOT EXISTS (SELECT 1 FROM auth_obj WHERE what = 'schema auth') OR EXISTS (SELECT 1 FROM auth_foreign) THEN 'FAIL' ELSE 'ok' END,
         CASE WHEN NOT EXISTS (SELECT 1 FROM auth_obj WHERE what = 'schema auth') THEN 'schema auth missing'
              ELSE (SELECT pg_catalog.left(pg_catalog.string_agg(f.what, ', ' ORDER BY f.what), 2000) || CASE WHEN count(*) > 0 THEN pg_catalog.format(' (%s object(s): run auth-ownership.sql)', count(*)) END
                    FROM auth_foreign f) END
  UNION ALL
  SELECT 73, 'drishti_auth (Supabase Auth''s runtime login) owns nothing, is a member of no role, has no member and no non-superuser holding ADMIN on it, has no CREATE (database, schemas), no TRIGGER, REFERENCES or TRUNCATE on any table, and no table rights outside schema auth',
         CASE WHEN NOT EXISTS (SELECT 1 FROM arun) OR EXISTS (SELECT 1 FROM arun_bad) THEN 'FAIL' ELSE 'ok' END,
         CASE WHEN NOT EXISTS (SELECT 1 FROM arun) THEN 'missing (bootstrap.sql A2d)'
              ELSE (SELECT pg_catalog.left(pg_catalog.string_agg(b.what, ', ' ORDER BY b.what), 2000) FROM arun_bad b) END
  UNION ALL
  SELECT 74, 'triggers and rules on Supabase Auth''s tables: only its foreign keys'' internal triggers (it ships no other) and the owner''s drishti_users_role_check on auth.users; their constraints, defaults, index expressions, policies and the constraints of the domains their columns use reach pg_catalog functions only (directly or through an operator)',
         CASE WHEN EXISTS (SELECT 1 FROM auth_trig) THEN 'FAIL' ELSE 'ok' END,
         (SELECT pg_catalog.string_agg(t.what, ', ' ORDER BY t.what) FROM auth_trig t)
  UNION ALL
  SELECT 75, 'functions in schema auth: exactly auth.email(), auth.jwt(), auth.role(), auth.uid() of Supabase Auth v2.197.0 (invoker, SQL, no setting, md5 of the body pinned)',
         CASE WHEN EXISTS (SELECT 1 FROM auth_fn_bad) THEN 'FAIL' ELSE 'ok' END,
         (SELECT pg_catalog.string_agg(b.what, ', ' ORDER BY b.what) FROM auth_fn_bad b)
  UNION ALL
  -- Security re-review 3: Supabase Auth's migrations grant SELECT WITH GRANT OPTION on its tables to a role named postgres. It is a
  -- superuser (the DBA's own), or bootstrap.sql's NOLOGIN role with no attribute and no member; never a non-superuser that can log
  -- in or that another role holds.
  SELECT 76, 'role postgres (Supabase Auth''s migrations grant it SELECT on Auth''s tables): a superuser, or NOLOGIN with no attribute, no membership and no member',
         CASE WHEN NOT EXISTS (SELECT 1 FROM r WHERE rolname = 'postgres') THEN 'FAIL'
              WHEN (SELECT x.rolsuper FROM r x WHERE x.rolname = 'postgres') THEN 'ok'
              WHEN (SELECT NOT x.rolcanlogin AND NOT x.rolcreatedb AND NOT x.rolcreaterole AND NOT x.rolreplication AND NOT x.rolbypassrls
                           AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member = x.oid OR m.roleid = x.oid)
                    FROM r x WHERE x.rolname = 'postgres') THEN 'ok' ELSE 'FAIL' END,
         CASE WHEN NOT EXISTS (SELECT 1 FROM r WHERE rolname = 'postgres') THEN 'missing (bootstrap.sql A2d)'
              ELSE (SELECT pg_catalog.concat_ws(' ', CASE WHEN x.rolsuper THEN 'superuser' END, CASE WHEN x.rolcanlogin THEN 'LOGIN' ELSE 'NOLOGIN' END,
                             CASE WHEN x.rolbypassrls AND NOT x.rolsuper THEN 'BYPASSRLS' END,
                             (SELECT 'members: ' || pg_catalog.string_agg(pg_catalog.pg_get_userbyid(m.member), ', ') FROM pg_catalog.pg_auth_members m WHERE m.roleid = x.oid))
                    FROM r x WHERE x.rolname = 'postgres') END
  UNION ALL
  SELECT 77, 'per-role settings of drishti_auth, drishti_auth_migrator and drishti_auth_owner: only bootstrap.sql''s role-wide ones (no per-database setting)',
         CASE WHEN EXISTS (SELECT 1 FROM auth_set_bad) THEN 'FAIL' ELSE 'ok' END,
         (SELECT pg_catalog.string_agg(b.what, '; ' ORDER BY b.what) FROM auth_set_bad b)
) c;

SELECT n AS "#", result, check_name AS "check", coalesce(detail, '') AS detail FROM pg_temp.drishti_check ORDER BY n, check_name;

-- The level and the application's own privilege check, when the migrations are there. privilege_violations() belongs to the
-- application owner (who may replace it): it is called only through pg_temp.drishti_pv_count(), with the owner's rights (fix round 2,
-- N2), and only when the application owner owns it.
SELECT coalesce((SELECT pg_catalog.pg_get_userbyid(p.proowner) = :'owner' FROM pg_catalog.pg_proc p
                 WHERE p.oid = pg_catalog.to_regprocedure('public.privilege_violations()')), false) AS has_pv,
       pg_catalog.to_regprocedure('public.privilege_violations()') IS NOT NULL AS pv_exists \gset
\if :has_pv
SELECT pg_temp.drishti_pv_count() AS pv_rows \gset
\echo 'privilege_violations() (run with the owner''s rights):' :pv_rows 'row(s)'
SELECT :pv_rows > 0 AS pv_fail \gset
\elif :pv_exists
\echo 'privilege_violations() NOT called: it does not belong to the application owner' :'owner'
\set pv_fail true
\else
\set pv_fail false
\endif

SELECT count(*) FILTER (WHERE result = 'FAIL') AS failures, count(*) FILTER (WHERE result = 'warn') AS warnings FROM pg_temp.drishti_check \gset
\echo
\echo 'checks failed:' :failures ', warnings:' :warnings
ROLLBACK;
SELECT (:failures > 0 OR :'pv_fail'::boolean) AS any_fail \gset
\if :any_fail
\echo 'RESULT: NOT READY (see the FAIL lines above; privilege_violations() must return 0 rows)'
\set ON_ERROR_STOP on
DO $$ BEGIN RAISE EXCEPTION 'check.sql: a check failed'; END $$;
\else
\echo 'RESULT: every check passed'
\endif
