-- Rollback of 20261021000055_w1_branding.sql (W-1 wallpaper and screensaver). Runs in its own transaction.
-- Dry run first (everything is undone at the end):  psql -v ON_ERROR_STOP=1 -v drishti_dry_run=1 -f <this file>
-- For real:                                         psql -v ON_ERROR_STOP=1 -f <this file>
-- Drops the branding functions and tables (assets, blobs, policies, versions, states, deliveries, settings: their rows are lost; the audit
-- rows branding_* stay, append-only), puts back verbatim agent_auth of 20261021000054 (hourly audit of a presented revoked credential)
-- and privilege_violations() of 20261021000053, and drops the column endpoint_credentials.revoked_presented_count.
-- The PCs keep what they staged and applied (nothing on a PC is reverted by a rollback); their agents get no desired state any more.

BEGIN;

DROP FUNCTION public.agent_branding_desired(uuid, text);
DROP FUNCTION public.agent_branding_asset(uuid, text, text);
DROP FUNCTION public.agent_branding_report(uuid, text, jsonb);
DROP FUNCTION public.branding_readback_problem(uuid, jsonb);
DROP FUNCTION public.branding_status_endpoints(uuid, uuid);
DROP FUNCTION public.branding_status_sessions(uuid, uuid);
DROP FUNCTION public.branding_effective_preview(uuid, uuid, text, uuid);
DROP FUNCTION public.branding_settings_set(uuid, uuid, integer);
DROP FUNCTION public.branding_policy_withdraw(uuid, uuid, uuid, text);
DROP FUNCTION public.branding_policy_publish(uuid, uuid, uuid, text, text, uuid, text, uuid, text, text, integer, boolean, uuid[], text);
DROP FUNCTION public.branding_asset_archive(uuid, uuid, uuid);
DROP FUNCTION public.branding_asset_create(uuid, uuid, text, uuid, text, integer, integer, text, text, text[]);
DROP FUNCTION public.branding_check_admin(uuid, uuid, text, uuid);
DROP FUNCTION public.branding_endpoints_under(uuid, text, uuid);
DROP FUNCTION public.branding_scope_ok(uuid, text, uuid);
DROP FUNCTION public.branding_resolve_set(uuid, uuid);
DROP FUNCTION public.branding_utc(timestamptz);

DROP TABLE public.branding_deliveries;
DROP TABLE public.branding_session_state;
DROP TABLE public.branding_endpoint_state;
ALTER TABLE public.branding_policies DROP CONSTRAINT branding_policies_current_fk;
DROP TABLE public.branding_policy_versions;
DROP TABLE public.branding_policies;
DROP TABLE public.branding_asset_blobs;
DROP TABLE public.branding_assets;
DROP TABLE public.branding_settings;
DROP FUNCTION public.branding_immutable();
DROP FUNCTION public.branding_may_view();
DROP FUNCTION public.branding_scope_rank(text);

-- agent_auth as in 20261021000054.
CREATE OR REPLACE FUNCTION public.agent_auth(p_endpoint uuid, p_secret_hash text)
RETURNS TABLE (ok boolean, org_id uuid, generation integer, in_grace boolean, rotation_due boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  e public.endpoints;
  c record;
  v_match uuid;
  v_gen integer;
  v_status text;
  v_confirmed timestamptz;
  v_created timestamptz;
  v_live boolean;
  v_now constant timestamptz := now();
BEGIN
  IF p_endpoint IS NULL OR p_secret_hash IS NULL OR p_secret_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN QUERY SELECT false, NULL::uuid, NULL::integer, false, false; RETURN;
  END IF;
  SELECT * INTO e FROM public.endpoints x WHERE x.asset_id = p_endpoint FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM public.agent_hash_equal(p_secret_hash, repeat('0', 64));
    RETURN QUERY SELECT false, NULL::uuid, NULL::integer, false, false; RETURN;
  END IF;
  v_live := e.state = 'active' AND NOT EXISTS (SELECT 1 FROM public.assets a WHERE a.id = e.asset_id AND a.archived_at IS NOT NULL);
  IF v_live THEN
    FOR c IN SELECT k.id, k.generation, k.status, k.secret_hash, k.confirmed_at, k.created_at FROM public.endpoint_credentials k
             WHERE k.endpoint_id = p_endpoint AND (k.status = 'active' OR (k.status = 'retired' AND k.grace_until > v_now)) LOOP
      IF public.agent_hash_equal(c.secret_hash, p_secret_hash) AND v_match IS NULL THEN
        v_match := c.id; v_gen := c.generation; v_status := c.status; v_confirmed := c.confirmed_at; v_created := c.created_at;
      END IF;
    END LOOP;
  END IF;
  IF v_match IS NULL THEN
    -- M-2: a revoked (or grace-expired) credential of this endpoint presented again: someone holds a copy, or a device was left behind.
    FOR c IN SELECT k.id, k.generation, k.status, k.secret_hash, k.revoke_reason, k.revoked_presented_at FROM public.endpoint_credentials k
             WHERE k.endpoint_id = p_endpoint AND (k.status = 'revoked' OR (k.status = 'retired' AND k.grace_until <= v_now) OR NOT v_live) LOOP
      IF public.agent_hash_equal(c.secret_hash, p_secret_hash) THEN
        IF c.revoked_presented_at IS NULL OR c.revoked_presented_at < v_now - interval '1 hour' THEN
          UPDATE public.endpoint_credentials k SET revoked_presented_at = v_now WHERE k.id = c.id;
          INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
          VALUES (e.org_id, NULL, 'endpoint_revoked_credential_presented', 'asset', p_endpoint,
                  jsonb_build_object('generation', c.generation, 'status', c.status, 'revoke_reason', c.revoke_reason, 'endpoint_state', e.state));
        END IF;
      END IF;
    END LOOP;
    RETURN QUERY SELECT false, NULL::uuid, NULL::integer, false, false; RETURN;
  END IF;
  IF v_status = 'active' AND v_confirmed IS NULL THEN
    UPDATE public.endpoint_credentials k SET confirmed_at = v_now WHERE k.id = v_match;
    UPDATE public.endpoint_credentials k SET status = 'revoked', revoked_at = v_now, revoke_reason = 'superseded'
    WHERE k.endpoint_id = p_endpoint AND k.status = 'retired';
  END IF;
  RETURN QUERY SELECT true, e.org_id, v_gen, v_status = 'retired',
    (v_status = 'retired' OR e.rotation_requested_at IS NOT NULL OR v_created < v_now - interval '90 days');
END
$$;
REVOKE ALL ON FUNCTION public.agent_auth(uuid, text)
FROM PUBLIC, anon, authenticated, service_role, app_web, media_service, monitor_worker, video_gateway, agent_service;

ALTER TABLE public.endpoint_credentials DROP COLUMN revoked_presented_count;

-- privilege_violations() as in 20261021000053.
CREATE OR REPLACE FUNCTION public.privilege_violations() RETURNS SETOF text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  WITH rel AS (
    SELECT c.oid, c.relname, c.relkind, c.relacl FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
  ), relacl AS (
    SELECT rel.relname, rel.relkind, a.grantee, a.privilege_type FROM rel CROSS JOIN LATERAL pg_catalog.aclexplode(rel.relacl) a
  ), colacl AS (
    SELECT c.relname, at.attname, a.grantee, a.privilege_type FROM pg_catalog.pg_attribute at JOIN pg_catalog.pg_class c ON c.oid = at.attrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace CROSS JOIN LATERAL pg_catalog.aclexplode(at.attacl) a
    WHERE n.nspname = 'public' AND at.attacl IS NOT NULL
  ), fn AS (
    SELECT p.oid, p.proname, p.prosecdef, p.proconfig, p.proacl, p.proowner, p.proargnames, p.prosrc FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public'
  ), fnacl AS (
    SELECT fn.proname, fn.proargnames, fn.prosrc, fn.proowner, a.grantee FROM fn CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(fn.proacl, pg_catalog.acldefault('f', fn.proowner))) a
    WHERE a.privilege_type = 'EXECUTE'
  ), r AS (
    SELECT rolname, oid FROM pg_catalog.pg_roles
  )
  SELECT pg_catalog.format('%s: authenticated has %s', x.relname, x.privilege_type) FROM relacl x
  WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'authenticated') AND x.privilege_type <> 'SELECT'
  UNION ALL
  SELECT pg_catalog.format('%s: anon has %s', x.relname, x.privilege_type) FROM relacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'anon')
  UNION ALL
  SELECT pg_catalog.format('%s: PUBLIC has %s', x.relname, x.privilege_type) FROM relacl x WHERE x.grantee = 0
  UNION ALL
  SELECT pg_catalog.format('%s (column): %s has %s', x.relname, CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE (SELECT rolname FROM r WHERE r.oid = x.grantee) END, x.privilege_type)
  FROM colacl x WHERE x.grantee IN (0, (SELECT oid FROM r WHERE rolname = 'anon'))
     OR (x.grantee = (SELECT oid FROM r WHERE rolname = 'authenticated') AND x.privilege_type <> 'SELECT')
  UNION ALL
  SELECT pg_catalog.format('sequence %s: %s has %s', x.relname, (SELECT rolname FROM r WHERE r.oid = x.grantee), x.privilege_type)
  FROM relacl x WHERE x.relkind = 'S' AND x.grantee IN (SELECT oid FROM r WHERE rolname IN ('authenticated', 'app_web', 'media_service', 'monitor_worker', 'video_gateway', 'agent_service'))
  UNION ALL
  SELECT pg_catalog.format('%s: %s has %s (server-only table)', x.relname, (SELECT rolname FROM r WHERE r.oid = x.grantee), x.privilege_type)
  FROM relacl x WHERE x.relname IN ('vault_reads', 'rate_limit_hits', 'sign_in_attempts', 'security_settings', 'media_sessions', 'worker_state', 'monitor_gaps', 'worker_leases', 'test_fixture_switch', 'nvr_login_state',
                                    'endpoint_enrolment_tokens', 'endpoint_credentials')
    AND x.grantee = (SELECT oid FROM r WHERE rolname = 'authenticated')
  UNION ALL
  SELECT pg_catalog.format('%s: %s may %s (written by the database only)', x.relname, (SELECT rolname FROM r WHERE r.oid = x.grantee), x.privilege_type)
  FROM relacl x WHERE x.relname IN ('vault_reads', 'rate_limit_hits', 'sign_in_attempts', 'security_settings', 'worker_leases', 'test_fixture_switch', 'nvr_login_state',
                                    'endpoint_enrolment_tokens', 'endpoints', 'endpoint_credentials', 'endpoint_checkins', 'endpoint_telemetry')
    AND x.privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')
    AND x.grantee <> (SELECT c.relowner FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = x.relname)
  UNION ALL
  -- E-1: the token and credential hashes are read by the database itself and the service key (diagnostics) only.
  SELECT pg_catalog.format('%s: %s may %s (the hashes are read by the database only)', x.relname, (SELECT rolname FROM r WHERE r.oid = x.grantee), x.privilege_type)
  FROM relacl x WHERE x.relname IN ('endpoint_enrolment_tokens', 'endpoint_credentials')
    AND x.grantee NOT IN (SELECT oid FROM r WHERE rolname IN ('service_role', 'postgres'))
  UNION ALL
  SELECT pg_catalog.format('%s (column): %s may %s (the hashes are read by the database only)', x.relname, (SELECT rolname FROM r WHERE r.oid = x.grantee), x.privilege_type)
  FROM colacl x WHERE x.relname IN ('endpoint_enrolment_tokens', 'endpoint_credentials')
  UNION ALL
  SELECT pg_catalog.format('%s: app_web may %s (observations are written by the worker)', x.relname, x.privilege_type)
  FROM relacl x WHERE x.relname IN ('check_state', 'outages', 'worker_state', 'monitor_gaps', 'media_sessions') AND x.privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')
    AND x.grantee = (SELECT oid FROM r WHERE rolname = 'app_web')
  UNION ALL
  -- Final clean-up (Y-R4): the inventory tables too, for INSERT and UPDATE.
  SELECT pg_catalog.format('%s: app_web may %s every column (column grants only; the rest goes through the audited functions)', x.relname, x.privilege_type)
  FROM relacl x WHERE ((x.relname IN ('recorders', 'profiles') AND x.privilege_type = 'UPDATE')
                       OR (x.relname IN ('regions', 'clusters', 'locations', 'cameras', 'assets') AND x.privilege_type IN ('INSERT', 'UPDATE')))
    AND x.grantee = (SELECT oid FROM r WHERE rolname = 'app_web')
  UNION ALL
  SELECT pg_catalog.format('%s.%s: app_web may %s it (archive state, organisation and ids change only through the audited functions)', x.relname, x.attname, x.privilege_type)
  FROM colacl x WHERE x.relname IN ('regions', 'clusters', 'locations', 'cameras', 'assets') AND x.grantee = (SELECT oid FROM r WHERE rolname = 'app_web')
    AND ((x.attname IN ('archived_at', 'archived_was_active', 'archived_was_enabled', 'id', 'is_recorder') AND x.privilege_type IN ('INSERT', 'UPDATE'))
         OR (x.attname = 'org_id' AND x.privilege_type = 'UPDATE'))
  UNION ALL
  SELECT pg_catalog.format('%s: monitor_worker may %s (the worker writes only through fenced functions)', x.relname, x.privilege_type)
  FROM relacl x WHERE x.privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE') AND x.grantee = (SELECT oid FROM r WHERE rolname = 'monitor_worker')
  UNION ALL
  SELECT pg_catalog.format('%s (column): monitor_worker may %s (the worker writes only through fenced functions)', x.relname, x.privilege_type)
  FROM colacl x WHERE x.privilege_type IN ('INSERT', 'UPDATE') AND x.grantee = (SELECT oid FROM r WHERE rolname = 'monitor_worker')
  UNION ALL
  SELECT pg_catalog.format('%s: video_gateway has %s (it may only call its functions)', x.relname, x.privilege_type)
  FROM relacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'video_gateway')
  UNION ALL
  SELECT pg_catalog.format('%s (column): video_gateway has %s', x.relname, x.privilege_type) FROM colacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'video_gateway')
  UNION ALL
  -- E-1: the agent's role holds no table, column or sequence at all (no approval, command or job table exists yet; none may be given).
  SELECT pg_catalog.format('%s: agent_service has %s (it may only call the four agent functions)', x.relname, x.privilege_type)
  FROM relacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'agent_service')
  UNION ALL
  SELECT pg_catalog.format('%s (column): agent_service has %s', x.relname, x.privilege_type) FROM colacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'agent_service')
  UNION ALL
  SELECT pg_catalog.format('function %s: agent_service may execute (only agent_enrol, agent_authenticate, agent_checkin, agent_rotate)', x.proname)
  FROM fnacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'agent_service')
    AND x.proname NOT IN ('agent_enrol', 'agent_authenticate', 'agent_checkin', 'agent_rotate')
  UNION ALL
  SELECT pg_catalog.format('function %s: %s may execute it (an agent function: agent_service only)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname IN ('agent_enrol', 'agent_authenticate', 'agent_checkin', 'agent_rotate')
    AND x.grantee <> x.proowner AND x.grantee <> (SELECT oid FROM r WHERE rolname = 'agent_service')
  UNION ALL
  SELECT pg_catalog.format('function %s: %s may execute it (internal; only the agent functions call it)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname IN ('agent_auth', 'agent_hash_equal') AND x.grantee <> x.proowner
  UNION ALL
  SELECT pg_catalog.format('function %s: PUBLIC may execute', x.proname) FROM fnacl x WHERE x.grantee = 0
  UNION ALL
  SELECT pg_catalog.format('function %s: anon may execute', x.proname) FROM fnacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'anon')
  UNION ALL
  SELECT pg_catalog.format('function %s: video_gateway may execute (only media_session_open, media_sessions_still_valid, media_session_close, media_session_login_check, media_session_login_refused, media_session_login_report)', x.proname)
  FROM fnacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'video_gateway')
    AND x.proname NOT IN ('media_session_open', 'media_sessions_still_valid', 'media_session_close', 'media_session_login_check', 'media_session_login_refused', 'media_session_login_report')
  UNION ALL
  SELECT pg_catalog.format('function %s: media_service may execute (only the web app counts sign-ins and limits)', x.proname)
  FROM fnacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'media_service')
    AND x.proname IN ('rate_limit_hit', 'rate_limit_state', 'rate_limit_clear', 'sign_in_gate', 'sign_in_finish')
  UNION ALL
  SELECT pg_catalog.format('function %s: monitor_worker may execute it without a fencing token (every worker write takes p_fencing_token)', x.proname)
  FROM fnacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'monitor_worker')
    AND NOT ('p_fencing_token' = ANY (coalesce(x.proargnames, '{}'::text[])))
    AND x.proname NOT IN ('worker_acquire_lease', 'recorder_credential_read', 'media_sessions_prune', 'rate_limit_prune', 'vault_reads_prune', 'nvr_login_gate', 'nvr_login_report')
  UNION ALL
  SELECT pg_catalog.format('function %s: monitor_worker may execute it, and it takes p_fencing_token but never calls the fence', x.proname)
  FROM fnacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'monitor_worker')
    AND 'p_fencing_token' = ANY (coalesce(x.proargnames, '{}'::text[]))
    AND pg_catalog.strpos(coalesce(x.prosrc, ''), 'worker_fence') = 0
    AND x.proname NOT IN ('worker_renew_lease', 'worker_release_lease')
  UNION ALL
  SELECT pg_catalog.format('function %s: %s may execute it (internal; only the fenced functions call it)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname IN ('worker_fence', 'worker_fence_global', 'worker_fence_org', 'worker_rows_guard') AND x.grantee <> x.proowner
  UNION ALL
  SELECT pg_catalog.format('function %s: %s may execute it (internal; only the login functions call it)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname IN ('nvr_login_version', 'nvr_login_current', 'nvr_login_path_ok') AND x.grantee <> x.proowner
  UNION ALL
  -- Final clean-up (Y-R3): the break-glass is the database owner's alone.
  SELECT pg_catalog.format('function %s: %s may execute it (break-glass: the database owner only)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname = 'mfa_code_lock_owner_clear' AND x.grantee <> x.proowner
  UNION ALL
  SELECT pg_catalog.format('function %s reads NVR logins: %s may execute it', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname IN ('recorder_credential_read', 'recorder_read_credential', 'recorder_secret_equals')
    AND x.grantee NOT IN (SELECT oid FROM r WHERE rolname IN ('service_role', 'media_service', 'monitor_worker', 'postgres'))
  UNION ALL
  SELECT pg_catalog.format('function %s: SECURITY DEFINER without search_path = ''''', f.proname) FROM fn f
  WHERE f.prosecdef AND NOT coalesce('search_path=""' = ANY (f.proconfig), false)
  UNION ALL
  SELECT 'default privileges: new functions are executable by PUBLIC (no global default for postgres revokes it)'
  WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_default_acl d WHERE d.defaclrole = (SELECT oid FROM r WHERE rolname = 'postgres')
                    AND d.defaclnamespace = 0 AND d.defaclobjtype = 'f')
  UNION ALL
  SELECT 'default privileges: the global default for postgres still gives PUBLIC EXECUTE on new functions'
  FROM pg_catalog.pg_default_acl d CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) a
  WHERE d.defaclrole = (SELECT oid FROM r WHERE rolname = 'postgres') AND d.defaclnamespace = 0 AND d.defaclobjtype = 'f' AND a.grantee = 0
  UNION ALL
  SELECT pg_catalog.format('default privileges still give %s access to new objects of kind %s', CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE (SELECT rolname FROM r WHERE r.oid = a.grantee) END, d.defaclobjtype)
  FROM pg_catalog.pg_default_acl d JOIN pg_catalog.pg_namespace n ON n.oid = d.defaclnamespace
  CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) a
  WHERE n.nspname = 'public' AND d.defaclrole = (SELECT oid FROM r WHERE rolname = 'postgres')
    AND (a.grantee = 0 OR a.grantee IN (SELECT oid FROM r WHERE rolname IN ('anon', 'authenticated', 'app_web', 'media_service', 'monitor_worker', 'video_gateway', 'agent_service')))
  UNION ALL
  SELECT pg_catalog.format('schema vault: %s has USAGE', rolname) FROM r
  WHERE rolname IN ('anon', 'authenticated', 'app_web', 'media_service', 'monitor_worker', 'video_gateway', 'agent_service')
    AND pg_catalog.has_schema_privilege(r.oid, 'vault', 'USAGE')
  UNION ALL
  SELECT pg_catalog.format('role agent_service: %s', x.what) FROM (
    SELECT 'can log in' AS what FROM r JOIN pg_catalog.pg_roles pr ON pr.oid = r.oid WHERE r.rolname = 'agent_service' AND pr.rolcanlogin
    UNION ALL SELECT 'bypasses row-level security' FROM r JOIN pg_catalog.pg_roles pr ON pr.oid = r.oid WHERE r.rolname = 'agent_service' AND pr.rolbypassrls
    UNION ALL SELECT pg_catalog.format('is a member of %s', g.rolname) FROM pg_catalog.pg_auth_members m JOIN r ON r.oid = m.member
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid WHERE r.rolname = 'agent_service'
  ) x
  UNION ALL
  SELECT pg_catalog.format('auth.users: %s sign-in account(s) carry the role %s (PostgREST would switch their sessions to it)', pg_catalog.count(*), u.role)
  FROM auth.users u WHERE u.role IS NOT NULL AND u.role NOT IN ('', 'authenticated') GROUP BY u.role
  UNION ALL
  SELECT 'auth.users: the trigger drishti_users_role_check (no service role on a sign-in account) is missing'
  WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgrelid = 'auth.users'::regclass AND t.tgname = 'drishti_users_role_check' AND t.tgenabled <> 'D')
$$;

REVOKE ALL ON FUNCTION public.privilege_violations()
FROM PUBLIC, anon, authenticated, service_role, app_web, media_service, monitor_worker, video_gateway, agent_service;
GRANT EXECUTE ON FUNCTION public.privilege_violations() TO service_role;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.privilege_violations()) THEN RAISE EXCEPTION 'rollback of 0055: privilege_violations() is not empty'; END IF;
END
$$;

NOTIFY pgrst, 'reload schema';

\if :{?drishti_dry_run}
ROLLBACK;
\else
COMMIT;
\endif