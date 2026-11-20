-- Package M-1, review fix round 1 (.superpowers/sdd/drishti2/m1-review.md; docs/drishti/central-monitoring.md). 0061 is applied and its
-- rollback proven, so it is not edited: the replaced functions here are patched copies of 0061's (built by a generator) and the rollback
-- puts 0061's texts back verbatim.
--
--  1. Finding 1 (correlation from a jittered view): mon_device_state.root_since (since when a device is a root candidate: the engine
--     opens its incident only after a settle time) and mon_worker_apply's "recheck" list (checks made due at once: dependants of a parent
--     that recovered, held roots at the end of a window).
--  2. Finding 2: freshness_sec >= 2 x interval_sec (CHECK and mon_check_save; existing rows raised), so a backed-off run always lands
--     before the evidence turns stale (the engine caps the back-off by the freshness window).
--  3. Finding 3: mon_incidents.window_ended_at (when the holding window was first seen over); released only on a failure taken after it.
--  4. Finding 4: the self-check now crosses real daylight-saving changes (Europe/London, March and October 2027).
--  5. Finding 6: a window with dependants is refused when a dependant is outside the caller's admin.inventory scope.
--  6. Finding 7: mon_device_state.period_state and mon_periods.state 'suppressed' (unknown because of a parent), reported on its own.
--  7. Finding 10: the per-check results cap is pruned through each check's own index.
--  8. Finding 12: mon_require_manage(kind, id, noun): "not found" for a scope the caller may not change, as for one that does not exist.
--
-- Rollback: supabase/rollback/20261021000062_m1_review_fixes_rollback.sql (dry run: -v drishti_dry_run=1).

BEGIN;

-- ── 1. Columns and constraints ──────────────────────────────────────────────────────────────────────────────────────────────────────
ALTER TABLE public.mon_device_state ADD COLUMN root_since timestamptz;
ALTER TABLE public.mon_device_state ADD COLUMN period_state text;
UPDATE public.mon_device_state SET period_state = CASE WHEN cause = 'parent' AND display = 'unknown' THEN 'suppressed' ELSE display END;
ALTER TABLE public.mon_device_state ALTER COLUMN period_state SET NOT NULL;
ALTER TABLE public.mon_device_state ADD CONSTRAINT mon_device_state_period_state CHECK (period_state IN ('ok', 'not_ok', 'unknown', 'stale', 'maintenance', 'suppressed'));
COMMENT ON COLUMN public.mon_device_state.root_since IS 'M-1 review finding 1: since when the device is a root candidate; its incident opens after the settle time.';

ALTER TABLE public.mon_periods DROP CONSTRAINT mon_periods_state_check;
ALTER TABLE public.mon_periods ADD CONSTRAINT mon_periods_state_check CHECK (state IN ('ok', 'not_ok', 'unknown', 'stale', 'maintenance', 'suppressed'));

ALTER TABLE public.mon_incidents ADD COLUMN window_ended_at timestamptz;
COMMENT ON COLUMN public.mon_incidents.window_ended_at IS 'M-1 review finding 3: when the window that held this incident was first seen over (fresh checks forced then).';

ALTER TABLE public.mon_checks DROP CONSTRAINT mon_checks_freshness;
UPDATE public.mon_checks SET freshness_sec = least(604800, 2 * interval_sec), updated_at = now() WHERE freshness_sec < 2 * interval_sec;
ALTER TABLE public.mon_checks ADD CONSTRAINT mon_checks_freshness CHECK (freshness_sec >= 2 * interval_sec);

-- ── 2. Functions (patched copies of 0061's) ─────────────────────────────────────────────────────────────────────────────────────────
/**
 * admin.inventory at the scope (as the person, MFA as the session has it) and a sign-in within the hour. Review finding 12: a scope the
 * caller may not change is refused exactly like one that does not exist ("<noun> not found"), so the answer reveals nothing.
 */
CREATE FUNCTION public.mon_require_manage(p_kind text, p_id uuid, p_noun text) RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_at timestamptz := public.fleet_caller_signed_in_at();
BEGIN
  IF p_id IS NULL OR NOT public.has_capability_for_user((SELECT auth.uid()), 'admin.inventory', p_kind, p_id, public.access_caller_aal2()) THEN
    RAISE EXCEPTION '% not found', p_noun USING ERRCODE = 'P0002';
  END IF;
  IF v_at IS NULL OR v_at < now() - interval '60 minutes' THEN
    RAISE EXCEPTION 'confirm your sign-in again before changing monitoring' USING ERRCODE = '42501';
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION public.mon_check_save(p_asset uuid, p_kind text, p_enabled boolean, p_interval_sec integer, p_timeout_ms integer,
                                      p_freshness_sec integer, p_open_after integer, p_close_after integer, p_params jsonb)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_org uuid := public.mon_caller_admin();
  v_user uuid := (SELECT auth.uid());
  v_allowed jsonb;
  v_key text;
  v_val jsonb;
  v_num numeric;
  v_id uuid;
  v_params jsonb := coalesce(p_params, '{}'::jsonb);
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.assets a WHERE a.id = p_asset AND a.org_id = v_org AND a.archived_at IS NULL) THEN
    RAISE EXCEPTION 'device not found' USING ERRCODE = 'P0002';
  END IF;
  PERFORM public.mon_require_manage('asset', p_asset, 'device');
  v_allowed := CASE p_kind
    WHEN 'reachability' THEN '{"port": [1, 65535]}'
    WHEN 'agent_heartbeat' THEN '{"max_silence_sec": [120, 86400]}'
    WHEN 'disk_free' THEN '{"min_free_pct": [1, 90]}'
    WHEN 'pending_reboot' THEN '{}'
    WHEN 'patch_age' THEN '{"max_days": [1, 365]}'
    WHEN 'cert_expiry' THEN '{"port": [1, 65535], "warn_days": [1, 365]}'
    WHEN 'recording_health' THEN '{}'
  END::jsonb;
  IF v_allowed IS NULL THEN RAISE EXCEPTION 'unknown check' USING ERRCODE = '22023'; END IF;
  IF p_kind = 'recording_health' AND NOT EXISTS (SELECT 1 FROM public.assets a WHERE a.id = p_asset AND a.type = 'nvr') THEN
    RAISE EXCEPTION 'recording health applies to NVRs only' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(v_params) <> 'object' THEN RAISE EXCEPTION 'settings' USING ERRCODE = '22023'; END IF;
  FOR v_key, v_val IN SELECT * FROM jsonb_each(v_params) LOOP
    IF NOT v_allowed ? v_key THEN RAISE EXCEPTION '"%" is not a setting of this check', v_key USING ERRCODE = '22023'; END IF;
    IF jsonb_typeof(v_val) <> 'number' THEN RAISE EXCEPTION '"%" must be a number', v_key USING ERRCODE = '22023'; END IF;
    v_num := (v_val #>> '{}')::numeric;
    IF v_num <> trunc(v_num) OR v_num < (v_allowed->v_key->>0)::numeric OR v_num > (v_allowed->v_key->>1)::numeric THEN
      RAISE EXCEPTION '"%" must be % to %', v_key, v_allowed->v_key->>0, v_allowed->v_key->>1 USING ERRCODE = '22023';
    END IF;
  END LOOP;
  IF p_interval_sec IS NULL OR p_interval_sec NOT BETWEEN 30 AND 86400 OR p_timeout_ms IS NULL OR p_timeout_ms NOT BETWEEN 500 AND 30000
     OR p_timeout_ms >= p_interval_sec * 1000 OR p_freshness_sec IS NULL OR p_freshness_sec NOT BETWEEN 60 AND 604800 OR p_freshness_sec < 2 * p_interval_sec
     OR p_open_after IS NULL OR p_open_after NOT BETWEEN 1 AND 10 OR p_close_after IS NULL OR p_close_after NOT BETWEEN 1 AND 10 THEN
    RAISE EXCEPTION 'a setting is outside its bounds' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.mon_checks AS c (org_id, asset_id, kind, enabled, interval_sec, timeout_ms, freshness_sec, open_after, close_after, params, created_by, updated_by)
  VALUES (v_org, p_asset, p_kind, coalesce(p_enabled, false), p_interval_sec, p_timeout_ms, p_freshness_sec, p_open_after, p_close_after, v_params, v_user, v_user)
  ON CONFLICT (asset_id, kind) DO UPDATE SET enabled = EXCLUDED.enabled, interval_sec = EXCLUDED.interval_sec, timeout_ms = EXCLUDED.timeout_ms,
    freshness_sec = EXCLUDED.freshness_sec, open_after = EXCLUDED.open_after, close_after = EXCLUDED.close_after, params = EXCLUDED.params,
    updated_by = v_user, updated_at = now()
  RETURNING c.id INTO v_id;
  -- A changed check runs at the next tick.
  UPDATE public.mon_check_state s SET next_due_at = now() WHERE s.check_id = v_id;
  INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
  VALUES (v_org, v_user, 'mon_check_saved', 'asset', p_asset,
          jsonb_build_object('check_id', v_id, 'kind', p_kind, 'enabled', coalesce(p_enabled, false), 'interval_sec', p_interval_sec, 'timeout_ms', p_timeout_ms,
                             'freshness_sec', p_freshness_sec, 'open_after', p_open_after, 'close_after', p_close_after, 'params', v_params));
  RETURN v_id;
END
$$;

CREATE OR REPLACE FUNCTION public.mon_dependency_set(p_child uuid, p_parent uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_org uuid := public.mon_caller_admin();
  v_user uuid := (SELECT auth.uid());
  v_old uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.assets a WHERE a.id = p_child AND a.org_id = v_org AND a.archived_at IS NULL) THEN
    RAISE EXCEPTION 'device not found' USING ERRCODE = 'P0002';
  END IF;
  PERFORM public.mon_require_manage('asset', p_child, 'device');
  IF p_parent IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM public.assets a WHERE a.id = p_parent AND a.org_id = v_org AND a.archived_at IS NULL) THEN
      RAISE EXCEPTION 'parent device not found' USING ERRCODE = 'P0002';
    END IF;
    PERFORM public.mon_require_manage('asset', p_parent, 'parent device');
    IF p_parent = p_child THEN RAISE EXCEPTION 'a device cannot depend on itself' USING ERRCODE = 'DR005'; END IF;
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('asset_dependencies:' || v_org::text));
  SELECT d.parent_asset_id INTO v_old FROM public.asset_dependencies d WHERE d.child_asset_id = p_child AND d.kind = 'network' ORDER BY d.created_at LIMIT 1;
  IF p_parent IS NOT NULL AND EXISTS (
    WITH RECURSIVE up (id, depth) AS (
      SELECT p_parent, 0
      UNION
      SELECT e.parent, up.depth + 1 FROM up CROSS JOIN LATERAL (
        SELECT d.parent_asset_id AS parent FROM public.asset_dependencies d WHERE d.child_asset_id = up.id AND d.kind = 'network'
        UNION ALL
        SELECT l.uplink_asset_id FROM public.assets a JOIN public.locations l ON l.id = a.location_id
        WHERE a.id = up.id AND l.uplink_asset_id IS NOT NULL AND l.uplink_asset_id <> a.id
          AND NOT EXISTS (SELECT 1 FROM public.asset_dependencies d2 WHERE d2.child_asset_id = up.id AND d2.kind = 'network')
      ) e WHERE up.depth < 10000
    )
    SELECT 1 FROM up WHERE up.id = p_child
  ) THEN
    RAISE EXCEPTION 'this dependency would make a cycle' USING ERRCODE = 'DR005';
  END IF;
  DELETE FROM public.asset_dependencies d WHERE d.child_asset_id = p_child AND d.kind = 'network' AND d.org_id = v_org;
  IF p_parent IS NOT NULL THEN
    INSERT INTO public.asset_dependencies (org_id, child_asset_id, parent_asset_id, kind) VALUES (v_org, p_child, p_parent, 'network');
  END IF;
  INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
  VALUES (v_org, v_user, CASE WHEN p_parent IS NULL THEN 'mon_dependency_cleared' ELSE 'mon_dependency_set' END, 'asset', p_child,
          jsonb_build_object('parent', p_parent, 'previous_parent', v_old, 'kind', 'network'));
  RETURN true;
END
$$;

CREATE OR REPLACE FUNCTION public.mon_window_create(p_scope_kind text, p_scope_id uuid, p_include_dependants boolean, p_timezone text, p_kind text,
                                         p_starts_at timestamptz, p_ends_at timestamptz, p_weekdays smallint[], p_start_time time,
                                         p_duration_minutes integer, p_valid_from date, p_valid_until date, p_reason text)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_org uuid := public.mon_caller_admin();
  v_user uuid := (SELECT auth.uid());
  v_expires timestamptz;
  v_id uuid;
  v_outside integer;
BEGIN
  IF p_scope_kind NOT IN ('asset', 'location', 'cluster', 'region') THEN RAISE EXCEPTION 'scope' USING ERRCODE = '22023'; END IF;
  IF NOT (CASE p_scope_kind
       WHEN 'asset' THEN EXISTS (SELECT 1 FROM public.assets a WHERE a.id = p_scope_id AND a.org_id = v_org AND a.archived_at IS NULL)
       WHEN 'location' THEN EXISTS (SELECT 1 FROM public.locations l WHERE l.id = p_scope_id AND l.org_id = v_org AND l.archived_at IS NULL)
       WHEN 'cluster' THEN EXISTS (SELECT 1 FROM public.clusters c WHERE c.id = p_scope_id AND c.org_id = v_org AND c.archived_at IS NULL)
       ELSE EXISTS (SELECT 1 FROM public.regions r WHERE r.id = p_scope_id AND r.org_id = v_org) END) THEN
    RAISE EXCEPTION 'scope not found' USING ERRCODE = 'P0002';
  END IF;
  PERFORM public.mon_require_manage(p_scope_kind, p_scope_id, 'scope');
  IF coalesce(p_include_dependants, false) AND p_scope_kind <> 'asset' THEN
    RAISE EXCEPTION 'dependants can be included for a device only' USING ERRCODE = '22023';
  END IF;
  -- Review finding 6: the devices that depend on it (explicit network parents, and location uplinks for devices without one) must all
  -- be within the caller's own admin.inventory scope; a window never holds alerts the caller could not hold device by device.
  IF coalesce(p_include_dependants, false) THEN
    WITH RECURSIVE down (id, depth) AS (
      SELECT p_scope_id, 0
      UNION
      SELECT e.child, down.depth + 1 FROM down CROSS JOIN LATERAL (
        SELECT d.child_asset_id AS child FROM public.asset_dependencies d WHERE d.parent_asset_id = down.id AND d.kind = 'network'
        UNION ALL
        SELECT a.id FROM public.locations l JOIN public.assets a ON a.location_id = l.id
        WHERE l.uplink_asset_id = down.id AND a.id <> down.id AND a.archived_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM public.asset_dependencies d2 WHERE d2.child_asset_id = a.id AND d2.kind = 'network')
      ) e WHERE down.depth < 50
    )
    SELECT count(*) INTO v_outside FROM (SELECT DISTINCT id FROM down WHERE id <> p_scope_id LIMIT 5000) x
    WHERE NOT public.has_capability_for_user(v_user, 'admin.inventory', 'asset', x.id, public.access_caller_aal2());
    IF v_outside > 0 THEN
      RAISE EXCEPTION '% device(s) depending on it are outside what you may change: leave out the dependants', v_outside USING ERRCODE = '42501';
    END IF;
  END IF;
  IF p_timezone IS NULL OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names z WHERE z.name = p_timezone) THEN
    RAISE EXCEPTION 'choose a time zone by its name (for example Asia/Kolkata)' USING ERRCODE = '22023';
  END IF;
  IF p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 3 AND 300 THEN RAISE EXCEPTION 'a reason of 3 to 300 characters' USING ERRCODE = '22023'; END IF;
  IF p_kind = 'once' THEN
    IF p_starts_at IS NULL OR p_ends_at IS NULL OR p_ends_at <= p_starts_at OR p_ends_at - p_starts_at > interval '7 days' THEN
      RAISE EXCEPTION 'a one-off window ends after it starts, at most 7 days later' USING ERRCODE = '22023';
    END IF;
    IF p_ends_at <= now() THEN RAISE EXCEPTION 'this window is already over' USING ERRCODE = '22023'; END IF;
    v_expires := p_ends_at;
  ELSIF p_kind = 'weekly' THEN
    IF p_weekdays IS NULL OR cardinality(p_weekdays) NOT BETWEEN 1 AND 7 OR NOT p_weekdays <@ ARRAY[1,2,3,4,5,6,7]::smallint[]
       OR p_start_time IS NULL OR p_duration_minutes IS NULL OR p_duration_minutes NOT BETWEEN 1 AND 1440
       OR p_valid_from IS NULL OR p_valid_until IS NULL OR p_valid_until < p_valid_from OR p_valid_until - p_valid_from > 366 THEN
      RAISE EXCEPTION 'a weekly window needs weekdays, a start time, 1 to 1440 minutes and dates at most 366 days apart' USING ERRCODE = '22023';
    END IF;
    v_expires := ((p_valid_until + p_start_time) AT TIME ZONE p_timezone) + make_interval(mins => p_duration_minutes);
    IF v_expires <= now() THEN RAISE EXCEPTION 'this window is already over' USING ERRCODE = '22023'; END IF;
  ELSE
    RAISE EXCEPTION 'kind' USING ERRCODE = '22023';
  END IF;
  IF (SELECT count(*) FROM public.mon_windows w WHERE w.org_id = v_org AND w.cancelled_at IS NULL AND w.expires_at > now()) >= 500 THEN
    RAISE EXCEPTION 'too many open maintenance windows (500): cancel some first' USING ERRCODE = '54000';
  END IF;
  INSERT INTO public.mon_windows (org_id, scope_kind, scope_id, include_dependants, timezone, kind, starts_at, ends_at, weekdays, start_time,
                                  duration_minutes, valid_from, valid_until, expires_at, reason, created_by)
  VALUES (v_org, p_scope_kind, p_scope_id, coalesce(p_include_dependants, false), p_timezone, p_kind,
          CASE WHEN p_kind = 'once' THEN p_starts_at END, CASE WHEN p_kind = 'once' THEN p_ends_at END,
          CASE WHEN p_kind = 'weekly' THEN p_weekdays END, CASE WHEN p_kind = 'weekly' THEN p_start_time END,
          CASE WHEN p_kind = 'weekly' THEN p_duration_minutes END, CASE WHEN p_kind = 'weekly' THEN p_valid_from END,
          CASE WHEN p_kind = 'weekly' THEN p_valid_until END, v_expires, btrim(p_reason), v_user)
  RETURNING id INTO v_id;
  INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
  VALUES (v_org, v_user, 'mon_window_created', 'mon_window', v_id,
          jsonb_build_object('scope_kind', p_scope_kind, 'scope_id', p_scope_id, 'include_dependants', coalesce(p_include_dependants, false),
                             'timezone', p_timezone, 'kind', p_kind, 'starts_at', p_starts_at, 'ends_at', p_ends_at, 'weekdays', p_weekdays,
                             'start_time', p_start_time, 'duration_minutes', p_duration_minutes, 'valid_from', p_valid_from, 'valid_until', p_valid_until,
                             'expires_at', v_expires, 'reason', btrim(p_reason)));
  RETURN v_id;
END
$$;

CREATE OR REPLACE FUNCTION public.mon_window_cancel(p_id uuid, p_note text DEFAULT NULL) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_org uuid := public.mon_caller_admin();
  v_user uuid := (SELECT auth.uid());
  w public.mon_windows;
BEGIN
  SELECT * INTO w FROM public.mon_windows x WHERE x.id = p_id AND x.org_id = v_org FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'window not found' USING ERRCODE = 'P0002'; END IF;
  PERFORM public.mon_require_manage(w.scope_kind, w.scope_id, 'window');
  IF w.cancelled_at IS NOT NULL OR w.expires_at <= now() THEN RAISE EXCEPTION 'this window is already over' USING ERRCODE = 'P0001'; END IF;
  IF p_note IS NOT NULL AND length(p_note) > 300 THEN RAISE EXCEPTION 'the note is too long' USING ERRCODE = '22023'; END IF;
  UPDATE public.mon_windows x SET cancelled_at = now(), cancelled_by = v_user, expires_at = least(x.expires_at, now()) WHERE x.id = p_id;
  INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
  VALUES (v_org, v_user, 'mon_window_cancelled', 'mon_window', p_id,
          jsonb_build_object('scope_kind', w.scope_kind, 'scope_id', w.scope_id, 'reason', w.reason, 'note', p_note));
  RETURN true;
END
$$;

CREATE OR REPLACE FUNCTION public.mon_worker_snapshot(p_lease_name text, p_fencing_token bigint, p_org uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_now timestamptz := now();
BEGIN
  PERFORM public.worker_fence(p_lease_name, p_fencing_token);
  RETURN jsonb_build_object(
    'now', v_now,
    'assets', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', a.id, 'loc', a.location_id, 'lc', l.code, 'name', a.name, 'type', a.type::text, 'ip', a.ip, 'port', a.tcp_port,
        'parents', (SELECT jsonb_agg(d.parent_asset_id ORDER BY d.parent_asset_id) FROM public.asset_dependencies d WHERE d.child_asset_id = a.id AND d.kind = 'network'),
        'uplink', l.uplink_asset_id,
        'cams', CASE WHEN a.is_recorder THEN (SELECT count(*) FROM public.camera_channel_mappings m JOIN public.cameras c ON c.id = m.camera_id
                                               WHERE m.recorder_id = a.id AND m.valid_to IS NULL AND c.is_active) ELSE 0 END))
      FROM public.assets a LEFT JOIN public.locations l ON l.id = a.location_id
      WHERE a.org_id = p_org AND a.enabled AND a.archived_at IS NULL AND (l.id IS NULL OR (l.is_active AND l.archived_at IS NULL))), '[]'::jsonb),
    'checks', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', c.id, 'asset', c.asset_id, 'kind', c.kind, 'interval', c.interval_sec, 'timeout', c.timeout_ms, 'fresh', c.freshness_sec,
        'open', c.open_after, 'close', c.close_after, 'params', c.params,
        'st', CASE WHEN s.check_id IS NULL THEN NULL ELSE jsonb_build_object(
          'state', s.state, 'reason', s.reason, 'ev', s.evidence_at, 'since', s.state_since, 'cf', s.consecutive_fail, 'co', s.consecutive_ok,
          'lo', s.last_outcome, 'ld', s.last_detail, 'run', s.last_run_at, 'due', s.next_due_at, 'bo', s.backoff) END))
      FROM public.mon_checks c LEFT JOIN public.mon_check_state s ON s.check_id = c.id
      WHERE c.org_id = p_org AND c.enabled), '[]'::jsonb),
    'agents', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'asset', e.asset_id, 'checkin', e.last_checkin_at, 'next_sec', e.next_checkin_sec,
        'metrics_at', e.latest->'metrics'->>'collected_at',
        'disks', CASE WHEN jsonb_typeof(e.latest->'metrics'->'value'->'disks') = 'array' THEN e.latest->'metrics'->'value'->'disks' END,
        'updates_at', e.latest->'updates'->>'collected_at',
        'pending', CASE WHEN jsonb_typeof(e.latest->'updates'->'value'->'pending_reboot') = 'boolean' THEN (e.latest->'updates'->'value'->>'pending_reboot')::boolean END,
        'last_install', CASE WHEN (e.latest->'updates'->'value'->>'last_install_utc') ~ '^\d{4}-\d{2}-\d{2}T' THEN e.latest->'updates'->'value'->>'last_install_utc' END,
        'hotfix', (SELECT max(h->>'installed_on') FROM jsonb_array_elements(CASE WHEN jsonb_typeof(e.latest->'updates'->'value'->'hotfixes') = 'array'
                                                                                 THEN e.latest->'updates'->'value'->'hotfixes' ELSE '[]'::jsonb END) h
                   WHERE (h->>'installed_on') ~ '^\d{4}-\d{2}-\d{2}$')))
      FROM public.endpoints e
      WHERE e.org_id = p_org AND e.state = 'active'
        AND EXISTS (SELECT 1 FROM public.mon_checks c WHERE c.asset_id = e.asset_id AND c.enabled
                    AND c.kind IN ('agent_heartbeat', 'disk_free', 'pending_reboot', 'patch_age'))), '[]'::jsonb),
    'devices', coalesce((
      SELECT jsonb_agg(jsonb_build_object('a', d.asset_id, 'loc', d.location_id, 'state', d.state, 'display', d.display, 'cause', d.cause, 'reason', d.reason,
                                          'ev', d.evidence_at, 'fu', d.fresh_until, 'sb', d.suppressed_by, 'via', d.suppressed_via, 'mw', d.maintenance_window_id,
                                          'checks', d.checks, 'rs', d.root_since, 'ps', d.period_state))
      FROM public.mon_device_state d WHERE d.org_id = p_org), '[]'::jsonb),
    'maintenance', coalesce((
      SELECT jsonb_agg(jsonb_build_object('asset', s.x, 'window', w.id, 'dep', w.include_dependants))
      FROM public.mon_windows w CROSS JOIN LATERAL public.mon_scope_assets(p_org, w.scope_kind, w.scope_id) s(x)
      WHERE w.org_id = p_org AND w.cancelled_at IS NULL AND w.expires_at > v_now
        AND public.mon_window_active(w.kind, w.timezone, w.starts_at, w.ends_at, w.weekdays, w.start_time, w.duration_minutes, w.valid_from, w.valid_until, v_now)), '[]'::jsonb),
    'incidents', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', i.id, 'root', i.root_asset_id, 'alert', i.alert, 'affected', i.affected_count, 'cams', i.camera_count,
                                          'title', i.title, 'cause', i.cause, 'we', i.window_ended_at))
      FROM public.mon_incidents i WHERE i.org_id = p_org AND i.status = 'open'), '[]'::jsonb));
END
$$;

CREATE OR REPLACE FUNCTION public.mon_worker_apply(p_lease_name text, p_fencing_token bigint, p_org uuid, p_payload jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_now timestamptz := now();
  v_prev timestamptz;
  v_chg jsonb;
  v_results integer;
  v_checks integer;
  v_devices integer;
  v_removed uuid[];
  v_open integer := 0;
  v_closed integer := 0;
  v_released integer := 0;
  r jsonb;
  v_target uuid;
BEGIN
  PERFORM public.worker_fence(p_lease_name, p_fencing_token);
  IF jsonb_typeof(p_payload) IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'payload' USING ERRCODE = '22023'; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('mon_eval:' || p_org::text));

  SELECT e.last_evaluated_at INTO v_prev FROM public.mon_eval e WHERE e.org_id = p_org FOR UPDATE;
  IF v_prev IS NOT NULL AND v_now - v_prev > interval '3 minutes' THEN
    INSERT INTO public.mon_eval_gaps (org_id, gap_from, gap_to) VALUES (p_org, v_prev, v_now);
  END IF;

  INSERT INTO public.mon_results (org_id, check_id, asset_id, at, outcome, detail, duration_ms)
  SELECT p_org, c.id, c.asset_id, least(x.at, v_now), x.o, left(coalesce(x.d, ''), 300), greatest(0, least(coalesce(x.ms, 0), 600000))
  FROM jsonb_to_recordset(coalesce(p_payload->'results', '[]'::jsonb)) AS x(c uuid, at timestamptz, o text, d text, ms integer)
  JOIN public.mon_checks c ON c.id = x.c AND c.org_id = p_org
  WHERE x.o IN ('pass', 'fail', 'error') AND x.at IS NOT NULL;
  GET DIAGNOSTICS v_results = ROW_COUNT;

  INSERT INTO public.mon_check_state AS s (check_id, org_id, asset_id, state, reason, evidence_at, state_since, consecutive_fail, consecutive_ok,
                                          last_outcome, last_detail, last_run_at, next_due_at, backoff, updated_at)
  SELECT c.id, p_org, c.asset_id, x.state, left(coalesce(x.reason, ''), 500), x.ev, x.since, greatest(0, coalesce(x.cf, 0)), greatest(0, coalesce(x.co, 0)),
         x.lo, left(x.ld, 300), x.run, coalesce(x.due, v_now), least(10, greatest(0, coalesce(x.bo, 0))), v_now
  FROM jsonb_to_recordset(coalesce(p_payload->'checks', '[]'::jsonb))
       AS x(c uuid, state text, reason text, ev timestamptz, since timestamptz, cf integer, co integer, lo text, ld text, run timestamptz, due timestamptz, bo integer)
  JOIN public.mon_checks c ON c.id = x.c AND c.org_id = p_org
  ON CONFLICT (check_id) DO UPDATE SET state = EXCLUDED.state, reason = EXCLUDED.reason, evidence_at = EXCLUDED.evidence_at, state_since = EXCLUDED.state_since,
    consecutive_fail = EXCLUDED.consecutive_fail, consecutive_ok = EXCLUDED.consecutive_ok, last_outcome = EXCLUDED.last_outcome,
    last_detail = EXCLUDED.last_detail, last_run_at = EXCLUDED.last_run_at, next_due_at = EXCLUDED.next_due_at, backoff = EXCLUDED.backoff,
    updated_at = EXCLUDED.updated_at;
  GET DIAGNOSTICS v_checks = ROW_COUNT;

  -- Devices whose shown state changes get a new period (the open one ends now).
  SELECT coalesce(jsonb_agg(jsonb_build_object('a', x.a, 'loc', x.loc, 'display', coalesce(x.ps, x.display))), '[]'::jsonb) INTO v_chg
  FROM jsonb_to_recordset(coalesce(p_payload->'devices', '[]'::jsonb)) AS x(a uuid, loc uuid, display text, ps text)
  JOIN public.assets a ON a.id = x.a AND a.org_id = p_org
  LEFT JOIN public.mon_device_state d ON d.asset_id = x.a
  WHERE d.period_state IS DISTINCT FROM coalesce(x.ps, x.display);
  UPDATE public.mon_periods p SET ended_at = v_now FROM jsonb_to_recordset(v_chg) AS c(a uuid) WHERE p.asset_id = c.a AND p.ended_at IS NULL;
  INSERT INTO public.mon_periods (org_id, asset_id, location_id, state, started_at)
  SELECT p_org, c.a, c.loc, c.display, v_now FROM jsonb_to_recordset(v_chg) AS c(a uuid, loc uuid, display text);

  INSERT INTO public.mon_device_state AS d (asset_id, org_id, location_id, state, display, cause, reason, evidence_at, fresh_until, state_since,
                                           suppressed_by, suppressed_via, maintenance_window_id, checks, evaluated_at, root_since, period_state)
  SELECT x.a, p_org, x.loc, x.state, x.display, x.cause, left(coalesce(x.reason, ''), 1000), x.ev, x.fu, v_now, x.sb, x.via, x.mw,
         CASE WHEN jsonb_typeof(x.checks) = 'array' THEN x.checks ELSE '[]'::jsonb END, v_now, x.rs, coalesce(x.ps, x.display)
  FROM jsonb_to_recordset(coalesce(p_payload->'devices', '[]'::jsonb))
       AS x(a uuid, loc uuid, state text, display text, cause text, reason text, ev timestamptz, fu timestamptz, sb uuid, via uuid, mw uuid, checks jsonb, rs timestamptz, ps text)
  JOIN public.assets a ON a.id = x.a AND a.org_id = p_org
  ON CONFLICT (asset_id) DO UPDATE SET location_id = EXCLUDED.location_id, state = EXCLUDED.state, display = EXCLUDED.display, cause = EXCLUDED.cause,
    reason = EXCLUDED.reason, evidence_at = EXCLUDED.evidence_at, fresh_until = EXCLUDED.fresh_until,
    state_since = CASE WHEN d.state = EXCLUDED.state AND d.display = EXCLUDED.display THEN d.state_since ELSE EXCLUDED.state_since END,
    suppressed_by = EXCLUDED.suppressed_by, suppressed_via = EXCLUDED.suppressed_via, maintenance_window_id = EXCLUDED.maintenance_window_id,
    checks = EXCLUDED.checks, evaluated_at = EXCLUDED.evaluated_at, root_since = EXCLUDED.root_since, period_state = EXCLUDED.period_state;
  GET DIAGNOSTICS v_devices = ROW_COUNT;

  -- Devices no longer evaluated (switched off, archived, moved to an inactive location): their state and open period end.
  v_removed := ARRAY(SELECT x::uuid FROM jsonb_array_elements_text(coalesce(p_payload->'removed', '[]'::jsonb)) x);
  UPDATE public.mon_periods p SET ended_at = v_now WHERE p.org_id = p_org AND p.asset_id = ANY (v_removed) AND p.ended_at IS NULL;
  DELETE FROM public.mon_device_state d WHERE d.org_id = p_org AND d.asset_id = ANY (v_removed);

  -- Incidents: opened first (a merge may name an incident opened in this same evaluation), then updates, releases and closes.
  FOR r IN SELECT x FROM jsonb_array_elements(coalesce(p_payload->'incidents'->'open', '[]'::jsonb)) x LOOP
    INSERT INTO public.mon_incidents (org_id, root_asset_id, location_id, cause, title, alert, alerted_at, held_window_id, affected_count, camera_count, affected_sample)
    SELECT p_org, a.id, a.location_id, r->>'cause', left(r->>'title', 300),
           CASE WHEN (r->>'held')::boolean THEN 'held' ELSE 'alerting' END, CASE WHEN (r->>'held')::boolean THEN NULL ELSE v_now END,
           CASE WHEN (r->>'held')::boolean THEN (r->>'windowId')::uuid END, greatest(0, (r->>'affectedCount')::integer),
           greatest(0, (r->>'cameraCount')::integer),
           CASE WHEN jsonb_typeof(r->'affected') = 'array' THEN (SELECT coalesce(jsonb_agg(e), '[]'::jsonb) FROM (SELECT e FROM jsonb_array_elements(r->'affected') e LIMIT 50) s) ELSE '[]'::jsonb END
    FROM public.assets a WHERE a.id = (r->>'rootAssetId')::uuid AND a.org_id = p_org
    ON CONFLICT (root_asset_id) WHERE status = 'open' DO NOTHING;
    IF FOUND THEN v_open := v_open + 1; END IF;
  END LOOP;
  FOR r IN SELECT x FROM jsonb_array_elements(coalesce(p_payload->'incidents'->'update', '[]'::jsonb)) x LOOP
    UPDATE public.mon_incidents i SET title = left(r->>'title', 300), affected_count = greatest(0, (r->>'affectedCount')::integer),
      camera_count = greatest(0, (r->>'cameraCount')::integer), cause = r->>'cause', updated_at = v_now,
      affected_sample = CASE WHEN jsonb_typeof(r->'affected') = 'array' THEN (SELECT coalesce(jsonb_agg(e), '[]'::jsonb) FROM (SELECT e FROM jsonb_array_elements(r->'affected') e LIMIT 50) s) ELSE i.affected_sample END
    WHERE i.id = (r->>'id')::uuid AND i.org_id = p_org AND i.status = 'open';
  END LOOP;
  FOR r IN SELECT x FROM jsonb_array_elements(coalesce(p_payload->'incidents'->'release', '[]'::jsonb)) x LOOP
    UPDATE public.mon_incidents i SET alert = 'alerting', alerted_at = v_now, released_at = v_now, updated_at = v_now
    WHERE i.id = (r->>'id')::uuid AND i.org_id = p_org AND i.status = 'open' AND i.alert = 'held';
    IF FOUND THEN v_released := v_released + 1; END IF;
  END LOOP;
  FOR r IN SELECT x FROM jsonb_array_elements(coalesce(p_payload->'incidents'->'windowEnded', '[]'::jsonb)) x LOOP
    UPDATE public.mon_incidents i SET window_ended_at = v_now, updated_at = v_now
    WHERE i.id = (r->>'id')::uuid AND i.org_id = p_org AND i.status = 'open' AND i.alert = 'held' AND i.window_ended_at IS NULL;
  END LOOP;
  FOR r IN SELECT x FROM jsonb_array_elements(coalesce(p_payload->'incidents'->'close', '[]'::jsonb)) x LOOP
    v_target := NULL;
    IF r->>'reason' = 'merged' THEN
      SELECT i.id INTO v_target FROM public.mon_incidents i WHERE i.org_id = p_org AND i.status = 'open' AND i.root_asset_id = (r->>'mergedIntoRoot')::uuid;
    END IF;
    UPDATE public.mon_incidents i SET status = 'closed', closed_at = v_now, updated_at = v_now,
      close_reason = CASE WHEN r->>'reason' IN ('recovered', 'merged', 'removed') THEN r->>'reason' ELSE 'recovered' END,
      merged_into = v_target, alert = CASE WHEN i.alert = 'held' THEN 'none' ELSE i.alert END
    WHERE i.id = (r->>'id')::uuid AND i.org_id = p_org AND i.status = 'open';
    IF FOUND THEN v_closed := v_closed + 1; END IF;
  END LOOP;

  UPDATE public.mon_check_state s SET next_due_at = v_now, backoff = 0
  WHERE s.org_id = p_org AND s.check_id IN (SELECT x::uuid FROM jsonb_array_elements_text(coalesce(p_payload->'recheck', '[]'::jsonb)) x LIMIT 10000);

  INSERT INTO public.mon_eval AS e (org_id, last_evaluated_at, lease_name, fencing_token, counts)
  VALUES (p_org, v_now, p_lease_name, p_fencing_token,
          jsonb_build_object('results', v_results, 'checks', v_checks, 'devices', v_devices, 'opened', v_open, 'closed', v_closed, 'released', v_released))
  ON CONFLICT (org_id) DO UPDATE SET last_evaluated_at = EXCLUDED.last_evaluated_at, lease_name = EXCLUDED.lease_name,
    fencing_token = EXCLUDED.fencing_token, counts = EXCLUDED.counts;
  RETURN jsonb_build_object('results', v_results, 'checks', v_checks, 'devices', v_devices, 'removed', cardinality(v_removed),
                            'opened', v_open, 'closed', v_closed, 'released', v_released);
END
$$;

CREATE OR REPLACE FUNCTION public.mon_worker_prune(p_lease_name text, p_fencing_token bigint, p_org uuid DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_a integer; v_b integer; v_c integer; v_d integer; v_e integer; v_f integer;
BEGIN
  PERFORM public.worker_fence(p_lease_name, p_fencing_token);
  DELETE FROM public.mon_results r WHERE (p_org IS NULL OR r.org_id = p_org) AND r.at < now() - interval '7 days';
  GET DIAGNOSTICS v_a = ROW_COUNT;
  DELETE FROM public.mon_results r WHERE r.id IN (
    SELECT o.id FROM public.mon_checks c
    CROSS JOIN LATERAL (SELECT x.id FROM public.mon_results x WHERE x.check_id = c.id ORDER BY x.at DESC, x.id OFFSET 300 LIMIT 10000) o
    WHERE p_org IS NULL OR c.org_id = p_org);
  GET DIAGNOSTICS v_b = ROW_COUNT;
  DELETE FROM public.mon_periods p WHERE (p_org IS NULL OR p.org_id = p_org) AND p.ended_at < now() - interval '90 days';
  GET DIAGNOSTICS v_c = ROW_COUNT;
  DELETE FROM public.mon_incidents i WHERE (p_org IS NULL OR i.org_id = p_org) AND i.status = 'closed' AND i.closed_at < now() - interval '180 days';
  GET DIAGNOSTICS v_d = ROW_COUNT;
  DELETE FROM public.mon_windows w WHERE (p_org IS NULL OR w.org_id = p_org) AND w.expires_at < now() - interval '90 days';
  GET DIAGNOSTICS v_e = ROW_COUNT;
  DELETE FROM public.mon_eval_gaps g WHERE (p_org IS NULL OR g.org_id = p_org) AND g.gap_to < now() - interval '90 days';
  GET DIAGNOSTICS v_f = ROW_COUNT;
  RETURN jsonb_build_object('results_old', v_a, 'results_over_cap', v_b, 'periods', v_c, 'incidents', v_d, 'windows', v_e, 'gaps', v_f);
END
$$;

CREATE OR REPLACE FUNCTION public.mon_age_test(p_org uuid, p_seconds integer) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v interval := make_interval(secs => p_seconds);
BEGIN
  PERFORM public.test_org_require(p_org, true);
  UPDATE public.mon_results SET at = at - v WHERE org_id = p_org;
  UPDATE public.mon_periods SET started_at = started_at - v, ended_at = ended_at - v WHERE org_id = p_org;
  UPDATE public.mon_incidents SET opened_at = opened_at - v, closed_at = closed_at - v, alerted_at = alerted_at - v, window_ended_at = window_ended_at - v WHERE org_id = p_org;
  UPDATE public.mon_windows SET created_at = created_at - v, expires_at = expires_at - v, starts_at = starts_at - v, ends_at = ends_at - v,
    cancelled_at = cancelled_at - v WHERE org_id = p_org;
  UPDATE public.mon_eval_gaps SET gap_from = gap_from - v, gap_to = gap_to - v WHERE org_id = p_org;
  UPDATE public.mon_eval SET last_evaluated_at = last_evaluated_at - v WHERE org_id = p_org;
  UPDATE public.mon_check_state SET evidence_at = evidence_at - v, last_run_at = last_run_at - v, next_due_at = next_due_at - v WHERE org_id = p_org;
  UPDATE public.mon_device_state SET evidence_at = evidence_at - v, fresh_until = fresh_until - v, evaluated_at = evaluated_at - v, root_since = root_since - v WHERE org_id = p_org;
END
$$;

DROP FUNCTION public.mon_require_manage(text, uuid);

REVOKE ALL ON FUNCTION public.mon_require_manage(text, uuid, text)
FROM PUBLIC, anon, authenticated, service_role, app_web, media_service, monitor_worker, video_gateway, agent_service, fleet_signer;
-- The replaced functions keep their grants (CREATE OR REPLACE keeps the access list).

-- ── 3. Self-check ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.privilege_violations()) THEN
    RAISE EXCEPTION 'privilege_violations() is not empty after 0062: %', (SELECT string_agg(v, '; ') FROM public.privilege_violations() v);
  END IF;
  -- Review finding 4: real daylight-saving changes. Europe/London moves from GMT to BST at 01:00 UTC on Sunday 28 March 2027 and back at
  -- 01:00 UTC on Sunday 31 October 2027. A weekly Sunday window at 10:00 local for 60 minutes is 09:00-10:00 UTC in summer (24 Oct) and
  -- 10:00-11:00 UTC in winter (31 Oct). A Sunday window at 00:30 local for 180 minutes on 28 March runs 00:30-03:30 UTC (it spans the jump).
  IF NOT public.mon_window_active('weekly', 'Europe/London', NULL, NULL, ARRAY[7]::smallint[], '10:00', 60, '2027-10-01', '2027-11-30', '2027-10-24 09:30+00')
     OR public.mon_window_active('weekly', 'Europe/London', NULL, NULL, ARRAY[7]::smallint[], '10:00', 60, '2027-10-01', '2027-11-30', '2027-10-24 10:30+00')
     OR NOT public.mon_window_active('weekly', 'Europe/London', NULL, NULL, ARRAY[7]::smallint[], '10:00', 60, '2027-10-01', '2027-11-30', '2027-10-31 10:30+00')
     OR public.mon_window_active('weekly', 'Europe/London', NULL, NULL, ARRAY[7]::smallint[], '10:00', 60, '2027-10-01', '2027-11-30', '2027-10-31 09:30+00')
     OR NOT public.mon_window_active('weekly', 'Europe/London', NULL, NULL, ARRAY[7]::smallint[], '00:30', 180, '2027-03-01', '2027-04-30', '2027-03-28 03:15+00')
     OR public.mon_window_active('weekly', 'Europe/London', NULL, NULL, ARRAY[7]::smallint[], '00:30', 180, '2027-03-01', '2027-04-30', '2027-03-28 03:31+00') THEN
    RAISE EXCEPTION 'mon_window_active daylight-saving self-check failed';
  END IF;
  IF EXISTS (SELECT 1 FROM public.mon_checks c WHERE c.freshness_sec < 2 * c.interval_sec) THEN
    RAISE EXCEPTION 'a check with freshness below twice its interval is left';
  END IF;
END
$$;

NOTIFY pgrst, 'reload schema';

COMMIT;
