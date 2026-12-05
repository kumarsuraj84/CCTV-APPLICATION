-- Package M-1, review fix round 5 (re-review 4 in .superpowers/sdd/drishti2/m1-review.md; docs/drishti/central-monitoring.md sections 4, 8
-- and 10). 0061-0065 are applied with their rollbacks proven and are not edited: the worker snapshot here is 0065's text with one field
-- added (generator), the rollback puts 0065's snapshot and 0061's dashboard back verbatim.
--
--  1. R4-1 / R4-2 (incident grouping, lib/central/correlate.ts invariant G2): the snapshot gives the worker when each open incident
--     opened ('oa'), the anchor of the incident's group: failures that began with it stay with it; a later, separate failure is its own.
--  2. The dashboard's query plan (found in the deployment proof, docs/drishti/winpg-proof.md line 278, a plain PostgreSQL install): with PostgreSQL's default
--     effective_cache_size (4 GB) the dashboard took 3.5 s, then 8 s (the statement timeout), against 49 ms at 128 MB. The SECURITY
--     INVOKER query read four tables under row-level security, each policy an IN (set-returning visibility function) the planner may
--     evaluate once (hashed) or once per row, depending on its estimates and settings. mon_dashboard is now SECURITY DEFINER (search_path
--     empty, grants unchanged: authenticated): it evaluates the person's visible devices (it_view_asset_ids) and locations
--     (any_grant_location_ids) ONCE, into arrays, and filters the tables by them (= ANY: index conditions); plan_cache_mode is
--     force_custom_plan on the function, so the arrays are planned as the constants they are on every call (no cached generic plan). The visibility is the
--     same as the policies': assets and mon_device_state (organisation = current_org_id(), asset in it_view_asset_ids()), locations
--     (organisation, location in any_grant_location_ids()), mon_eval (organisation, and at least one visible device), the root's name
--     (a visible device). Each device's location and state, and a root's name, are primary-key lookups whatever the row estimates: with
--     statistics not yet refreshed after a bulk change (5,000 devices added) a join over the root's name became a nested loop over every
--     device of the organisation per row (2.9-6 s, at 128 MB and 4 GB alike). tests/integration/central-monitoring-perf.test.ts runs it at
--     128 MB, 4 GB and 16 GB, and with statistics taken before the organisation's devices existed.
--
-- Rollback: supabase/rollback/20261021000074_m1_review_fixes_5_rollback.sql (dry run: -v drishti_dry_run=1).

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
                                          'title', i.title, 'cause', i.cause, 'we', i.window_ended_at, 'nb', i.not_back_count,
                                          'oa', i.opened_at))
      FROM public.mon_incidents i WHERE i.org_id = p_org AND i.status = 'open'), '[]'::jsonb));
END
$$;

/**
 * The Device Dashboard's central monitoring section: counts per shown state and one page of devices (at most 500), worst first. The
 * shown state is decided HERE at read time too: a device never evaluated is UNKNOWN; when the evaluation itself has not run for 3
 * minutes every device is STALE (the monitoring is not running); an OK / NOT OK whose evidence is past its freshness is STALE.
 *
 * Round 5 (0074): SECURITY DEFINER with a fixed plan shape. What the person may see is evaluated ONCE (it_view_asset_ids,
 * any_grant_location_ids: the functions the row-level security policies of these four tables use) and joined; the rules are the
 * policies' own: assets and mon_device_state of the person's organisation (current_org_id()) and visible devices, locations of the
 * organisation the person has any grant on, mon_eval of the organisation when the person sees at least one device, a root's name
 * when the root is a visible device. A person without an organisation (or an inactive one) sees nothing. The arrays are planned as the
 * constants they are on every call (plan_cache_mode force_custom_plan on the function): a cached generic plan cannot turn the
 * membership tests into per-row scans.
 */
CREATE OR REPLACE FUNCTION public.mon_dashboard(p_state text DEFAULT NULL, p_location uuid DEFAULT NULL, p_limit integer DEFAULT 200, p_offset integer DEFAULT 0)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' SET plan_cache_mode = force_custom_plan AS $$
DECLARE
  v_org uuid := public.current_org_id();
  v_assets uuid[];
  v_locs uuid[];
  v_eval timestamptz;
  v_eval_stale boolean;
  v_out jsonb;
BEGIN
  IF p_state IS NOT NULL AND p_state NOT IN ('ok', 'not_ok', 'unknown', 'stale', 'maintenance', 'suppressed') THEN
    RAISE EXCEPTION 'state' USING ERRCODE = '22023';
  END IF;
  IF v_org IS NULL THEN
    v_assets := '{}';
    v_locs := '{}';
  ELSE
    v_assets := ARRAY(SELECT DISTINCT x FROM public.it_view_asset_ids() x WHERE x IS NOT NULL);
    v_locs := ARRAY(SELECT DISTINCT x FROM public.any_grant_location_ids() x WHERE x IS NOT NULL);
  END IF;
  IF pg_catalog.cardinality(v_assets) > 0 THEN
    SELECT e.last_evaluated_at INTO v_eval FROM public.mon_eval e WHERE e.org_id = v_org;
  END IF;
  v_eval_stale := v_eval IS NOT NULL AND v_eval < pg_catalog.now() - interval '3 minutes';
  WITH dev AS (
    SELECT a.id, a.name, a.type::text AS type, a.location_id, l.code AS location_code, l.name AS location_name, d.state, d.cause, d.reason,
           d.evidence_at, d.fresh_until, d.suppressed_by, d.suppressed_via, d.maintenance_window_id, d.checks, d.state_since,
           CASE
             WHEN d.asset_id IS NULL THEN 'unknown'
             WHEN v_eval_stale THEN 'stale'
             WHEN d.maintenance_window_id IS NOT NULL THEN 'maintenance'
             WHEN d.state IN ('ok', 'not_ok') AND d.fresh_until IS NOT NULL AND d.fresh_until < pg_catalog.now() THEN 'stale'
             ELSE d.state END AS shown,
           CASE
             WHEN d.asset_id IS NULL THEN CASE WHEN v_eval IS NULL THEN 'Not evaluated yet: no check is enabled in this organisation.' ELSE 'Not evaluated yet.' END
             WHEN v_eval_stale THEN pg_catalog.format('Central monitoring has not evaluated for %s minutes: the states below are not current.', floor(extract(epoch FROM pg_catalog.now() - v_eval) / 60))
             WHEN d.state IN ('ok', 'not_ok') AND d.fresh_until IS NOT NULL AND d.fresh_until < pg_catalog.now()
               THEN pg_catalog.format('Evidence too old (since %s); last known %s.', pg_catalog.to_char(d.evidence_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI "UTC"'), pg_catalog.upper(pg_catalog.replace(d.state, '_', ' ')))
             ELSE d.reason END AS shown_reason
    FROM public.assets a
    -- One primary-key lookup per device, the same whatever the row estimates (statistics not yet refreshed after a bulk change gave a
    -- nested loop over every device of the organisation per row, seconds): LIMIT 1 keeps each lookup a parameterised scan, and the
    -- organisation test is IS NOT DISTINCT FROM (the same for these non-null columns), which is never an index condition, so the scan
    -- is on the primary key. The same for the root's name below.
    LEFT JOIN LATERAL (SELECT l.code, l.name FROM public.locations l
                       WHERE l.id = a.location_id AND l.org_id IS NOT DISTINCT FROM v_org AND a.location_id = ANY (v_locs) LIMIT 1) l ON true
    LEFT JOIN LATERAL (SELECT d.* FROM public.mon_device_state d WHERE d.asset_id = a.id AND d.org_id IS NOT DISTINCT FROM v_org LIMIT 1) d ON true
    -- An archived device is always switched off (assets_archived_disabled), so `enabled` leaves it out.
    WHERE a.org_id = v_org AND a.id = ANY (v_assets) AND a.enabled AND (p_location IS NULL OR a.location_id = p_location)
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
    SELECT f.* FROM filtered f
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
      'suppressed_by', p.suppressed_by, 'root_name', (SELECT r.name FROM public.assets r WHERE r.id = p.suppressed_by AND r.org_id IS NOT DISTINCT FROM v_org AND p.suppressed_by = ANY (v_assets)), 'via', p.suppressed_via, 'maintenance_window_id', p.maintenance_window_id,
      'checks', coalesce(p.checks, '[]'::jsonb))) FROM page p), '[]'::jsonb))
  INTO v_out;
  RETURN v_out;
END
$$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.privilege_violations()) THEN
    RAISE EXCEPTION 'privilege_violations() is not empty after 0074: %', (SELECT string_agg(v, '; ') FROM public.privilege_violations() v);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = 'public.mon_dashboard(text, uuid, integer, integer)'::pg_catalog.regprocedure
                 AND p.prosecdef AND p.proconfig @> ARRAY['search_path=""', 'plan_cache_mode=force_custom_plan']) THEN
    RAISE EXCEPTION 'mon_dashboard is not SECURITY DEFINER with an empty search_path and custom plans after 0074';
  END IF;
END
$$;

NOTIFY pgrst, 'reload schema';

COMMIT;
