-- Package M-1, review fix round 3 (re-review 2 in .superpowers/sdd/drishti2/m1-review.md; docs/drishti/central-monitoring.md section 4).
-- 0061-0063 are applied with their rollbacks proven and are not edited: the functions here are patched copies of 0063's (generator), the
-- rollback puts 0063's texts back verbatim.
--
--  1. P-2: mon_device_state.last_fail_at carries when the device's reachability or agent check last failed: the common-cause rule looks at
--     failures over a window (the hold limit), not at one tick.
--  2. P-3: mon_incidents.not_back_count / not_back_since (members whose recovery grace ran out without them coming back) and update_seq
--     (1 at opening, + 1 on every change, release, window end and close): what A-1 notifies on, without parsing titles.
--  3. P-5: mon_purge_test accepts test organisations (slug test-...) only, not the demo organisation.
--
-- Rollback: supabase/rollback/20261021000064_m1_review_fixes_3_rollback.sql (dry run: -v drishti_dry_run=1).

BEGIN;

ALTER TABLE public.mon_device_state ADD COLUMN last_fail_at timestamptz;
COMMENT ON COLUMN public.mon_device_state.last_fail_at IS 'M-1 round 3 (P-2): when its reachability or agent check last failed (common-cause window).';
ALTER TABLE public.mon_incidents ADD COLUMN not_back_count integer NOT NULL DEFAULT 0 CHECK (not_back_count >= 0);
ALTER TABLE public.mon_incidents ADD COLUMN not_back_since timestamptz;
ALTER TABLE public.mon_incidents ADD COLUMN update_seq bigint NOT NULL DEFAULT 1 CHECK (update_seq >= 1);
COMMENT ON COLUMN public.mon_incidents.not_back_count IS 'M-1 round 3 (P-3): devices behind the root whose recovery grace ran out without them coming back.';
COMMENT ON COLUMN public.mon_incidents.not_back_since IS 'M-1 round 3 (P-3): when not_back_count last went from 0 to more than 0 (the escalation A-1 notifies on).';
COMMENT ON COLUMN public.mon_incidents.update_seq IS 'M-1 round 3 (P-3): 1 at opening, + 1 on every change, release, window end and close.';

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
                                          'at', d.attached_root, 'gu', d.grace_until, 'hs', d.held_since, 'lf', d.last_fail_at))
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
                                           suppressed_by, suppressed_via, maintenance_window_id, checks, evaluated_at, root_since, period_state,
                                           attached_root, grace_until, held_since, last_fail_at)
  SELECT x.a, p_org, x.loc, x.state, x.display, x.cause, left(coalesce(x.reason, ''), 1000), x.ev, x.fu, v_now, x.sb, x.via, x.mw,
         CASE WHEN jsonb_typeof(x.checks) = 'array' THEN x.checks ELSE '[]'::jsonb END, v_now, x.rs, coalesce(x.ps, x.display),
         x.at, x.gu, x.hs, x.lf
  FROM jsonb_to_recordset(coalesce(p_payload->'devices', '[]'::jsonb))
       AS x(a uuid, loc uuid, state text, display text, cause text, reason text, ev timestamptz, fu timestamptz, sb uuid, via uuid, mw uuid, checks jsonb, rs timestamptz, ps text, at uuid, gu timestamptz, hs timestamptz, lf timestamptz)
  JOIN public.assets a ON a.id = x.a AND a.org_id = p_org
  ON CONFLICT (asset_id) DO UPDATE SET location_id = EXCLUDED.location_id, state = EXCLUDED.state, display = EXCLUDED.display, cause = EXCLUDED.cause,
    reason = EXCLUDED.reason, evidence_at = EXCLUDED.evidence_at, fresh_until = EXCLUDED.fresh_until,
    state_since = CASE WHEN d.state = EXCLUDED.state AND d.display = EXCLUDED.display THEN d.state_since ELSE EXCLUDED.state_since END,
    suppressed_by = EXCLUDED.suppressed_by, suppressed_via = EXCLUDED.suppressed_via, maintenance_window_id = EXCLUDED.maintenance_window_id,
    checks = EXCLUDED.checks, evaluated_at = EXCLUDED.evaluated_at, root_since = EXCLUDED.root_since, period_state = EXCLUDED.period_state,
    attached_root = EXCLUDED.attached_root, grace_until = EXCLUDED.grace_until, held_since = EXCLUDED.held_since, last_fail_at = EXCLUDED.last_fail_at;
  GET DIAGNOSTICS v_devices = ROW_COUNT;

  -- Devices no longer evaluated (switched off, archived, moved to an inactive location): their state and open period end.
  v_removed := ARRAY(SELECT x::uuid FROM jsonb_array_elements_text(coalesce(p_payload->'removed', '[]'::jsonb)) x);
  UPDATE public.mon_periods p SET ended_at = v_now WHERE p.org_id = p_org AND p.asset_id = ANY (v_removed) AND p.ended_at IS NULL;
  DELETE FROM public.mon_device_state d WHERE d.org_id = p_org AND d.asset_id = ANY (v_removed);

  -- Incidents: opened first (a merge may name an incident opened in this same evaluation), then updates, releases and closes.
  FOR r IN SELECT x FROM jsonb_array_elements(coalesce(p_payload->'incidents'->'open', '[]'::jsonb)) x LOOP
    INSERT INTO public.mon_incidents (org_id, root_asset_id, location_id, cause, title, alert, alerted_at, held_window_id, affected_count, camera_count, affected_sample,
                                      not_back_count, not_back_since, update_seq)
    SELECT p_org, a.id, a.location_id, r->>'cause', left(r->>'title', 300),
           CASE WHEN (r->>'held')::boolean THEN 'held' ELSE 'alerting' END, CASE WHEN (r->>'held')::boolean THEN NULL ELSE v_now END,
           CASE WHEN (r->>'held')::boolean THEN (r->>'windowId')::uuid END, greatest(0, (r->>'affectedCount')::integer),
           greatest(0, (r->>'cameraCount')::integer),
           CASE WHEN jsonb_typeof(r->'affected') = 'array' THEN (SELECT coalesce(jsonb_agg(e), '[]'::jsonb) FROM (SELECT e FROM jsonb_array_elements(r->'affected') e LIMIT 50) s) ELSE '[]'::jsonb END,
           greatest(0, coalesce((r->>'notBackCount')::integer, 0)), CASE WHEN coalesce((r->>'notBackCount')::integer, 0) > 0 THEN v_now END, 1
    FROM public.assets a WHERE a.id = (r->>'rootAssetId')::uuid AND a.org_id = p_org
    ON CONFLICT (root_asset_id) WHERE status = 'open' DO NOTHING;
    IF FOUND THEN v_open := v_open + 1; END IF;
  END LOOP;
  FOR r IN SELECT x FROM jsonb_array_elements(coalesce(p_payload->'incidents'->'update', '[]'::jsonb)) x LOOP
    UPDATE public.mon_incidents i SET title = left(r->>'title', 300), affected_count = greatest(0, (r->>'affectedCount')::integer),
      camera_count = greatest(0, (r->>'cameraCount')::integer), cause = r->>'cause', updated_at = v_now, update_seq = i.update_seq + 1,
      not_back_count = greatest(0, coalesce((r->>'notBackCount')::integer, 0)),
      not_back_since = CASE WHEN coalesce((r->>'notBackCount')::integer, 0) = 0 THEN NULL WHEN i.not_back_count = 0 THEN v_now ELSE i.not_back_since END,
      affected_sample = CASE WHEN jsonb_typeof(r->'affected') = 'array' THEN (SELECT coalesce(jsonb_agg(e), '[]'::jsonb) FROM (SELECT e FROM jsonb_array_elements(r->'affected') e LIMIT 50) s) ELSE i.affected_sample END
    WHERE i.id = (r->>'id')::uuid AND i.org_id = p_org AND i.status = 'open';
  END LOOP;
  FOR r IN SELECT x FROM jsonb_array_elements(coalesce(p_payload->'incidents'->'release', '[]'::jsonb)) x LOOP
    UPDATE public.mon_incidents i SET alert = 'alerting', alerted_at = v_now, released_at = v_now, updated_at = v_now, update_seq = i.update_seq + 1
    WHERE i.id = (r->>'id')::uuid AND i.org_id = p_org AND i.status = 'open' AND i.alert = 'held';
    IF FOUND THEN v_released := v_released + 1; END IF;
  END LOOP;
  FOR r IN SELECT x FROM jsonb_array_elements(coalesce(p_payload->'incidents'->'windowEnded', '[]'::jsonb)) x LOOP
    UPDATE public.mon_incidents i SET window_ended_at = v_now, updated_at = v_now, update_seq = i.update_seq + 1
    WHERE i.id = (r->>'id')::uuid AND i.org_id = p_org AND i.status = 'open' AND i.alert = 'held' AND i.window_ended_at IS NULL;
  END LOOP;
  FOR r IN SELECT x FROM jsonb_array_elements(coalesce(p_payload->'incidents'->'close', '[]'::jsonb)) x LOOP
    v_target := NULL;
    IF r->>'reason' = 'merged' THEN
      SELECT i.id INTO v_target FROM public.mon_incidents i WHERE i.org_id = p_org AND i.status = 'open' AND i.root_asset_id = (r->>'mergedIntoRoot')::uuid;
    END IF;
    UPDATE public.mon_incidents i SET status = 'closed', closed_at = v_now, updated_at = v_now, update_seq = i.update_seq + 1,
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

CREATE OR REPLACE FUNCTION public.mon_purge_test(p_org uuid, p_limit integer DEFAULT 20000) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_limit integer := greatest(1, least(coalesce(p_limit, 20000), 100000));
BEGIN
  -- Round 3 (P-5): test organisations ONLY (test_org_require also accepts the demo organisation).
  IF NOT EXISTS (SELECT 1 FROM public.organizations o WHERE o.id = p_org AND o.slug ~ '^test-') THEN
    RAISE EXCEPTION 'mon_purge_test is for test organisations only' USING ERRCODE = '42501';
  END IF;
  DELETE FROM public.mon_results r WHERE r.id IN (SELECT x.id FROM public.mon_results x WHERE x.org_id = p_org LIMIT v_limit);
  DELETE FROM public.mon_periods p WHERE p.id IN (SELECT x.id FROM public.mon_periods x WHERE x.org_id = p_org LIMIT v_limit);
  IF NOT EXISTS (SELECT 1 FROM public.mon_results x WHERE x.org_id = p_org) AND NOT EXISTS (SELECT 1 FROM public.mon_periods x WHERE x.org_id = p_org) THEN
    DELETE FROM public.mon_device_state d WHERE d.org_id = p_org;
    DELETE FROM public.mon_check_state s WHERE s.org_id = p_org;
    DELETE FROM public.mon_incidents i WHERE i.org_id = p_org;
    DELETE FROM public.mon_checks c WHERE c.org_id = p_org;
    DELETE FROM public.mon_windows w WHERE w.org_id = p_org;
    DELETE FROM public.mon_eval_gaps g WHERE g.org_id = p_org;
    DELETE FROM public.mon_eval e WHERE e.org_id = p_org;
  END IF;
  RETURN (SELECT count(*) FROM public.mon_results x WHERE x.org_id = p_org) + (SELECT count(*) FROM public.mon_periods x WHERE x.org_id = p_org);
END
$$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.privilege_violations()) THEN
    RAISE EXCEPTION 'privilege_violations() is not empty after 0064: %', (SELECT string_agg(v, '; ') FROM public.privilege_violations() v);
  END IF;
END
$$;

NOTIFY pgrst, 'reload schema';

COMMIT;
