-- Package M-1 (Release 2): central IT monitoring (docs/drishti/central-monitoring.md). Builds on E-1 (endpoints, agent evidence), the
-- Release 1 monitor (assets, locations, recorders, asset_dependencies, locations.uplink_asset_id) and the worker lease (P2-7).
--
--  1. Checks (mon_checks): per device and kind (reachability, agent check-in, disk free, pending restart, patch age, certificate expiry,
--     NVR recording health), each with its interval, timeout, freshness window, hysteresis (failures to open, successes to close) and
--     bounded parameters. A check runs only when an administrator ENABLED it (real devices are contacted only then).
--  2. Evidence and state: mon_check_state (the state machine's row per check), mon_results (bounded history), mon_device_state (the
--     evaluated state of every device: OK / NOT OK / UNKNOWN / STALE, cause, reason, evidence time, "suppressed by" root, maintenance),
--     mon_periods (the shown state over time, for availability), mon_eval / mon_eval_gaps (when the evaluation ran; silences are unknown
--     time), mon_incidents (one open incident per root cause; held during a maintenance window and re-evaluated at its end).
--  3. Maintenance windows (mon_windows): zone-explicit (IANA time zone stored), one-off or weekly, scoped to a location, a device (with
--     its dependants or not), a cluster or a region; created and cancelled by an administrator with a fresh sign-in; expire by themselves.
--  4. Dependencies: the existing asset_dependencies (kind 'network') and the location uplink; mon_dependency_set changes a device's parent
--     as the person, refusing cycles (also through location uplinks).
--  5. The worker (monitor_worker): mon_worker_orgs / _snapshot / _apply / _prune, every one fenced (worker_fence). The evaluation itself
--     runs in the worker (lib/central: pure state machine and correlation); the database stores it in one transaction.
--  6. People (authenticated, as the person): row-level security on every table by the IT view (it.inventory.view / it.monitoring.view;
--     camera rights give nothing); mon_dashboard and mon_windows_list read through it; changes (mon_check_save, mon_dependency_set,
--     mon_window_create, mon_window_cancel) need an administrative role AND admin.inventory at the scope (MFA as the session has it) AND a
--     sign-in within the hour, and are audited.
--  7. privilege_violations() extended: the new tables are written by the database only; the person / worker / internal functions are
--     pinned to their callers. agent_service gets nothing new; monitor_worker gets no table.
--
-- SECURITY DEFINER functions use SET search_path = '' with qualified names; explicit REVOKE / GRANT on every new function.
-- Rollback: supabase/rollback/20261021000061_m1_central_monitoring_rollback.sql (dry run: -v drishti_dry_run=1).

BEGIN;

-- ── 1. Tables ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
CREATE TABLE public.mon_checks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  asset_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('reachability', 'agent_heartbeat', 'disk_free', 'pending_reboot', 'patch_age', 'cert_expiry', 'recording_health')),
  enabled boolean NOT NULL DEFAULT false,
  interval_sec integer NOT NULL CHECK (interval_sec BETWEEN 30 AND 86400),
  timeout_ms integer NOT NULL CHECK (timeout_ms BETWEEN 500 AND 30000),
  freshness_sec integer NOT NULL CHECK (freshness_sec BETWEEN 60 AND 604800),
  open_after smallint NOT NULL CHECK (open_after BETWEEN 1 AND 10),
  close_after smallint NOT NULL CHECK (close_after BETWEEN 1 AND 10),
  params jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(params) = 'object' AND pg_column_size(params) <= 2048),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT mon_checks_asset_fk FOREIGN KEY (asset_id, org_id) REFERENCES public.assets(id, org_id) ON DELETE CASCADE,
  CONSTRAINT mon_checks_one_per_kind UNIQUE (asset_id, kind),
  CONSTRAINT mon_checks_timeout CHECK (timeout_ms < interval_sec * 1000),
  CONSTRAINT mon_checks_freshness CHECK (freshness_sec >= interval_sec)
);
CREATE INDEX mon_checks_org_idx ON public.mon_checks (org_id) WHERE enabled;
COMMENT ON TABLE public.mon_checks IS 'M-1: the checks of a device (enabled by an administrator; nothing is contacted otherwise).';

CREATE TABLE public.mon_check_state (
  check_id uuid PRIMARY KEY REFERENCES public.mon_checks(id) ON DELETE CASCADE,
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  asset_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'unknown' CHECK (state IN ('ok', 'not_ok', 'unknown')),
  reason text NOT NULL DEFAULT 'Never checked.' CHECK (length(reason) <= 500),
  evidence_at timestamptz,
  state_since timestamptz,
  consecutive_fail integer NOT NULL DEFAULT 0 CHECK (consecutive_fail >= 0),
  consecutive_ok integer NOT NULL DEFAULT 0 CHECK (consecutive_ok >= 0),
  last_outcome text CHECK (last_outcome IS NULL OR last_outcome IN ('pass', 'fail', 'error')),
  last_detail text CHECK (last_detail IS NULL OR length(last_detail) <= 300),
  last_run_at timestamptz,
  next_due_at timestamptz NOT NULL DEFAULT now(),
  backoff smallint NOT NULL DEFAULT 0 CHECK (backoff BETWEEN 0 AND 10),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT mon_check_state_asset_fk FOREIGN KEY (asset_id, org_id) REFERENCES public.assets(id, org_id) ON DELETE CASCADE
);
CREATE INDEX mon_check_state_org_idx ON public.mon_check_state (org_id, asset_id);

CREATE TABLE public.mon_results (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  check_id uuid NOT NULL REFERENCES public.mon_checks(id) ON DELETE CASCADE,
  asset_id uuid NOT NULL,
  at timestamptz NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('pass', 'fail', 'error')),
  detail text NOT NULL CHECK (length(detail) <= 300),
  duration_ms integer NOT NULL DEFAULT 0 CHECK (duration_ms BETWEEN 0 AND 600000),
  CONSTRAINT mon_results_asset_fk FOREIGN KEY (asset_id, org_id) REFERENCES public.assets(id, org_id) ON DELETE CASCADE
);
CREATE INDEX mon_results_check_idx ON public.mon_results (check_id, at DESC);
CREATE INDEX mon_results_at_idx ON public.mon_results (at);
COMMENT ON TABLE public.mon_results IS 'M-1: evidence history, bounded (7 days, newest 300 per check; mon_worker_prune).';

CREATE TABLE public.mon_device_state (
  asset_id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  location_id uuid,
  state text NOT NULL CHECK (state IN ('ok', 'not_ok', 'unknown', 'stale')),
  display text NOT NULL CHECK (display IN ('ok', 'not_ok', 'unknown', 'stale', 'maintenance')),
  cause text NOT NULL CHECK (cause IN ('none', 'host', 'agent', 'check', 'parent', 'no_checks')),
  reason text NOT NULL CHECK (length(reason) <= 1000),
  evidence_at timestamptz,
  fresh_until timestamptz,
  state_since timestamptz NOT NULL DEFAULT now(),
  suppressed_by uuid,
  suppressed_via uuid,
  maintenance_window_id uuid,
  checks jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(checks) = 'array' AND pg_column_size(checks) <= 16384),
  evaluated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT mon_device_state_asset_fk FOREIGN KEY (asset_id, org_id) REFERENCES public.assets(id, org_id) ON DELETE CASCADE,
  CONSTRAINT mon_device_state_suppressed CHECK ((cause = 'parent') = (suppressed_by IS NOT NULL))
);
CREATE INDEX mon_device_state_org_idx ON public.mon_device_state (org_id, display);
CREATE INDEX mon_device_state_location_idx ON public.mon_device_state (org_id, location_id);
CREATE INDEX mon_device_state_root_idx ON public.mon_device_state (suppressed_by) WHERE suppressed_by IS NOT NULL;

CREATE TABLE public.mon_periods (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  asset_id uuid NOT NULL,
  location_id uuid,
  state text NOT NULL CHECK (state IN ('ok', 'not_ok', 'unknown', 'stale', 'maintenance')),
  started_at timestamptz NOT NULL,
  ended_at timestamptz,
  CONSTRAINT mon_periods_asset_fk FOREIGN KEY (asset_id, org_id) REFERENCES public.assets(id, org_id) ON DELETE CASCADE,
  CONSTRAINT mon_periods_order CHECK (ended_at IS NULL OR ended_at >= started_at)
);
CREATE UNIQUE INDEX mon_periods_one_open ON public.mon_periods (asset_id) WHERE ended_at IS NULL;
CREATE INDEX mon_periods_asset_idx ON public.mon_periods (asset_id, started_at);
CREATE INDEX mon_periods_org_idx ON public.mon_periods (org_id, location_id, started_at);
COMMENT ON TABLE public.mon_periods IS 'M-1: the shown state of each device over time (availability); bounded to 90 days after a period ends.';

CREATE TABLE public.mon_eval (
  org_id uuid PRIMARY KEY REFERENCES public.organizations(id) ON DELETE CASCADE,
  last_evaluated_at timestamptz NOT NULL,
  lease_name text,
  fencing_token bigint,
  counts jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE TABLE public.mon_eval_gaps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  gap_from timestamptz NOT NULL,
  gap_to timestamptz NOT NULL,
  CONSTRAINT mon_eval_gaps_order CHECK (gap_to > gap_from)
);
CREATE INDEX mon_eval_gaps_org_idx ON public.mon_eval_gaps (org_id, gap_to);
COMMENT ON TABLE public.mon_eval_gaps IS 'M-1: times the central evaluation did not run (more than 3 minutes between two): unknown time in availability.';

CREATE TABLE public.mon_incidents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  root_asset_id uuid NOT NULL,
  location_id uuid,
  cause text NOT NULL CHECK (cause IN ('host', 'agent', 'check')),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  opened_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  close_reason text CHECK (close_reason IS NULL OR close_reason IN ('recovered', 'merged', 'removed')),
  merged_into uuid,
  -- alerting: raised (alerted_at); held: raised inside a maintenance window, re-evaluated at its end; none: closed without ever alerting.
  alert text NOT NULL CHECK (alert IN ('alerting', 'held', 'none')),
  alerted_at timestamptz,
  held_window_id uuid,
  released_at timestamptz,
  affected_count integer NOT NULL DEFAULT 0 CHECK (affected_count >= 0),
  camera_count integer NOT NULL DEFAULT 0 CHECK (camera_count >= 0),
  affected_sample jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(affected_sample) = 'array' AND jsonb_array_length(affected_sample) <= 50),
  CONSTRAINT mon_incidents_asset_fk FOREIGN KEY (root_asset_id, org_id) REFERENCES public.assets(id, org_id) ON DELETE CASCADE,
  CONSTRAINT mon_incidents_closed CHECK ((status = 'closed') = (closed_at IS NOT NULL) AND (status = 'closed') = (close_reason IS NOT NULL)),
  CONSTRAINT mon_incidents_alerted CHECK ((alert = 'alerting') = (alerted_at IS NOT NULL))
);
CREATE UNIQUE INDEX mon_incidents_one_open ON public.mon_incidents (root_asset_id) WHERE status = 'open';
CREATE INDEX mon_incidents_org_idx ON public.mon_incidents (org_id, status, opened_at DESC);
COMMENT ON TABLE public.mon_incidents IS 'M-1: one open incident per root cause (the store package A-1 builds alerts, acknowledgement and reports on).';

CREATE TABLE public.mon_windows (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  scope_kind text NOT NULL CHECK (scope_kind IN ('asset', 'location', 'cluster', 'region')),
  scope_id uuid NOT NULL,
  include_dependants boolean NOT NULL DEFAULT false,
  timezone text NOT NULL CHECK (length(timezone) BETWEEN 1 AND 64),
  kind text NOT NULL CHECK (kind IN ('once', 'weekly')),
  starts_at timestamptz,
  ends_at timestamptz,
  weekdays smallint[],
  start_time time,
  duration_minutes integer CHECK (duration_minutes IS NULL OR duration_minutes BETWEEN 1 AND 1440),
  valid_from date,
  valid_until date,
  expires_at timestamptz NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 300),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  cancelled_at timestamptz,
  cancelled_by uuid,
  CONSTRAINT mon_windows_once CHECK (kind <> 'once' OR (starts_at IS NOT NULL AND ends_at > starts_at AND ends_at - starts_at <= interval '7 days')),
  CONSTRAINT mon_windows_weekly CHECK (kind <> 'weekly' OR (weekdays IS NOT NULL AND cardinality(weekdays) BETWEEN 1 AND 7 AND weekdays <@ ARRAY[1,2,3,4,5,6,7]::smallint[]
                                       AND start_time IS NOT NULL AND duration_minutes IS NOT NULL AND valid_from IS NOT NULL AND valid_until >= valid_from
                                       AND valid_until - valid_from <= 366)),
  CONSTRAINT mon_windows_dependants CHECK (NOT include_dependants OR scope_kind = 'asset'),
  CONSTRAINT mon_windows_cancelled CHECK ((cancelled_at IS NULL) = (cancelled_by IS NULL))
);
CREATE INDEX mon_windows_org_idx ON public.mon_windows (org_id, expires_at);
COMMENT ON TABLE public.mon_windows IS 'M-1: maintenance windows (time zone stored); alerts held inside, re-evaluated at the end; expire by themselves.';

-- ── 2. Row-level security and grants ───────────────────────────────────────────────────────────────────────────────────────────────────
ALTER TABLE public.mon_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mon_check_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mon_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mon_device_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mon_periods ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mon_eval ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mon_eval_gaps ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mon_incidents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mon_windows ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.mon_checks, public.mon_check_state, public.mon_results, public.mon_device_state, public.mon_periods, public.mon_eval,
  public.mon_eval_gaps, public.mon_incidents, public.mon_windows
FROM PUBLIC, anon, authenticated, service_role, app_web, media_service, monitor_worker, video_gateway, agent_service, fleet_signer;
GRANT SELECT ON public.mon_checks, public.mon_check_state, public.mon_results, public.mon_device_state, public.mon_periods, public.mon_eval,
  public.mon_eval_gaps, public.mon_incidents, public.mon_windows TO authenticated, service_role;

/** Whether the caller has the IT view of a window's scope (clusters and regions: of any location under them). */
CREATE FUNCTION public.mon_window_visible(p_kind text, p_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT CASE p_kind
    WHEN 'asset' THEN p_id IN (SELECT public.it_view_asset_ids())
    WHEN 'location' THEN p_id IN (SELECT public.it_view_location_ids())
    WHEN 'cluster' THEN EXISTS (SELECT 1 FROM public.locations l WHERE l.cluster_id = p_id AND l.id IN (SELECT public.it_view_location_ids()))
    WHEN 'region' THEN EXISTS (SELECT 1 FROM public.locations l JOIN public.clusters c ON c.id = l.cluster_id
                               WHERE c.region_id = p_id AND l.id IN (SELECT public.it_view_location_ids()))
    ELSE false END
$$;

CREATE POLICY mon_checks_select ON public.mon_checks FOR SELECT TO authenticated
  USING (org_id = (SELECT public.current_org_id()) AND asset_id IN (SELECT public.it_view_asset_ids()));
CREATE POLICY mon_check_state_select ON public.mon_check_state FOR SELECT TO authenticated
  USING (org_id = (SELECT public.current_org_id()) AND asset_id IN (SELECT public.it_view_asset_ids()));
CREATE POLICY mon_results_select ON public.mon_results FOR SELECT TO authenticated
  USING (org_id = (SELECT public.current_org_id()) AND asset_id IN (SELECT public.it_view_asset_ids()));
CREATE POLICY mon_device_state_select ON public.mon_device_state FOR SELECT TO authenticated
  USING (org_id = (SELECT public.current_org_id()) AND asset_id IN (SELECT public.it_view_asset_ids()));
CREATE POLICY mon_periods_select ON public.mon_periods FOR SELECT TO authenticated
  USING (org_id = (SELECT public.current_org_id()) AND asset_id IN (SELECT public.it_view_asset_ids()));
CREATE POLICY mon_incidents_select ON public.mon_incidents FOR SELECT TO authenticated
  USING (org_id = (SELECT public.current_org_id()) AND root_asset_id IN (SELECT public.it_view_asset_ids()));
CREATE POLICY mon_eval_select ON public.mon_eval FOR SELECT TO authenticated
  USING (org_id = (SELECT public.current_org_id()) AND EXISTS (SELECT 1 FROM public.it_view_asset_ids()));
CREATE POLICY mon_eval_gaps_select ON public.mon_eval_gaps FOR SELECT TO authenticated
  USING (org_id = (SELECT public.current_org_id()) AND EXISTS (SELECT 1 FROM public.it_view_asset_ids()));
CREATE POLICY mon_windows_select ON public.mon_windows FOR SELECT TO authenticated
  USING (org_id = (SELECT public.current_org_id()) AND public.mon_window_visible(scope_kind, scope_id));

-- ── 3. Maintenance window arithmetic ───────────────────────────────────────────────────────────────────────────────────────────────────
/**
 * Whether a window is active at p_at. Weekly windows are computed in their OWN time zone: the local date of p_at and the two days before
 * it (a window of up to 24 hours may have started the day before; a third day covers the jump of a daylight-saving change), each a
 * weekday of the window inside its validity, start at local time start_time, converted with AT TIME ZONE (daylight saving included).
 */
CREATE FUNCTION public.mon_window_active(p_kind text, p_tz text, p_starts timestamptz, p_ends timestamptz, p_weekdays smallint[], p_start time,
                                         p_minutes integer, p_from date, p_until date, p_at timestamptz) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT CASE WHEN p_kind = 'once' THEN p_at >= p_starts AND p_at < p_ends
    ELSE EXISTS (
      SELECT 1 FROM (VALUES (0), (1), (2)) v(back)
      CROSS JOIN LATERAL (SELECT ((p_at AT TIME ZONE p_tz)::date - v.back) AS d) x
      WHERE x.d BETWEEN p_from AND p_until
        AND extract(isodow FROM x.d)::smallint = ANY (p_weekdays)
        AND p_at >= ((x.d + p_start) AT TIME ZONE p_tz)
        AND p_at < ((x.d + p_start) AT TIME ZONE p_tz) + make_interval(mins => p_minutes))
    END
$$;

/** The devices a scope covers (enabled, not archived). */
CREATE FUNCTION public.mon_scope_assets(p_org uuid, p_kind text, p_id uuid) RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT a.id FROM public.assets a
  LEFT JOIN public.locations l ON l.id = a.location_id
  LEFT JOIN public.clusters c ON c.id = l.cluster_id
  WHERE a.org_id = p_org AND a.archived_at IS NULL
    AND CASE p_kind WHEN 'asset' THEN a.id = p_id WHEN 'location' THEN a.location_id = p_id WHEN 'cluster' THEN l.cluster_id = p_id
                    WHEN 'region' THEN c.region_id = p_id ELSE false END
$$;

-- ── 4. The person's checks ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
/** The caller as an acting administrator: active, own password, administrative role. Returns the organisation. */
CREATE FUNCTION public.mon_caller_admin() RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_org uuid;
  v_role public.user_role;
BEGIN
  SELECT p.org_id, p.role INTO v_org, v_role FROM public.profiles p
  WHERE p.id = (SELECT auth.uid()) AND p.is_active AND NOT p.must_reset_password;
  IF v_org IS NULL OR v_role NOT IN ('admin', 'platform_owner') THEN
    RAISE EXCEPTION 'only an administrator may change monitoring' USING ERRCODE = '42501';
  END IF;
  RETURN v_org;
END
$$;

/** admin.inventory at the scope (as the person, MFA as the session has it) and a sign-in within the hour. */
CREATE FUNCTION public.mon_require_manage(p_kind text, p_id uuid) RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_at timestamptz := public.fleet_caller_signed_in_at();
BEGIN
  IF NOT public.has_capability_for_user((SELECT auth.uid()), 'admin.inventory', p_kind, p_id, public.access_caller_aal2()) THEN
    RAISE EXCEPTION 'you do not hold admin.inventory for this' USING ERRCODE = '42501';
  END IF;
  IF v_at IS NULL OR v_at < now() - interval '60 minutes' THEN
    RAISE EXCEPTION 'confirm your sign-in again before changing monitoring' USING ERRCODE = '42501';
  END IF;
END
$$;

/** Whether the caller could change monitoring at all (administrative role and admin.inventory for the organisation): for the screens. */
CREATE FUNCTION public.mon_may_manage() RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_role public.user_role;
BEGIN
  SELECT p.role INTO v_role FROM public.profiles p WHERE p.id = (SELECT auth.uid()) AND p.is_active AND NOT p.must_reset_password;
  RETURN v_role IN ('admin', 'platform_owner') AND EXISTS (
    SELECT 1 FROM public.access_grants_of((SELECT auth.uid()), now(), false, public.access_caller_aal2()) g WHERE g.capability = 'admin.inventory');
END
$$;

/**
 * Creates or changes the check of one kind on one device. Bounds as in lib/central/types.ts. Enabling a network check is what lets the
 * worker contact the device. Audited (mon_check_saved).
 */
CREATE FUNCTION public.mon_check_save(p_asset uuid, p_kind text, p_enabled boolean, p_interval_sec integer, p_timeout_ms integer,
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
  PERFORM public.mon_require_manage('asset', p_asset);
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
     OR p_timeout_ms >= p_interval_sec * 1000 OR p_freshness_sec IS NULL OR p_freshness_sec NOT BETWEEN 60 AND 604800 OR p_freshness_sec < p_interval_sec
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

/**
 * Sets (or with p_parent NULL clears) the network parent of a device: one explicit parent, replacing the earlier one. Refuses a cycle,
 * also one closed through location uplinks (a device without an explicit parent depends on its location's uplink). Audited.
 */
CREATE FUNCTION public.mon_dependency_set(p_child uuid, p_parent uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_org uuid := public.mon_caller_admin();
  v_user uuid := (SELECT auth.uid());
  v_old uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.assets a WHERE a.id = p_child AND a.org_id = v_org AND a.archived_at IS NULL) THEN
    RAISE EXCEPTION 'device not found' USING ERRCODE = 'P0002';
  END IF;
  PERFORM public.mon_require_manage('asset', p_child);
  IF p_parent IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM public.assets a WHERE a.id = p_parent AND a.org_id = v_org AND a.archived_at IS NULL) THEN
      RAISE EXCEPTION 'parent device not found' USING ERRCODE = 'P0002';
    END IF;
    PERFORM public.mon_require_manage('asset', p_parent);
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

/**
 * Creates a maintenance window as the person. Once: [starts_at, ends_at), at most 7 days, not entirely in the past. Weekly: weekdays
 * (1 = Monday) at a local start time for a duration, valid between two local dates (at most 366 days apart). The time zone is an IANA
 * name and is stored. At most 500 open windows per organisation. Audited (mon_window_created).
 */
CREATE FUNCTION public.mon_window_create(p_scope_kind text, p_scope_id uuid, p_include_dependants boolean, p_timezone text, p_kind text,
                                         p_starts_at timestamptz, p_ends_at timestamptz, p_weekdays smallint[], p_start_time time,
                                         p_duration_minutes integer, p_valid_from date, p_valid_until date, p_reason text)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_org uuid := public.mon_caller_admin();
  v_user uuid := (SELECT auth.uid());
  v_expires timestamptz;
  v_id uuid;
BEGIN
  IF p_scope_kind NOT IN ('asset', 'location', 'cluster', 'region') THEN RAISE EXCEPTION 'scope' USING ERRCODE = '22023'; END IF;
  IF NOT (CASE p_scope_kind
       WHEN 'asset' THEN EXISTS (SELECT 1 FROM public.assets a WHERE a.id = p_scope_id AND a.org_id = v_org AND a.archived_at IS NULL)
       WHEN 'location' THEN EXISTS (SELECT 1 FROM public.locations l WHERE l.id = p_scope_id AND l.org_id = v_org AND l.archived_at IS NULL)
       WHEN 'cluster' THEN EXISTS (SELECT 1 FROM public.clusters c WHERE c.id = p_scope_id AND c.org_id = v_org AND c.archived_at IS NULL)
       ELSE EXISTS (SELECT 1 FROM public.regions r WHERE r.id = p_scope_id AND r.org_id = v_org) END) THEN
    RAISE EXCEPTION 'scope not found' USING ERRCODE = 'P0002';
  END IF;
  PERFORM public.mon_require_manage(p_scope_kind, p_scope_id);
  IF coalesce(p_include_dependants, false) AND p_scope_kind <> 'asset' THEN
    RAISE EXCEPTION 'dependants can be included for a device only' USING ERRCODE = '22023';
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

/** Ends a window now (as the person, admin.inventory at its scope). Incidents held by it are re-evaluated at the next tick. Audited. */
CREATE FUNCTION public.mon_window_cancel(p_id uuid, p_note text DEFAULT NULL) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_org uuid := public.mon_caller_admin();
  v_user uuid := (SELECT auth.uid());
  w public.mon_windows;
BEGIN
  SELECT * INTO w FROM public.mon_windows x WHERE x.id = p_id AND x.org_id = v_org FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'window not found' USING ERRCODE = 'P0002'; END IF;
  PERFORM public.mon_require_manage(w.scope_kind, w.scope_id);
  IF w.cancelled_at IS NOT NULL OR w.expires_at <= now() THEN RAISE EXCEPTION 'this window is already over' USING ERRCODE = 'P0001'; END IF;
  IF p_note IS NOT NULL AND length(p_note) > 300 THEN RAISE EXCEPTION 'the note is too long' USING ERRCODE = '22023'; END IF;
  UPDATE public.mon_windows x SET cancelled_at = now(), cancelled_by = v_user, expires_at = least(x.expires_at, now()) WHERE x.id = p_id;
  INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
  VALUES (v_org, v_user, 'mon_window_cancelled', 'mon_window', p_id,
          jsonb_build_object('scope_kind', w.scope_kind, 'scope_id', w.scope_id, 'reason', w.reason, 'note', p_note));
  RETURN true;
END
$$;

-- ── 5. Reads as the person (SECURITY INVOKER: row-level security decides) ──────────────────────────────────────────────────────────────
/**
 * The Device Dashboard's central monitoring section: counts per shown state and one page of devices (at most 500), worst first. The
 * shown state is decided HERE at read time too: a device never evaluated is UNKNOWN; when the evaluation itself has not run for 3
 * minutes every device is STALE (the monitoring is not running); an OK / NOT OK whose evidence is past its freshness is STALE.
 */
CREATE FUNCTION public.mon_dashboard(p_state text DEFAULT NULL, p_location uuid DEFAULT NULL, p_limit integer DEFAULT 200, p_offset integer DEFAULT 0)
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

/** The uplink device of a location (its implicit network parent), for callers with the IT view of that location; NULL otherwise. */
CREATE FUNCTION public.mon_location_uplink(p_location uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT l.uplink_asset_id FROM public.locations l
  WHERE l.id = p_location AND l.org_id = public.current_org_id() AND l.id IN (SELECT public.it_view_location_ids())
$$;

/** Maintenance windows the caller may see, with whether each is active now (computed in its own time zone). */
CREATE FUNCTION public.mon_windows_list(p_include_ended boolean DEFAULT false)
RETURNS TABLE (id uuid, scope_kind text, scope_id uuid, include_dependants boolean, timezone text, kind text, starts_at timestamptz, ends_at timestamptz,
               weekdays smallint[], start_time time, duration_minutes integer, valid_from date, valid_until date, expires_at timestamptz,
               reason text, created_by uuid, created_at timestamptz, cancelled_at timestamptz, active_now boolean)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT w.id, w.scope_kind, w.scope_id, w.include_dependants, w.timezone, w.kind, w.starts_at, w.ends_at, w.weekdays, w.start_time, w.duration_minutes,
         w.valid_from, w.valid_until, w.expires_at, w.reason, w.created_by, w.created_at, w.cancelled_at,
         w.cancelled_at IS NULL AND public.mon_window_active(w.kind, w.timezone, w.starts_at, w.ends_at, w.weekdays, w.start_time, w.duration_minutes,
                                                             w.valid_from, w.valid_until, now())
  FROM public.mon_windows w
  WHERE coalesce(p_include_ended, false) OR (w.cancelled_at IS NULL AND w.expires_at > now())
  ORDER BY w.expires_at DESC, w.id
  LIMIT 1000
$$;

-- ── 6. The worker (monitor_worker; every function fenced) ──────────────────────────────────────────────────────────────────────────────
/** Organisations with enabled checks, or with evaluated devices or open incidents left to settle. */
CREATE FUNCTION public.mon_worker_orgs(p_lease_name text, p_fencing_token bigint) RETURNS uuid[]
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM public.worker_fence(p_lease_name, p_fencing_token);
  RETURN ARRAY(SELECT DISTINCT x FROM (
    SELECT c.org_id AS x FROM public.mon_checks c WHERE c.enabled
    UNION SELECT d.org_id FROM public.mon_device_state d
    UNION SELECT i.org_id FROM public.mon_incidents i WHERE i.status = 'open') u ORDER BY x);
END
$$;

/** Everything one evaluation of an organisation needs (see lib/central/worker.ts Snapshot). */
CREATE FUNCTION public.mon_worker_snapshot(p_lease_name text, p_fencing_token bigint, p_org uuid) RETURNS jsonb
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
                                          'checks', d.checks))
      FROM public.mon_device_state d WHERE d.org_id = p_org), '[]'::jsonb),
    'maintenance', coalesce((
      SELECT jsonb_agg(jsonb_build_object('asset', s.x, 'window', w.id, 'dep', w.include_dependants))
      FROM public.mon_windows w CROSS JOIN LATERAL public.mon_scope_assets(p_org, w.scope_kind, w.scope_id) s(x)
      WHERE w.org_id = p_org AND w.cancelled_at IS NULL AND w.expires_at > v_now
        AND public.mon_window_active(w.kind, w.timezone, w.starts_at, w.ends_at, w.weekdays, w.start_time, w.duration_minutes, w.valid_from, w.valid_until, v_now)), '[]'::jsonb),
    'incidents', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', i.id, 'root', i.root_asset_id, 'alert', i.alert, 'affected', i.affected_count, 'cams', i.camera_count,
                                          'title', i.title, 'cause', i.cause))
      FROM public.mon_incidents i WHERE i.org_id = p_org AND i.status = 'open'), '[]'::jsonb));
END
$$;

/**
 * Stores one evaluation (see lib/central/worker.ts buildPayload) in one transaction: results, check states, changed devices with their
 * state periods, removed devices, incident changes, the evaluation time and a gap when the previous evaluation is more than 3 minutes
 * old. Every id is checked against the organisation; anything of another organisation is ignored.
 */
CREATE FUNCTION public.mon_worker_apply(p_lease_name text, p_fencing_token bigint, p_org uuid, p_payload jsonb) RETURNS jsonb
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
  SELECT coalesce(jsonb_agg(jsonb_build_object('a', x.a, 'loc', x.loc, 'display', x.display)), '[]'::jsonb) INTO v_chg
  FROM jsonb_to_recordset(coalesce(p_payload->'devices', '[]'::jsonb)) AS x(a uuid, loc uuid, display text)
  JOIN public.assets a ON a.id = x.a AND a.org_id = p_org
  LEFT JOIN public.mon_device_state d ON d.asset_id = x.a
  WHERE d.display IS DISTINCT FROM x.display;
  UPDATE public.mon_periods p SET ended_at = v_now FROM jsonb_to_recordset(v_chg) AS c(a uuid) WHERE p.asset_id = c.a AND p.ended_at IS NULL;
  INSERT INTO public.mon_periods (org_id, asset_id, location_id, state, started_at)
  SELECT p_org, c.a, c.loc, c.display, v_now FROM jsonb_to_recordset(v_chg) AS c(a uuid, loc uuid, display text);

  INSERT INTO public.mon_device_state AS d (asset_id, org_id, location_id, state, display, cause, reason, evidence_at, fresh_until, state_since,
                                           suppressed_by, suppressed_via, maintenance_window_id, checks, evaluated_at)
  SELECT x.a, p_org, x.loc, x.state, x.display, x.cause, left(coalesce(x.reason, ''), 1000), x.ev, x.fu, v_now, x.sb, x.via, x.mw,
         CASE WHEN jsonb_typeof(x.checks) = 'array' THEN x.checks ELSE '[]'::jsonb END, v_now
  FROM jsonb_to_recordset(coalesce(p_payload->'devices', '[]'::jsonb))
       AS x(a uuid, loc uuid, state text, display text, cause text, reason text, ev timestamptz, fu timestamptz, sb uuid, via uuid, mw uuid, checks jsonb)
  JOIN public.assets a ON a.id = x.a AND a.org_id = p_org
  ON CONFLICT (asset_id) DO UPDATE SET location_id = EXCLUDED.location_id, state = EXCLUDED.state, display = EXCLUDED.display, cause = EXCLUDED.cause,
    reason = EXCLUDED.reason, evidence_at = EXCLUDED.evidence_at, fresh_until = EXCLUDED.fresh_until,
    state_since = CASE WHEN d.state = EXCLUDED.state AND d.display = EXCLUDED.display THEN d.state_since ELSE EXCLUDED.state_since END,
    suppressed_by = EXCLUDED.suppressed_by, suppressed_via = EXCLUDED.suppressed_via, maintenance_window_id = EXCLUDED.maintenance_window_id,
    checks = EXCLUDED.checks, evaluated_at = EXCLUDED.evaluated_at;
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

  INSERT INTO public.mon_eval AS e (org_id, last_evaluated_at, lease_name, fencing_token, counts)
  VALUES (p_org, v_now, p_lease_name, p_fencing_token,
          jsonb_build_object('results', v_results, 'checks', v_checks, 'devices', v_devices, 'opened', v_open, 'closed', v_closed, 'released', v_released))
  ON CONFLICT (org_id) DO UPDATE SET last_evaluated_at = EXCLUDED.last_evaluated_at, lease_name = EXCLUDED.lease_name,
    fencing_token = EXCLUDED.fencing_token, counts = EXCLUDED.counts;
  RETURN jsonb_build_object('results', v_results, 'checks', v_checks, 'devices', v_devices, 'removed', cardinality(v_removed),
                            'opened', v_open, 'closed', v_closed, 'released', v_released);
END
$$;

/**
 * Bounded retention (p_org NULL: every organisation): results older than 7 days or beyond the newest 300 of their check; periods ended
 * more than 90 days ago; closed incidents after 180 days; windows over for 90 days; evaluation gaps after 90 days.
 */
CREATE FUNCTION public.mon_worker_prune(p_lease_name text, p_fencing_token bigint, p_org uuid DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_a integer; v_b integer; v_c integer; v_d integer; v_e integer; v_f integer;
BEGIN
  PERFORM public.worker_fence(p_lease_name, p_fencing_token);
  DELETE FROM public.mon_results r WHERE (p_org IS NULL OR r.org_id = p_org) AND r.at < now() - interval '7 days';
  GET DIAGNOSTICS v_a = ROW_COUNT;
  DELETE FROM public.mon_results r WHERE r.id IN (
    SELECT z.id FROM (SELECT x.id, row_number() OVER (PARTITION BY x.check_id ORDER BY x.at DESC, x.id) AS rn
                      FROM public.mon_results x WHERE p_org IS NULL OR x.org_id = p_org) z WHERE z.rn > 300);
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

-- ── 7. Test helper (service key, test organisations only) ───────────────────────────────────────────────────────────────────────────────
/** Moves an organisation's monitoring history p_seconds into the past (retention and staleness tests). Test organisations only. */
CREATE FUNCTION public.mon_age_test(p_org uuid, p_seconds integer) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v interval := make_interval(secs => p_seconds);
BEGIN
  PERFORM public.test_org_require(p_org, true);
  UPDATE public.mon_results SET at = at - v WHERE org_id = p_org;
  UPDATE public.mon_periods SET started_at = started_at - v, ended_at = ended_at - v WHERE org_id = p_org;
  UPDATE public.mon_incidents SET opened_at = opened_at - v, closed_at = closed_at - v, alerted_at = alerted_at - v WHERE org_id = p_org;
  UPDATE public.mon_windows SET created_at = created_at - v, expires_at = expires_at - v, starts_at = starts_at - v, ends_at = ends_at - v,
    cancelled_at = cancelled_at - v WHERE org_id = p_org;
  UPDATE public.mon_eval_gaps SET gap_from = gap_from - v, gap_to = gap_to - v WHERE org_id = p_org;
  UPDATE public.mon_eval SET last_evaluated_at = last_evaluated_at - v WHERE org_id = p_org;
  UPDATE public.mon_check_state SET evidence_at = evidence_at - v, last_run_at = last_run_at - v, next_due_at = next_due_at - v WHERE org_id = p_org;
  UPDATE public.mon_device_state SET evidence_at = evidence_at - v, fresh_until = fresh_until - v, evaluated_at = evaluated_at - v WHERE org_id = p_org;
END
$$;

-- ── 8. Privileges ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
REVOKE ALL ON FUNCTION
  public.mon_window_visible(text, uuid), public.mon_window_active(text, text, timestamptz, timestamptz, smallint[], time, integer, date, date, timestamptz),
  public.mon_scope_assets(uuid, text, uuid), public.mon_caller_admin(), public.mon_require_manage(text, uuid), public.mon_may_manage(),
  public.mon_check_save(uuid, text, boolean, integer, integer, integer, integer, integer, jsonb), public.mon_dependency_set(uuid, uuid),
  public.mon_window_create(text, uuid, boolean, text, text, timestamptz, timestamptz, smallint[], time, integer, date, date, text),
  public.mon_window_cancel(uuid, text), public.mon_dashboard(text, uuid, integer, integer), public.mon_windows_list(boolean),
  public.mon_location_uplink(uuid), public.mon_worker_orgs(text, bigint), public.mon_worker_snapshot(text, bigint, uuid), public.mon_worker_apply(text, bigint, uuid, jsonb),
  public.mon_worker_prune(text, bigint, uuid), public.mon_age_test(uuid, integer)
FROM PUBLIC, anon, authenticated, service_role, app_web, media_service, monitor_worker, video_gateway, agent_service, fleet_signer;
GRANT EXECUTE ON FUNCTION
  public.mon_window_visible(text, uuid), public.mon_window_active(text, text, timestamptz, timestamptz, smallint[], time, integer, date, date, timestamptz),
  public.mon_may_manage(), public.mon_check_save(uuid, text, boolean, integer, integer, integer, integer, integer, jsonb), public.mon_dependency_set(uuid, uuid),
  public.mon_window_create(text, uuid, boolean, text, text, timestamptz, timestamptz, smallint[], time, integer, date, date, text),
  public.mon_window_cancel(uuid, text), public.mon_dashboard(text, uuid, integer, integer), public.mon_windows_list(boolean),
  public.mon_location_uplink(uuid)
TO authenticated;
GRANT EXECUTE ON FUNCTION public.mon_worker_orgs(text, bigint), public.mon_worker_snapshot(text, bigint, uuid),
  public.mon_worker_apply(text, bigint, uuid, jsonb), public.mon_worker_prune(text, bigint, uuid) TO monitor_worker;
GRANT EXECUTE ON FUNCTION public.mon_age_test(uuid, integer) TO service_role;
-- mon_scope_assets, mon_caller_admin, mon_require_manage: no grant (internal).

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

REVOKE ALL ON FUNCTION public.privilege_violations()
FROM PUBLIC, anon, authenticated, service_role, app_web, media_service, monitor_worker, video_gateway, agent_service, fleet_signer;
GRANT EXECUTE ON FUNCTION public.privilege_violations() TO service_role;

-- ── 9. Self-check ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.privilege_violations()) THEN
    RAISE EXCEPTION 'privilege_violations() is not empty after 0061: %', (SELECT string_agg(v, '; ') FROM public.privilege_violations() v);
  END IF;
  -- Window arithmetic: a weekly window on Mondays 22:00-02:00 in Asia/Kolkata (UTC+05:30) is active on Monday 23:00 IST and Tuesday
  -- 01:30 IST, not at 02:00 IST; a one-off window is half-open.
  IF NOT public.mon_window_active('weekly', 'Asia/Kolkata', NULL, NULL, ARRAY[1]::smallint[], '22:00', 240, '2026-11-01', '2026-12-31', '2026-11-23 17:30+00')
     OR NOT public.mon_window_active('weekly', 'Asia/Kolkata', NULL, NULL, ARRAY[1]::smallint[], '22:00', 240, '2026-11-01', '2026-12-31', '2026-11-23 20:00+00')
     OR public.mon_window_active('weekly', 'Asia/Kolkata', NULL, NULL, ARRAY[1]::smallint[], '22:00', 240, '2026-11-01', '2026-12-31', '2026-11-23 20:30+00')
     OR public.mon_window_active('once', 'UTC', '2026-11-20 10:00+00', '2026-11-20 11:00+00', NULL, NULL, NULL, NULL, NULL, '2026-11-20 11:00+00')
     OR NOT public.mon_window_active('once', 'UTC', '2026-11-20 10:00+00', '2026-11-20 11:00+00', NULL, NULL, NULL, NULL, NULL, '2026-11-20 10:00+00') THEN
    RAISE EXCEPTION 'mon_window_active self-check failed';
  END IF;
END
$$;

NOTIFY pgrst, 'reload schema';

COMMIT;
