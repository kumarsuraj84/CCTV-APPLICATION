-- Security re-review 1, R1-N3: privilege_violations() also looks at the MEMBERS of drishti_backup_reader.
-- 0069 lets that role SELECT the tables read by the database and the service key only (the backup login reads through it). An
-- exposure must not hide behind that exemption: any member other than the backup login (an API or service role, the owner, a role
-- that is not a login, a superuser, an ADMIN member, a role with members of its own, or more than one member) is now reported. On
-- plain PostgreSQL a superuser makes the role (bootstrap.sql A2b) and check.sql 46 checks it too. The role does not exist on the
-- Supabase dev stack: there the function returns exactly what it returned before.
-- privilege_violations(): the definition of 20261021000069_sec2_backup_reader.sql, with the rows above.
--
-- Rollback: supabase/rollback/20261021000071_r1n3_backup_reader_members_rollback.sql (dry run: -v drishti_dry_run=1).

BEGIN;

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
    -- SEC-2 (0069): the backup reader of a plain-PostgreSQL install may SELECT them (pg_dump); nothing else.
    AND NOT coalesce(x.privilege_type = 'SELECT' AND x.grantee = (SELECT oid FROM r WHERE rolname = 'drishti_backup_reader'), false)
  UNION ALL
  SELECT pg_catalog.format('%s: drishti_backup_reader has %s (the backup reads only)', x.relname, x.privilege_type)
  FROM relacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'drishti_backup_reader') AND x.privilege_type <> 'SELECT'
  UNION ALL
  SELECT pg_catalog.format('%s (column): drishti_backup_reader has %s (the backup reads only)', x.relname, x.privilege_type)
  FROM colacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'drishti_backup_reader') AND x.privilege_type <> 'SELECT'
  UNION ALL
  SELECT pg_catalog.format('function %s: drishti_backup_reader may execute it (the backup reads only)', x.proname)
  FROM fnacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'drishti_backup_reader')
  UNION ALL
  -- R1-N3 (0071): the reader's only member is the backup login: one LOGIN role, not a superuser, not ADMIN, none of the
  -- application's roles, with no member of its own.
  SELECT pg_catalog.format('drishti_backup_reader: %s is a member (only the backup login may be)', u.rolname)
  FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles u ON u.oid = m.member
  WHERE m.roleid = (SELECT oid FROM r WHERE rolname = 'drishti_backup_reader')
    AND (NOT u.rolcanlogin OR u.rolsuper OR m.admin_option
         OR u.rolname IN ('anon', 'authenticated', 'service_role', 'authenticator', 'drishti_auth', 'app_web', 'media_service', 'monitor_worker',
                          'video_gateway', 'agent_service', 'fleet_signer', 'drishti_vault_keyholder', public.db_owner_role())
         OR EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members x WHERE x.roleid = u.oid)
         OR (SELECT count(*) FROM pg_catalog.pg_auth_members y WHERE y.roleid = m.roleid) > 1)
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

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.privilege_violations()) THEN
    RAISE EXCEPTION 'privilege_violations() is not empty after 0071: %', (SELECT string_agg(v, '; ') FROM public.privilege_violations() v);
  END IF;
END
$$;

NOTIFY pgrst, 'reload schema';

COMMIT;
