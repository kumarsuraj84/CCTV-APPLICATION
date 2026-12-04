-- DW-1 part 1: CityKart Drishti on a plain PostgreSQL server (no Supabase stack; owner decision 2026-12-04,
-- docs/drishti/deployment-citykart.md; the proof: docs/drishti/winpg-proof.md, sections 2 and 8).
--
--  1. P2 made permanent: the database owner is named by public.db_owner_role() (the owner of this database: "postgres" on Supabase, the
--     application's owner login on a plain server) instead of the literal 'postgres'. The old migrations were edited only where a
--     statement could not run on plain PostgreSQL at all (20261021000002 P1, 0004 and 0033 default privileges, 0033/0053/0058 P3, the
--     self-tests' privilege_violations() and the owner checks: docs/drishti/winpg-proof.md section 2). A database migrated before that
--     edit keeps the old texts of those files' functions; this file brings the LATEST definition of each such function to the edited
--     text, so both paths end with the same functions (proved by a schema diff, docs/drishti/winpg-proof.md section 11).
--     Generated: every public function whose latest definition changed, copied from the edited file named above it.
--  2. ops_health_status() also says which Vault the database uses (supabase_vault or the pgcrypto replacement of
--     deploy/windows/postgres/vault.sql), for the Health page.
--
-- Rollback: supabase/rollback/20261021000066_dw1_plain_postgres_rollback.sql (dry run: -v drishti_dry_run=1).

BEGIN;

-- ── 1. The database owner instead of 'postgres' ─────────────────────────────────────────────────────────────────────────────────────
-- db_owner_role(): as in 20261021000004_hardening.sql (a database migrated before DW-1 does not have it yet).
CREATE OR REPLACE FUNCTION public.db_owner_role() RETURNS text
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT pg_catalog.pg_get_userbyid(d.datdba)::text FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database()
$$;
REVOKE ALL ON FUNCTION public.db_owner_role() FROM PUBLIC, anon, authenticated;

-- privilege_violations(): the definition of 20261021000061_m1_central_monitoring.sql, with the database owner instead of 'postgres'.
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
  FROM relacl x WHERE x.relkind = 'S' AND x.grantee IN (SELECT oid FROM r WHERE rolname IN ('authenticated', 'app_web', 'media_service', 'monitor_worker', 'video_gateway', 'agent_service', 'fleet_signer'))
  UNION ALL
  SELECT pg_catalog.format('%s: %s has %s (server-only table)', x.relname, (SELECT rolname FROM r WHERE r.oid = x.grantee), x.privilege_type)
  FROM relacl x WHERE x.relname IN ('vault_reads', 'rate_limit_hits', 'sign_in_attempts', 'security_settings', 'media_sessions', 'worker_state', 'monitor_gaps', 'worker_leases', 'test_fixture_switch', 'nvr_login_state',
                                    'endpoint_enrolment_tokens', 'endpoint_credentials', 'branding_asset_blobs',
                                    'fleet_artifact_blobs', 'fleet_store_ns', 'fleet_slots', 'fleet_engine_leases', 'fleet_rollout_authors', 'fleet_device_counters',
                                    'fleet_rollout_claims', 'fleet_upload_tickets',
                                    'fleet_commands', 'fleet_requests', 'fleet_agent_reports')
    AND x.grantee = (SELECT oid FROM r WHERE rolname = 'authenticated')
  UNION ALL
  SELECT pg_catalog.format('%s: %s may %s (written by the database only)', x.relname, (SELECT rolname FROM r WHERE r.oid = x.grantee), x.privilege_type)
  FROM relacl x WHERE x.relname IN ('vault_reads', 'rate_limit_hits', 'sign_in_attempts', 'security_settings', 'worker_leases', 'test_fixture_switch', 'nvr_login_state',
                                    'endpoint_enrolment_tokens', 'endpoints', 'endpoint_credentials', 'endpoint_checkins', 'endpoint_telemetry',
                                    'branding_settings', 'branding_assets', 'branding_asset_blobs', 'branding_policies', 'branding_policy_versions',
                                    'branding_endpoint_state', 'branding_session_state', 'branding_deliveries',
                                    'fleet_settings', 'fleet_artifacts', 'fleet_artifact_blobs', 'fleet_store_ns', 'fleet_rollouts', 'fleet_jobs', 'fleet_slots',
                                    'fleet_engine_leases', 'fleet_events', 'fleet_rollout_authors', 'fleet_approvals', 'fleet_signing_keys', 'fleet_device_counters',
                                    'fleet_rollout_claims', 'fleet_upload_tickets',
                                    'fleet_commands', 'fleet_requests', 'fleet_agent_reports',
                                    'mon_checks', 'mon_check_state', 'mon_results', 'mon_device_state', 'mon_periods', 'mon_eval', 'mon_eval_gaps', 'mon_incidents', 'mon_windows')
    AND x.privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')
    AND x.grantee <> (SELECT c.relowner FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = x.relname)
  UNION ALL
  -- E-1: the token and credential hashes are read by the database itself and the service key (diagnostics) only. W-1: the image bytes
  -- too. F-1: the package bytes, the signed commands with their lease tokens, the requests with their tokens and the raw reports.
  SELECT pg_catalog.format('%s: %s may %s (read by the database and the service key only)', x.relname, (SELECT rolname FROM r WHERE r.oid = x.grantee), x.privilege_type)
  FROM relacl x WHERE x.relname IN ('endpoint_enrolment_tokens', 'endpoint_credentials', 'branding_asset_blobs',
                                    'fleet_artifact_blobs', 'fleet_commands', 'fleet_requests', 'fleet_agent_reports', 'fleet_engine_leases', 'fleet_device_counters')
    AND x.grantee NOT IN (SELECT oid FROM r WHERE rolname IN ('service_role', public.db_owner_role()))
  UNION ALL
  SELECT pg_catalog.format('%s (column): %s may %s (read by the database and the service key only)', x.relname, (SELECT rolname FROM r WHERE r.oid = x.grantee), x.privilege_type)
  FROM colacl x WHERE x.relname IN ('endpoint_enrolment_tokens', 'endpoint_credentials', 'branding_asset_blobs',
                                    'fleet_artifact_blobs', 'fleet_commands', 'fleet_requests', 'fleet_agent_reports', 'fleet_engine_leases', 'fleet_device_counters')
  UNION ALL
  SELECT pg_catalog.format('%s: app_web may %s (observations are written by the worker)', x.relname, x.privilege_type)
  FROM relacl x WHERE x.relname IN ('check_state', 'outages', 'worker_state', 'monitor_gaps', 'media_sessions') AND x.privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')
    AND x.grantee = (SELECT oid FROM r WHERE rolname = 'app_web')
  UNION ALL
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
  -- E-1: the agent's role holds no table, column or sequence at all. F-1: nor does the signer's.
  SELECT pg_catalog.format('%s: agent_service has %s (it may only call the agent functions)', x.relname, x.privilege_type)
  FROM relacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'agent_service')
  UNION ALL
  SELECT pg_catalog.format('%s (column): agent_service has %s', x.relname, x.privilege_type) FROM colacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'agent_service')
  UNION ALL
  SELECT pg_catalog.format('%s: fleet_signer has %s (it may only call the signer functions)', x.relname, x.privilege_type)
  FROM relacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'fleet_signer')
  UNION ALL
  SELECT pg_catalog.format('%s (column): fleet_signer has %s', x.relname, x.privilege_type) FROM colacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'fleet_signer')
  UNION ALL
  SELECT pg_catalog.format('function %s: agent_service may execute (only agent_enrol, agent_authenticate, agent_checkin, agent_rotate, agent_branding_desired, agent_branding_asset, agent_branding_report, agent_fleet_exchange, agent_fleet_artifact)', x.proname)
  FROM fnacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'agent_service')
    AND x.proname NOT IN ('agent_enrol', 'agent_authenticate', 'agent_checkin', 'agent_rotate', 'agent_branding_desired', 'agent_branding_asset', 'agent_branding_report',
                          'agent_fleet_exchange', 'agent_fleet_artifact')
  UNION ALL
  SELECT pg_catalog.format('function %s: %s may execute it (an agent function: agent_service only)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname IN ('agent_enrol', 'agent_authenticate', 'agent_checkin', 'agent_rotate', 'agent_branding_desired', 'agent_branding_asset', 'agent_branding_report',
                                   'agent_fleet_exchange', 'agent_fleet_artifact')
    AND x.grantee <> x.proowner AND x.grantee <> (SELECT oid FROM r WHERE rolname = 'agent_service')
  UNION ALL
  -- F-1: the signer's functions belong to the signer alone; the signer calls nothing else (it cannot create or approve a rollout).
  SELECT pg_catalog.format('function %s: fleet_signer may execute (only the fleet_signer_* functions)', x.proname)
  FROM fnacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'fleet_signer') AND x.proname NOT LIKE 'fleet\_signer\_%'
  UNION ALL
  SELECT pg_catalog.format('function %s: %s may execute it (a signer function: fleet_signer only)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname LIKE 'fleet\_signer\_%' AND x.grantee <> x.proowner AND x.grantee <> (SELECT oid FROM r WHERE rolname = 'fleet_signer')
  UNION ALL
  -- F-1: approvals and library reviews are the PERSON's (authenticated, auth.uid()); no service role may record one.
  SELECT pg_catalog.format('function %s: %s may execute it (as the signed-in person only)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname IN ('fleet_approval_record', 'fleet_artifact_review', 'fleet_target_preview', 'fleet_may_operate', 'fleet_rollout_claim', 'fleet_upload_ticket', 'fleet_key_decide', 'fleet_rollout_confirmation')
    AND x.grantee <> x.proowner AND x.grantee <> (SELECT oid FROM r WHERE rolname = 'authenticated')
  UNION ALL
  -- F-1: the engine store and the library are written by the web app (after the person checks) and the fenced worker functions only.
  SELECT pg_catalog.format('function %s: %s may execute it (fleet store and library: app_web and the service key only)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname IN ('fleet_store_read', 'fleet_store_commit', 'fleet_store_next_seq', 'fleet_artifact_create', 'fleet_artifact_archive', 'fleet_audit')
    AND x.grantee <> x.proowner AND x.grantee NOT IN (SELECT oid FROM r WHERE rolname IN ('app_web', 'service_role'))
  UNION ALL
  SELECT pg_catalog.format('function %s: %s may execute it (internal; only the fleet functions call it)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname IN ('fleet_store_apply', 'fleet_store_lease_core', 'fleet_ns_lock', 'fleet_immutable', 'fleet_rollout_guard', 'fleet_check_author',
                                   'fleet_caller_admin', 'fleet_caller_signed_in_at', 'fleet_check_author_aal', 'fleet_token_hash', 'fleet_fail', 'fleet_required_approvals', 'fleet_risk_rank',
                                   'fleet_now_ms', 'fleet_action_capability', 'fleet_capabilities')
    AND x.grantee <> x.proowner
  UNION ALL
  SELECT pg_catalog.format('function %s: %s may execute it (internal; only the agent and branding functions call it)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname IN ('agent_auth', 'agent_hash_equal', 'branding_check_admin', 'branding_readback_problem', 'branding_scope_ok', 'branding_endpoints_under',
                                   'branding_immutable') AND x.grantee <> x.proowner
  UNION ALL
  SELECT pg_catalog.format('function %s: %s may execute it (branding administration: app_web and the service key only)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname IN ('branding_asset_create', 'branding_asset_archive', 'branding_policy_publish', 'branding_policy_withdraw', 'branding_settings_set', 'branding_effective_preview')
    AND x.grantee <> x.proowner AND x.grantee NOT IN (SELECT oid FROM r WHERE rolname IN ('app_web', 'service_role'))
  UNION ALL
  -- F-1 fix round (review M-3): the engine lease without a worker lease is the service key's alone; every fleet_worker_* function is the
  -- worker's alone (a stray grant to another role is reported).
  SELECT pg_catalog.format('function %s: %s may execute it (the service key only)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname = 'fleet_store_lease' AND x.grantee <> x.proowner AND x.grantee <> (SELECT oid FROM r WHERE rolname = 'service_role')
  UNION ALL
  SELECT pg_catalog.format('function %s: %s may execute it (a fenced worker function: monitor_worker only)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname LIKE 'fleet\_worker\_%' AND x.grantee <> x.proowner AND x.grantee <> (SELECT oid FROM r WHERE rolname = 'monitor_worker')
  UNION ALL
  -- M-1: monitoring changes and reads of the person (authenticated, auth.uid()); the worker's fenced functions; internal helpers; the test helper.
  SELECT pg_catalog.format('function %s: %s may execute it (as the signed-in person only)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname IN ('mon_check_save', 'mon_dependency_set', 'mon_window_create', 'mon_window_cancel', 'mon_may_manage', 'mon_dashboard',
                                   'mon_windows_list', 'mon_window_visible', 'mon_window_active', 'mon_location_uplink')
    AND x.grantee <> x.proowner AND x.grantee <> (SELECT oid FROM r WHERE rolname = 'authenticated')
  UNION ALL
  SELECT pg_catalog.format('function %s: %s may execute it (a fenced worker function: monitor_worker only)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname LIKE 'mon\_worker\_%' AND x.grantee <> x.proowner AND x.grantee <> (SELECT oid FROM r WHERE rolname = 'monitor_worker')
  UNION ALL
  SELECT pg_catalog.format('function %s: %s may execute it (internal; only the monitoring functions call it)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname IN ('mon_caller_admin', 'mon_require_manage', 'mon_scope_assets') AND x.grantee <> x.proowner
  UNION ALL
  SELECT pg_catalog.format('function %s: %s may execute it (a test helper: the service key only)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname = 'mon_age_test' AND x.grantee <> x.proowner AND x.grantee <> (SELECT oid FROM r WHERE rolname = 'service_role')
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
  SELECT pg_catalog.format('function %s: %s may execute it (break-glass: the database owner only)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname IN ('mfa_code_lock_owner_clear', 'fleet_key_owner_restore') AND x.grantee <> x.proowner
  UNION ALL
  SELECT pg_catalog.format('function %s reads NVR logins: %s may execute it', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname IN ('recorder_credential_read', 'recorder_read_credential', 'recorder_secret_equals')
    AND x.grantee NOT IN (SELECT oid FROM r WHERE rolname IN ('service_role', 'media_service', 'monitor_worker', public.db_owner_role()))
  UNION ALL
  SELECT pg_catalog.format('function %s: SECURITY DEFINER without search_path = ''''', f.proname) FROM fn f
  WHERE f.prosecdef AND NOT coalesce('search_path=""' = ANY (f.proconfig), false)
  UNION ALL
  SELECT 'default privileges: new functions are executable by PUBLIC (no global default for postgres revokes it)'
  WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_default_acl d WHERE d.defaclrole = (SELECT oid FROM r WHERE rolname = public.db_owner_role())
                    AND d.defaclnamespace = 0 AND d.defaclobjtype = 'f')
  UNION ALL
  SELECT 'default privileges: the global default for postgres still gives PUBLIC EXECUTE on new functions'
  FROM pg_catalog.pg_default_acl d CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) a
  WHERE d.defaclrole = (SELECT oid FROM r WHERE rolname = public.db_owner_role()) AND d.defaclnamespace = 0 AND d.defaclobjtype = 'f' AND a.grantee = 0
  UNION ALL
  SELECT pg_catalog.format('default privileges still give %s access to new objects of kind %s', CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE (SELECT rolname FROM r WHERE r.oid = a.grantee) END, d.defaclobjtype)
  FROM pg_catalog.pg_default_acl d JOIN pg_catalog.pg_namespace n ON n.oid = d.defaclnamespace
  CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) a
  WHERE n.nspname = 'public' AND d.defaclrole = (SELECT oid FROM r WHERE rolname = public.db_owner_role())
    AND (a.grantee = 0 OR a.grantee IN (SELECT oid FROM r WHERE rolname IN ('anon', 'authenticated', 'app_web', 'media_service', 'monitor_worker', 'video_gateway', 'agent_service', 'fleet_signer')))
  UNION ALL
  SELECT pg_catalog.format('schema vault: %s has USAGE', rolname) FROM r
  WHERE rolname IN ('anon', 'authenticated', 'app_web', 'media_service', 'monitor_worker', 'video_gateway', 'agent_service', 'fleet_signer')
    AND pg_catalog.has_schema_privilege(r.oid, 'vault', 'USAGE')
  UNION ALL
  SELECT pg_catalog.format('role %s: %s', x.rolname, x.what) FROM (
    SELECT r.rolname, 'can log in' AS what FROM r JOIN pg_catalog.pg_roles pr ON pr.oid = r.oid WHERE r.rolname IN ('agent_service', 'fleet_signer') AND pr.rolcanlogin
    UNION ALL SELECT r.rolname, 'bypasses row-level security' FROM r JOIN pg_catalog.pg_roles pr ON pr.oid = r.oid WHERE r.rolname IN ('agent_service', 'fleet_signer') AND pr.rolbypassrls
    UNION ALL SELECT r.rolname, pg_catalog.format('is a member of %s', g.rolname) FROM pg_catalog.pg_auth_members m JOIN r ON r.oid = m.member
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid WHERE r.rolname IN ('agent_service', 'fleet_signer')
  ) x
  UNION ALL
  SELECT pg_catalog.format('auth.users: %s sign-in account(s) carry the role %s (PostgREST would switch their sessions to it)', pg_catalog.count(*), u.role)
  FROM auth.users u WHERE u.role IS NOT NULL AND u.role NOT IN ('', 'authenticated') GROUP BY u.role
  UNION ALL
  SELECT 'auth.users: the trigger drishti_users_role_check (no service role on a sign-in account) is missing'
  WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgrelid = 'auth.users'::regclass AND t.tgname = 'drishti_users_role_check' AND t.tgenabled <> 'D')
$$;

-- credential_purpose_allowed(p_role text, p_purpose text): the definition of 20261021000033_p26_service_roles.sql, with the database owner instead of 'postgres'.
CREATE OR REPLACE FUNCTION public.credential_purpose_allowed(p_role text, p_purpose text) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT CASE p_role
    WHEN 'service_role' THEN p_purpose IN ('monitoring', 'discovery', 'connection_test', 'live', 'playback', 'vod', 'export', 'unspecified')
    WHEN public.db_owner_role() THEN p_purpose IN ('monitoring', 'discovery', 'connection_test', 'live', 'playback', 'vod', 'export', 'unspecified')
    WHEN 'monitor_worker' THEN p_purpose IN ('monitoring')
    WHEN 'media_service' THEN p_purpose IN ('live', 'playback', 'vod', 'export', 'discovery', 'connection_test')
    ELSE false END
$$;

-- privilege_violations_selftest(): the definition of 20261021000033_p26_service_roles.sql, with the database owner instead of 'postgres'.
CREATE OR REPLACE FUNCTION public.privilege_violations_selftest() RETURNS text[]
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_seen text[];
BEGIN
  BEGIN
    EXECUTE 'CREATE FUNCTION public.zz_privilege_probe_definer() RETURNS integer LANGUAGE sql SECURITY DEFINER AS $f$ SELECT 1 $f$';
    EXECUTE 'CREATE FUNCTION public.zz_privilege_probe_public() RETURNS integer LANGUAGE sql SET search_path = '''' AS $f$ SELECT 1 $f$';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.zz_privilege_probe_public() TO PUBLIC';
    EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT EXECUTE ON FUNCTIONS TO PUBLIC', public.db_owner_role());
    SELECT pg_catalog.array_agg(v ORDER BY v) INTO v_seen FROM public.privilege_violations() AS v
    WHERE v LIKE '%zz_privilege_probe%' OR v LIKE 'default privileges%';
    RAISE EXCEPTION 'undo the probe' USING ERRCODE = 'P0001';
  EXCEPTION WHEN raise_exception THEN
    NULL; -- everything above is rolled back; v_seen keeps what was read
  END;
  RETURN coalesce(v_seen, '{}');
END
$$;

-- security_set_mfa(p_org uuid, p_actor uuid, p_enforced boolean, p_reason text): the definition of 20261021000051_final_cleanup.sql, with the database owner instead of 'postgres'.
CREATE OR REPLACE FUNCTION public.security_set_mfa(p_org uuid, p_actor uuid, p_enforced boolean, p_reason text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
BEGIN
  IF p_enforced IS NULL THEN RAISE EXCEPTION 'on or off?' USING ERRCODE = '22023'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.organizations o WHERE o.id = p_org) THEN RAISE EXCEPTION 'organisation not found' USING ERRCODE = 'P0002'; END IF;
  IF p_actor IS NULL THEN
    -- Final clean-up (Y-R1): the service key is an API key; only the database owner (psql) may act without a person.
    IF public.service_caller_role() NOT IN (public.db_owner_role(), 'supabase_admin') THEN
      RAISE EXCEPTION 'only a super administrator may change the two-step sign-in requirement' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = p_actor AND p.org_id = p_org AND p.is_active AND NOT p.must_reset_password
                    AND p.role = 'platform_owner') THEN
    RAISE EXCEPTION 'only a super administrator may change the two-step sign-in requirement' USING ERRCODE = '42501';
  END IF;
  IF NOT p_enforced AND (v_reason IS NULL OR length(v_reason) < 10 OR length(v_reason) > 500) THEN
    RAISE EXCEPTION 'switching two-step sign-in off needs a reason of 10 to 500 characters' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_catalog.set_config('drishti.actor', coalesce(p_actor::text, ''), true);
  INSERT INTO public.security_settings (org_id, mfa_enforced, mfa_off_reason, mfa_off_by)
  VALUES (p_org, p_enforced, CASE WHEN p_enforced THEN NULL ELSE v_reason END, CASE WHEN p_enforced THEN NULL ELSE p_actor END)
  ON CONFLICT (org_id) DO UPDATE SET mfa_enforced = EXCLUDED.mfa_enforced, mfa_off_reason = EXCLUDED.mfa_off_reason,
    mfa_off_by = EXCLUDED.mfa_off_by, updated_at = now();
  PERFORM pg_catalog.set_config('drishti.actor', '', true);
  RETURN pg_catalog.jsonb_build_object('org_id', p_org, 'enforced', p_enforced);
END
$$;

-- inventory_check_admin(p_org uuid, p_actor uuid): the definition of 20261021000049_final_fix_y.sql, with the database owner instead of 'postgres'.
CREATE OR REPLACE FUNCTION public.inventory_check_admin(p_org uuid, p_actor uuid) RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_role public.user_role;
BEGIN
  IF p_actor IS NULL THEN
    IF public.service_caller_role() IN ('service_role', public.db_owner_role(), 'supabase_admin') THEN RETURN; END IF;
    RAISE EXCEPTION 'an acting person is required to change the inventory' USING ERRCODE = '42501';
  END IF;
  SELECT p.role INTO v_role FROM public.profiles p WHERE p.id = p_actor AND p.org_id = p_org AND p.is_active AND NOT p.must_reset_password;
  IF v_role IS NULL OR v_role NOT IN ('admin', 'platform_owner')
     OR (v_role <> 'platform_owner' AND NOT EXISTS (
           SELECT 1 FROM public.access_grants_of(p_actor, now(), false, true) g
           WHERE g.org_id = p_org AND g.capability = 'admin.inventory' AND g.scope_kind = 'organization')) THEN
    RAISE EXCEPTION 'only a super administrator or an administrator with admin.inventory for the whole organisation may change the inventory' USING ERRCODE = '42501';
  END IF;
END
$$;

-- mfa_code_lock_owner_clear(p_org uuid, p_user uuid, p_reason text): the definition of 20261021000051_final_cleanup.sql, with the database owner instead of 'postgres'.
CREATE OR REPLACE FUNCTION public.mfa_code_lock_owner_clear(p_org uuid, p_user uuid, p_reason text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE
  v_reason text := btrim(coalesce(p_reason, ''));
  r public.mfa_code_failures%ROWTYPE;
BEGIN
  IF public.service_caller_role() NOT IN (public.db_owner_role(), 'supabase_admin') THEN
    RAISE EXCEPTION 'only the database owner clears a code step this way' USING ERRCODE = '42501';
  END IF;
  IF length(v_reason) < 10 OR length(v_reason) > 500 THEN RAISE EXCEPTION 'a reason of 10 to 500 characters is needed (who, why, ticket)' USING ERRCODE = '22023'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = p_user AND p.org_id = p_org) THEN RAISE EXCEPTION 'unknown person' USING ERRCODE = 'P0002'; END IF;
  SELECT * INTO r FROM public.mfa_code_failures f WHERE f.user_id = p_user FOR UPDATE;
  UPDATE public.mfa_code_failures SET failures = 0, lockouts = 0, locked_until = NULL, locked_for_good = false, lock_recorded = false, updated_at = now()
  WHERE user_id = p_user;
  INSERT INTO public.auth_events (org_id, user_id, actor_id, event, detail)
  VALUES (p_org, p_user, NULL, 'mfa_lock_cleared', pg_catalog.jsonb_build_object('reason', left(v_reason, 200), 'path', 'database_owner'));
  INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
  VALUES (p_org, NULL, 'mfa_code_lock_cleared', 'profile', p_user, pg_catalog.jsonb_build_object(
    'reason', v_reason, 'failures', coalesce(r.failures, 0), 'locked_for_good', coalesce(r.locked_for_good, false),
    'path', 'database_owner', 'db_user', session_user::text));
  RETURN true;
END
$$;

-- inventory_write_guard(): the definition of 20261021000051_final_cleanup.sql, with the database owner instead of 'postgres'.
CREATE OR REPLACE FUNCTION public.inventory_write_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_parent_archived boolean;
BEGIN
  IF current_user IN ((SELECT pg_catalog.pg_get_userbyid(d.datdba) FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database()), 'supabase_admin') THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.org_id IS DISTINCT FROM OLD.org_id THEN
      RAISE EXCEPTION 'an inventory item never moves to another organisation' USING ERRCODE = '42501';
    END IF;
    IF NEW.archived_at IS DISTINCT FROM OLD.archived_at THEN
      RAISE EXCEPTION 'archiving and restoring go through inventory_archive and inventory_restore (admin.inventory)' USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'a new inventory item is never archived' USING ERRCODE = '42501';
  END IF;
  IF NEW.archived_at IS NOT NULL THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME = 'clusters' THEN
    IF NEW.region_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.region_id IS DISTINCT FROM OLD.region_id) THEN
      SELECT x.archived_at IS NOT NULL INTO v_parent_archived FROM public.regions x WHERE x.id = NEW.region_id;
    END IF;
  ELSIF TG_TABLE_NAME = 'locations' THEN
    IF NEW.cluster_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.cluster_id IS DISTINCT FROM OLD.cluster_id) THEN
      SELECT x.archived_at IS NOT NULL INTO v_parent_archived FROM public.clusters x WHERE x.id = NEW.cluster_id;
    END IF;
  ELSIF TG_TABLE_NAME IN ('cameras', 'assets') THEN
    IF NEW.location_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.location_id IS DISTINCT FROM OLD.location_id) THEN
      SELECT x.archived_at IS NOT NULL INTO v_parent_archived FROM public.locations x WHERE x.id = NEW.location_id;
    END IF;
  END IF;
  IF coalesce(v_parent_archived, false) THEN
    RAISE EXCEPTION 'its parent is archived: restore the parent first' USING ERRCODE = 'DR040';
  END IF;
  RETURN NEW;
END
$$;

-- assets_endpoint_guard(): the definition of 20261021000054_e1_review_fixes.sql, with the database owner instead of 'postgres'.
CREATE OR REPLACE FUNCTION public.assets_endpoint_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  -- The database owner's functions (agent_enrol, the archive, the purge of test organisations) may.
  IF current_user IN ((SELECT pg_catalog.pg_get_userbyid(d.datdba) FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database()), 'supabase_admin') THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.type::text = 'windows_pc' THEN
      RAISE EXCEPTION 'a Windows PC with the agent is added by enrolment (Endpoints page), not here' USING ERRCODE = 'DR053';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.type::text = 'windows_pc' AND (NEW.type IS DISTINCT FROM OLD.type OR NEW.management_mode IS DISTINCT FROM OLD.management_mode) THEN
    RAISE EXCEPTION 'an enrolled Windows PC keeps its type and management mode (manage it under Endpoints)' USING ERRCODE = 'DR053';
  END IF;
  IF NEW.type::text = 'windows_pc' AND OLD.type::text <> 'windows_pc' THEN
    RAISE EXCEPTION 'an asset becomes a Windows PC with the agent only by enrolment' USING ERRCODE = 'DR053';
  END IF;
  RETURN NEW;
END
$$;

-- ── 2. Health: which Vault this database uses (DW-1 brief item 4) ──────────────────────────────────────────────────────────────────
-- 20261021000049's ops_health_status(), plus vault.implementation ('supabase_vault', 'drishti_pgcrypto' or 'unknown') and its version.
-- The canary check is unchanged: it reads vault.decrypted_secrets, which both implementations provide.
CREATE OR REPLACE FUNCTION public.ops_health_status() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_level text;
  v_applied integer := 0;
  v_vault boolean := false;
  v_impl text := 'unknown';
  v_impl_version text;
  v_hk jsonb;
  v_mfa jsonb;
BEGIN
  IF pg_catalog.to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    EXECUTE 'SELECT max(version)::text, count(*)::integer FROM supabase_migrations.schema_migrations' INTO v_level, v_applied;
  END IF;
  BEGIN
    SELECT ds.decrypted_secret = 'drishti-vault-canary-v1' INTO v_vault FROM vault.decrypted_secrets ds WHERE ds.name = 'drishti_vault_canary';
    v_vault := coalesce(v_vault, false);
  EXCEPTION WHEN OTHERS THEN
    v_vault := false;
  END;
  SELECT e.extversion INTO v_impl_version FROM pg_catalog.pg_extension e WHERE e.extname = 'supabase_vault';
  IF FOUND THEN
    v_impl := 'supabase_vault';
  ELSIF pg_catalog.to_regprocedure('vault._decrypt(uuid, text)') IS NOT NULL THEN
    v_impl := 'drishti_pgcrypto';
    v_impl_version := pg_catalog.substring(pg_catalog.obj_description(pg_catalog.to_regnamespace('vault'), 'pg_namespace'), 'version ([0-9][0-9.]*)');
  END IF;
  SELECT coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
           'task', h.task, 'last_run_at', h.last_run_at, 'removed', h.last_removed, 'db_role', h.db_role) ORDER BY h.task), '[]'::jsonb)
  INTO v_hk FROM public.housekeeping_runs h;
  SELECT pg_catalog.jsonb_build_object('active', count(*), 'enforced', count(*) FILTER (WHERE m.enforced),
           'off', count(*) FILTER (WHERE NOT m.enforced AND NOT m.opted_out), 'opted_out', count(*) FILTER (WHERE m.opted_out))
  INTO v_mfa FROM public.security_mfa_overview() m;
  RETURN pg_catalog.jsonb_build_object(
    'db_time', now(),
    'migration', pg_catalog.jsonb_build_object('level', v_level, 'applied', v_applied),
    'vault', pg_catalog.jsonb_build_object('ok', v_vault, 'implementation', v_impl, 'version', v_impl_version),
    'housekeeping', v_hk,
    'test_fixtures', pg_catalog.jsonb_build_object(
      'on', public.test_fixtures_enabled(),
      'production', coalesce((SELECT t.production FROM public.test_fixture_switch t WHERE t.id), false)),
    'mfa', v_mfa);
END
$$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.privilege_violations()) THEN
    RAISE EXCEPTION 'privilege_violations() is not empty after 0066: %', (SELECT string_agg(v, '; ') FROM public.privilege_violations() v);
  END IF;
  IF (public.ops_health_status() -> 'vault' ->> 'implementation') = 'unknown' THEN
    RAISE EXCEPTION '0066 self-test: the Vault implementation is not recognised';
  END IF;
END
$$;

NOTIFY pgrst, 'reload schema';

COMMIT;
