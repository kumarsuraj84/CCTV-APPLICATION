-- CityKart Drishti on plain PostgreSQL: the READ-ONLY check the database administrator runs to verify the install (DW-1 part 1).
-- DRAFT, NOT REVIEWED (with the rest of this folder, until the security review of docs/drishti/winpg-proof.md section 8).
--
--   psql -h <db host> -p <port> -U <superuser> -d ckdrishti -v owner=ckdrishti_owner -f check.sql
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

-- Fix round 3: an event trigger fires on this script's DDL (CREATE TEMP ..., ALTER FUNCTION) with the superuser's rights. Before the
-- first DDL statement, the script stops when an enabled event trigger runs a function that is not owned by a superuser.
SELECT coalesce(pg_catalog.string_agg(e.evtname || ' (function ' || p.oid::pg_catalog.regprocedure::text || ', owner ' || pg_catalog.pg_get_userbyid(p.proowner) || ')', ', '), '')
         AS unsafe_event_triggers
FROM pg_catalog.pg_event_trigger e JOIN pg_catalog.pg_proc p ON p.oid = e.evtfoid JOIN pg_catalog.pg_roles o ON o.oid = p.proowner
WHERE e.evtenabled <> 'D' AND NOT o.rolsuper \gset
SELECT :'unsafe_event_triggers' <> '' AS has_unsafe_event_triggers \gset
\if :has_unsafe_event_triggers
\echo ' 1 | FAIL   | no enabled event trigger runs a function that a non-superuser owns | ' :unsafe_event_triggers
\echo 'RESULT: NOT READY (stopped before any other check: this script would fire those event triggers as the superuser)'
ROLLBACK;
DO $$ BEGIN RAISE EXCEPTION 'check.sql: an enabled event trigger runs a function owned by a non-superuser'; END $$;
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

-- The Vault as installed: the schema, vault.secrets (a table) and vault._decrypt (SECURITY DEFINER with search_path '') belong to the
-- key holder, and the application owner cannot create objects in the schema.
SELECT coalesce((
  SELECT pg_catalog.pg_get_userbyid(n.nspowner) = 'drishti_vault_keyholder'
     AND NOT pg_catalog.has_schema_privilege(:'owner', n.oid, 'CREATE')
     AND (SELECT c.relkind = 'r' AND pg_catalog.pg_get_userbyid(c.relowner) = 'drishti_vault_keyholder'
          FROM pg_catalog.pg_class c WHERE c.relnamespace = n.oid AND c.relname = 'secrets')
     AND (SELECT p.prosecdef AND pg_catalog.pg_get_userbyid(p.proowner) = 'drishti_vault_keyholder' AND p.proconfig @> ARRAY['search_path=""']
          FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure('vault._decrypt(uuid, text)'))
  FROM pg_catalog.pg_namespace n WHERE n.nspname = 'vault'), false) AS vault_as_installed \gset
\if :vault_as_installed
INSERT INTO drishti_vault SELECT * FROM pg_temp.drishti_vault_read();
\else
INSERT INTO drishti_vault VALUES (NULL, NULL, false, false,
  'not called: the vault schema, vault.secrets or vault._decrypt is missing, or not owned by drishti_vault_keyholder as vault.sql installs it (or _decrypt is not SECURITY DEFINER with search_path '''', or the owner may create in the schema): run vault.sql (bootstrap.sql)');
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
         'authenticator', 'drishti_auth', 'app_web', 'media_service', 'monitor_worker', 'video_gateway', 'agent_service', 'fleet_signer'))
    AND c ~* '^(log_|auto_explain\.|session_preload_libraries|local_preload_libraries|debug_)';

CREATE TEMP VIEW pg_temp.drishti_check AS
WITH
  r AS (SELECT * FROM pg_catalog.pg_roles),
  o AS (SELECT * FROM r WHERE rolname = :'owner'),
  kh AS (SELECT * FROM r WHERE rolname = 'drishti_vault_keyholder'),
  api(name, login, bypass, members) AS (VALUES
    ('anon', false, false, NULL::text[]), ('authenticated', false, false, NULL), ('service_role', false, true, NULL),
    ('authenticator', true, false, ARRAY['anon', 'authenticated', 'service_role']), ('drishti_auth', true, false, NULL)),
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
    WHERE n.nspname = 'vault' AND a.grantee <> c.relowner)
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
  -- SET ROLE drishti_auth only (bootstrap-owner.sql), and inherits no role's rights.
  SELECT 23, 'the owner inherits no role and may SET ROLE to drishti_auth only (ADMIN on the roles it made is expected)',
         CASE WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m JOIN o ON o.oid = m.member JOIN r g ON g.oid = m.roleid
                           WHERE m.inherit_option OR (m.set_option AND g.rolname <> 'drishti_auth')) THEN 'FAIL' ELSE 'ok' END,
         (SELECT pg_catalog.string_agg(g.rolname || ' (' || pg_catalog.concat_ws(' ', CASE WHEN m.admin_option THEN 'admin' END, CASE WHEN m.set_option THEN 'set' END,
                                       CASE WHEN m.inherit_option THEN 'INHERIT' END) || ')', ', ' ORDER BY g.rolname)
          FROM pg_catalog.pg_auth_members m JOIN o ON o.oid = m.member JOIN r g ON g.oid = m.roleid
          WHERE m.inherit_option OR m.set_option)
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
         (SELECT pg_catalog.string_agg(g.rolname, ', ') FROM pg_catalog.pg_auth_members m JOIN kh ON kh.oid = m.member JOIN r g ON g.oid = m.roleid)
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
  SELECT 35, 'every vault function: SECURITY DEFINER with search_path = ''''',
         CASE WHEN EXISTS (SELECT 1 FROM vfn WHERE NOT prosecdef OR NOT coalesce('search_path=""' = ANY (proconfig), false)) THEN 'FAIL' ELSE 'ok' END,
         (SELECT pg_catalog.string_agg(proname, ', ') FROM vfn WHERE NOT prosecdef OR NOT coalesce('search_path=""' = ANY (proconfig), false))
  UNION ALL
  SELECT 36, 'vault functions: only the owner may execute, and only create_secret, update_secret, _decrypt',
         CASE WHEN NOT EXISTS (SELECT 1 FROM vfn_exec WHERE NOT (who = :'owner' AND proname IN ('create_secret', 'update_secret', '_decrypt')))
               AND (SELECT count(*) FROM vfn_exec WHERE who = :'owner') = 3 THEN 'ok' ELSE 'FAIL' END,
         (SELECT pg_catalog.string_agg(proname || '(' || args || '): ' || who, '; ' ORDER BY proname) FROM vfn_exec)
  UNION ALL
  SELECT 37, 'vault.secrets: the owner may SELECT and DELETE only; decrypted_secrets: the owner may SELECT only; nobody else',
         CASE WHEN (SELECT pg_catalog.string_agg(relname || ':' || who || ':' || privilege_type, ',' ORDER BY relname, privilege_type) FROM vrel_acl)
                   = pg_catalog.format('decrypted_secrets:%s:SELECT,secrets:%s:DELETE,secrets:%s:SELECT', :'owner', :'owner', :'owner') THEN 'ok' ELSE 'FAIL' END,
         (SELECT pg_catalog.string_agg(relname || ' ' || who || ' ' || privilege_type, ', ' ORDER BY relname, privilege_type) FROM vrel_acl)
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
  -- 5. The application (after the migrations).
  UNION ALL
  SELECT 50, 'migrations applied (supabase_migrations.schema_migrations, an ordinary table of the owner, read with the owner''s rights)',
         CASE WHEN l.level IS NOT NULL THEN 'ok' ELSE 'FAIL' END,
         CASE WHEN l.level IS NOT NULL THEN pg_catalog.format('level %s, %s applied', l.level, l.applied) ELSE l.note END
  FROM pg_temp.drishti_level l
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
