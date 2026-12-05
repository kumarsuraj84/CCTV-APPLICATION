-- Rollback of 20261021000074_m1_review_fixes_5.sql (M-1 review fix round 5). Puts back 0065's worker snapshot and 0061's mon_dashboard
-- (SECURITY INVOKER, row-level security) verbatim. Nothing stored changes.
-- Dry run: psql -v ON_ERROR_STOP=1 -v drishti_dry_run=1 -f this file.
BEGIN;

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
                                          'checks', d.checks, 'rs', d.root_since, 'ps', d.period_state,
                                          'at', d.attached_root, 'gu', d.grace_until, 'hs', d.held_since, 'lf', d.last_fail_at, 'fs', d.fail_since))
      FROM public.mon_device_state d WHERE d.org_id = p_org), '[]'::jsonb),
    'maintenance', coalesce((
      SELECT jsonb_agg(jsonb_build_object('asset', s.x, 'window', w.id, 'dep', w.include_dependants))
      FROM public.mon_windows w CROSS JOIN LATERAL public.mon_scope_assets(p_org, w.scope_kind, w.scope_id) s(x)
      WHERE w.org_id = p_org AND w.cancelled_at IS NULL AND w.expires_at > v_now
        AND public.mon_window_active(w.kind, w.timezone, w.starts_at, w.ends_at, w.weekdays, w.start_time, w.duration_minutes, w.valid_from, w.valid_until, v_now)), '[]'::jsonb),
    'incidents', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', i.id, 'root', i.root_asset_id, 'alert', i.alert, 'affected', i.affected_count, 'cams', i.camera_count,
                                          'title', i.title, 'cause', i.cause, 'we', i.window_ended_at, 'nb', i.not_back_count))
      FROM public.mon_incidents i WHERE i.org_id = p_org AND i.status = 'open'), '[]'::jsonb));
END
$$;

CREATE OR REPLACE FUNCTION public.mon_dashboard(p_state text DEFAULT NULL, p_location uuid DEFAULT NULL, p_limit integer DEFAULT 200, p_offset integer DEFAULT 0)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v_org uuid := public.current_org_id();
  v_eval timestamptz;
  v_eval_stale boolean;
  v_out jsonb;
BEGIN
  IF p_state IS NOT NULL AND p_state NOT IN ('ok', 'not_ok', 'unknown', 'stale', 'maintenance', 'suppressed') THEN
    RAISE EXCEPTION 'state' USING ERRCODE = '22023';
  END IF;
  SELECT e.last_evaluated_at INTO v_eval FROM public.mon_eval e WHERE e.org_id = v_org;
  v_eval_stale := v_eval IS NOT NULL AND v_eval < now() - interval '3 minutes';
  WITH dev AS (
    SELECT a.id, a.name, a.type::text AS type, a.location_id, l.code AS location_code, l.name AS location_name, d.state, d.cause, d.reason,
           d.evidence_at, d.fresh_until, d.suppressed_by, d.suppressed_via, d.maintenance_window_id, d.checks, d.state_since,
           CASE
             WHEN d.asset_id IS NULL THEN 'unknown'
             WHEN v_eval_stale THEN 'stale'
             WHEN d.maintenance_window_id IS NOT NULL THEN 'maintenance'
             WHEN d.state IN ('ok', 'not_ok') AND d.fresh_until IS NOT NULL AND d.fresh_until < now() THEN 'stale'
             ELSE d.state END AS shown,
           CASE
             WHEN d.asset_id IS NULL THEN CASE WHEN v_eval IS NULL THEN 'Not evaluated yet: no check is enabled in this organisation.' ELSE 'Not evaluated yet.' END
             WHEN v_eval_stale THEN format('Central monitoring has not evaluated for %s minutes: the states below are not current.', floor(extract(epoch FROM now() - v_eval) / 60))
             WHEN d.state IN ('ok', 'not_ok') AND d.fresh_until IS NOT NULL AND d.fresh_until < now()
               THEN format('Evidence too old (since %s); last known %s.', to_char(d.evidence_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI "UTC"'), upper(replace(d.state, '_', ' ')))
             ELSE d.reason END AS shown_reason
    FROM public.assets a
    LEFT JOIN public.locations l ON l.id = a.location_id
    LEFT JOIN public.mon_device_state d ON d.asset_id = a.id
    -- An archived device is always switched off (assets_archived_disabled), so `enabled` leaves it out (archived_at is not readable here).
    WHERE a.org_id = v_org AND a.enabled AND (p_location IS NULL OR a.location_id = p_location)
  ), counted AS (
    SELECT jsonb_build_object(
      'total', count(*),
      'ok', count(*) FILTER (WHERE shown = 'ok'), 'not_ok', count(*) FILTER (WHERE shown = 'not_ok'),
      'unknown', count(*) FILTER (WHERE shown = 'unknown'), 'stale', count(*) FILTER (WHERE shown = 'stale'),
      'maintenance', count(*) FILTER (WHERE shown = 'maintenance'),
      'suppressed', count(*) FILTER (WHERE shown = 'unknown' AND cause = 'parent')) AS c
    FROM dev
  ), filtered AS (
    SELECT * FROM dev WHERE p_state IS NULL OR (p_state = 'suppressed' AND shown = 'unknown' AND cause = 'parent') OR (p_state <> 'suppressed' AND shown = p_state)
  ), page AS (
    SELECT f.*, r.name AS root_name FROM filtered f LEFT JOIN public.assets r ON r.id = f.suppressed_by
    ORDER BY CASE f.shown WHEN 'not_ok' THEN 0 WHEN 'stale' THEN 1 WHEN 'unknown' THEN 2 WHEN 'maintenance' THEN 3 ELSE 4 END,
             f.location_code NULLS LAST, f.name, f.id
    LIMIT greatest(1, least(coalesce(p_limit, 200), 500)) OFFSET greatest(0, coalesce(p_offset, 0))
  )
  SELECT jsonb_build_object(
    'evaluated_at', v_eval, 'evaluation_stale', v_eval_stale, 'counts', (SELECT c FROM counted),
    'filtered_total', (SELECT count(*) FROM filtered),
    'rows', coalesce((SELECT jsonb_agg(jsonb_build_object(
      'id', p.id, 'name', p.name, 'type', p.type, 'location_id', p.location_id, 'location_code', p.location_code, 'location_name', p.location_name,
      'shown', p.shown, 'state', p.state, 'cause', p.cause, 'reason', p.shown_reason, 'evidence_at', p.evidence_at, 'state_since', p.state_since,
      'suppressed_by', p.suppressed_by, 'root_name', p.root_name, 'via', p.suppressed_via, 'maintenance_window_id', p.maintenance_window_id,
      'checks', coalesce(p.checks, '[]'::jsonb))) FROM page p), '[]'::jsonb))
  INTO v_out;
  RETURN v_out;
END
$$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.privilege_violations()) THEN
    RAISE EXCEPTION 'privilege_violations() is not empty after the 0074 rollback: %', (SELECT string_agg(v, '; ') FROM public.privilege_violations() v);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = 'public.mon_dashboard(text, uuid, integer, integer)'::pg_catalog.regprocedure
                 AND NOT p.prosecdef) THEN
    RAISE EXCEPTION 'mon_dashboard is not SECURITY INVOKER after the 0074 rollback';
  END IF;
END
$$;

DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261021000074';

\if :{?drishti_dry_run}
ROLLBACK;
\else
COMMIT;
NOTIFY pgrst, 'reload schema';
\endif
