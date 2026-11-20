-- Package W-1, review fix round 1 (.superpowers/sdd/drishti2/w1-review.md). Replaces four functions of 20261021000055:
--  1. agent_branding_desired (I-3): the delivery measurement starts when THIS version became this endpoint's winner: its publication,
--     or the later withdrawal of a more specific policy that covered this endpoint; a withdrawal elsewhere in the organisation no longer
--     shifts it. (The web route gives the desired state, and so the check-in hint, only to agents that declare the branding feature: I-5.)
--  2. agent_branding_report (I-4): a read-back path is stored only as the staged file name <sha256>.<ext>, else 'other' (no profile
--     folder, account name or personal file name).
--  3. branding_policy_withdraw (M-12): the audit row carries the slideshow hashes too.
--  4. branding_asset_create (M-3): a duplicate upload says whether the existing picture is archived.
-- Rollback: supabase/rollback/20261021000056_w1_review_fixes_rollback.sql (puts back the 0055 definitions verbatim; dry run: -v drishti_dry_run=1).

BEGIN;
CREATE OR REPLACE FUNCTION public.agent_branding_desired(p_endpoint uuid, p_secret_hash text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  a record;
  r record;
  v public.branding_policy_versions;
  es public.branding_endpoint_state;
  d public.branding_deliveries;
  w public.branding_assets;
  v_now constant timestamptz := now();
  v_effective timestamptz;
  v_target integer;
  v_hint integer;
BEGIN
  SELECT * INTO a FROM public.agent_auth(p_endpoint, p_secret_hash);
  IF NOT a.ok THEN RETURN jsonb_build_object('ok', false); END IF;
  SELECT * INTO r FROM public.branding_resolve_set(a.org_id, p_endpoint);
  IF r.version_id IS NULL THEN
    DELETE FROM public.branding_endpoint_state x WHERE x.endpoint_id = p_endpoint;
    RETURN jsonb_build_object('ok', true, 'branding', NULL, 'checkin_hint_sec', NULL);
  END IF;
  SELECT * INTO v FROM public.branding_policy_versions x WHERE x.id = r.version_id;
  SELECT * INTO es FROM public.branding_endpoint_state x WHERE x.endpoint_id = p_endpoint FOR UPDATE;
  IF NOT FOUND OR es.version_id <> v.id THEN
    INSERT INTO public.branding_endpoint_state (endpoint_id, org_id, version_id, state, reason, state_at, received_at, staged_at, verified_at, observed_at, updated_at)
    VALUES (p_endpoint, a.org_id, v.id, 'downloading', NULL, v_now, v_now, NULL, NULL, NULL, v_now)
    ON CONFLICT (endpoint_id) DO UPDATE SET version_id = excluded.version_id, state = 'downloading', reason = NULL, state_at = v_now, received_at = v_now,
      staged_at = NULL, verified_at = NULL, observed_at = NULL, updated_at = v_now;
  END IF;
  SELECT * INTO d FROM public.branding_deliveries x WHERE x.endpoint_id = p_endpoint AND x.version_id = v.id;
  IF NOT FOUND THEN
    -- W-1 fix round 1 (review I-3): the moment THIS version became this endpoint's winner: its publication, or the later withdrawal of a
    -- MORE SPECIFIC policy that covered this endpoint (never a withdrawal elsewhere in the organisation).
    v_effective := greatest(v.published_at, coalesce((
      SELECT max(p.withdrawn_at) FROM public.branding_policies p
      JOIN public.assets s ON s.id = p_endpoint
      LEFT JOIN public.locations l ON l.id = s.location_id
      LEFT JOIN public.clusters c ON c.id = l.cluster_id
      WHERE p.org_id = a.org_id AND p.withdrawn_at IS NOT NULL AND p.withdrawn_at <= v_now
        AND public.branding_scope_rank(p.scope_kind) < public.branding_scope_rank(r.scope_kind)
        AND ((p.scope_kind = 'endpoint' AND p.scope_id = p_endpoint) OR (p.scope_kind = 'location' AND p.scope_id = s.location_id)
             OR (p.scope_kind = 'cluster' AND p.scope_id = l.cluster_id) OR (p.scope_kind = 'region' AND p.scope_id = c.region_id))), v.published_at));
    INSERT INTO public.branding_deliveries (endpoint_id, version_id, org_id, effective_at, online_at_publish, received_at)
    VALUES (p_endpoint, v.id, a.org_id, v_effective,
            EXISTS (SELECT 1 FROM public.endpoint_checkins c WHERE c.endpoint_id = p_endpoint
                    AND c.received_at BETWEEN v_effective - interval '15 minutes' AND v_effective),
            v_now)
    RETURNING * INTO d;
    -- Bounded: the newest 20 versions per endpoint.
    DELETE FROM public.branding_deliveries x WHERE x.endpoint_id = p_endpoint AND (x.endpoint_id, x.version_id) NOT IN (
      SELECT k.endpoint_id, k.version_id FROM public.branding_deliveries k WHERE k.endpoint_id = p_endpoint ORDER BY k.received_at DESC LIMIT 20);
  END IF;
  v_target := coalesce((SELECT t.delivery_target_sec FROM public.branding_settings t WHERE t.org_id = a.org_id), 60);
  -- The rollout is open for this PC while its state for this version is not settled yet (settled: verified, waiting for a sign-in,
  -- policy conflict, failed), and for at most a day.
  SELECT * INTO es FROM public.branding_endpoint_state x WHERE x.endpoint_id = p_endpoint;
  v_hint := CASE WHEN es.state IN ('downloading', 'staged', 'applied_awaiting_verification') AND v_now - d.effective_at < interval '24 hours' THEN v_target END;
  IF v.wallpaper_asset_id IS NOT NULL THEN SELECT * INTO w FROM public.branding_assets x WHERE x.id = v.wallpaper_asset_id; END IF;
  RETURN jsonb_build_object('ok', true, 'checkin_hint_sec', v_hint, 'branding', jsonb_build_object(
    'version_id', v.id, 'policy_id', v.policy_id, 'policy_version', v.version, 'mode', v.mode, 'published_at', public.branding_utc(v.published_at),
    'wallpaper', CASE WHEN v.wallpaper_asset_id IS NOT NULL THEN jsonb_build_object('sha256', v.wallpaper_sha256, 'format', v.wallpaper_format,
                      'size_bytes', w.size_bytes, 'style', v.wallpaper_style) END,
    'screensaver', CASE WHEN v.screensaver_saver IS NOT NULL THEN jsonb_build_object('saver', v.screensaver_saver, 'timeout_sec', v.screensaver_timeout_sec,
                        'secure', v.screensaver_secure,
                        'slideshow', coalesce((SELECT jsonb_agg(jsonb_build_object('sha256', x->>'sha256', 'format', x->>'format', 'size_bytes', (x->>'size_bytes')::integer))
                                               FROM jsonb_array_elements(coalesce(v.slideshow, '[]'::jsonb)) x), '[]'::jsonb)) END,
    'enforce', jsonb_build_object('max_attempts', 5, 'backoff_sec', 300)));
END
$$;

CREATE OR REPLACE FUNCTION public.agent_branding_report(p_endpoint uuid, p_secret_hash text, p_report jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  a record;
  r record;
  es public.branding_endpoint_state;
  v_now constant timestamptz := now();
  v_ver uuid;
  v_obs timestamptz;
  v_agent text;
  v_agent_reason text;
  s jsonb;
  n integer := 0;
  v_sid text;
  v_state text;
  v_reason text;
  v_rb jsonb;
  v_sobs timestamptz;
  c record;
  v_agg text;
  v_agg_reason text;
BEGIN
  SELECT * INTO a FROM public.agent_auth(p_endpoint, p_secret_hash);
  IF NOT a.ok THEN RETURN jsonb_build_object('ok', false); END IF;
  IF p_report IS NULL OR jsonb_typeof(p_report) <> 'object' OR pg_column_size(p_report) > 65536
     OR coalesce(p_report->>'version_id', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR coalesce(p_report->>'observed_at', '') !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$'
     OR (p_report ? 'sessions' AND jsonb_typeof(p_report->'sessions') <> 'array') THEN
    RAISE EXCEPTION 'branding report' USING ERRCODE = '22023';
  END IF;
  v_ver := (p_report->>'version_id')::uuid;
  v_obs := least((p_report->>'observed_at')::timestamptz, v_now);
  v_agent := p_report->'endpoint'->>'state';
  IF v_agent IS NULL OR v_agent NOT IN ('downloading', 'staged', 'failed') THEN RAISE EXCEPTION 'branding report state' USING ERRCODE = '22023'; END IF;
  v_agent_reason := left(regexp_replace(coalesce(p_report->'endpoint'->>'reason', ''), '[[:cntrl:]]', ' ', 'g'), 500);

  SELECT * INTO r FROM public.branding_resolve_set(a.org_id, p_endpoint);
  SELECT * INTO es FROM public.branding_endpoint_state x WHERE x.endpoint_id = p_endpoint FOR UPDATE;
  IF NOT FOUND OR es.version_id <> v_ver OR r.version_id IS DISTINCT FROM v_ver THEN
    RETURN jsonb_build_object('ok', true, 'accepted', false, 'reason', 'superseded');
  END IF;
  -- An equal time is accepted (an outbox replay sends several reports in one second: the last one sent is the newest).
  IF es.observed_at IS NOT NULL AND v_obs < es.observed_at THEN
    RETURN jsonb_build_object('ok', true, 'accepted', false, 'reason', 'older');
  END IF;

  FOR s IN SELECT x FROM jsonb_array_elements(coalesce(p_report->'sessions', '[]'::jsonb)) x LOOP
    n := n + 1;
    EXIT WHEN n > 64;
    CONTINUE WHEN jsonb_typeof(s) <> 'object';
    v_sid := s->>'sid';
    CONTINUE WHEN v_sid IS NULL OR v_sid !~ '^S-1-(5-21|12-1)(-[0-9]{1,10}){3,8}$';
    v_state := s->>'state';
    CONTINUE WHEN v_state IS NULL OR v_state NOT IN ('staged', 'applied_awaiting_verification', 'configuration_verified', 'waiting_for_login', 'policy_conflict', 'failed');
    v_rb := CASE WHEN jsonb_typeof(s->'readback') = 'object' AND pg_column_size(s->'readback') <= 4096 THEN s->'readback' END;
    -- W-1 fix round 1 (review I-4): a read-back path is kept only as the staged file name <sha256>.<ext>, otherwise 'other': no
    -- profile folder (account name) or personal file name is ever stored.
    IF v_rb ? 'wallpaper_path' AND jsonb_typeof(v_rb->'wallpaper_path') = 'string' THEN
      v_rb := jsonb_set(v_rb, '{wallpaper_path}', to_jsonb(coalesce(substring(lower(v_rb->>'wallpaper_path') FROM '([0-9a-f]{64}\.(png|jpg|bmp))$'), 'other')));
    END IF;
    v_reason := nullif(left(regexp_replace(coalesce(s->>'reason', ''), '[[:cntrl:]]', ' ', 'g'), 500), '');
    -- Only the in-session read-back matching the version's values is "verified"; a write or an exit code alone never is.
    IF v_state = 'configuration_verified' THEN
      v_reason := public.branding_readback_problem(v_ver, v_rb);
      IF v_reason IS NOT NULL THEN v_state := 'applied_awaiting_verification'; END IF;
    END IF;
    v_sobs := v_obs;
    IF coalesce(s->>'observed_at', '') ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$' THEN v_sobs := least((s->>'observed_at')::timestamptz, v_now); END IF;
    INSERT INTO public.branding_session_state AS t (org_id, endpoint_id, version_id, user_sid, session_id, session_kind, state, reason, drift, attempts,
                                                    readback, observed_at, state_at, verified_at, updated_at)
    VALUES (a.org_id, p_endpoint, v_ver, v_sid,
            CASE WHEN coalesce(s->>'session_id', '') ~ '^\d{1,5}$' AND (s->>'session_id')::integer <= 65535 THEN (s->>'session_id')::integer END,
            CASE WHEN s->>'session_kind' IN ('console', 'rdp') THEN s->>'session_kind' ELSE 'unknown' END,
            v_state, v_reason, coalesce(s->>'drift', '') = 'true',
            CASE WHEN coalesce(s->>'attempts', '') ~ '^\d{1,3}$' THEN (s->>'attempts')::integer ELSE 0 END,
            v_rb, v_sobs, v_now, CASE WHEN v_state = 'configuration_verified' THEN v_now END, v_now)
    ON CONFLICT (endpoint_id, user_sid) DO UPDATE SET
      version_id = excluded.version_id, session_id = excluded.session_id, session_kind = excluded.session_kind, state = excluded.state,
      reason = excluded.reason, drift = excluded.drift, attempts = excluded.attempts, readback = excluded.readback, observed_at = excluded.observed_at,
      state_at = CASE WHEN t.state = excluded.state AND t.version_id = excluded.version_id THEN t.state_at ELSE v_now END,
      verified_at = CASE WHEN excluded.state <> 'configuration_verified' THEN CASE WHEN t.version_id = excluded.version_id THEN t.verified_at END
                         WHEN t.version_id = excluded.version_id AND t.verified_at IS NOT NULL THEN t.verified_at ELSE v_now END,
      updated_at = v_now
    WHERE t.version_id <> excluded.version_id OR excluded.observed_at >= t.observed_at;
  END LOOP;
  -- Bounded: the 200 most recently seen accounts per endpoint.
  DELETE FROM public.branding_session_state x WHERE x.endpoint_id = p_endpoint AND x.id NOT IN (
    SELECT k.id FROM public.branding_session_state k WHERE k.endpoint_id = p_endpoint ORDER BY k.observed_at DESC LIMIT 200);

  SELECT count(*) FILTER (WHERE x.state = 'policy_conflict') AS conflict, count(*) FILTER (WHERE x.state = 'failed') AS failed,
         count(*) FILTER (WHERE x.state = 'applied_awaiting_verification') AS pending, count(*) FILTER (WHERE x.state = 'staged') AS staged,
         count(*) FILTER (WHERE x.state = 'configuration_verified') AS verified
  INTO c FROM public.branding_session_state x WHERE x.endpoint_id = p_endpoint AND x.version_id = v_ver;
  IF v_agent = 'failed' THEN v_agg := 'failed'; v_agg_reason := coalesce(nullif(v_agent_reason, ''), 'The computer could not stage the content.');
  ELSIF v_agent = 'downloading' THEN v_agg := 'downloading'; v_agg_reason := nullif(v_agent_reason, '');
  ELSIF c.conflict > 0 THEN v_agg := 'policy_conflict'; v_agg_reason := c.conflict || ' account(s): a Group Policy or MDM setting owns this; Drishti reports it and does not fight it.';
  ELSIF c.failed > 0 THEN v_agg := 'failed'; v_agg_reason := c.failed || ' account(s) could not apply it (see the accounts).';
  ELSIF c.pending > 0 THEN v_agg := 'applied_awaiting_verification'; v_agg_reason := c.pending || ' account(s) applied it; the read-back has not confirmed it yet.';
  ELSIF c.staged > 0 THEN v_agg := 'staged'; v_agg_reason := NULL;
  ELSIF c.verified > 0 THEN v_agg := 'configuration_verified'; v_agg_reason := NULL;
  ELSE v_agg := 'waiting_for_login'; v_agg_reason := 'Staged on the computer; nobody is signed in (or every session is locked or disconnected).';
  END IF;
  UPDATE public.branding_endpoint_state x SET
    state = v_agg, reason = v_agg_reason, state_at = CASE WHEN x.state = v_agg THEN x.state_at ELSE v_now END,
    staged_at = coalesce(x.staged_at, CASE WHEN v_agent = 'staged' THEN v_now END),
    verified_at = coalesce(x.verified_at, CASE WHEN c.verified > 0 THEN v_now END),
    observed_at = v_obs, updated_at = v_now
  WHERE x.endpoint_id = p_endpoint;
  UPDATE public.branding_deliveries x SET
    staged_at = coalesce(x.staged_at, CASE WHEN v_agent = 'staged' THEN v_now END),
    verified_at = coalesce(x.verified_at, CASE WHEN c.verified > 0 THEN v_now END)
  WHERE x.endpoint_id = p_endpoint AND x.version_id = v_ver;
  RETURN jsonb_build_object('ok', true, 'accepted', true, 'state', v_agg);
END
$$;

CREATE OR REPLACE FUNCTION public.branding_policy_withdraw(p_org uuid, p_actor uuid, p_policy uuid, p_reason text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  p public.branding_policies;
  v public.branding_policy_versions;
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
BEGIN
  SELECT * INTO p FROM public.branding_policies x WHERE x.id = p_policy AND x.org_id = p_org FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'policy not found' USING ERRCODE = 'P0002'; END IF;
  PERFORM public.branding_check_admin(p_org, p_actor, p.scope_kind, p.scope_id);
  IF v_reason IS NULL OR length(v_reason) NOT BETWEEN 3 AND 500 THEN RAISE EXCEPTION 'a reason of 3 to 500 characters' USING ERRCODE = '22023'; END IF;
  IF p.status <> 'active' THEN RETURN false; END IF;
  SELECT * INTO v FROM public.branding_policy_versions x WHERE x.id = p.current_version_id;
  UPDATE public.branding_policies x SET status = 'withdrawn', withdrawn_at = now(), withdrawn_by = p_actor, withdraw_reason = v_reason WHERE x.id = p.id;
  INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
  VALUES (p_org, p_actor, 'branding_policy_withdrawn', 'branding_policy', p.id,
          jsonb_build_object('name', p.name, 'scope_kind', p.scope_kind, 'scope_id', p.scope_id, 'version', v.version, 'version_id', v.id,
                             'wallpaper_sha256', v.wallpaper_sha256, 'reason', v_reason,
                             'slideshow_sha256', (SELECT jsonb_agg(x->>'sha256') FROM jsonb_array_elements(coalesce(v.slideshow, '[]'::jsonb)) x)));
  RETURN true;
END
$$;

CREATE OR REPLACE FUNCTION public.branding_asset_create(p_org uuid, p_actor uuid, p_name text, p_family uuid, p_format text, p_width integer,
                                             p_height integer, p_data_b64 text, p_sha256 text, p_removed text[] DEFAULT '{}')
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_bytes bytea;
  v_id uuid := gen_random_uuid();
  v_family uuid;
  v_version integer := 1;
  v_name text := btrim(coalesce(p_name, ''));
  v_dup public.branding_assets;
BEGIN
  PERFORM public.branding_check_admin(p_org, p_actor, 'organization', p_org);
  IF length(v_name) NOT BETWEEN 1 AND 120 THEN RAISE EXCEPTION 'a name of 1 to 120 characters' USING ERRCODE = '22023'; END IF;
  IF p_format NOT IN ('png', 'jpg', 'bmp') THEN RAISE EXCEPTION 'png, jpg or bmp only' USING ERRCODE = '22023'; END IF;
  IF p_sha256 IS NULL OR p_sha256 !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'sha256' USING ERRCODE = '22023'; END IF;
  IF p_data_b64 IS NULL OR length(p_data_b64) > 14000000 THEN RAISE EXCEPTION 'the image is too large' USING ERRCODE = '22023'; END IF;
  v_bytes := decode(p_data_b64, 'base64');
  IF octet_length(v_bytes) NOT BETWEEN 1 AND 10485760 THEN RAISE EXCEPTION 'the image is too large' USING ERRCODE = '22023'; END IF;
  IF encode(sha256(v_bytes), 'hex') <> p_sha256 THEN RAISE EXCEPTION 'the SHA-256 does not match the bytes' USING ERRCODE = '22023'; END IF;
  SELECT * INTO v_dup FROM public.branding_assets a WHERE a.org_id = p_org AND a.sha256 = p_sha256;
  IF FOUND THEN
    RETURN jsonb_build_object('id', v_dup.id, 'version', v_dup.version, 'family_id', v_dup.family_id, 'duplicate', true, 'name', v_dup.name,
                              'archived', v_dup.archived_at IS NOT NULL);
  END IF;
  IF p_family IS NOT NULL THEN
    PERFORM 1 FROM public.branding_assets a WHERE a.family_id = p_family AND a.org_id = p_org FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'image not found' USING ERRCODE = 'P0002'; END IF;
    v_family := p_family;
    v_version := (SELECT max(a.version) FROM public.branding_assets a WHERE a.family_id = p_family) + 1;
  ELSE
    v_family := v_id;
  END IF;
  INSERT INTO public.branding_assets (id, org_id, family_id, version, name, format, width, height, size_bytes, sha256, metadata_removed, created_by)
  VALUES (v_id, p_org, v_family, v_version, v_name, p_format, p_width, p_height, octet_length(v_bytes), p_sha256, coalesce(p_removed, '{}'), p_actor);
  INSERT INTO public.branding_asset_blobs (asset_id, org_id, bytes) VALUES (v_id, p_org, v_bytes);
  INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
  VALUES (p_org, p_actor, 'branding_asset_uploaded', 'branding_asset', v_id,
          jsonb_build_object('name', v_name, 'family_id', v_family, 'version', v_version, 'format', p_format, 'width', p_width, 'height', p_height,
                             'size_bytes', octet_length(v_bytes), 'sha256', p_sha256, 'metadata_removed', coalesce(p_removed, '{}')));
  RETURN jsonb_build_object('id', v_id, 'version', v_version, 'family_id', v_family, 'duplicate', false, 'name', v_name);
END
$$;

REVOKE ALL ON FUNCTION
  public.agent_branding_desired(uuid, text),
  public.agent_branding_report(uuid, text, jsonb),
  public.branding_policy_withdraw(uuid, uuid, uuid, text),
  public.branding_asset_create(uuid, uuid, text, uuid, text, integer, integer, text, text, text[])
FROM PUBLIC, anon, authenticated, service_role, app_web, media_service, monitor_worker, video_gateway, agent_service;
GRANT EXECUTE ON FUNCTION public.agent_branding_desired(uuid, text), public.agent_branding_report(uuid, text, jsonb) TO agent_service;
GRANT EXECUTE ON FUNCTION public.branding_policy_withdraw(uuid, uuid, uuid, text),
  public.branding_asset_create(uuid, uuid, text, uuid, text, integer, integer, text, text, text[]) TO app_web, service_role;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.privilege_violations()) THEN
    RAISE EXCEPTION 'privilege_violations() is not empty after 0056: %', (SELECT string_agg(v, '; ') FROM public.privilege_violations() v);
  END IF;
END
$$;

NOTIFY pgrst, 'reload schema';
COMMIT;
