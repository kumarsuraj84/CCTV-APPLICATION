-- Package W-1 (Release 2): wallpaper and screensaver for every Windows user as DESIRED STATE (docs/drishti/wallpaper-screensaver.md).
-- Builds on E-1 (0053/0054): the device identity, agent_auth, the role agent_service.
--
--  1. Tables (all ON DELETE CASCADE from the organisation, the per-endpoint ones also from the endpoint; no API role writes any of them:
--     every change goes through the audited functions below):
--       branding_settings          per organisation: delivery_target_sec (default 60), the check-in interval hint while a rollout is open
--       branding_assets            approved images (png, jpg, bmp; at most 10 MB), versioned (family_id + version), SHA-256, decoded size;
--                                  immutable except the archive mark
--       branding_asset_blobs       the bytes (bytea), read only by the database and the service key, served to an agent only for a hash
--                                  of ITS OWN resolved policy (agent_branding_asset)
--       branding_policies          a policy at ONE scope (organisation, region, cluster, location or one endpoint); one active policy per
--                                  scope (unique index), so precedence ties are impossible
--       branding_policy_versions   immutable published versions (mode default / enforced, wallpaper + style, allow-listed screensaver)
--       branding_endpoint_state    per endpoint: the version it holds and its state (downloading, staged, applied_awaiting_verification,
--                                  configuration_verified, waiting_for_login, policy_conflict, failed; waiting_for_device is computed
--                                  when the endpoint has not fetched the resolved version yet), with reason and timestamps
--       branding_session_state     per endpoint AND Windows user SID (with the last session id): state, reason, drift, attempts, read-back
--       branding_deliveries        the delivery measurement per endpoint and version (published, received, staged, first verified)
--  2. Resolution (branding_resolve_set): explicit endpoint > location > cluster > region > organisation, most specific wins; a policy on
--     an archived location, cluster or region does not apply (the walk continues upwards through the archived node's parents).
--  3. The agent (agent_service): agent_branding_desired (the resolved desired state, and the check-in hint while a rollout is open),
--     agent_branding_asset (the bytes of a hash of its OWN resolved version only), agent_branding_report (its own apply results). Each
--     authenticates the device with agent_auth in its own transaction. No agent path writes a policy, a version or an asset.
--     A session is configuration_verified ONLY when the in-session read-back it reports matches the version's values (checked here:
--     wallpaper file hash from the path, style, screensaver kind, timeout, secure, active); otherwise applied_awaiting_verification.
--  4. Administration (app_web + service_role, administrative role AND admin.inventory covering the policy's scope, branding_check_admin;
--     audited in the same transaction with actor, scope, version and asset hash): branding_asset_create, branding_asset_archive,
--     branding_policy_publish, branding_policy_withdraw, branding_settings_set, branding_effective_preview.
--  5. Viewing (authenticated, as the person): row-level security on the metadata (IT view or admin.inventory) and on the state tables
--     (endpoints of the person's IT view: it_view_asset_ids); branding_status_endpoints / branding_status_sessions resolve and filter
--     through the same sets. Camera rights never give any of this.
--  6. E-1 re-review N-4: a revoked credential presented again is audited at most once a DAY per credential (was hourly), with the count
--     of presentations since the last row (column revoked_presented_count).
--  7. privilege_violations(): the three new agent functions; the branding tables are written by the database only; the blobs are server-only.
--
-- SECURITY DEFINER functions use SET search_path = '' with qualified names; explicit REVOKE / GRANT on every new or replaced function.
-- Rollback: supabase/rollback/20261021000055_w1_branding_rollback.sql (dry run: -v drishti_dry_run=1).

BEGIN;

-- ── 1. Tables ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
CREATE TABLE public.branding_settings (
  org_id uuid PRIMARY KEY REFERENCES public.organizations(id) ON DELETE CASCADE,
  delivery_target_sec integer NOT NULL DEFAULT 60 CHECK (delivery_target_sec BETWEEN 60 AND 3600),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid
);
COMMENT ON TABLE public.branding_settings IS 'W-1: per organisation, the branding delivery target (check-in hint while a rollout is open; measured p50/p95).';

CREATE TABLE public.branding_assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  family_id uuid NOT NULL,
  version integer NOT NULL CHECK (version BETWEEN 1 AND 10000),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  format text NOT NULL CHECK (format IN ('png', 'jpg', 'bmp')),
  width integer NOT NULL CHECK (width BETWEEN 1 AND 16384),
  height integer NOT NULL CHECK (height BETWEEN 1 AND 16384),
  size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 10485760),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  metadata_removed text[] NOT NULL DEFAULT '{}' CHECK (cardinality(metadata_removed) <= 64),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  archived_by uuid,
  CONSTRAINT branding_assets_sha_key UNIQUE (org_id, sha256),
  CONSTRAINT branding_assets_family_version_key UNIQUE (family_id, version),
  CONSTRAINT branding_assets_archived CHECK ((archived_at IS NULL) = (archived_by IS NULL))
);
CREATE INDEX branding_assets_org_idx ON public.branding_assets (org_id, family_id, version DESC);
COMMENT ON TABLE public.branding_assets IS 'W-1: approved wallpaper / slideshow images, versioned, SHA-256 of the stored bytes. Immutable but for the archive mark.';

CREATE TABLE public.branding_asset_blobs (
  asset_id uuid PRIMARY KEY REFERENCES public.branding_assets(id) ON DELETE CASCADE,
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  bytes bytea NOT NULL CHECK (octet_length(bytes) BETWEEN 1 AND 10485760)
);
COMMENT ON TABLE public.branding_asset_blobs IS 'W-1: the image bytes. Read only by the database (agent_branding_asset) and the service key (the signed-in preview route).';

CREATE TABLE public.branding_policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  scope_kind text NOT NULL CHECK (scope_kind IN ('organization', 'region', 'cluster', 'location', 'endpoint')),
  scope_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'withdrawn')),
  current_version_id uuid,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  withdrawn_at timestamptz,
  withdrawn_by uuid,
  withdraw_reason text CHECK (withdraw_reason IS NULL OR length(withdraw_reason) <= 500),
  CONSTRAINT branding_policies_withdrawn CHECK ((status = 'withdrawn') = (withdrawn_at IS NOT NULL)),
  CONSTRAINT branding_policies_org_scope CHECK (scope_kind <> 'organization' OR scope_id = org_id)
);
-- Precedence ties are impossible: at most one active policy per scope.
CREATE UNIQUE INDEX branding_policies_one_per_scope ON public.branding_policies (org_id, scope_kind, scope_id) WHERE status = 'active';
CREATE INDEX branding_policies_org_idx ON public.branding_policies (org_id, status);

CREATE TABLE public.branding_policy_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  policy_id uuid NOT NULL REFERENCES public.branding_policies(id) ON DELETE CASCADE,
  version integer NOT NULL CHECK (version BETWEEN 1 AND 100000),
  mode text NOT NULL CHECK (mode IN ('default', 'enforced')),
  wallpaper_asset_id uuid REFERENCES public.branding_assets(id),
  wallpaper_sha256 text CHECK (wallpaper_sha256 IS NULL OR wallpaper_sha256 ~ '^[0-9a-f]{64}$'),
  wallpaper_format text CHECK (wallpaper_format IS NULL OR wallpaper_format IN ('png', 'jpg', 'bmp')),
  wallpaper_style text CHECK (wallpaper_style IS NULL OR wallpaper_style IN ('fill', 'fit', 'stretch', 'tile', 'centre', 'span')),
  screensaver_saver text CHECK (screensaver_saver IS NULL OR screensaver_saver IN ('blank', 'bubbles', 'mystify', 'ribbons', 'photos')),
  screensaver_timeout_sec integer CHECK (screensaver_timeout_sec IS NULL OR screensaver_timeout_sec BETWEEN 60 AND 7200),
  screensaver_secure boolean,
  -- photos only: [{asset_id, sha256, format, size_bytes}], 1 to 10 images (the branded image folder the Photos saver shows)
  slideshow jsonb CHECK (slideshow IS NULL OR (jsonb_typeof(slideshow) = 'array' AND jsonb_array_length(slideshow) BETWEEN 1 AND 10)),
  note text CHECK (note IS NULL OR length(note) <= 500),
  published_at timestamptz NOT NULL DEFAULT now(),
  published_by uuid NOT NULL,
  CONSTRAINT branding_policy_versions_key UNIQUE (policy_id, version),
  CONSTRAINT branding_policy_versions_wallpaper CHECK (
    (wallpaper_asset_id IS NULL AND wallpaper_sha256 IS NULL AND wallpaper_format IS NULL AND wallpaper_style IS NULL)
    OR (wallpaper_asset_id IS NOT NULL AND wallpaper_sha256 IS NOT NULL AND wallpaper_format IS NOT NULL AND wallpaper_style IS NOT NULL)),
  CONSTRAINT branding_policy_versions_saver CHECK (
    (screensaver_saver IS NULL AND screensaver_timeout_sec IS NULL AND screensaver_secure IS NULL AND slideshow IS NULL)
    OR (screensaver_saver IS NOT NULL AND screensaver_timeout_sec IS NOT NULL AND screensaver_secure IS NOT NULL
        AND (screensaver_saver = 'photos') = (slideshow IS NOT NULL))),
  CONSTRAINT branding_policy_versions_something CHECK (wallpaper_asset_id IS NOT NULL OR screensaver_saver IS NOT NULL)
);
CREATE INDEX branding_policy_versions_policy_idx ON public.branding_policy_versions (policy_id, version DESC);
ALTER TABLE public.branding_policies ADD CONSTRAINT branding_policies_current_fk FOREIGN KEY (current_version_id) REFERENCES public.branding_policy_versions(id);
COMMENT ON TABLE public.branding_policy_versions IS 'W-1: published policy versions. Immutable (trigger branding_immutable): a change is a new version.';

CREATE TABLE public.branding_endpoint_state (
  endpoint_id uuid PRIMARY KEY REFERENCES public.endpoints(asset_id) ON DELETE CASCADE,
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  version_id uuid NOT NULL REFERENCES public.branding_policy_versions(id) ON DELETE CASCADE,
  state text NOT NULL CHECK (state IN ('downloading', 'staged', 'applied_awaiting_verification', 'configuration_verified',
                                       'waiting_for_login', 'policy_conflict', 'failed')),
  reason text CHECK (reason IS NULL OR length(reason) <= 500),
  state_at timestamptz NOT NULL DEFAULT now(),
  received_at timestamptz NOT NULL DEFAULT now(),
  staged_at timestamptz,
  verified_at timestamptz,
  observed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX branding_endpoint_state_org_idx ON public.branding_endpoint_state (org_id, version_id);

CREATE TABLE public.branding_session_state (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  endpoint_id uuid NOT NULL REFERENCES public.endpoints(asset_id) ON DELETE CASCADE,
  version_id uuid NOT NULL REFERENCES public.branding_policy_versions(id) ON DELETE CASCADE,
  -- A Windows account by its SID only (local / domain S-1-5-21-..., Entra ID S-1-12-1-...): never by an account name.
  user_sid text NOT NULL CHECK (user_sid ~ '^S-1-(5-21|12-1)(-[0-9]{1,10}){3,8}$'),
  session_id integer CHECK (session_id IS NULL OR session_id BETWEEN 0 AND 65535),
  session_kind text NOT NULL DEFAULT 'unknown' CHECK (session_kind IN ('console', 'rdp', 'unknown')),
  state text NOT NULL CHECK (state IN ('staged', 'applied_awaiting_verification', 'configuration_verified', 'waiting_for_login',
                                       'policy_conflict', 'failed')),
  reason text CHECK (reason IS NULL OR length(reason) <= 500),
  drift boolean NOT NULL DEFAULT false,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 1000),
  readback jsonb CHECK (readback IS NULL OR (jsonb_typeof(readback) = 'object' AND pg_column_size(readback) <= 4096)),
  observed_at timestamptz NOT NULL,
  state_at timestamptz NOT NULL DEFAULT now(),
  verified_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT branding_session_state_key UNIQUE (endpoint_id, user_sid)
);
CREATE INDEX branding_session_state_version_idx ON public.branding_session_state (version_id);

CREATE TABLE public.branding_deliveries (
  endpoint_id uuid NOT NULL REFERENCES public.endpoints(asset_id) ON DELETE CASCADE,
  version_id uuid NOT NULL REFERENCES public.branding_policy_versions(id) ON DELETE CASCADE,
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  -- When this version became the endpoint's desired state: its publication, or a later withdrawal that made it win.
  effective_at timestamptz NOT NULL,
  -- The endpoint had checked in within the 15 minutes before effective_at (only these count towards the online delivery target).
  online_at_publish boolean NOT NULL,
  received_at timestamptz NOT NULL,
  staged_at timestamptz,
  verified_at timestamptz,
  PRIMARY KEY (endpoint_id, version_id)
);
CREATE INDEX branding_deliveries_version_idx ON public.branding_deliveries (version_id);

-- ── 2. Immutability ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────
CREATE FUNCTION public.branding_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_TABLE_NAME = 'branding_policy_versions' THEN
    RAISE EXCEPTION 'a published policy version never changes: publish a new version' USING ERRCODE = 'DR055';
  END IF;
  IF TG_TABLE_NAME = 'branding_asset_blobs' THEN
    RAISE EXCEPTION 'an uploaded image never changes: upload a new version' USING ERRCODE = 'DR055';
  END IF;
  -- branding_assets: only the archive mark may change.
  IF (to_jsonb(NEW) - 'archived_at' - 'archived_by') IS DISTINCT FROM (to_jsonb(OLD) - 'archived_at' - 'archived_by') THEN
    RAISE EXCEPTION 'an uploaded image never changes: upload a new version' USING ERRCODE = 'DR055';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER branding_policy_versions_immutable BEFORE UPDATE ON public.branding_policy_versions FOR EACH ROW EXECUTE FUNCTION public.branding_immutable();
CREATE TRIGGER branding_asset_blobs_immutable BEFORE UPDATE ON public.branding_asset_blobs FOR EACH ROW EXECUTE FUNCTION public.branding_immutable();
CREATE TRIGGER branding_assets_immutable BEFORE UPDATE ON public.branding_assets FOR EACH ROW EXECUTE FUNCTION public.branding_immutable();

-- ── 3. Row-level security and grants ─────────────────────────────────────────────────────────────────────────────────────────────────
ALTER TABLE public.branding_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.branding_assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.branding_asset_blobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.branding_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.branding_policy_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.branding_endpoint_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.branding_session_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.branding_deliveries ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.branding_settings, public.branding_assets, public.branding_asset_blobs, public.branding_policies, public.branding_policy_versions,
              public.branding_endpoint_state, public.branding_session_state, public.branding_deliveries
FROM PUBLIC, anon, authenticated, service_role, app_web, media_service, monitor_worker, video_gateway, agent_service;
GRANT SELECT ON public.branding_settings, public.branding_assets, public.branding_asset_blobs, public.branding_policies, public.branding_policy_versions,
                public.branding_endpoint_state, public.branding_session_state, public.branding_deliveries TO service_role;
-- Signed-in people: the metadata (IT view or admin.inventory), and the states of the endpoints of their IT view. Never the bytes.
GRANT SELECT ON public.branding_settings, public.branding_assets, public.branding_policies, public.branding_policy_versions,
                public.branding_endpoint_state, public.branding_session_state, public.branding_deliveries TO authenticated;

CREATE FUNCTION public.branding_may_view() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT public.has_capability('it.inventory.view') OR public.has_capability('it.monitoring.view') OR public.has_capability('admin.inventory')
$$;

CREATE POLICY branding_settings_select ON public.branding_settings FOR SELECT TO authenticated
  USING (org_id = (SELECT public.current_org_id()) AND (SELECT public.branding_may_view()));
CREATE POLICY branding_assets_select ON public.branding_assets FOR SELECT TO authenticated
  USING (org_id = (SELECT public.current_org_id()) AND (SELECT public.branding_may_view()));
CREATE POLICY branding_policies_select ON public.branding_policies FOR SELECT TO authenticated
  USING (org_id = (SELECT public.current_org_id()) AND (SELECT public.branding_may_view()));
CREATE POLICY branding_policy_versions_select ON public.branding_policy_versions FOR SELECT TO authenticated
  USING (org_id = (SELECT public.current_org_id()) AND (SELECT public.branding_may_view()));
CREATE POLICY branding_endpoint_state_select ON public.branding_endpoint_state FOR SELECT TO authenticated
  USING (org_id = (SELECT public.current_org_id()) AND endpoint_id IN (SELECT public.it_view_asset_ids()));
CREATE POLICY branding_session_state_select ON public.branding_session_state FOR SELECT TO authenticated
  USING (org_id = (SELECT public.current_org_id()) AND endpoint_id IN (SELECT public.it_view_asset_ids()));
CREATE POLICY branding_deliveries_select ON public.branding_deliveries FOR SELECT TO authenticated
  USING (org_id = (SELECT public.current_org_id()) AND endpoint_id IN (SELECT public.it_view_asset_ids()));

-- ── 4. Resolution ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
CREATE FUNCTION public.branding_scope_rank(p_kind text) RETURNS integer
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT CASE p_kind WHEN 'endpoint' THEN 1 WHEN 'location' THEN 2 WHEN 'cluster' THEN 3 WHEN 'region' THEN 4 WHEN 'organization' THEN 5 END
$$;

/**
 * The winning policy of each active, non-archived endpoint of an organisation (or of one endpoint): the most specific active policy
 * with a published version among explicit endpoint > location > cluster > region > organisation. A policy on an archived location,
 * cluster or region does not apply; the walk still continues to that node's parents. One active policy per scope (unique index), so
 * there is never a tie.
 */
CREATE FUNCTION public.branding_resolve_set(p_org uuid, p_endpoint uuid DEFAULT NULL)
RETURNS TABLE (endpoint_id uuid, policy_id uuid, version_id uuid, scope_kind text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT DISTINCT ON (e.asset_id) e.asset_id, p.id, p.current_version_id, p.scope_kind
  FROM public.endpoints e
  JOIN public.assets s ON s.id = e.asset_id AND s.org_id = e.org_id AND s.archived_at IS NULL
  LEFT JOIN public.locations l ON l.id = s.location_id AND l.org_id = s.org_id
  LEFT JOIN public.clusters c ON c.id = l.cluster_id AND c.org_id = l.org_id
  LEFT JOIN public.regions r ON r.id = c.region_id AND r.org_id = c.org_id
  JOIN public.branding_policies p ON p.org_id = e.org_id AND p.status = 'active' AND p.current_version_id IS NOT NULL AND (
       (p.scope_kind = 'endpoint' AND p.scope_id = e.asset_id)
    OR (p.scope_kind = 'location' AND p.scope_id = l.id AND l.archived_at IS NULL)
    OR (p.scope_kind = 'cluster' AND p.scope_id = c.id AND c.archived_at IS NULL)
    OR (p.scope_kind = 'region' AND p.scope_id = r.id AND r.archived_at IS NULL)
    OR (p.scope_kind = 'organization'))
  WHERE e.org_id = p_org AND e.state = 'active' AND (p_endpoint IS NULL OR e.asset_id = p_endpoint)
  ORDER BY e.asset_id, public.branding_scope_rank(p.scope_kind)
$$;

/** Whether a scope node exists in the organisation and is not archived (an endpoint: enrolled, active, its asset not archived). */
CREATE FUNCTION public.branding_scope_ok(p_org uuid, p_kind text, p_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT CASE p_kind
    WHEN 'organization' THEN p_id = p_org
    WHEN 'region' THEN EXISTS (SELECT 1 FROM public.regions x WHERE x.id = p_id AND x.org_id = p_org AND x.archived_at IS NULL)
    WHEN 'cluster' THEN EXISTS (SELECT 1 FROM public.clusters x WHERE x.id = p_id AND x.org_id = p_org AND x.archived_at IS NULL)
    WHEN 'location' THEN EXISTS (SELECT 1 FROM public.locations x WHERE x.id = p_id AND x.org_id = p_org AND x.archived_at IS NULL)
    WHEN 'endpoint' THEN EXISTS (SELECT 1 FROM public.endpoints e JOIN public.assets s ON s.id = e.asset_id AND s.archived_at IS NULL
                                 WHERE e.asset_id = p_id AND e.org_id = p_org AND e.state = 'active')
    ELSE false END
$$;

/** The endpoints under a scope node (for the effective preview). */
CREATE FUNCTION public.branding_endpoints_under(p_org uuid, p_kind text, p_id uuid) RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT e.asset_id FROM public.endpoints e
  JOIN public.assets s ON s.id = e.asset_id AND s.archived_at IS NULL
  LEFT JOIN public.locations l ON l.id = s.location_id
  LEFT JOIN public.clusters c ON c.id = l.cluster_id
  WHERE e.org_id = p_org AND e.state = 'active' AND (
       p_kind = 'organization'
    OR (p_kind = 'region' AND c.region_id = p_id)
    OR (p_kind = 'cluster' AND l.cluster_id = p_id)
    OR (p_kind = 'location' AND s.location_id = p_id)
    OR (p_kind = 'endpoint' AND e.asset_id = p_id))
$$;

-- ── 5. Who may administer branding at a scope ────────────────────────────────────────────────────────────────────────────────────────
/**
 * Administrative role AND admin.inventory covering the scope (organisation-wide covers every scope; a narrower grant covers the scopes
 * beneath it). admin.inventory is granted organisation-wide only today (capabilities.allowed_scopes), so in practice this is
 * inventory_check_admin; the scope check keeps it right if narrower admin grants are ever allowed.
 */
CREATE FUNCTION public.branding_check_admin(p_org uuid, p_actor uuid, p_kind text, p_id uuid) RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_role public.user_role;
BEGIN
  IF p_actor IS NULL THEN RAISE EXCEPTION 'an acting person is required' USING ERRCODE = '42501'; END IF;
  SELECT p.role INTO v_role FROM public.profiles p WHERE p.id = p_actor AND p.org_id = p_org AND p.is_active AND NOT p.must_reset_password;
  IF v_role IS NULL OR v_role NOT IN ('admin', 'platform_owner') THEN
    RAISE EXCEPTION 'only an administrator with admin.inventory may manage branding' USING ERRCODE = '42501';
  END IF;
  IF v_role = 'platform_owner' THEN RETURN; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.access_grants_of(p_actor, now(), false, true) g
    WHERE g.org_id = p_org AND g.capability = 'admin.inventory'
      AND (g.scope_kind = 'organization'
           OR (p_kind <> 'organization' AND public.access_scope_covers(p_org, g.scope_kind, g.scope_id,
                                                                      CASE WHEN p_kind = 'endpoint' THEN 'asset' ELSE p_kind END, p_id)))) THEN
    RAISE EXCEPTION 'only an administrator with admin.inventory for this scope may manage its branding' USING ERRCODE = '42501';
  END IF;
END
$$;

-- ── 6. Administration functions (app_web, service_role) ──────────────────────────────────────────────────────────────────────────────
/**
 * Stores one validated image (the web app decoded it, checked type, size and dimensions and removed the metadata; the database checks
 * the SHA-256 of the bytes it stores). A new version of an existing image when p_family is given. The same bytes uploaded again
 * answer the existing image (no copy). Audited.
 */
CREATE FUNCTION public.branding_asset_create(p_org uuid, p_actor uuid, p_name text, p_family uuid, p_format text, p_width integer,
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
    RETURN jsonb_build_object('id', v_dup.id, 'version', v_dup.version, 'family_id', v_dup.family_id, 'duplicate', true, 'name', v_dup.name);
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

/** Archives an image (it can no longer be chosen). Refused while the current version of an active policy uses it. Audited. */
CREATE FUNCTION public.branding_asset_archive(p_org uuid, p_actor uuid, p_asset uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  a public.branding_assets;
BEGIN
  PERFORM public.branding_check_admin(p_org, p_actor, 'organization', p_org);
  SELECT * INTO a FROM public.branding_assets x WHERE x.id = p_asset AND x.org_id = p_org FOR UPDATE;
  IF NOT FOUND OR a.archived_at IS NOT NULL THEN RETURN false; END IF;
  IF EXISTS (SELECT 1 FROM public.branding_policies p JOIN public.branding_policy_versions v ON v.id = p.current_version_id
             WHERE p.org_id = p_org AND p.status = 'active'
               AND (v.wallpaper_asset_id = p_asset OR coalesce(v.slideshow, '[]'::jsonb) @> jsonb_build_array(jsonb_build_object('asset_id', p_asset)))) THEN
    RAISE EXCEPTION 'an active policy uses this image: publish a new version without it, or withdraw the policy, first' USING ERRCODE = 'P0001';
  END IF;
  UPDATE public.branding_assets x SET archived_at = now(), archived_by = p_actor WHERE x.id = p_asset;
  INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
  VALUES (p_org, p_actor, 'branding_asset_archived', 'branding_asset', p_asset, jsonb_build_object('sha256', a.sha256, 'name', a.name, 'version', a.version));
  RETURN true;
END
$$;

/**
 * Publishes a policy version: a new policy at a scope (p_policy NULL) or the next version of an existing active one (its scope never
 * changes). The version is immutable from here on; the policy's current version points at it. Audited with actor, scope, version and
 * the asset hashes.
 */
CREATE FUNCTION public.branding_policy_publish(p_org uuid, p_actor uuid, p_policy uuid, p_name text, p_scope_kind text, p_scope_id uuid,
                                               p_mode text, p_wallpaper uuid, p_style text, p_saver text, p_timeout_sec integer,
                                               p_secure boolean, p_slideshow uuid[], p_note text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  p public.branding_policies;
  w public.branding_assets;
  v_id uuid := gen_random_uuid();
  v_version integer;
  v_name text := btrim(coalesce(p_name, ''));
  v_show jsonb;
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_kind text;
  v_scope uuid;
BEGIN
  IF p_policy IS NULL THEN
    v_kind := p_scope_kind;
    v_scope := CASE WHEN p_scope_kind = 'organization' THEN p_org ELSE p_scope_id END;
  ELSE
    SELECT * INTO p FROM public.branding_policies x WHERE x.id = p_policy AND x.org_id = p_org FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'policy not found' USING ERRCODE = 'P0002'; END IF;
    v_kind := p.scope_kind;
    v_scope := p.scope_id;
  END IF;
  IF v_kind NOT IN ('organization', 'region', 'cluster', 'location', 'endpoint') OR v_scope IS NULL THEN
    RAISE EXCEPTION 'choose where the policy applies' USING ERRCODE = '22023';
  END IF;
  PERFORM public.branding_check_admin(p_org, p_actor, v_kind, v_scope);
  IF p_policy IS NOT NULL AND p.status <> 'active' THEN RAISE EXCEPTION 'this policy is withdrawn' USING ERRCODE = 'P0001'; END IF;
  IF NOT public.branding_scope_ok(p_org, v_kind, v_scope) THEN RAISE EXCEPTION 'the scope is not found or archived' USING ERRCODE = 'P0002'; END IF;
  IF p_policy IS NULL AND length(v_name) NOT BETWEEN 1 AND 120 THEN RAISE EXCEPTION 'a name of 1 to 120 characters' USING ERRCODE = '22023'; END IF;
  IF p_mode NOT IN ('default', 'enforced') THEN RAISE EXCEPTION 'mode' USING ERRCODE = '22023'; END IF;
  IF v_note IS NOT NULL AND length(v_note) > 500 THEN RAISE EXCEPTION 'the note is too long' USING ERRCODE = '22023'; END IF;
  IF p_wallpaper IS NULL AND p_saver IS NULL THEN RAISE EXCEPTION 'choose a wallpaper, a screensaver or both' USING ERRCODE = '22023'; END IF;
  IF p_wallpaper IS NOT NULL THEN
    SELECT * INTO w FROM public.branding_assets a WHERE a.id = p_wallpaper AND a.org_id = p_org AND a.archived_at IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'the wallpaper image is not found or archived' USING ERRCODE = 'P0002'; END IF;
    IF p_style NOT IN ('fill', 'fit', 'stretch', 'tile', 'centre', 'span') THEN RAISE EXCEPTION 'display style' USING ERRCODE = '22023'; END IF;
  END IF;
  IF p_saver IS NOT NULL THEN
    IF p_saver NOT IN ('blank', 'bubbles', 'mystify', 'ribbons', 'photos') THEN
      RAISE EXCEPTION 'only an allow-listed Windows screensaver (a custom .scr is an executable package: not in this release)' USING ERRCODE = '22023';
    END IF;
    IF p_timeout_sec IS NULL OR p_timeout_sec NOT BETWEEN 60 AND 7200 THEN RAISE EXCEPTION 'idle time of 1 to 120 minutes' USING ERRCODE = '22023'; END IF;
    IF p_secure IS NULL THEN RAISE EXCEPTION 'say whether the logon screen shows on resume' USING ERRCODE = '22023'; END IF;
    IF p_saver = 'photos' THEN
      IF coalesce(cardinality(p_slideshow), 0) NOT BETWEEN 1 AND 10 THEN RAISE EXCEPTION 'the slideshow needs 1 to 10 images' USING ERRCODE = '22023'; END IF;
      SELECT jsonb_agg(jsonb_build_object('asset_id', a.id, 'sha256', a.sha256, 'format', a.format, 'size_bytes', a.size_bytes) ORDER BY o.n)
      INTO v_show
      FROM unnest(p_slideshow) WITH ORDINALITY AS o(id, n)
      JOIN public.branding_assets a ON a.id = o.id AND a.org_id = p_org AND a.archived_at IS NULL;
      IF coalesce(jsonb_array_length(v_show), 0) <> cardinality(p_slideshow) THEN
        RAISE EXCEPTION 'a slideshow image is not found or archived' USING ERRCODE = 'P0002';
      END IF;
    ELSIF p_slideshow IS NOT NULL AND cardinality(p_slideshow) > 0 THEN
      RAISE EXCEPTION 'slideshow images belong to the Photos screensaver only' USING ERRCODE = '22023';
    END IF;
  END IF;

  IF p_policy IS NULL THEN
    BEGIN
      INSERT INTO public.branding_policies (org_id, name, scope_kind, scope_id, created_by)
      VALUES (p_org, v_name, v_kind, v_scope, p_actor) RETURNING * INTO p;
    EXCEPTION WHEN unique_violation THEN
      RAISE EXCEPTION 'another active policy already applies at exactly this scope: publish a new version of it instead' USING ERRCODE = 'P0001';
    END;
    v_version := 1;
  ELSE
    v_version := coalesce((SELECT max(v.version) FROM public.branding_policy_versions v WHERE v.policy_id = p.id), 0) + 1;
  END IF;
  INSERT INTO public.branding_policy_versions (id, org_id, policy_id, version, mode, wallpaper_asset_id, wallpaper_sha256, wallpaper_format, wallpaper_style,
                                               screensaver_saver, screensaver_timeout_sec, screensaver_secure, slideshow, note, published_by)
  VALUES (v_id, p_org, p.id, v_version, p_mode, w.id, w.sha256, w.format, CASE WHEN w.id IS NOT NULL THEN p_style END,
          p_saver, CASE WHEN p_saver IS NOT NULL THEN p_timeout_sec END, CASE WHEN p_saver IS NOT NULL THEN p_secure END,
          CASE WHEN p_saver = 'photos' THEN v_show END, v_note, p_actor);
  UPDATE public.branding_policies x SET current_version_id = v_id WHERE x.id = p.id;
  INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
  VALUES (p_org, p_actor, 'branding_policy_published', 'branding_policy', p.id,
          jsonb_build_object('name', p.name, 'scope_kind', v_kind, 'scope_id', v_scope, 'version', v_version, 'version_id', v_id, 'mode', p_mode,
                             'wallpaper_sha256', w.sha256, 'style', CASE WHEN w.id IS NOT NULL THEN p_style END, 'screensaver', p_saver,
                             'timeout_sec', CASE WHEN p_saver IS NOT NULL THEN p_timeout_sec END, 'secure', CASE WHEN p_saver IS NOT NULL THEN p_secure END,
                             'slideshow_sha256', (SELECT jsonb_agg(x->>'sha256') FROM jsonb_array_elements(coalesce(v_show, '[]'::jsonb)) x)));
  RETURN jsonb_build_object('policy_id', p.id, 'version_id', v_id, 'version', v_version);
END
$$;

/** Withdraws a policy: it stops applying from the next check-in; the next less specific policy (if any) wins. Nothing is reverted on
 *  the PCs (Drishti never touches what it does not own). Audited with scope, version and asset hash. */
CREATE FUNCTION public.branding_policy_withdraw(p_org uuid, p_actor uuid, p_policy uuid, p_reason text) RETURNS boolean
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
                             'wallpaper_sha256', v.wallpaper_sha256, 'reason', v_reason));
  RETURN true;
END
$$;

CREATE FUNCTION public.branding_settings_set(p_org uuid, p_actor uuid, p_target_sec integer) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM public.branding_check_admin(p_org, p_actor, 'organization', p_org);
  IF p_target_sec IS NULL OR p_target_sec NOT BETWEEN 60 AND 3600 THEN RAISE EXCEPTION 'a target of 60 to 3600 seconds' USING ERRCODE = '22023'; END IF;
  INSERT INTO public.branding_settings (org_id, delivery_target_sec, updated_at, updated_by) VALUES (p_org, p_target_sec, now(), p_actor)
  ON CONFLICT (org_id) DO UPDATE SET delivery_target_sec = excluded.delivery_target_sec, updated_at = now(), updated_by = p_actor;
  INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
  VALUES (p_org, p_actor, 'branding_settings_changed', 'organization', p_org, jsonb_build_object('delivery_target_sec', p_target_sec));
  RETURN true;
END
$$;

/**
 * "Which computers get this and which policy wins where": every endpoint under the scope node, the policy that wins there now, and
 * whether a policy at exactly this scope wins (no more specific active policy applies). At most 2,000 rows.
 */
CREATE FUNCTION public.branding_effective_preview(p_org uuid, p_actor uuid, p_scope_kind text, p_scope_id uuid)
RETURNS TABLE (endpoint_id uuid, endpoint_name text, location_code text, location_name text, current_policy_id uuid, current_policy_name text,
               current_scope_kind text, wins boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_scope uuid := CASE WHEN p_scope_kind = 'organization' THEN p_org ELSE p_scope_id END;
BEGIN
  PERFORM public.branding_check_admin(p_org, p_actor, p_scope_kind, v_scope);
  IF NOT public.branding_scope_ok(p_org, p_scope_kind, v_scope) THEN RAISE EXCEPTION 'the scope is not found or archived' USING ERRCODE = 'P0002'; END IF;
  RETURN QUERY
  SELECT u.id, s.name, l.code, l.name, r.policy_id, p.name, r.scope_kind,
         r.policy_id IS NULL OR public.branding_scope_rank(r.scope_kind) >= public.branding_scope_rank(p_scope_kind)
  FROM public.branding_endpoints_under(p_org, p_scope_kind, v_scope) AS u(id)
  JOIN public.assets s ON s.id = u.id
  LEFT JOIN public.locations l ON l.id = s.location_id
  LEFT JOIN public.branding_resolve_set(p_org, NULL) r ON r.endpoint_id = u.id
  LEFT JOIN public.branding_policies p ON p.id = r.policy_id
  ORDER BY l.code NULLS LAST, s.name
  LIMIT 2000;
END
$$;

-- ── 7. Viewing as the person (authenticated) ─────────────────────────────────────────────────────────────────────────────────────────
/**
 * Per endpoint of the caller's IT view (it_view_asset_ids, scope-checked as the person): the winning policy and version and the state
 * (waiting_for_device when the endpoint has not fetched that version yet). Optional filters: one policy, one endpoint.
 */
CREATE FUNCTION public.branding_status_endpoints(p_policy uuid DEFAULT NULL, p_endpoint uuid DEFAULT NULL)
RETURNS TABLE (endpoint_id uuid, endpoint_name text, location_code text, location_name text, last_checkin_at timestamptz, next_checkin_sec integer,
               policy_id uuid, policy_name text, scope_kind text, version_id uuid, version integer, mode text, state text, reason text,
               state_at timestamptz, received_at timestamptz, staged_at timestamptz, verified_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  WITH me AS (SELECT public.current_org_id() AS org),
  seen AS MATERIALIZED (SELECT x FROM public.it_view_asset_ids() AS x)
  SELECT e.asset_id, s.name, l.code, l.name, e.last_checkin_at, e.next_checkin_sec, r.policy_id, p.name, r.scope_kind, r.version_id, v.version, v.mode,
         CASE WHEN es.version_id IS DISTINCT FROM r.version_id THEN 'waiting_for_device' ELSE es.state END,
         CASE WHEN es.version_id IS DISTINCT FROM r.version_id THEN 'The computer has not fetched this version yet (it does at its next check-in).' ELSE es.reason END,
         CASE WHEN es.version_id IS DISTINCT FROM r.version_id THEN NULL ELSE es.state_at END,
         CASE WHEN es.version_id IS DISTINCT FROM r.version_id THEN NULL ELSE es.received_at END,
         CASE WHEN es.version_id IS DISTINCT FROM r.version_id THEN NULL ELSE es.staged_at END,
         CASE WHEN es.version_id IS DISTINCT FROM r.version_id THEN NULL ELSE es.verified_at END
  FROM me
  CROSS JOIN LATERAL public.branding_resolve_set(me.org, p_endpoint) r
  JOIN public.endpoints e ON e.asset_id = r.endpoint_id
  JOIN public.assets s ON s.id = e.asset_id
  LEFT JOIN public.locations l ON l.id = s.location_id
  JOIN public.branding_policies p ON p.id = r.policy_id
  JOIN public.branding_policy_versions v ON v.id = r.version_id
  LEFT JOIN public.branding_endpoint_state es ON es.endpoint_id = e.asset_id
  WHERE me.org IS NOT NULL AND e.asset_id IN (SELECT x FROM seen) AND (p_policy IS NULL OR r.policy_id = p_policy)
  ORDER BY l.code NULLS LAST, s.name
  LIMIT 5000
$$;

/** Per user SID (and its last session) on the endpoints of the caller's IT view, for each endpoint's CURRENT resolved version. */
CREATE FUNCTION public.branding_status_sessions(p_policy uuid DEFAULT NULL, p_endpoint uuid DEFAULT NULL)
RETURNS TABLE (endpoint_id uuid, endpoint_name text, location_code text, policy_id uuid, version_id uuid, user_sid text, session_id integer,
               session_kind text, state text, reason text, drift boolean, attempts integer, observed_at timestamptz, state_at timestamptz,
               verified_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  WITH me AS (SELECT public.current_org_id() AS org),
  seen AS MATERIALIZED (SELECT x FROM public.it_view_asset_ids() AS x)
  SELECT ss.endpoint_id, s.name, l.code, r.policy_id, ss.version_id, ss.user_sid, ss.session_id, ss.session_kind, ss.state, ss.reason, ss.drift,
         ss.attempts, ss.observed_at, ss.state_at, ss.verified_at
  FROM me
  CROSS JOIN LATERAL public.branding_resolve_set(me.org, p_endpoint) r
  JOIN public.branding_session_state ss ON ss.endpoint_id = r.endpoint_id AND ss.version_id = r.version_id
  JOIN public.assets s ON s.id = ss.endpoint_id
  LEFT JOIN public.locations l ON l.id = s.location_id
  WHERE me.org IS NOT NULL AND ss.endpoint_id IN (SELECT x FROM seen) AND (p_policy IS NULL OR r.policy_id = p_policy)
  ORDER BY l.code NULLS LAST, s.name, ss.user_sid
  LIMIT 10000
$$;

-- ── 8. The agent functions (agent_service only) ──────────────────────────────────────────────────────────────────────────────────────
CREATE FUNCTION public.branding_utc(p timestamptz) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT to_char(p AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
$$;

/**
 * The device's desired branding state, resolved now (an offline PC that returns gets only the latest version: there is no queue of
 * old ones). The first time it receives a version, its state becomes downloading and the delivery measurement starts. The answer
 * carries checkin_hint_sec (the organisation's delivery target) while the PC's state for this version is not settled yet (downloading,
 * staged, applied_awaiting_verification) and for at most a day. The FIRST receipt is bounded by the PC's regular interval (endpoints.
 * next_checkin_sec, 300 s by default): the measurement shows it honestly. branding = null when no policy applies (nothing is reverted).
 */
CREATE FUNCTION public.agent_branding_desired(p_endpoint uuid, p_secret_hash text) RETURNS jsonb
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
    v_effective := greatest(v.published_at, coalesce((SELECT max(p.withdrawn_at) FROM public.branding_policies p
                                                      WHERE p.org_id = a.org_id AND p.withdrawn_at IS NOT NULL AND p.withdrawn_at <= v_now), v.published_at));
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

/** The bytes (base64) of one image, ONLY when its hash belongs to the device's own currently resolved version. */
CREATE FUNCTION public.agent_branding_asset(p_endpoint uuid, p_secret_hash text, p_sha256 text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  a record;
  r record;
  v public.branding_policy_versions;
  x public.branding_assets;
BEGIN
  SELECT * INTO a FROM public.agent_auth(p_endpoint, p_secret_hash);
  IF NOT a.ok THEN RETURN jsonb_build_object('ok', false); END IF;
  IF p_sha256 IS NULL OR p_sha256 !~ '^[0-9a-f]{64}$' THEN RETURN jsonb_build_object('ok', true, 'found', false); END IF;
  SELECT * INTO r FROM public.branding_resolve_set(a.org_id, p_endpoint);
  IF r.version_id IS NULL THEN RETURN jsonb_build_object('ok', true, 'found', false); END IF;
  SELECT * INTO v FROM public.branding_policy_versions k WHERE k.id = r.version_id;
  IF NOT (coalesce(v.wallpaper_sha256 = p_sha256, false)
          OR coalesce(v.slideshow, '[]'::jsonb) @> jsonb_build_array(jsonb_build_object('sha256', p_sha256))) THEN
    RETURN jsonb_build_object('ok', true, 'found', false);
  END IF;
  SELECT * INTO x FROM public.branding_assets k WHERE k.org_id = a.org_id AND k.sha256 = p_sha256;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', true, 'found', false); END IF;
  RETURN jsonb_build_object('ok', true, 'found', true, 'sha256', x.sha256, 'format', x.format, 'size_bytes', x.size_bytes,
                            'data', (SELECT encode(b.bytes, 'base64') FROM public.branding_asset_blobs b WHERE b.asset_id = x.id));
END
$$;

/** Why a reported read-back does not prove the version (NULL when it does). */
CREATE FUNCTION public.branding_readback_problem(p_version uuid, p_rb jsonb) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v public.branding_policy_versions;
  v_hash text;
BEGIN
  SELECT * INTO v FROM public.branding_policy_versions x WHERE x.id = p_version;
  IF p_rb IS NULL OR jsonb_typeof(p_rb) <> 'object' THEN RETURN 'No read-back from the session.'; END IF;
  IF v.wallpaper_sha256 IS NOT NULL THEN
    v_hash := substring(lower(coalesce(p_rb->>'wallpaper_path', '')) FROM '([0-9a-f]{64})\.(png|jpg|bmp)$');
    IF v_hash IS DISTINCT FROM v.wallpaper_sha256 THEN RETURN 'The wallpaper read back in the session is not the policy''s image.'; END IF;
    IF (p_rb->>'style') IS DISTINCT FROM v.wallpaper_style THEN RETURN 'The display style read back in the session is not the policy''s.'; END IF;
  END IF;
  IF v.screensaver_saver IS NOT NULL THEN
    IF (p_rb->>'saver') IS DISTINCT FROM v.screensaver_saver OR (p_rb->>'timeout_sec') IS DISTINCT FROM v.screensaver_timeout_sec::text
       OR (p_rb->>'secure') IS DISTINCT FROM v.screensaver_secure::text OR (p_rb->>'active') IS DISTINCT FROM 'true' THEN
      RETURN 'The screensaver settings read back in the session are not the policy''s.';
    END IF;
  END IF;
  RETURN NULL;
END
$$;

/**
 * The device's apply results for the version it holds (bounded: 64 sessions, 64 KB). A report for another version than the one the
 * endpoint currently resolves to, or older than the last one accepted, is ignored (supersession; outbox replays). Per user SID: the
 * reported state, except that configuration_verified is stored only when the read-back matches the version (else
 * applied_awaiting_verification with the reason). The endpoint's own state is derived: failed > downloading > policy_conflict >
 * failed session > applied_awaiting_verification > staged > configuration_verified > waiting_for_login.
 */
CREATE FUNCTION public.agent_branding_report(p_endpoint uuid, p_secret_hash text, p_report jsonb) RETURNS jsonb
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

-- ── 9. E-1 re-review N-4: a revoked credential presented again is audited at most once a day, with a count ─────────────────────────
ALTER TABLE public.endpoint_credentials ADD COLUMN revoked_presented_count integer NOT NULL DEFAULT 0;
COMMENT ON COLUMN public.endpoint_credentials.revoked_presented_count IS
  'W-1 (E-1 re-review N-4): presentations of this revoked credential since its last audit row (audited at most once a day).';

/**
 * As in 20261021000054, except (N-4) the audit of a presented revoked credential: at most one row per credential per DAY, carrying how
 * many times it was presented since the previous row (a revoked PC left installed retries hourly: 365 rows a year, not 8,760).
 */
CREATE OR REPLACE FUNCTION public.agent_auth(p_endpoint uuid, p_secret_hash text)
RETURNS TABLE (ok boolean, org_id uuid, generation integer, in_grace boolean, rotation_due boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  e public.endpoints;
  c record;
  v_match uuid;
  v_gen integer;
  v_status text;
  v_confirmed timestamptz;
  v_created timestamptz;
  v_live boolean;
  v_now constant timestamptz := now();
BEGIN
  IF p_endpoint IS NULL OR p_secret_hash IS NULL OR p_secret_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN QUERY SELECT false, NULL::uuid, NULL::integer, false, false; RETURN;
  END IF;
  SELECT * INTO e FROM public.endpoints x WHERE x.asset_id = p_endpoint FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM public.agent_hash_equal(p_secret_hash, repeat('0', 64));
    RETURN QUERY SELECT false, NULL::uuid, NULL::integer, false, false; RETURN;
  END IF;
  v_live := e.state = 'active' AND NOT EXISTS (SELECT 1 FROM public.assets a WHERE a.id = e.asset_id AND a.archived_at IS NOT NULL);
  IF v_live THEN
    FOR c IN SELECT k.id, k.generation, k.status, k.secret_hash, k.confirmed_at, k.created_at FROM public.endpoint_credentials k
             WHERE k.endpoint_id = p_endpoint AND (k.status = 'active' OR (k.status = 'retired' AND k.grace_until > v_now)) LOOP
      IF public.agent_hash_equal(c.secret_hash, p_secret_hash) AND v_match IS NULL THEN
        v_match := c.id; v_gen := c.generation; v_status := c.status; v_confirmed := c.confirmed_at; v_created := c.created_at;
      END IF;
    END LOOP;
  END IF;
  IF v_match IS NULL THEN
    FOR c IN SELECT k.id, k.generation, k.status, k.secret_hash, k.revoke_reason, k.revoked_presented_at, k.revoked_presented_count FROM public.endpoint_credentials k
             WHERE k.endpoint_id = p_endpoint AND (k.status = 'revoked' OR (k.status = 'retired' AND k.grace_until <= v_now) OR NOT v_live) LOOP
      IF public.agent_hash_equal(c.secret_hash, p_secret_hash) THEN
        IF c.revoked_presented_at IS NULL OR c.revoked_presented_at < v_now - interval '1 day' THEN
          UPDATE public.endpoint_credentials k SET revoked_presented_at = v_now, revoked_presented_count = 0 WHERE k.id = c.id;
          INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
          VALUES (e.org_id, NULL, 'endpoint_revoked_credential_presented', 'asset', p_endpoint,
                  jsonb_build_object('generation', c.generation, 'status', c.status, 'revoke_reason', c.revoke_reason, 'endpoint_state', e.state,
                                     'presented_since_last_row', c.revoked_presented_count + 1));
        ELSE
          UPDATE public.endpoint_credentials k SET revoked_presented_count = least(k.revoked_presented_count + 1, 1000000) WHERE k.id = c.id;
        END IF;
      END IF;
    END LOOP;
    RETURN QUERY SELECT false, NULL::uuid, NULL::integer, false, false; RETURN;
  END IF;
  IF v_status = 'active' AND v_confirmed IS NULL THEN
    UPDATE public.endpoint_credentials k SET confirmed_at = v_now WHERE k.id = v_match;
    UPDATE public.endpoint_credentials k SET status = 'revoked', revoked_at = v_now, revoke_reason = 'superseded'
    WHERE k.endpoint_id = p_endpoint AND k.status = 'retired';
  END IF;
  RETURN QUERY SELECT true, e.org_id, v_gen, v_status = 'retired',
    (v_status = 'retired' OR e.rotation_requested_at IS NOT NULL OR v_created < v_now - interval '90 days');
END
$$;

-- ── 10. Privileges of the new and replaced functions ─────────────────────────────────────────────────────────────────────────────────
REVOKE ALL ON FUNCTION
  public.branding_immutable(),
  public.branding_may_view(),
  public.branding_scope_rank(text),
  public.branding_resolve_set(uuid, uuid),
  public.branding_scope_ok(uuid, text, uuid),
  public.branding_endpoints_under(uuid, text, uuid),
  public.branding_check_admin(uuid, uuid, text, uuid),
  public.branding_asset_create(uuid, uuid, text, uuid, text, integer, integer, text, text, text[]),
  public.branding_asset_archive(uuid, uuid, uuid),
  public.branding_policy_publish(uuid, uuid, uuid, text, text, uuid, text, uuid, text, text, integer, boolean, uuid[], text),
  public.branding_policy_withdraw(uuid, uuid, uuid, text),
  public.branding_settings_set(uuid, uuid, integer),
  public.branding_effective_preview(uuid, uuid, text, uuid),
  public.branding_status_endpoints(uuid, uuid),
  public.branding_status_sessions(uuid, uuid),
  public.branding_utc(timestamptz),
  public.agent_branding_desired(uuid, text),
  public.agent_branding_asset(uuid, text, text),
  public.branding_readback_problem(uuid, jsonb),
  public.agent_branding_report(uuid, text, jsonb),
  public.agent_auth(uuid, text)
FROM PUBLIC, anon, authenticated, service_role, app_web, media_service, monitor_worker, video_gateway, agent_service;
-- Row-level security calls this one as the person.
GRANT EXECUTE ON FUNCTION public.branding_may_view() TO authenticated;
GRANT EXECUTE ON FUNCTION
  public.agent_branding_desired(uuid, text),
  public.agent_branding_asset(uuid, text, text),
  public.agent_branding_report(uuid, text, jsonb)
TO agent_service;
GRANT EXECUTE ON FUNCTION
  public.branding_asset_create(uuid, uuid, text, uuid, text, integer, integer, text, text, text[]),
  public.branding_asset_archive(uuid, uuid, uuid),
  public.branding_policy_publish(uuid, uuid, uuid, text, text, uuid, text, uuid, text, text, integer, boolean, uuid[], text),
  public.branding_policy_withdraw(uuid, uuid, uuid, text),
  public.branding_settings_set(uuid, uuid, integer),
  public.branding_effective_preview(uuid, uuid, text, uuid)
TO app_web, service_role;
GRANT EXECUTE ON FUNCTION public.branding_status_endpoints(uuid, uuid), public.branding_status_sessions(uuid, uuid) TO authenticated;
-- Diagnostics and the precedence tests (the service key only).
GRANT EXECUTE ON FUNCTION public.branding_resolve_set(uuid, uuid) TO service_role;

-- ── 11. privilege_violations(): as in 20261021000053, plus the branding tables and the three agent branding functions ───────────────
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
  FROM relacl x WHERE x.relkind = 'S' AND x.grantee IN (SELECT oid FROM r WHERE rolname IN ('authenticated', 'app_web', 'media_service', 'monitor_worker', 'video_gateway', 'agent_service'))
  UNION ALL
  SELECT pg_catalog.format('%s: %s has %s (server-only table)', x.relname, (SELECT rolname FROM r WHERE r.oid = x.grantee), x.privilege_type)
  FROM relacl x WHERE x.relname IN ('vault_reads', 'rate_limit_hits', 'sign_in_attempts', 'security_settings', 'media_sessions', 'worker_state', 'monitor_gaps', 'worker_leases', 'test_fixture_switch', 'nvr_login_state',
                                    'endpoint_enrolment_tokens', 'endpoint_credentials', 'branding_asset_blobs')
    AND x.grantee = (SELECT oid FROM r WHERE rolname = 'authenticated')
  UNION ALL
  SELECT pg_catalog.format('%s: %s may %s (written by the database only)', x.relname, (SELECT rolname FROM r WHERE r.oid = x.grantee), x.privilege_type)
  FROM relacl x WHERE x.relname IN ('vault_reads', 'rate_limit_hits', 'sign_in_attempts', 'security_settings', 'worker_leases', 'test_fixture_switch', 'nvr_login_state',
                                    'endpoint_enrolment_tokens', 'endpoints', 'endpoint_credentials', 'endpoint_checkins', 'endpoint_telemetry',
                                    'branding_settings', 'branding_assets', 'branding_asset_blobs', 'branding_policies', 'branding_policy_versions',
                                    'branding_endpoint_state', 'branding_session_state', 'branding_deliveries')
    AND x.privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')
    AND x.grantee <> (SELECT c.relowner FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = x.relname)
  UNION ALL
  -- E-1: the token and credential hashes are read by the database itself and the service key (diagnostics) only. W-1: the image bytes too.
  SELECT pg_catalog.format('%s: %s may %s (read by the database and the service key only)', x.relname, (SELECT rolname FROM r WHERE r.oid = x.grantee), x.privilege_type)
  FROM relacl x WHERE x.relname IN ('endpoint_enrolment_tokens', 'endpoint_credentials', 'branding_asset_blobs')
    AND x.grantee NOT IN (SELECT oid FROM r WHERE rolname IN ('service_role', public.db_owner_role()))
  UNION ALL
  SELECT pg_catalog.format('%s (column): %s may %s (read by the database and the service key only)', x.relname, (SELECT rolname FROM r WHERE r.oid = x.grantee), x.privilege_type)
  FROM colacl x WHERE x.relname IN ('endpoint_enrolment_tokens', 'endpoint_credentials', 'branding_asset_blobs')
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
  -- E-1: the agent's role holds no table, column or sequence at all (no approval, command or job table exists yet; none may be given).
  SELECT pg_catalog.format('%s: agent_service has %s (it may only call the agent functions)', x.relname, x.privilege_type)
  FROM relacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'agent_service')
  UNION ALL
  SELECT pg_catalog.format('%s (column): agent_service has %s', x.relname, x.privilege_type) FROM colacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'agent_service')
  UNION ALL
  SELECT pg_catalog.format('function %s: agent_service may execute (only agent_enrol, agent_authenticate, agent_checkin, agent_rotate, agent_branding_desired, agent_branding_asset, agent_branding_report)', x.proname)
  FROM fnacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'agent_service')
    AND x.proname NOT IN ('agent_enrol', 'agent_authenticate', 'agent_checkin', 'agent_rotate', 'agent_branding_desired', 'agent_branding_asset', 'agent_branding_report')
  UNION ALL
  SELECT pg_catalog.format('function %s: %s may execute it (an agent function: agent_service only)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname IN ('agent_enrol', 'agent_authenticate', 'agent_checkin', 'agent_rotate', 'agent_branding_desired', 'agent_branding_asset', 'agent_branding_report')
    AND x.grantee <> x.proowner AND x.grantee <> (SELECT oid FROM r WHERE rolname = 'agent_service')
  UNION ALL
  SELECT pg_catalog.format('function %s: %s may execute it (internal; only the agent and branding functions call it)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname IN ('agent_auth', 'agent_hash_equal', 'branding_check_admin', 'branding_readback_problem', 'branding_scope_ok', 'branding_endpoints_under',
                                   'branding_immutable') AND x.grantee <> x.proowner
  UNION ALL
  -- W-1: no agent path may write a policy, a version or an image: the branding administration functions are the web app's.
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
    AND (a.grantee = 0 OR a.grantee IN (SELECT oid FROM r WHERE rolname IN ('anon', 'authenticated', 'app_web', 'media_service', 'monitor_worker', 'video_gateway', 'agent_service')))
  UNION ALL
  SELECT pg_catalog.format('schema vault: %s has USAGE', rolname) FROM r
  WHERE rolname IN ('anon', 'authenticated', 'app_web', 'media_service', 'monitor_worker', 'video_gateway', 'agent_service')
    AND pg_catalog.has_schema_privilege(r.oid, 'vault', 'USAGE')
  UNION ALL
  SELECT pg_catalog.format('role agent_service: %s', x.what) FROM (
    SELECT 'can log in' AS what FROM r JOIN pg_catalog.pg_roles pr ON pr.oid = r.oid WHERE r.rolname = 'agent_service' AND pr.rolcanlogin
    UNION ALL SELECT 'bypasses row-level security' FROM r JOIN pg_catalog.pg_roles pr ON pr.oid = r.oid WHERE r.rolname = 'agent_service' AND pr.rolbypassrls
    UNION ALL SELECT pg_catalog.format('is a member of %s', g.rolname) FROM pg_catalog.pg_auth_members m JOIN r ON r.oid = m.member
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid WHERE r.rolname = 'agent_service'
  ) x
  UNION ALL
  SELECT pg_catalog.format('auth.users: %s sign-in account(s) carry the role %s (PostgREST would switch their sessions to it)', pg_catalog.count(*), u.role)
  FROM auth.users u WHERE u.role IS NOT NULL AND u.role NOT IN ('', 'authenticated') GROUP BY u.role
  UNION ALL
  SELECT 'auth.users: the trigger drishti_users_role_check (no service role on a sign-in account) is missing'
  WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgrelid = 'auth.users'::regclass AND t.tgname = 'drishti_users_role_check' AND t.tgenabled <> 'D')
$$;

REVOKE ALL ON FUNCTION public.privilege_violations()
FROM PUBLIC, anon, authenticated, service_role, app_web, media_service, monitor_worker, video_gateway, agent_service;
GRANT EXECUTE ON FUNCTION public.privilege_violations() TO service_role;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.privilege_violations()) THEN
    RAISE EXCEPTION 'privilege_violations() is not empty after 0055: %', (SELECT string_agg(v, '; ') FROM public.privilege_violations() v);
  END IF;
END
$$;

NOTIFY pgrst, 'reload schema';

COMMIT;
