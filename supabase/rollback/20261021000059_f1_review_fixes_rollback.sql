-- Rollback of 20261021000059_f1_review_fixes.sql (F-1 fix round 1). Runs in its own transaction.
-- Dry run first (everything is undone at the end):  psql -v ON_ERROR_STOP=1 -v drishti_dry_run=1 -f <this file>
-- For real:                                         psql -v ON_ERROR_STOP=1 -f <this file>
-- Puts back verbatim the 0058 versions of the replaced functions (key publish / revoke / list, the agent exchange, the approval
-- record, the library review, the signer's prepare, the library upload with p_actor) and privilege_violations() of 0058; drops the
-- requester confirmations, the upload tickets and the key generations (their rows are lost; audit rows stay). The web app of the fix
-- round needs 0059: deploy the earlier web app first. Agents keep the generations they stored (harmless: the 0058 server sends none).

BEGIN;

/**
 * Publishes the signer's public key to an organisation (p_org) or to every organisation that has no active key yet (p_org NULL; the
 * signer does this at start and every few minutes, so new organisations' agents can be bootstrapped). The first key of an organisation is
 * published bare (agents learn it at enrolment / their first fleet check-in over the authenticated TLS channel, or pinned by the
 * installer). A later key needs a rotation message signed by the organisation's current active key (agents verify it); the current key
 * becomes retiring and is accepted until p_old_not_after (at most 30 days). Returns how many organisations got the key.
 */
CREATE OR REPLACE FUNCTION public.fleet_signer_key_publish(p_org uuid, p_key_id text, p_x text, p_y text, p_rotation jsonb DEFAULT NULL, p_old_not_after timestamptz DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  cur public.fleet_signing_keys;
  v_org uuid;
  v_n integer := 0;
BEGIN
  IF p_org IS NULL THEN
    FOR v_org IN SELECT o.id FROM public.organizations o
                 WHERE NOT EXISTS (SELECT 1 FROM public.fleet_signing_keys k WHERE k.org_id = o.id AND k.status = 'active') LOOP
      INSERT INTO public.fleet_signing_keys (org_id, key_id, public_x, public_y, status) VALUES (v_org, p_key_id, p_x, p_y, 'active')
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
    UPDATE public.fleet_signing_keys k SET status = 'retiring', not_after = p_old_not_after WHERE k.org_id = p_org AND k.key_id = cur.key_id;
  END IF;
  INSERT INTO public.fleet_signing_keys (org_id, key_id, public_x, public_y, status, rotation_message) VALUES (p_org, p_key_id, p_x, p_y, 'active', p_rotation);
  RETURN jsonb_build_object('ok', true, 'already', false, 'published', 1);
END
$$;

/** Revokes a key of an organisation with a revocation message signed by another trusted (active or retiring) key of it. */
CREATE OR REPLACE FUNCTION public.fleet_signer_key_revoke(p_org uuid, p_key_id text, p_message jsonb) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF p_message IS NULL OR jsonb_typeof(p_message) <> 'object' OR p_message->>'signed_by' = p_key_id
     OR NOT EXISTS (SELECT 1 FROM public.fleet_signing_keys k WHERE k.org_id = p_org AND k.key_id = p_message->>'signed_by' AND k.status IN ('active', 'retiring')) THEN
    RAISE EXCEPTION 'a revocation is signed by another trusted key' USING ERRCODE = '42501';
  END IF;
  UPDATE public.fleet_signing_keys k SET status = 'revoked', revoked_at = now(), revocation_message = p_message
  WHERE k.org_id = p_org AND k.key_id = p_key_id AND k.status <> 'revoked';
  RETURN FOUND;
END
$$;

/** The organisations where a key is known, with its status (the signer's CLI rotates and revokes per organisation). */
CREATE OR REPLACE FUNCTION public.fleet_signer_keys(p_key_id text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object('org_id', k.org_id, 'key_id', k.key_id, 'status', k.status, 'not_after', k.not_after) ORDER BY k.org_id), '[]'::jsonb)
  FROM public.fleet_signing_keys k WHERE k.key_id = p_key_id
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
    SELECT coalesce(jsonb_agg(jsonb_build_object('key_id', k.key_id, 'x', k.public_x, 'y', k.public_y, 'status', k.status,
                                                 'not_after', CASE WHEN k.not_after IS NULL THEN NULL ELSE to_char(k.not_after AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') END)
                              ORDER BY k.created_at), '[]'::jsonb)
    INTO v_keys FROM public.fleet_signing_keys k WHERE k.org_id = au.org_id AND (k.status = 'active' OR (k.status = 'retiring' AND k.not_after > now()));
  END IF;
  SELECT coalesce(jsonb_agg(m ORDER BY m->>'kind' DESC), '[]'::jsonb) INTO v_messages FROM (
    SELECT k.rotation_message || jsonb_build_object('kind', 'rotation') AS m FROM public.fleet_signing_keys k
    WHERE k.org_id = au.org_id AND coalesce(p_has_keys, false) AND k.rotation_message IS NOT NULL AND k.status = 'active' AND NOT (k.key_id = ANY (coalesce(p_key_ids, '{}')))
    UNION ALL
    SELECT k.revocation_message || jsonb_build_object('kind', 'revocation') FROM public.fleet_signing_keys k
    WHERE k.org_id = au.org_id AND k.status = 'revoked' AND k.revocation_message IS NOT NULL AND k.key_id = ANY (coalesce(p_key_ids, '{}'))) s;

  RETURN jsonb_build_object('ok', true, 'acked', to_jsonb(v_acked), 'commands', v_commands, 'withdrawn', v_withdrawn, 'requests', v_requests,
                            'keys', v_keys, 'key_messages', v_messages,
                            'busy', jsonb_array_length(v_commands) > 0 OR jsonb_array_length(v_requests) > 0
                                    OR EXISTS (SELECT 1 FROM public.fleet_jobs j WHERE j.ns = v_ns AND j.target_id = p_endpoint::text
                                               AND j.state IN ('offered', 'acked', 'running', 'verifying', 'reconciling')));
END
$$;

/**
 * Records an approval or rejection of the rollout's CURRENT approval subject, as the signed-in person: administrator, the action's
 * capability on every target, never an author of any version (ledger), signed in within the last hour (the Server Action enforces the
 * configured fresh sign-in first), and a session confirmed with the authenticator app for a high-risk change. Append-only; audited.
 */
CREATE OR REPLACE FUNCTION public.fleet_approval_record(p_rollout text, p_decision text, p_subject text, p_acknowledged boolean, p_note text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_org uuid := public.fleet_caller_admin();
  v_user uuid := (SELECT auth.uid());
  v_ns text := 'org:' || v_org::text;
  r jsonb;
  v_cap text;
  v_aal2 boolean := public.access_caller_aal2();
  v_at timestamptz := public.fleet_caller_signed_in_at();
  v_id uuid;
  v_approve boolean := p_decision = 'approve';
BEGIN
  IF p_decision NOT IN ('approve', 'reject') THEN RAISE EXCEPTION 'decision' USING ERRCODE = '22023'; END IF;
  IF p_note IS NOT NULL AND length(p_note) > 500 THEN RAISE EXCEPTION 'the note is too long' USING ERRCODE = '22023'; END IF;
  SELECT x.record INTO r FROM public.fleet_rollouts x WHERE x.ns = v_ns AND x.id = p_rollout FOR SHARE;
  IF r IS NULL THEN RAISE EXCEPTION 'rollout not found' USING ERRCODE = 'P0002'; END IF;
  IF r->>'state' <> 'pending_approval' THEN RAISE EXCEPTION 'this rollout is not waiting for approval' USING ERRCODE = 'P0001'; END IF;
  IF p_subject IS DISTINCT FROM r->>'approval_subject' THEN
    RAISE EXCEPTION 'the rollout changed since you looked at it: open it again' USING ERRCODE = 'P0001';
  END IF;
  IF v_at IS NULL OR v_at < now() - interval '60 minutes' THEN
    RAISE EXCEPTION 'confirm your sign-in again before approving a fleet change' USING ERRCODE = '42501';
  END IF;
  IF (r->>'effective_risk') = 'high' AND NOT v_aal2 THEN
    RAISE EXCEPTION 'a high-risk change is approved only in a session confirmed with your authenticator app' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM public.fleet_rollout_authors a WHERE a.ns = v_ns AND a.rollout_id = p_rollout AND a.author = v_user::text)
     OR coalesce(r->'authors', '[]'::jsonb) ? v_user::text THEN
    RAISE EXCEPTION 'nobody approves their own change' USING ERRCODE = '42501';
  END IF;
  v_cap := public.fleet_action_capability(r->'plan'->>'kind');
  IF v_cap IS NULL OR EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(r->'targets', '[]'::jsonb)) t
                              WHERE NOT public.has_capability_for_user(v_user, v_cap, 'asset', (t->>'target_id')::uuid, v_aal2)) THEN
    RAISE EXCEPTION 'you do not hold % for every computer in this rollout', coalesce(v_cap, 'the capability') USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM public.fleet_approvals a WHERE a.ns = v_ns AND a.rollout_id = p_rollout AND a.subject = p_subject AND a.approver = v_user) THEN
    RAISE EXCEPTION 'you already decided on this version' USING ERRCODE = 'P0001';
  END IF;
  INSERT INTO public.fleet_approvals (org_id, ns, rollout_id, approver, decision, subject, payload_hash, revision, acknowledged_impact, aal2, signed_in_at, note)
  VALUES (v_org, v_ns, p_rollout, v_user, p_decision, p_subject, r->>'payload_hash', (r->>'revision')::integer, coalesce(p_acknowledged, false), v_aal2, v_at, p_note)
  RETURNING id INTO v_id;
  INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
  VALUES (v_org, v_user, CASE WHEN v_approve THEN 'fleet_rollout_approved' ELSE 'fleet_rollout_rejected' END, 'fleet_rollout', NULL,
          jsonb_build_object('rollout_id', p_rollout, 'subject', p_subject, 'payload_hash', r->>'payload_hash', 'revision', r->'revision',
                             'effective_risk', r->'effective_risk', 'aal2', v_aal2, 'action', r->'plan'->'kind', 'artifact', r->'plan'->'artifact'));
  RETURN jsonb_build_object('id', v_id);
END
$$;

/** A reviewer other than the author approves or rejects a pending version, as the person (fresh sign-in, the action's capability). */
CREATE OR REPLACE FUNCTION public.fleet_artifact_review(p_artifact uuid, p_decision text, p_note text DEFAULT NULL) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_org uuid := public.fleet_caller_admin();
  v_user uuid := (SELECT auth.uid());
  a public.fleet_artifacts;
  v_at timestamptz := public.fleet_caller_signed_in_at();
  v_approve boolean := p_decision = 'approved';
BEGIN
  IF p_decision NOT IN ('approved', 'rejected') THEN RAISE EXCEPTION 'decision' USING ERRCODE = '22023'; END IF;
  SELECT * INTO a FROM public.fleet_artifacts x WHERE x.id = p_artifact AND x.org_id = v_org FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'library item not found' USING ERRCODE = 'P0002'; END IF;
  IF a.status <> 'pending_review' THEN RAISE EXCEPTION 'this version was already reviewed' USING ERRCODE = 'P0001'; END IF;
  IF a.created_by = v_user THEN RAISE EXCEPTION 'nobody reviews their own upload' USING ERRCODE = '42501'; END IF;
  IF v_at IS NULL OR v_at < now() - interval '60 minutes' THEN
    RAISE EXCEPTION 'confirm your sign-in again before reviewing' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.access_grants_of(v_user, now(), false, public.access_caller_aal2()) g
                 WHERE g.org_id = v_org AND g.capability = public.fleet_action_capability(a.action) AND g.scope_kind = 'organization') THEN
    RAISE EXCEPTION 'only an administrator holding % for the whole organisation may review this', public.fleet_action_capability(a.action) USING ERRCODE = '42501';
  END IF;
  UPDATE public.fleet_artifacts x SET status = p_decision, reviewed_by = v_user, reviewed_at = now(), review_note = nullif(btrim(coalesce(p_note, '')), '')
  WHERE x.id = p_artifact;
  INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
  VALUES (v_org, v_user, CASE WHEN v_approve THEN 'fleet_artifact_approved' ELSE 'fleet_artifact_rejected' END, 'fleet_artifact', p_artifact,
          jsonb_build_object('name', a.name, 'version', a.version, 'sha256', a.sha256, 'author', a.created_by));
  RETURN true;
END
$$;

/**
 * Re-checks IN THE DATABASE that this offered job may be signed now, and returns the facts the signer builds the envelope from:
 * job offered with this lease (token hash), rollout running, not before its start, not expired, not superseded by a started newer
 * rollout of the same key, payload and per-target effective hash consistent, endpoint enrolled, active and ready, artifact version
 * approved (not archived) and matching the plan's id, version, hash and action, enough approvals of the CURRENT subject in the ledger
 * by people who never authored the rollout (one; two at high risk, the higher of the rollout's and the artifact's risk), no rejection.
 * Allocates the per-device counter. Every refusal is audited (fleet_sign_refused).
 */
CREATE OR REPLACE FUNCTION public.fleet_signer_prepare(p_org uuid, p_job text, p_lease_token text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_ns text := 'org:' || p_org::text;
  j public.fleet_jobs;
  r public.fleet_rollouts;
  jr jsonb;
  rr jsonb;
  plan jsonb;
  a public.fleet_artifacts;
  e public.endpoints;
  v_reason text;
  v_required integer;
  v_counted integer;
  v_counter bigint;
  v_now_ms bigint := public.fleet_now_ms();
  v_target text;
  v_approvals jsonb;
BEGIN
  SELECT * INTO j FROM public.fleet_jobs x WHERE x.ns = v_ns AND x.id = p_job FOR UPDATE;
  IF NOT FOUND THEN v_reason := 'job_not_found';
  ELSE
    jr := j.record;
    v_target := jr->>'target_id';
    SELECT * INTO r FROM public.fleet_rollouts x WHERE x.ns = v_ns AND x.id = j.rollout_id;
    rr := r.record;
    plan := rr->'plan';
    IF jr->>'state' <> 'offered' THEN v_reason := 'job_not_offered';
    ELSIF p_lease_token IS NULL OR jr->'lease'->>'token_hash' IS DISTINCT FROM public.fleet_token_hash(p_lease_token) THEN v_reason := 'lease_mismatch';
    ELSIF (jr->'lease'->>'until')::bigint <= v_now_ms THEN v_reason := 'lease_expired';
    ELSIF rr->>'state' NOT IN ('running_canary', 'running_batches', 'verifying') THEN v_reason := 'rollout_not_running';
    ELSIF now() >= (plan->>'expires_at')::timestamptz THEN v_reason := 'expired';
    ELSIF now() < (plan->'schedule'->>'not_before')::timestamptz THEN v_reason := 'not_yet';
    ELSIF jr->>'payload_hash' IS DISTINCT FROM rr->>'payload_hash' THEN v_reason := 'payload_changed';
    ELSIF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(rr->'targets') t WHERE t->>'target_id' = v_target AND t->>'effective_hash' = jr->>'effective_hash') THEN
      v_reason := 'target_changed';
    ELSIF plan->>'supersedes_key' IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.fleet_rollouts o WHERE o.ns = v_ns AND o.seq > r.seq AND o.record->'plan'->>'supersedes_key' = plan->>'supersedes_key'
        AND jsonb_typeof(o.record->'started_at') = 'number'
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(o.record->'targets') t WHERE t->>'target_id' = v_target)) THEN
      v_reason := 'superseded';
    END IF;
    IF v_reason IS NULL THEN
      SELECT * INTO e FROM public.endpoints x WHERE x.asset_id::text = v_target AND x.org_id = p_org;
      IF NOT FOUND OR e.state <> 'active' OR e.fleet_ready_at IS NULL
         OR EXISTS (SELECT 1 FROM public.assets s WHERE s.id = e.asset_id AND s.archived_at IS NOT NULL) THEN
        v_reason := 'endpoint_not_eligible';
      END IF;
    END IF;
    IF v_reason IS NULL THEN
      SELECT * INTO a FROM public.fleet_artifacts x WHERE x.org_id = p_org AND x.id::text = plan->'artifact'->>'id';
      IF NOT FOUND OR a.status <> 'approved' OR a.version::text <> plan->'artifact'->>'version' OR a.sha256 <> plan->'artifact'->>'sha256'
         OR a.action <> plan->>'kind' THEN
        v_reason := 'artifact_not_approved';
      END IF;
    END IF;
    IF v_reason IS NULL THEN
      IF EXISTS (SELECT 1 FROM public.fleet_approvals x WHERE x.ns = v_ns AND x.rollout_id = r.id AND x.subject = rr->>'approval_subject' AND x.decision = 'reject') THEN
        v_reason := 'rejected';
      ELSE
        v_required := public.fleet_required_approvals(CASE WHEN public.fleet_risk_rank(a.risk) > public.fleet_risk_rank(rr->>'effective_risk') THEN a.risk ELSE rr->>'effective_risk' END);
        SELECT count(DISTINCT x.approver), coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'approver', x.approver, 'at', x.at) ORDER BY x.at), '[]'::jsonb)
        INTO v_counted, v_approvals
        FROM public.fleet_approvals x
        WHERE x.ns = v_ns AND x.rollout_id = r.id AND x.subject = rr->>'approval_subject' AND x.decision = 'approve'
          AND x.payload_hash = rr->>'payload_hash'
          AND NOT EXISTS (SELECT 1 FROM public.fleet_rollout_authors au WHERE au.ns = v_ns AND au.rollout_id = r.id AND au.author = x.approver::text)
          AND NOT (coalesce(rr->'authors', '[]'::jsonb) ? x.approver::text);
        IF v_counted < v_required THEN v_reason := 'approvals_missing'; END IF;
      END IF;
    END IF;
  END IF;
  IF v_reason IS NOT NULL THEN
    INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
    VALUES (p_org, NULL, 'fleet_sign_refused', 'fleet_rollout', NULL, jsonb_build_object('job_id', p_job, 'rollout_id', j.rollout_id, 'reason', v_reason));
    RETURN jsonb_build_object('ok', false, 'reason', v_reason);
  END IF;
  INSERT INTO public.fleet_device_counters AS c (endpoint_id, org_id, counter) VALUES (e.asset_id, p_org, 1)
  ON CONFLICT (endpoint_id) DO UPDATE SET counter = c.counter + 1 RETURNING c.counter INTO v_counter;
  RETURN jsonb_build_object('ok', true, 'rollout', rr, 'job', jr, 'endpoint_id', e.asset_id, 'counter', v_counter, 'now_ms', v_now_ms,
    'policy_version', coalesce((SELECT s.policy_version FROM public.fleet_settings s WHERE s.org_id = p_org), 1),
    'approvals', v_approvals, 'required_approvals', v_required,
    'artifact', jsonb_build_object('id', a.id, 'family_id', a.family_id, 'version', a.version, 'name', a.name, 'action', a.action,
                                   'package_type', a.package_type, 'file_name', a.file_name, 'size_bytes', a.size_bytes, 'sha256', a.sha256,
                                   'risk', a.risk, 'definition', a.definition, 'definition_sha256', a.definition_sha256, 'reviewed_by', a.reviewed_by));
END
$$;

DROP FUNCTION public.fleet_rollout_claim(text, text);
DROP FUNCTION public.fleet_upload_ticket(text, text);
DROP FUNCTION public.fleet_artifact_create(uuid, uuid, uuid, text, text, text, text, text, text, text, text, jsonb, text, uuid);
DROP FUNCTION public.fleet_check_author_aal(uuid, uuid, text, boolean);

CREATE FUNCTION public.fleet_artifact_create(p_org uuid, p_actor uuid, p_family uuid, p_name text, p_description text, p_action text,
                                             p_package_type text, p_file_name text, p_data_b64 text, p_sha256 text, p_risk text,
                                             p_definition jsonb, p_definition_sha256 text, p_rollback_family uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_bytes bytea;
  v_id uuid := gen_random_uuid();
  v_family uuid;
  v_version integer := 1;
  v_name text := btrim(coalesce(p_name, ''));
  v_size integer := 0;
BEGIN
  PERFORM public.fleet_check_author(p_org, p_actor, p_action);
  IF length(v_name) NOT BETWEEN 1 AND 120 THEN RAISE EXCEPTION 'a name of 1 to 120 characters' USING ERRCODE = '22023'; END IF;
  IF p_risk NOT IN ('low', 'medium', 'high') THEN RAISE EXCEPTION 'risk' USING ERRCODE = '22023'; END IF;
  IF p_definition_sha256 IS NULL OR p_definition_sha256 !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'definition hash' USING ERRCODE = '22023'; END IF;
  IF p_package_type = 'none' THEN
    IF p_data_b64 IS NOT NULL OR p_sha256 IS DISTINCT FROM p_definition_sha256 THEN RAISE EXCEPTION 'a built-in action has no package' USING ERRCODE = '22023'; END IF;
  ELSE
    IF p_data_b64 IS NULL OR length(p_data_b64) > 14000000 THEN RAISE EXCEPTION 'the package is too large' USING ERRCODE = '22023'; END IF;
    v_bytes := decode(p_data_b64, 'base64');
    v_size := octet_length(v_bytes);
    IF v_size NOT BETWEEN 1 AND 10485760 THEN RAISE EXCEPTION 'the package is too large' USING ERRCODE = '22023'; END IF;
    IF encode(sha256(v_bytes), 'hex') IS DISTINCT FROM p_sha256 THEN
      RAISE EXCEPTION 'the SHA-256 does not match the bytes' USING ERRCODE = '22023';
    END IF;
  END IF;
  IF p_family IS NOT NULL THEN
    PERFORM 1 FROM public.fleet_artifacts a WHERE a.family_id = p_family AND a.org_id = p_org FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'library item not found' USING ERRCODE = 'P0002'; END IF;
    IF EXISTS (SELECT 1 FROM public.fleet_artifacts a WHERE a.family_id = p_family AND a.action <> p_action) THEN
      RAISE EXCEPTION 'a new version keeps the action of the item' USING ERRCODE = '22023';
    END IF;
    v_family := p_family;
    v_version := (SELECT max(a.version) FROM public.fleet_artifacts a WHERE a.family_id = p_family) + 1;
  ELSE
    v_family := v_id;
  END IF;
  IF p_rollback_family IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.fleet_artifacts a WHERE a.family_id = p_rollback_family AND a.org_id = p_org) THEN
    RAISE EXCEPTION 'the rollback item is not in the library' USING ERRCODE = 'P0002';
  END IF;
  INSERT INTO public.fleet_artifacts (id, org_id, family_id, version, name, description, action, package_type, file_name, size_bytes, sha256, risk,
                                      definition, definition_sha256, rollback_family_id, created_by)
  VALUES (v_id, p_org, v_family, v_version, v_name, nullif(btrim(coalesce(p_description, '')), ''), p_action, p_package_type,
          CASE WHEN p_package_type = 'none' THEN NULL ELSE p_file_name END, v_size, p_sha256, p_risk, p_definition, p_definition_sha256,
          p_rollback_family, p_actor);
  IF v_bytes IS NOT NULL THEN INSERT INTO public.fleet_artifact_blobs (artifact_id, org_id, bytes) VALUES (v_id, p_org, v_bytes); END IF;
  INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
  VALUES (p_org, p_actor, 'fleet_artifact_created', 'fleet_artifact', v_id,
          jsonb_build_object('name', v_name, 'family_id', v_family, 'version', v_version, 'action', p_action, 'package_type', p_package_type,
                             'size_bytes', v_size, 'sha256', p_sha256, 'definition_sha256', p_definition_sha256, 'risk', p_risk));
  RETURN jsonb_build_object('id', v_id, 'version', v_version, 'family_id', v_family);
END
$$;

DROP TABLE public.fleet_rollout_claims;
DROP TABLE public.fleet_upload_tickets;
DROP INDEX public.fleet_signing_keys_org_generation;
ALTER TABLE public.fleet_signing_keys DROP CONSTRAINT fleet_signing_keys_generation;
ALTER TABLE public.fleet_signing_keys DROP COLUMN generation;

REVOKE ALL ON FUNCTION
  public.fleet_signer_key_publish(uuid, text, text, text, jsonb, timestamptz), public.fleet_signer_key_revoke(uuid, text, jsonb), public.fleet_signer_keys(text),
  public.agent_fleet_exchange(uuid, text, jsonb, boolean, text[]),
  public.fleet_artifact_create(uuid, uuid, uuid, text, text, text, text, text, text, text, text, jsonb, text, uuid),
  public.fleet_approval_record(text, text, text, boolean, text), public.fleet_artifact_review(uuid, text, text), public.fleet_signer_prepare(uuid, text, text)
FROM PUBLIC, anon, authenticated, service_role, app_web, media_service, monitor_worker, video_gateway, agent_service, fleet_signer;
GRANT EXECUTE ON FUNCTION public.fleet_approval_record(text, text, text, boolean, text), public.fleet_artifact_review(uuid, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.fleet_artifact_create(uuid, uuid, uuid, text, text, text, text, text, text, text, text, jsonb, text, uuid) TO app_web, service_role;
GRANT EXECUTE ON FUNCTION public.fleet_signer_prepare(uuid, text, text), public.fleet_signer_key_publish(uuid, text, text, text, jsonb, timestamptz),
  public.fleet_signer_key_revoke(uuid, text, jsonb), public.fleet_signer_keys(text) TO fleet_signer;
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
  FROM fnacl x WHERE x.proname IN ('fleet_approval_record', 'fleet_artifact_review', 'fleet_target_preview', 'fleet_may_operate')
    AND x.grantee <> x.proowner AND x.grantee <> (SELECT oid FROM r WHERE rolname = 'authenticated')
  UNION ALL
  -- F-1: the engine store and the library are written by the web app (after the person checks) and the fenced worker functions only.
  SELECT pg_catalog.format('function %s: %s may execute it (fleet store and library: app_web and the service key only)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname IN ('fleet_store_read', 'fleet_store_commit', 'fleet_store_next_seq', 'fleet_artifact_create', 'fleet_artifact_archive', 'fleet_audit')
    AND x.grantee <> x.proowner AND x.grantee NOT IN (SELECT oid FROM r WHERE rolname IN ('app_web', 'service_role'))
  UNION ALL
  SELECT pg_catalog.format('function %s: %s may execute it (internal; only the fleet functions call it)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname IN ('fleet_store_apply', 'fleet_store_lease_core', 'fleet_ns_lock', 'fleet_immutable', 'fleet_rollout_guard', 'fleet_check_author',
                                   'fleet_caller_admin', 'fleet_caller_signed_in_at', 'fleet_token_hash', 'fleet_fail', 'fleet_required_approvals', 'fleet_risk_rank',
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
    RAISE EXCEPTION 'privilege_violations() is not empty after the 0059 rollback: %', (SELECT string_agg(v, '; ') FROM public.privilege_violations() v);
  END IF;
END
$$;

NOTIFY pgrst, 'reload schema';

\if :{?drishti_dry_run}
ROLLBACK;
\else
COMMIT;
\endif
