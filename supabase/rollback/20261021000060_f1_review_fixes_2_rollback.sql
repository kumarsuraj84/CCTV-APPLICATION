-- Rollback of 20261021000060_f1_review_fixes_2.sql (F-1 fix round 2). Runs in its own transaction.
-- Dry run first (everything is undone at the end):  psql -v ON_ERROR_STOP=1 -v drishti_dry_run=1 -f <this file>
-- For real:                                         psql -v ON_ERROR_STOP=1 -f <this file>
-- Puts back verbatim the 0059 versions of the replaced functions (key publish / revoke, the agent exchange, the requester's
-- confirmation) and privilege_violations() of 0059; drops the key decision, the owner's restore and the confirmation read; removes key
-- proposals (pending and rejected rows) and the confirmation columns. Refuses when the owner's restore withdrew a key (its generation
-- would collide with 0059's index): handle that by hand first. The web app of fix round 2 needs 0060: deploy the earlier one first.

BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.fleet_signing_keys k WHERE k.withdrawn_at IS NOT NULL) THEN
    RAISE EXCEPTION 'a signing key was withdrawn by the owner''s restore: the 0060 rollback needs a decision by hand about it' USING ERRCODE = 'P0001';
  END IF;
END
$$;

/**
 * Publishes the signer's public key to an organisation (p_org) or to every organisation that has no active key yet (p_org NULL; the
 * next generation after whatever the organisation held). A later key needs a rotation message signed by the organisation's ACTIVE key
 * whose signed text introduces exactly this key (id and point) as the next generation; the active key becomes retiring until
 * p_old_not_after (at most 30 days), or is revoked at once when the message says revoke_old (a compromise rotation).
 * The database cannot verify an ECDSA signature: the agents do (and refuse anything else); see signer-runbook.md "What the signer's
 * database identity alone can do".
 */
CREATE OR REPLACE FUNCTION public.fleet_signer_key_publish(p_org uuid, p_key_id text, p_x text, p_y text, p_rotation jsonb DEFAULT NULL, p_old_not_after timestamptz DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  cur public.fleet_signing_keys;
  v_org uuid;
  v_n integer := 0;
  env jsonb;
BEGIN
  IF p_org IS NULL THEN
    FOR v_org IN SELECT o.id FROM public.organizations o
                 WHERE NOT EXISTS (SELECT 1 FROM public.fleet_signing_keys k WHERE k.org_id = o.id AND k.status = 'active') LOOP
      INSERT INTO public.fleet_signing_keys (org_id, key_id, public_x, public_y, status, generation)
      VALUES (v_org, p_key_id, p_x, p_y, 'active', coalesce((SELECT max(k.generation) FROM public.fleet_signing_keys k WHERE k.org_id = v_org), 0) + 1)
      ON CONFLICT DO NOTHING;
      v_n := v_n + 1;
    END LOOP;
    RETURN jsonb_build_object('ok', true, 'published', v_n);
  END IF;
  IF EXISTS (SELECT 1 FROM public.fleet_signing_keys k WHERE k.org_id = p_org AND k.key_id = p_key_id) THEN
    RETURN jsonb_build_object('ok', true, 'already', true, 'published', 0);
  END IF;
  SELECT * INTO cur FROM public.fleet_signing_keys k WHERE k.org_id = p_org AND k.status = 'active' FOR UPDATE;
  IF FOUND THEN
    IF p_rotation IS NULL OR jsonb_typeof(p_rotation) <> 'object' OR p_rotation->>'signed_by' IS DISTINCT FROM cur.key_id
       OR p_old_not_after IS NULL OR p_old_not_after > now() + interval '30 days' OR p_old_not_after < now() THEN
      RAISE EXCEPTION 'a new key needs a rotation message signed by the active key and a bound end for the old one' USING ERRCODE = '42501';
    END IF;
    BEGIN
      env := (p_rotation->>'envelope')::jsonb;
    EXCEPTION WHEN others THEN
      env := NULL;
    END;
    IF env IS NULL OR jsonb_typeof(env) <> 'object' OR env->>'type' IS DISTINCT FROM 'key_rotation' OR env->>'old_key_id' IS DISTINCT FROM cur.key_id
       OR env->'new_key'->>'key_id' IS DISTINCT FROM p_key_id OR env->'new_key'->>'x' IS DISTINCT FROM p_x OR env->'new_key'->>'y' IS DISTINCT FROM p_y
       OR env->'new_key'->>'generation' IS DISTINCT FROM (cur.generation + 1)::text THEN
      RAISE EXCEPTION 'the rotation message must introduce exactly this key as the next generation of the active key' USING ERRCODE = '42501';
    END IF;
    IF env->>'revoke_old' = 'true' THEN
      UPDATE public.fleet_signing_keys k SET status = 'revoked', revoked_at = now() WHERE k.org_id = p_org AND k.key_id = cur.key_id;
    ELSE
      UPDATE public.fleet_signing_keys k SET status = 'retiring', not_after = p_old_not_after WHERE k.org_id = p_org AND k.key_id = cur.key_id;
    END IF;
    INSERT INTO public.fleet_signing_keys (org_id, key_id, public_x, public_y, status, rotation_message, generation)
    VALUES (p_org, p_key_id, p_x, p_y, 'active', p_rotation, cur.generation + 1);
  ELSE
    INSERT INTO public.fleet_signing_keys (org_id, key_id, public_x, public_y, status, rotation_message, generation)
    VALUES (p_org, p_key_id, p_x, p_y, 'active', p_rotation, coalesce((SELECT max(k.generation) FROM public.fleet_signing_keys k WHERE k.org_id = p_org), 0) + 1);
  END IF;
  RETURN jsonb_build_object('ok', true, 'already', false, 'published', 1);
END
$$;

/** Revokes an OLDER key of an organisation with a revocation message signed by its ACTIVE key (a retiring key never revokes). */
CREATE OR REPLACE FUNCTION public.fleet_signer_key_revoke(p_org uuid, p_key_id text, p_message jsonb) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  s public.fleet_signing_keys;
  t public.fleet_signing_keys;
BEGIN
  IF p_message IS NULL OR jsonb_typeof(p_message) <> 'object' OR p_message->>'signed_by' = p_key_id THEN
    RAISE EXCEPTION 'a revocation is signed by another trusted key' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO s FROM public.fleet_signing_keys k WHERE k.org_id = p_org AND k.key_id = p_message->>'signed_by' AND k.status = 'active';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'a revocation is signed by the organisation''s active key (a retiring or revoked key never revokes)' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO t FROM public.fleet_signing_keys k WHERE k.org_id = p_org AND k.key_id = p_key_id FOR UPDATE;
  IF FOUND AND t.generation >= s.generation THEN
    RAISE EXCEPTION 'a key may revoke only an older key' USING ERRCODE = '42501';
  END IF;
  UPDATE public.fleet_signing_keys k SET status = 'revoked', revoked_at = now(), revocation_message = p_message
  WHERE k.org_id = p_org AND k.key_id = p_key_id AND k.status <> 'revoked';
  RETURN FOUND;
END
$$;

/**
 * One exchange per check-in: the device's reports in (only about ITS jobs; idempotent per report id; every id is acknowledged, an id
 * about a job that is not its own is acknowledged and dropped), and out: its signed commands whose job is still offered and not past
 * their end, the ids of earlier commands that no longer apply (withdrawn: cancelled, expired, superseded), its open read-only
 * requests, the public keys when it has none, and signed key messages. Never creates, approves or signs anything.
 */
CREATE OR REPLACE FUNCTION public.agent_fleet_exchange(p_endpoint uuid, p_secret_hash text, p_reports jsonb, p_has_keys boolean, p_key_ids text[] DEFAULT '{}')
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  au record;
  v_ns text;
  it jsonb;
  v_acked text[] := '{}';
  v_job public.fleet_jobs;
  v_cmd uuid;
  v_commands jsonb;
  v_withdrawn jsonb;
  v_requests jsonb;
  v_keys jsonb;
  v_messages jsonb;
  v_n integer := 0;
BEGIN
  SELECT * INTO au FROM public.agent_auth(p_endpoint, p_secret_hash);
  IF NOT au.ok THEN RETURN jsonb_build_object('ok', false); END IF;
  v_ns := 'org:' || au.org_id::text;
  IF coalesce(p_has_keys, false) THEN
    UPDATE public.endpoints x SET fleet_ready_at = coalesce(x.fleet_ready_at, now()) WHERE x.asset_id = p_endpoint;
  END IF;
  IF p_reports IS NOT NULL AND jsonb_typeof(p_reports) = 'array' THEN
    FOR it IN SELECT x FROM jsonb_array_elements(p_reports) AS x LOOP
      v_n := v_n + 1;
      EXIT WHEN v_n > 50;
      IF jsonb_typeof(it) <> 'object' OR coalesce(it->>'report_id', '') !~ '^[A-Za-z0-9:_.-]{8,160}$' THEN CONTINUE; END IF;
      v_acked := v_acked || (it->>'report_id');
      IF it->>'kind' NOT IN ('ack', 'start', 'result', 'verify', 'reconcile', 'refused', 'stopped') OR length(coalesce(it->>'job_id', '')) NOT BETWEEN 1 AND 200
         OR jsonb_typeof(coalesce(it->'body', '{}'::jsonb)) <> 'object' OR pg_column_size(coalesce(it->'body', '{}'::jsonb)) > 8192 THEN
        CONTINUE;
      END IF;
      SELECT * INTO v_job FROM public.fleet_jobs x WHERE x.ns = v_ns AND x.id = it->>'job_id' AND x.target_id = p_endpoint::text;
      IF NOT FOUND THEN CONTINUE; END IF;
      v_cmd := NULL;
      IF coalesce(it->>'command_id', '') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        SELECT c.id INTO v_cmd FROM public.fleet_commands c WHERE c.id = (it->>'command_id')::uuid AND c.endpoint_id = p_endpoint AND c.job_id = v_job.id;
      END IF;
      INSERT INTO public.fleet_agent_reports (org_id, ns, endpoint_id, report_id, job_id, command_id, kind, body)
      VALUES (au.org_id, v_ns, p_endpoint, it->>'report_id', v_job.id, v_cmd, it->>'kind', coalesce(it->'body', '{}'::jsonb))
      ON CONFLICT (endpoint_id, report_id) DO NOTHING;
    END LOOP;
  END IF;

  WITH live AS (
    SELECT c.* FROM public.fleet_commands c JOIN public.fleet_jobs j ON j.ns = c.ns AND j.id = c.job_id
    WHERE c.endpoint_id = p_endpoint AND c.reported_at IS NULL AND c.not_after > now() AND j.state = 'offered'
      AND (j.record->'lease'->>'token_hash') = public.fleet_token_hash(c.lease_token)
      -- Not again once this computer reported on it (its acknowledgement may still wait for the worker).
      AND NOT EXISTS (SELECT 1 FROM public.fleet_agent_reports x WHERE x.command_id = c.id)
    ORDER BY c.counter LIMIT 20
  ), upd AS (
    UPDATE public.fleet_commands c SET delivered_at = coalesce(c.delivered_at, now()), delivery_count = c.delivery_count + 1
    FROM live WHERE c.id = live.id RETURNING c.id, c.counter, c.key_id, c.envelope, c.signature
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object('command_id', upd.id, 'key_id', upd.key_id, 'envelope', upd.envelope, 'signature', upd.signature)
                            ORDER BY upd.counter), '[]'::jsonb) INTO v_commands FROM upd;

  SELECT coalesce(jsonb_agg(c.id), '[]'::jsonb) INTO v_withdrawn FROM (
    SELECT c.id FROM public.fleet_commands c JOIN public.fleet_jobs j ON j.ns = c.ns AND j.id = c.job_id
    WHERE c.endpoint_id = p_endpoint AND c.reported_at IS NULL AND c.delivered_at IS NOT NULL AND c.created_at > now() - interval '30 days'
      AND (j.state NOT IN ('offered', 'acked', 'running') OR (j.record->'lease'->>'token_hash') IS DISTINCT FROM public.fleet_token_hash(c.lease_token))
    ORDER BY c.counter LIMIT 50) c;

  WITH q AS (
    SELECT r.* FROM public.fleet_requests r JOIN public.fleet_jobs j ON j.ns = r.ns AND j.id = r.job_id
    WHERE r.endpoint_id = p_endpoint AND r.status = 'open'
      AND ((r.kind = 'reconcile' AND j.state = 'reconciling') OR (r.kind = 'verify' AND j.state = 'verifying') OR (r.kind = 'stop' AND j.state IN ('offered', 'acked', 'running')))
    ORDER BY r.created_at LIMIT 20
  ), upd AS (
    UPDATE public.fleet_requests r SET delivered_at = coalesce(r.delivered_at, now()) FROM q WHERE r.id = q.id
    RETURNING r.id, r.kind, r.job_id, r.idempotency_key, r.created_at
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object('request_id', upd.id, 'kind', upd.kind, 'job_id', upd.job_id, 'idempotency_key', upd.idempotency_key)
                            ORDER BY upd.created_at), '[]'::jsonb) INTO v_requests FROM upd;

  IF NOT coalesce(p_has_keys, false) THEN
    SELECT coalesce(jsonb_agg(jsonb_build_object('key_id', k.key_id, 'x', k.public_x, 'y', k.public_y, 'status', k.status, 'generation', k.generation,
                                                 'not_after', CASE WHEN k.not_after IS NULL THEN NULL ELSE to_char(k.not_after AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') END)
                              ORDER BY k.created_at), '[]'::jsonb)
    INTO v_keys FROM public.fleet_signing_keys k WHERE k.org_id = au.org_id AND (k.status = 'active' OR (k.status = 'retiring' AND k.not_after > now()));
  END IF;
  -- F-1 fix round (review I-1): every rotation message of a key the computer does not hold (active or retiring), oldest generation
  -- first, so a computer that missed one rotation can follow the chain; the agent applies each only from the active key of the newest
  -- generation it holds.
  SELECT coalesce(jsonb_agg(m ORDER BY m->>'kind' DESC, (m->>'generation')::integer), '[]'::jsonb) INTO v_messages FROM (
    SELECT k.rotation_message || jsonb_build_object('kind', 'rotation', 'generation', k.generation) AS m FROM public.fleet_signing_keys k
    WHERE k.org_id = au.org_id AND coalesce(p_has_keys, false) AND k.rotation_message IS NOT NULL AND k.status IN ('active', 'retiring') AND NOT (k.key_id = ANY (coalesce(p_key_ids, '{}')))
    UNION ALL
    SELECT k.revocation_message || jsonb_build_object('kind', 'revocation', 'generation', k.generation) FROM public.fleet_signing_keys k
    WHERE k.org_id = au.org_id AND k.status = 'revoked' AND k.revocation_message IS NOT NULL AND k.key_id = ANY (coalesce(p_key_ids, '{}'))) s;

  RETURN jsonb_build_object('ok', true, 'acked', to_jsonb(v_acked), 'commands', v_commands, 'withdrawn', v_withdrawn, 'requests', v_requests,
                            'keys', v_keys, 'key_messages', v_messages,
                            'busy', jsonb_array_length(v_commands) > 0 OR jsonb_array_length(v_requests) > 0
                                    OR EXISTS (SELECT 1 FROM public.fleet_jobs j WHERE j.ns = v_ns AND j.target_id = p_endpoint::text
                                               AND j.state IN ('offered', 'acked', 'running', 'verifying', 'reconciling')));
END
$$;

/**
 * The requester confirms, as the signed-in person, that they wrote the rollout's CURRENT version: they are the plan's requester and
 * in its author record, hold the action's capability on every target, and the version waits for approval. Their id joins the author
 * ledger, so they can never approve it. Without this confirmation nobody can approve it and the signer refuses it.
 */
CREATE OR REPLACE FUNCTION public.fleet_rollout_claim(p_rollout text, p_subject text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_org uuid := public.fleet_caller_admin();
  v_user uuid := (SELECT auth.uid());
  v_ns text := 'org:' || v_org::text;
  r jsonb;
  v_cap text;
  v_aal2 boolean := public.access_caller_aal2();
BEGIN
  SELECT x.record INTO r FROM public.fleet_rollouts x WHERE x.ns = v_ns AND x.id = p_rollout FOR SHARE;
  IF r IS NULL THEN RAISE EXCEPTION 'rollout not found' USING ERRCODE = 'P0002'; END IF;
  IF r->>'state' <> 'pending_approval' THEN RAISE EXCEPTION 'this rollout is not waiting for approval' USING ERRCODE = 'P0001'; END IF;
  IF p_subject IS DISTINCT FROM r->>'approval_subject' THEN
    RAISE EXCEPTION 'the rollout changed since you looked at it: open it again' USING ERRCODE = 'P0001';
  END IF;
  IF r->'plan'->>'requested_by' IS DISTINCT FROM v_user::text OR NOT (coalesce(r->'authors', '[]'::jsonb) ? v_user::text) THEN
    RAISE EXCEPTION 'only the person who wrote this version can confirm it' USING ERRCODE = '42501';
  END IF;
  v_cap := public.fleet_action_capability(r->'plan'->>'kind');
  IF v_cap IS NULL OR EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(r->'targets', '[]'::jsonb)) t
                              WHERE NOT public.has_capability_for_user(v_user, v_cap, 'asset', (t->>'target_id')::uuid, v_aal2)) THEN
    RAISE EXCEPTION 'you do not hold % for every computer in this rollout', coalesce(v_cap, 'the capability') USING ERRCODE = '42501';
  END IF;
  INSERT INTO public.fleet_rollout_claims (ns, rollout_id, subject, author, org_id, aal2) VALUES (v_ns, p_rollout, p_subject, v_user, v_org, v_aal2)
  ON CONFLICT DO NOTHING;
  INSERT INTO public.fleet_rollout_authors (ns, rollout_id, author, org_id) VALUES (v_ns, p_rollout, v_user::text, v_org) ON CONFLICT DO NOTHING;
  RETURN true;
END
$$;

DROP FUNCTION public.fleet_key_decide(text, text);
DROP FUNCTION public.fleet_key_owner_restore(uuid, text, text);
DROP FUNCTION public.fleet_rollout_confirmation(text);

DELETE FROM public.fleet_signing_keys k WHERE k.status IN ('pending', 'rejected');
DROP INDEX public.fleet_signing_keys_org_generation;
CREATE UNIQUE INDEX fleet_signing_keys_org_generation ON public.fleet_signing_keys (org_id, generation);
ALTER TABLE public.fleet_signing_keys DROP CONSTRAINT fleet_signing_keys_confirmed;
ALTER TABLE public.fleet_signing_keys DROP COLUMN confirmed_at;
ALTER TABLE public.fleet_signing_keys DROP COLUMN confirmed_by;
ALTER TABLE public.fleet_signing_keys DROP COLUMN proposed_old_not_after;
ALTER TABLE public.fleet_signing_keys DROP COLUMN withdrawn_at;
ALTER TABLE public.fleet_signing_keys DROP CONSTRAINT fleet_signing_keys_status_check;
ALTER TABLE public.fleet_signing_keys ADD CONSTRAINT fleet_signing_keys_status_check CHECK (status IN ('active', 'retiring', 'revoked'));

REVOKE ALL ON FUNCTION
  public.fleet_signer_key_publish(uuid, text, text, text, jsonb, timestamptz), public.fleet_signer_key_revoke(uuid, text, jsonb),
  public.agent_fleet_exchange(uuid, text, jsonb, boolean, text[]), public.fleet_rollout_claim(text, text)
FROM PUBLIC, anon, authenticated, service_role, app_web, media_service, monitor_worker, video_gateway, agent_service, fleet_signer;
GRANT EXECUTE ON FUNCTION public.fleet_rollout_claim(text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.fleet_signer_key_publish(uuid, text, text, text, jsonb, timestamptz), public.fleet_signer_key_revoke(uuid, text, jsonb) TO fleet_signer;
GRANT EXECUTE ON FUNCTION public.agent_fleet_exchange(uuid, text, jsonb, boolean, text[]) TO agent_service;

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
                                    'fleet_commands', 'fleet_requests', 'fleet_agent_reports')
    AND x.privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')
    AND x.grantee <> (SELECT c.relowner FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = x.relname)
  UNION ALL
  -- E-1: the token and credential hashes are read by the database itself and the service key (diagnostics) only. W-1: the image bytes
  -- too. F-1: the package bytes, the signed commands with their lease tokens, the requests with their tokens and the raw reports.
  SELECT pg_catalog.format('%s: %s may %s (read by the database and the service key only)', x.relname, (SELECT rolname FROM r WHERE r.oid = x.grantee), x.privilege_type)
  FROM relacl x WHERE x.relname IN ('endpoint_enrolment_tokens', 'endpoint_credentials', 'branding_asset_blobs',
                                    'fleet_artifact_blobs', 'fleet_commands', 'fleet_requests', 'fleet_agent_reports', 'fleet_engine_leases', 'fleet_device_counters')
    AND x.grantee NOT IN (SELECT oid FROM r WHERE rolname IN ('service_role', 'postgres'))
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
  FROM fnacl x WHERE x.proname IN ('fleet_approval_record', 'fleet_artifact_review', 'fleet_target_preview', 'fleet_may_operate', 'fleet_rollout_claim', 'fleet_upload_ticket')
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

REVOKE ALL ON FUNCTION public.privilege_violations()
FROM PUBLIC, anon, authenticated, service_role, app_web, media_service, monitor_worker, video_gateway, agent_service, fleet_signer;
GRANT EXECUTE ON FUNCTION public.privilege_violations() TO service_role;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.privilege_violations()) THEN
    RAISE EXCEPTION 'privilege_violations() is not empty after the 0060 rollback: %', (SELECT string_agg(v, '; ') FROM public.privilege_violations() v);
  END IF;
END
$$;

NOTIFY pgrst, 'reload schema';

\if :{?drishti_dry_run}
ROLLBACK;
\else
COMMIT;
\endif
