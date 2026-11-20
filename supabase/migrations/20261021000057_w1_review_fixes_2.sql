-- Package W-1, review fix round 2 (.superpowers/sdd/drishti2/w1-review.md "Re-review 1", M-R4): agent_branding_desired keeps the
-- check-in hint for a PC that is still downloading or staging, or that has an account whose apply is still being verified; an account
-- that only drifted (default mode) no longer keeps the rollout open for a day.
-- Rollback: supabase/rollback/20261021000057_w1_review_fixes_2_rollback.sql (puts back the 0056 definition verbatim).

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
  -- W-1 fix round 2 (re-review M-R4): an account that only drifted (default mode: changed by the user, never re-applied) does not keep
  -- the rollout open; the hint is for a PC still downloading, staging, or with an account whose apply is still being verified.
  v_hint := CASE WHEN (es.state IN ('downloading', 'staged')
                       OR (es.state = 'applied_awaiting_verification' AND EXISTS (
                             SELECT 1 FROM public.branding_session_state ss WHERE ss.endpoint_id = p_endpoint AND ss.version_id = v.id
                               AND ss.state = 'applied_awaiting_verification' AND NOT ss.drift)))
                      AND v_now - d.effective_at < interval '24 hours' THEN v_target END;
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

REVOKE ALL ON FUNCTION public.agent_branding_desired(uuid, text)
FROM PUBLIC, anon, authenticated, service_role, app_web, media_service, monitor_worker, video_gateway, agent_service;
GRANT EXECUTE ON FUNCTION public.agent_branding_desired(uuid, text) TO agent_service;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.privilege_violations()) THEN
    RAISE EXCEPTION 'privilege_violations() is not empty after 0057: %', (SELECT string_agg(v, '; ') FROM public.privilege_violations() v);
  END IF;
END
$$;

NOTIFY pgrst, 'reload schema';

COMMIT;