-- Package E-1 (Release 2): endpoint enrolment, device identity and authenticated check-in (EA-1, EA-3, EA-6; design and protocol in
-- docs/drishti/agent-enrolment.md). Machine to server only: no browser session is involved anywhere in this file.
--
--  1. Shared inventory: a Windows PC IS an assets row of the new asset type 'windows_pc' (the enum device_type gains the value; the
--     form factor desktop / laptop / server / unknown lives on public.endpoints). Stable ids and history: an endpoint is never deleted;
--     revoking it keeps every row (archive the asset with the existing audited archive to take it out of the inventory).
--  2. Tables (all ON DELETE CASCADE from the organisation / the asset only for the test-organisation purge; every API delete is refused):
--       endpoint_enrolment_tokens  hashed (SHA-256 of a 256-bit token), single use, expiry <= 7 days, optional location scope, creator,
--                                  revoked; only the database reads the hash
--       endpoints                  identity and state of one enrolled PC (1:1 with its assets row), latest telemetry per section
--       endpoint_credentials       per-device credential, generation + status (active / retired with a grace window / revoked),
--                                  stored ONLY as a SHA-256 hash of the 256-bit secret
--       endpoint_checkins          one row per accepted check-in, idempotency key (endpoint, journal, seq); bounded retention
--       endpoint_telemetry         bounded history of validated telemetry documents, idempotency by the document's SHA-256
--     plus audit rows in the existing admin_audit_log (token created / revoked, enrolled, enrolment refused, revoked, rotation asked for,
--     credential rotated).
--  3. A new database role agent_service (JWT role claim, like the P2-6 roles): EXECUTE on agent_enrol, agent_authenticate,
--     agent_checkin and agent_rotate and NOTHING else: no table, no column, no sequence, no other function. In particular it has no
--     access to any approval, command or job table: THERE ARE NONE YET (signed commands, approvals and jobs come with E-2 / phase 7,
--     D-9). privilege_violations() names any drift (a grant to agent_service, an agent function given to another role, a hash table
--     readable by anybody but the service key). tests/integration/agent-enrolment-db.test.ts proves it can read and write nothing else.
--     A device credential authenticates only these four functions: it can report data, never create or approve anything (EA-6).
--  4. Admin functions for the web app (app_web + service_role), each checking the acting person (administrative role AND admin.inventory
--     for the whole organisation, inventory_check_admin) and auditing in the same transaction: endpoint_token_create,
--     endpoint_token_revoke, endpoint_revoke, endpoint_request_rotation, endpoint_tokens_list.
--  5. Viewing: signed-in people read endpoints, endpoint_checkins and endpoint_telemetry through row-level security for the assets of
--     their IT view (it_view_asset_ids: it.inventory.view / it.monitoring.view) only; camera-only people see nothing. The token and
--     credential tables are not readable by anybody but the service key (diagnostics) and the database itself.
--  6. privilege_violations() and service_role_grants() extended to the new role and tables.
--
-- Enum values cannot be used in the transaction that adds them: 'windows_pc' appears here only inside plpgsql bodies (evaluated when
-- they run, after this migration committed), never in a constraint, a default or an SQL-language function.
-- SECURITY DEFINER functions use SET search_path = '' with qualified names; explicit REVOKE / GRANT on every new or replaced function.
-- Rollback: supabase/rollback/20261021000053_e1_endpoint_enrolment_rollback.sql (dry run: -v drishti_dry_run=1). The enum value stays.

BEGIN;

-- ── 1. The asset type and the role ───────────────────────────────────────────────────────────────────────────────────────────────────
ALTER TYPE public.device_type ADD VALUE IF NOT EXISTS 'windows_pc';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'agent_service') THEN
    CREATE ROLE agent_service NOLOGIN NOINHERIT;
  END IF;
END $$;
-- Reads no table at all (only its four functions, which are SECURITY DEFINER), so it does not bypass row-level security.
ALTER ROLE agent_service NOLOGIN NOINHERIT NOBYPASSRLS NOCREATEROLE;
-- DW-1 (P3): NOCREATEDB only where it is set: PostgreSQL 16+ lets only a CREATEDB role name that attribute, and a plain server's
-- application owner has none (the roles made above never have it).
DO $$
DECLARE r text;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('agent_service') AND rolcreatedb LOOP
    EXECUTE pg_catalog.format('ALTER ROLE %I NOCREATEDB', r);
  END LOOP;
END $$;
GRANT agent_service TO authenticator;
GRANT USAGE ON SCHEMA public TO agent_service;

-- ── 2. Tables ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
CREATE TABLE public.endpoint_enrolment_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  location_id uuid,
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  label text CHECK (label IS NULL OR length(label) BETWEEN 1 AND 200),
  created_by uuid NOT NULL,          -- no foreign key: the record outlives the person
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  used_by_endpoint uuid,
  revoked_at timestamptz,
  revoked_by uuid,
  CONSTRAINT endpoint_enrolment_tokens_location_fk FOREIGN KEY (location_id, org_id) REFERENCES public.locations(id, org_id) ON DELETE CASCADE,
  CONSTRAINT endpoint_enrolment_tokens_expiry CHECK (expires_at > created_at AND expires_at <= created_at + interval '7 days'),
  CONSTRAINT endpoint_enrolment_tokens_used CHECK ((used_at IS NULL) = (used_by_endpoint IS NULL)),
  CONSTRAINT endpoint_enrolment_tokens_revoked CHECK ((revoked_at IS NULL) = (revoked_by IS NULL))
);
CREATE INDEX endpoint_enrolment_tokens_org_idx ON public.endpoint_enrolment_tokens (org_id, created_at DESC);
COMMENT ON TABLE public.endpoint_enrolment_tokens IS
  'E-1: single-use enrolment tokens (SHA-256 of a 256-bit token; the token itself is shown once and never stored). Read only by the database.';

CREATE TABLE public.endpoints (
  asset_id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  enrolment_token_id uuid REFERENCES public.endpoint_enrolment_tokens(id) ON DELETE SET NULL,
  form_factor text NOT NULL DEFAULT 'unknown' CHECK (form_factor IN ('desktop', 'laptop', 'server', 'unknown')),
  os_family text NOT NULL DEFAULT 'windows' CHECK (os_family = 'windows'),
  computer_name text CHECK (computer_name IS NULL OR length(computer_name) <= 256),
  os_caption text CHECK (os_caption IS NULL OR length(os_caption) <= 256),
  os_build text CHECK (os_build IS NULL OR length(os_build) <= 256),
  agent_version text CHECK (agent_version IS NULL OR agent_version ~ '^[0-9A-Za-z.+-]{1,32}$'),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'revoked')),
  enrolled_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_by uuid,
  revoke_reason text CHECK (revoke_reason IS NULL OR length(revoke_reason) <= 500),
  credential_generation integer NOT NULL DEFAULT 1 CHECK (credential_generation >= 1),
  credential_rotated_at timestamptz,
  rotation_requested_at timestamptz,
  last_checkin_at timestamptz,
  checkin_count bigint NOT NULL DEFAULT 0,
  last_telemetry_at timestamptz,
  last_inventory_at timestamptz,
  inventory_requested_at timestamptz,
  next_checkin_sec integer NOT NULL DEFAULT 300 CHECK (next_checkin_sec BETWEEN 60 AND 3600),
  -- The newest value of every telemetry section: {"<section>": {"value": ..., "collected_at": "...", "items": [...]}}.
  latest jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(latest) = 'object'),
  latest_collected_at timestamptz,
  CONSTRAINT endpoints_asset_fk FOREIGN KEY (asset_id, org_id) REFERENCES public.assets(id, org_id) ON DELETE CASCADE,
  CONSTRAINT endpoints_revoked CHECK ((state = 'revoked') = (revoked_at IS NOT NULL))
);
CREATE INDEX endpoints_org_idx ON public.endpoints (org_id);
COMMENT ON TABLE public.endpoints IS
  'E-1: one enrolled Windows PC (its assets row has type windows_pc). Written only by the agent and endpoint functions.';

CREATE TABLE public.endpoint_credentials (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  endpoint_id uuid NOT NULL REFERENCES public.endpoints(asset_id) ON DELETE CASCADE,
  generation integer NOT NULL CHECK (generation >= 1),
  secret_hash text NOT NULL CHECK (secret_hash ~ '^[0-9a-f]{64}$'),
  status text NOT NULL CHECK (status IN ('active', 'retired', 'revoked')),
  created_at timestamptz NOT NULL DEFAULT now(),
  confirmed_at timestamptz,          -- the first request made with it (the device has it)
  retired_at timestamptz,
  grace_until timestamptz,
  revoked_at timestamptz,
  revoke_reason text CHECK (revoke_reason IS NULL OR revoke_reason IN ('endpoint_revoked', 'superseded', 'not_confirmed')),
  CONSTRAINT endpoint_credentials_generation_key UNIQUE (endpoint_id, generation),
  CONSTRAINT endpoint_credentials_retired CHECK (status <> 'retired' OR (retired_at IS NOT NULL AND grace_until IS NOT NULL)),
  CONSTRAINT endpoint_credentials_revoked CHECK ((status = 'revoked') = (revoked_at IS NOT NULL))
);
CREATE UNIQUE INDEX endpoint_credentials_one_active ON public.endpoint_credentials (endpoint_id) WHERE status = 'active';
COMMENT ON TABLE public.endpoint_credentials IS
  'E-1: per-device credentials, only as SHA-256 hashes of 256-bit secrets. Read only by the database (and the service key for diagnostics).';

CREATE TABLE public.endpoint_checkins (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  endpoint_id uuid NOT NULL REFERENCES public.endpoints(asset_id) ON DELETE CASCADE,
  journal_id uuid NOT NULL,
  seq bigint NOT NULL CHECK (seq >= 1),
  received_at timestamptz NOT NULL DEFAULT now(),
  agent_version text CHECK (agent_version IS NULL OR length(agent_version) <= 32),
  credential_generation integer NOT NULL,
  telemetry_kind text CHECK (telemetry_kind IS NULL OR telemetry_kind IN ('inventory', 'health')),
  telemetry_sha256 text CHECK (telemetry_sha256 IS NULL OR telemetry_sha256 ~ '^[0-9a-f]{64}$'),
  -- stored | duplicate (the same document was stored before) | stale (older than the kept history) | none (no document)
  telemetry_outcome text NOT NULL CHECK (telemetry_outcome IN ('stored', 'duplicate', 'stale', 'none')),
  CONSTRAINT endpoint_checkins_idempotency UNIQUE (endpoint_id, journal_id, seq)
);
CREATE INDEX endpoint_checkins_endpoint_idx ON public.endpoint_checkins (endpoint_id, received_at DESC);

CREATE TABLE public.endpoint_telemetry (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  endpoint_id uuid NOT NULL REFERENCES public.endpoints(asset_id) ON DELETE CASCADE,
  doc_sha256 text NOT NULL CHECK (doc_sha256 ~ '^[0-9a-f]{64}$'),
  kind text NOT NULL CHECK (kind IN ('inventory', 'health')),
  collected_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 2 AND 262144),
  document jsonb NOT NULL CHECK (jsonb_typeof(document) = 'object'),
  CONSTRAINT endpoint_telemetry_idempotency UNIQUE (endpoint_id, doc_sha256)
);
CREATE INDEX endpoint_telemetry_endpoint_idx ON public.endpoint_telemetry (endpoint_id, kind, collected_at DESC);

-- History never changes and is deleted only by the agent functions' bounded retention and the test-organisation purge. A direct
-- delete or update by an API role is refused by the grants below (none has a write grant); the owner's functions keep the bounds.

-- ── 3. Row-level security and grants ─────────────────────────────────────────────────────────────────────────────────────────────────
ALTER TABLE public.endpoint_enrolment_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.endpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.endpoint_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.endpoint_checkins ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.endpoint_telemetry ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.endpoint_enrolment_tokens, public.endpoints, public.endpoint_credentials, public.endpoint_checkins, public.endpoint_telemetry
FROM PUBLIC, anon, authenticated, service_role, app_web, media_service, monitor_worker, video_gateway, agent_service;
-- The service key reads everything (diagnostics, tests); nobody writes but the functions below.
GRANT SELECT ON public.endpoint_enrolment_tokens, public.endpoints, public.endpoint_credentials, public.endpoint_checkins, public.endpoint_telemetry TO service_role;
-- Signed-in people: the endpoints, check-ins and telemetry of the assets of their IT view.
GRANT SELECT ON public.endpoints, public.endpoint_checkins, public.endpoint_telemetry TO authenticated;

CREATE POLICY endpoints_select ON public.endpoints FOR SELECT TO authenticated
  USING (org_id = (SELECT public.current_org_id()) AND asset_id IN (SELECT public.it_view_asset_ids()));
CREATE POLICY endpoint_checkins_select ON public.endpoint_checkins FOR SELECT TO authenticated
  USING (org_id = (SELECT public.current_org_id()) AND endpoint_id IN (SELECT public.it_view_asset_ids()));
CREATE POLICY endpoint_telemetry_select ON public.endpoint_telemetry FOR SELECT TO authenticated
  USING (org_id = (SELECT public.current_org_id()) AND endpoint_id IN (SELECT public.it_view_asset_ids()));

-- ── 4. Internal helpers (no grants) ──────────────────────────────────────────────────────────────────────────────────────────────────
/**
 * Compares two SHA-256 hex digests without a timing signal: both are hashed again with a fresh random key and the results compared
 * ("double HMAC"), so how long the comparison takes says nothing about the stored value. The inputs are digests of 256-bit secrets.
 */
CREATE FUNCTION public.agent_hash_equal(p_a text, p_b text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE
  k text := gen_random_uuid()::text || gen_random_uuid()::text;
BEGIN
  IF p_a IS NULL OR p_b IS NULL THEN RETURN false; END IF;
  RETURN pg_catalog.sha256(pg_catalog.convert_to(k || p_a, 'UTF8')) = pg_catalog.sha256(pg_catalog.convert_to(k || p_b, 'UTF8'));
END
$$;

/**
 * Who is this device (every agent function calls it first, in its own transaction, no cache: a revocation counts from the next request).
 * ok only when the endpoint exists, is active, its asset is not archived, and the hash matches its active credential or a retired one
 * still inside its grace window. Every candidate is compared (no early exit). Using the active credential for the first time confirms
 * it and ends the grace of the older ones at once (the device evidently has the new secret).
 */
CREATE FUNCTION public.agent_auth(p_endpoint uuid, p_secret_hash text)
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
  v_now constant timestamptz := now();
BEGIN
  IF p_endpoint IS NULL OR p_secret_hash IS NULL OR p_secret_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN QUERY SELECT false, NULL::uuid, NULL::integer, false, false; RETURN;
  END IF;
  SELECT * INTO e FROM public.endpoints x WHERE x.asset_id = p_endpoint;
  IF NOT FOUND OR e.state <> 'active' OR EXISTS (SELECT 1 FROM public.assets a WHERE a.id = e.asset_id AND a.archived_at IS NOT NULL) THEN
    -- Same work as a real comparison, so an unknown or revoked endpoint takes as long as a wrong secret.
    PERFORM public.agent_hash_equal(p_secret_hash, repeat('0', 64));
    RETURN QUERY SELECT false, NULL::uuid, NULL::integer, false, false; RETURN;
  END IF;
  FOR c IN SELECT k.id, k.generation, k.status, k.secret_hash, k.confirmed_at, k.created_at FROM public.endpoint_credentials k
           WHERE k.endpoint_id = p_endpoint AND (k.status = 'active' OR (k.status = 'retired' AND k.grace_until > v_now)) LOOP
    IF public.agent_hash_equal(c.secret_hash, p_secret_hash) AND v_match IS NULL THEN
      v_match := c.id; v_gen := c.generation; v_status := c.status; v_confirmed := c.confirmed_at; v_created := c.created_at;
    END IF;
  END LOOP;
  IF v_match IS NULL THEN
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

-- ── 5. The agent functions (agent_service only) ──────────────────────────────────────────────────────────────────────────────────────
/**
 * Enrols one PC with a single-use token. The web route generates the device secret, sends only its hash, and shows the secret to the
 * device once. Refusals (unknown, used, revoked or expired token, archived location, a location code that is not the token's) all
 * answer {ok:false} with no reason (the route sends one generic error); when the token exists the refusal is audited with its reason.
 */
CREATE FUNCTION public.agent_enrol(p_token_hash text, p_secret_hash text, p_computer_name text, p_agent_version text,
                                   p_os_caption text DEFAULT NULL, p_form_factor text DEFAULT NULL, p_location_code text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  t public.endpoint_enrolment_tokens;
  v_now constant timestamptz := now();
  v_reason text;
  v_loc public.locations;
  v_asset uuid;
  v_name text := left(btrim(regexp_replace(coalesce(p_computer_name, ''), '[[:cntrl:]]', ' ', 'g')), 200);
  v_ff text := CASE WHEN p_form_factor IN ('desktop', 'laptop', 'server') THEN p_form_factor ELSE 'unknown' END;
  v_version text := CASE WHEN p_agent_version ~ '^[0-9A-Za-z.+-]{1,32}$' THEN p_agent_version END;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' OR p_secret_hash IS NULL OR p_secret_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN jsonb_build_object('ok', false);
  END IF;
  SELECT * INTO t FROM public.endpoint_enrolment_tokens x WHERE x.token_hash = p_token_hash FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false); END IF;
  IF t.used_at IS NOT NULL THEN v_reason := 'used';
  ELSIF t.revoked_at IS NOT NULL THEN v_reason := 'revoked';
  ELSIF t.expires_at <= v_now THEN v_reason := 'expired';
  ELSIF v_name = '' THEN v_reason := 'no_name';
  END IF;
  IF v_reason IS NULL AND t.location_id IS NOT NULL THEN
    SELECT * INTO v_loc FROM public.locations l WHERE l.id = t.location_id AND l.org_id = t.org_id;
    IF NOT FOUND OR v_loc.archived_at IS NOT NULL THEN v_reason := 'location_archived'; END IF;
  END IF;
  IF v_reason IS NULL AND nullif(btrim(coalesce(p_location_code, '')), '') IS NOT NULL
     AND (t.location_id IS NULL OR upper(btrim(p_location_code)) <> v_loc.code) THEN
    v_reason := 'wrong_location';
  END IF;
  IF v_reason IS NOT NULL THEN
    INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
    VALUES (t.org_id, NULL, 'endpoint_enrolment_refused', 'endpoint_enrolment_token', t.id, jsonb_build_object('reason', v_reason));
    RETURN jsonb_build_object('ok', false);
  END IF;

  INSERT INTO public.assets (org_id, location_id, type, name, enabled, management_mode, last_inventory_at)
  VALUES (t.org_id, t.location_id, 'windows_pc'::public.device_type, v_name, true, 'agent', NULL)
  RETURNING id INTO v_asset;
  INSERT INTO public.endpoints (asset_id, org_id, enrolment_token_id, form_factor, computer_name, os_caption, agent_version)
  VALUES (v_asset, t.org_id, t.id, v_ff, v_name, left(p_os_caption, 256), v_version);
  INSERT INTO public.endpoint_credentials (org_id, endpoint_id, generation, secret_hash, status)
  VALUES (t.org_id, v_asset, 1, p_secret_hash, 'active');
  UPDATE public.endpoint_enrolment_tokens x SET used_at = v_now, used_by_endpoint = v_asset WHERE x.id = t.id;
  INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
  VALUES (t.org_id, NULL, 'endpoint_enrolled', 'asset', v_asset,
          jsonb_build_object('token_id', t.id, 'token_created_by', t.created_by, 'location_id', t.location_id, 'name', v_name,
                             'form_factor', v_ff, 'agent_version', v_version));
  RETURN jsonb_build_object('ok', true, 'endpoint_id', v_asset, 'next_checkin_sec', 300);
END
$$;

/** The device's own view of its credential: ok, generation, whether it used a retired one in its grace window, rotation due. */
CREATE FUNCTION public.agent_authenticate(p_endpoint uuid, p_secret_hash text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  a record;
BEGIN
  SELECT * INTO a FROM public.agent_auth(p_endpoint, p_secret_hash);
  IF NOT a.ok THEN RETURN jsonb_build_object('ok', false); END IF;
  RETURN jsonb_build_object('ok', true, 'generation', a.generation, 'in_grace', a.in_grace, 'rotation_due', a.rotation_due);
END
$$;

/**
 * One check-in, authenticated in the same transaction. Idempotent: the same (journal, seq) a second time stores nothing (answer
 * duplicate = true); a document whose SHA-256 is already stored for this endpoint is not stored again; a document older than the kept
 * history is not stored (stale). The latest value of each section follows the newest collected_at (an offline PC returning with old
 * documents never overwrites newer ones). The document itself was validated by the web route (zod mirror of the schema).
 */
CREATE FUNCTION public.agent_checkin(p_endpoint uuid, p_secret_hash text, p_journal uuid, p_seq bigint, p_agent_version text,
                                     p_kind text DEFAULT NULL, p_doc jsonb DEFAULT NULL, p_doc_sha256 text DEFAULT NULL,
                                     p_doc_size integer DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  a record;
  e public.endpoints;
  v_now constant timestamptz := now();
  v_version text := CASE WHEN p_agent_version ~ '^[0-9A-Za-z.+-]{1,32}$' THEN p_agent_version END;
  v_outcome text := 'none';
  v_at timestamptz;
  v_keep integer;
  v_oldest timestamptz;
  v_count integer;
  v_latest jsonb;
  v_section text;
  v_host jsonb;
  v_os jsonb;
  v_hw jsonb;
  v_mac text;
  v_dup boolean := false;
BEGIN
  SELECT * INTO a FROM public.agent_auth(p_endpoint, p_secret_hash);
  IF NOT a.ok THEN RETURN jsonb_build_object('ok', false); END IF;
  IF p_journal IS NULL OR p_seq IS NULL OR p_seq < 1 THEN RAISE EXCEPTION 'journal and sequence' USING ERRCODE = '22023'; END IF;
  IF p_doc IS NOT NULL THEN
    IF p_kind NOT IN ('inventory', 'health') OR p_doc_sha256 IS NULL OR p_doc_sha256 !~ '^[0-9a-f]{64}$'
       OR p_doc_size IS NULL OR p_doc_size NOT BETWEEN 2 AND 262144 OR jsonb_typeof(p_doc) <> 'object'
       OR (p_doc->>'collected_at') IS NULL OR (p_doc->>'collected_at') !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$' THEN
      RAISE EXCEPTION 'telemetry document' USING ERRCODE = '22023';
    END IF;
  END IF;

  SELECT * INTO e FROM public.endpoints x WHERE x.asset_id = p_endpoint FOR UPDATE;
  UPDATE public.endpoints x SET last_checkin_at = v_now, agent_version = coalesce(v_version, x.agent_version) WHERE x.asset_id = p_endpoint;

  -- Replay of a check-in already accepted (the offline outbox after a crash): nothing is stored twice.
  IF EXISTS (SELECT 1 FROM public.endpoint_checkins c WHERE c.endpoint_id = p_endpoint AND c.journal_id = p_journal AND c.seq = p_seq) THEN
    v_dup := true;
  ELSE
    IF p_doc IS NOT NULL THEN
      -- A PC whose clock runs ahead never pins "latest": a time in the future counts as now (whole seconds, as the documents say).
      v_at := date_trunc('second', least((p_doc->>'collected_at')::timestamptz, v_now));
      v_keep := CASE WHEN p_kind = 'inventory' THEN 10 ELSE 48 END;
      IF EXISTS (SELECT 1 FROM public.endpoint_telemetry t WHERE t.endpoint_id = p_endpoint AND t.doc_sha256 = p_doc_sha256) THEN
        v_outcome := 'duplicate';
      ELSE
        SELECT count(*), min(t.collected_at) INTO v_count, v_oldest FROM (
          SELECT t.collected_at FROM public.endpoint_telemetry t WHERE t.endpoint_id = p_endpoint AND t.kind = p_kind
          ORDER BY t.collected_at DESC LIMIT v_keep) t;
        IF v_count >= v_keep AND v_at < v_oldest THEN
          v_outcome := 'stale';
        ELSE
          INSERT INTO public.endpoint_telemetry (org_id, endpoint_id, doc_sha256, kind, collected_at, size_bytes, document)
          VALUES (a.org_id, p_endpoint, p_doc_sha256, p_kind, v_at, p_doc_size, p_doc);
          v_outcome := 'stored';
          -- Bounded history: the newest v_keep documents of this kind.
          DELETE FROM public.endpoint_telemetry t WHERE t.endpoint_id = p_endpoint AND t.kind = p_kind AND t.id NOT IN (
            SELECT k.id FROM public.endpoint_telemetry k WHERE k.endpoint_id = p_endpoint AND k.kind = p_kind ORDER BY k.collected_at DESC, k.received_at DESC LIMIT v_keep);
          -- The latest value of each section present in the document, when it is newer than what is kept.
          v_latest := e.latest;
          FOREACH v_section IN ARRAY ARRAY['host', 'os', 'hardware', 'network', 'software', 'services', 'security', 'updates', 'metrics'] LOOP
            IF p_doc ? v_section AND (v_latest->v_section IS NULL OR (v_latest->v_section->>'collected_at')::timestamptz <= v_at) THEN
              v_latest := jsonb_set(v_latest, ARRAY[v_section], jsonb_build_object(
                'value', p_doc->v_section,
                'collected_at', to_char(v_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
                'items', coalesce((SELECT jsonb_agg(i) FROM jsonb_array_elements(coalesce(p_doc->'collection'->'items', '[]'::jsonb)) i
                                   WHERE i->>'section' = v_section OR i->>'section' LIKE v_section || '.%'), '[]'::jsonb)));
            END IF;
          END LOOP;
          IF p_doc ? 'collection' AND (v_latest->'collection' IS NULL OR (v_latest->'collection'->>'collected_at')::timestamptz <= v_at) THEN
            v_latest := jsonb_set(v_latest, ARRAY['collection'], jsonb_build_object(
              'value', jsonb_build_object('privilege', p_doc->'collection'->'privilege', 'powershell_version', p_doc->'collection'->'powershell_version',
                                          'duration_ms', p_doc->'collection'->'duration_ms', 'collector_version', p_doc->'collector_version'),
              'collected_at', to_char(v_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), 'items', '[]'::jsonb));
          END IF;
          v_host := CASE WHEN jsonb_typeof(p_doc->'host') = 'object' AND (v_latest->'host'->>'collected_at')::timestamptz = v_at THEN p_doc->'host' END;
          v_os := CASE WHEN jsonb_typeof(p_doc->'os') = 'object' AND (v_latest->'os'->>'collected_at')::timestamptz = v_at THEN p_doc->'os' END;
          UPDATE public.endpoints x SET
            latest = v_latest,
            latest_collected_at = greatest(x.latest_collected_at, v_at),
            last_telemetry_at = v_now,
            last_inventory_at = CASE WHEN p_kind = 'inventory' THEN v_now ELSE x.last_inventory_at END,
            computer_name = coalesce(left(v_host->>'computer_name', 256), x.computer_name),
            form_factor = CASE WHEN v_host->>'form_factor' IN ('desktop', 'laptop', 'server', 'unknown') THEN v_host->>'form_factor' ELSE x.form_factor END,
            os_caption = coalesce(left(v_os->>'caption', 256), x.os_caption),
            os_build = coalesce(left(v_os->>'build', 256), x.os_build)
          WHERE x.asset_id = p_endpoint;
          -- Shared inventory: the asset row gets the maker, model, serial number and first MAC of an inventory document.
          IF p_kind = 'inventory' THEN
            v_hw := CASE WHEN jsonb_typeof(p_doc->'hardware') = 'object' THEN p_doc->'hardware' END;
            v_mac := lower(CASE WHEN jsonb_typeof(v_hw->'macs') = 'array' THEN v_hw->'macs'->>0 END);
            UPDATE public.assets s SET
              vendor = coalesce(left(v_host->>'manufacturer', 100), s.vendor),
              model = coalesce(left(v_host->>'model', 100), s.model),
              serial = coalesce(left(v_host->>'serial_number', 200), s.serial),
              mac = CASE WHEN v_mac ~ '^[0-9a-f]{2}([:-][0-9a-f]{2}){5}$' THEN v_mac ELSE s.mac END,
              last_inventory_at = v_now
            WHERE s.id = p_endpoint AND s.org_id = a.org_id AND s.archived_at IS NULL;
          END IF;
        END IF;
      END IF;
    END IF;
    INSERT INTO public.endpoint_checkins (org_id, endpoint_id, journal_id, seq, agent_version, credential_generation, telemetry_kind, telemetry_sha256, telemetry_outcome)
    VALUES (a.org_id, p_endpoint, p_journal, p_seq, v_version, a.generation, CASE WHEN p_doc IS NOT NULL THEN p_kind END,
            CASE WHEN p_doc IS NOT NULL THEN p_doc_sha256 END, v_outcome);
    UPDATE public.endpoints x SET checkin_count = x.checkin_count + 1 WHERE x.asset_id = p_endpoint;
    -- Bounded retention of check-ins: 14 days, and at most the newest 4,000 rows per endpoint (checked every 100 check-ins).
    DELETE FROM public.endpoint_checkins c WHERE c.endpoint_id = p_endpoint AND c.received_at < v_now - interval '14 days';
    IF (e.checkin_count + 1) % 100 = 0 THEN
      DELETE FROM public.endpoint_checkins c WHERE c.endpoint_id = p_endpoint AND c.id NOT IN (
        SELECT k.id FROM public.endpoint_checkins k WHERE k.endpoint_id = p_endpoint ORDER BY k.received_at DESC LIMIT 4000);
    END IF;
  END IF;

  SELECT * INTO e FROM public.endpoints x WHERE x.asset_id = p_endpoint;
  RETURN jsonb_build_object(
    'ok', true,
    'duplicate', v_dup,
    'telemetry', v_outcome,
    'generation', a.generation,
    'next_checkin_sec', e.next_checkin_sec,
    'inventory_due', e.last_inventory_at IS NULL OR e.last_inventory_at < v_now - interval '24 hours'
                     OR (e.inventory_requested_at IS NOT NULL AND e.inventory_requested_at > e.last_inventory_at),
    'rotation_due', a.rotation_due);
END
$$;

/**
 * Rotates the device's credential (the web route made the new secret and sends only its hash). Only when a rotation is due. The current
 * active credential is retired with a 24-hour grace window when the device has confirmed it, and revoked when it never did (the device
 * kept using the older one, so it never received it); an older retired one keeps its original grace (never extended).
 */
CREATE FUNCTION public.agent_rotate(p_endpoint uuid, p_secret_hash text, p_new_hash text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  a record;
  cur public.endpoint_credentials;
  v_gen integer;
  v_now constant timestamptz := now();
BEGIN
  IF p_new_hash IS NULL OR p_new_hash !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'new credential' USING ERRCODE = '22023'; END IF;
  PERFORM 1 FROM public.endpoints x WHERE x.asset_id = p_endpoint FOR UPDATE;
  SELECT * INTO a FROM public.agent_auth(p_endpoint, p_secret_hash);
  IF NOT a.ok THEN RETURN jsonb_build_object('ok', false); END IF;
  IF NOT a.rotation_due THEN RETURN jsonb_build_object('ok', true, 'rotated', false, 'generation', a.generation); END IF;
  SELECT * INTO cur FROM public.endpoint_credentials k WHERE k.endpoint_id = p_endpoint AND k.status = 'active' FOR UPDATE;
  IF FOUND THEN
    IF cur.confirmed_at IS NULL THEN
      UPDATE public.endpoint_credentials k SET status = 'revoked', revoked_at = v_now, revoke_reason = 'not_confirmed' WHERE k.id = cur.id;
    ELSE
      UPDATE public.endpoint_credentials k SET status = 'retired', retired_at = v_now, grace_until = v_now + interval '24 hours' WHERE k.id = cur.id;
    END IF;
  END IF;
  v_gen := coalesce((SELECT max(k.generation) FROM public.endpoint_credentials k WHERE k.endpoint_id = p_endpoint), 0) + 1;
  INSERT INTO public.endpoint_credentials (org_id, endpoint_id, generation, secret_hash, status)
  VALUES (a.org_id, p_endpoint, v_gen, p_new_hash, 'active');
  UPDATE public.endpoints x SET credential_generation = v_gen, credential_rotated_at = v_now, rotation_requested_at = NULL WHERE x.asset_id = p_endpoint;
  INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
  VALUES (a.org_id, NULL, 'endpoint_credential_rotated', 'asset', p_endpoint, jsonb_build_object('generation', v_gen, 'from_generation', a.generation));
  RETURN jsonb_build_object('ok', true, 'rotated', true, 'generation', v_gen);
END
$$;

-- ── 6. The administration functions (app_web, service_role) ──────────────────────────────────────────────────────────────────────────
/** A new enrolment token (its hash only), optionally for one location, valid 1 hour to 7 days. Audited. */
CREATE FUNCTION public.endpoint_token_create(p_org uuid, p_actor uuid, p_token_hash text, p_location uuid DEFAULT NULL,
                                             p_valid_hours integer DEFAULT 72, p_label text DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_id uuid;
  v_label text := nullif(btrim(coalesce(p_label, '')), '');
BEGIN
  IF p_actor IS NULL THEN RAISE EXCEPTION 'an acting person is required' USING ERRCODE = '42501'; END IF;
  PERFORM public.inventory_check_admin(p_org, p_actor);
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'token hash' USING ERRCODE = '22023'; END IF;
  IF p_valid_hours IS NULL OR p_valid_hours NOT BETWEEN 1 AND 168 THEN RAISE EXCEPTION 'a token is valid for 1 to 168 hours' USING ERRCODE = '22023'; END IF;
  IF v_label IS NOT NULL AND length(v_label) > 200 THEN RAISE EXCEPTION 'the label is too long' USING ERRCODE = '22023'; END IF;
  IF p_location IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.locations l WHERE l.id = p_location AND l.org_id = p_org AND l.archived_at IS NULL) THEN
    RAISE EXCEPTION 'location not found' USING ERRCODE = 'P0002';
  END IF;
  INSERT INTO public.endpoint_enrolment_tokens (org_id, location_id, token_hash, label, created_by, expires_at)
  VALUES (p_org, p_location, p_token_hash, v_label, p_actor, now() + make_interval(hours => p_valid_hours))
  RETURNING id INTO v_id;
  INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
  VALUES (p_org, p_actor, 'endpoint_enrolment_token_created', 'endpoint_enrolment_token', v_id,
          jsonb_build_object('location_id', p_location, 'valid_hours', p_valid_hours, 'label', v_label));
  RETURN v_id;
END
$$;

CREATE FUNCTION public.endpoint_token_revoke(p_org uuid, p_actor uuid, p_token uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  n integer;
BEGIN
  IF p_actor IS NULL THEN RAISE EXCEPTION 'an acting person is required' USING ERRCODE = '42501'; END IF;
  PERFORM public.inventory_check_admin(p_org, p_actor);
  UPDATE public.endpoint_enrolment_tokens t SET revoked_at = now(), revoked_by = p_actor
  WHERE t.id = p_token AND t.org_id = p_org AND t.revoked_at IS NULL AND t.used_at IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n = 0 THEN RETURN false; END IF;
  INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
  VALUES (p_org, p_actor, 'endpoint_enrolment_token_revoked', 'endpoint_enrolment_token', p_token, '{}'::jsonb);
  RETURN true;
END
$$;

/** Revokes an endpoint: every credential at once (the next request of the device is refused). The asset and all history stay. */
CREATE FUNCTION public.endpoint_revoke(p_org uuid, p_actor uuid, p_endpoint uuid, p_reason text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
  v_now constant timestamptz := now();
  n integer;
BEGIN
  IF p_actor IS NULL THEN RAISE EXCEPTION 'an acting person is required' USING ERRCODE = '42501'; END IF;
  PERFORM public.inventory_check_admin(p_org, p_actor);
  IF v_reason IS NULL OR length(v_reason) NOT BETWEEN 3 AND 500 THEN RAISE EXCEPTION 'a reason of 3 to 500 characters' USING ERRCODE = '22023'; END IF;
  UPDATE public.endpoints e SET state = 'revoked', revoked_at = v_now, revoked_by = p_actor, revoke_reason = v_reason, rotation_requested_at = NULL
  WHERE e.asset_id = p_endpoint AND e.org_id = p_org AND e.state = 'active';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n = 0 THEN RETURN false; END IF;
  UPDATE public.endpoint_credentials k SET status = 'revoked', revoked_at = v_now, revoke_reason = 'endpoint_revoked'
  WHERE k.endpoint_id = p_endpoint AND k.status <> 'revoked';
  INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
  VALUES (p_org, p_actor, 'endpoint_revoked', 'asset', p_endpoint, jsonb_build_object('reason', v_reason));
  RETURN true;
END
$$;

/** Asks for a new device credential at the next check-in (the old one keeps working for 24 hours after the device received it). */
CREATE FUNCTION public.endpoint_request_rotation(p_org uuid, p_actor uuid, p_endpoint uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  n integer;
BEGIN
  IF p_actor IS NULL THEN RAISE EXCEPTION 'an acting person is required' USING ERRCODE = '42501'; END IF;
  PERFORM public.inventory_check_admin(p_org, p_actor);
  UPDATE public.endpoints e SET rotation_requested_at = now() WHERE e.asset_id = p_endpoint AND e.org_id = p_org AND e.state = 'active';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n = 0 THEN RETURN false; END IF;
  INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
  VALUES (p_org, p_actor, 'endpoint_rotation_requested', 'asset', p_endpoint, '{}'::jsonb);
  RETURN true;
END
$$;

/** The organisation's enrolment tokens for the administration page (never the hash). */
CREATE FUNCTION public.endpoint_tokens_list(p_org uuid, p_actor uuid)
RETURNS TABLE (id uuid, location_id uuid, location_code text, location_name text, label text, created_by uuid, created_by_name text,
               created_at timestamptz, expires_at timestamptz, used_at timestamptz, used_by_endpoint uuid, revoked_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF p_actor IS NULL THEN RAISE EXCEPTION 'an acting person is required' USING ERRCODE = '42501'; END IF;
  PERFORM public.inventory_check_admin(p_org, p_actor);
  RETURN QUERY
  SELECT t.id, t.location_id, l.code, l.name, t.label, t.created_by, p.full_name, t.created_at, t.expires_at, t.used_at, t.used_by_endpoint, t.revoked_at
  FROM public.endpoint_enrolment_tokens t
  LEFT JOIN public.locations l ON l.id = t.location_id AND l.org_id = t.org_id
  LEFT JOIN public.profiles p ON p.id = t.created_by AND p.org_id = t.org_id
  WHERE t.org_id = p_org AND t.created_at > now() - interval '30 days'
  ORDER BY t.created_at DESC
  LIMIT 200;
END
$$;

-- Tests only: age an endpoint's clocks in a TEST organisation (token expiry, grace windows, last check-in), like nvr_login_state_age_test.
CREATE FUNCTION public.endpoint_age_test(p_org uuid, p_token uuid, p_endpoint uuid, p_seconds integer) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  d interval := make_interval(secs => p_seconds);
BEGIN
  PERFORM public.inventory_require_test_org(p_org);
  IF p_token IS NOT NULL THEN
    UPDATE public.endpoint_enrolment_tokens t SET created_at = t.created_at - d, expires_at = t.expires_at - d WHERE t.id = p_token AND t.org_id = p_org;
  END IF;
  IF p_endpoint IS NOT NULL THEN
    UPDATE public.endpoint_credentials k SET created_at = k.created_at - d, grace_until = k.grace_until - d, retired_at = k.retired_at - d
    WHERE k.endpoint_id = p_endpoint AND k.org_id = p_org;
    UPDATE public.endpoints e SET last_checkin_at = e.last_checkin_at - d, last_inventory_at = e.last_inventory_at - d WHERE e.asset_id = p_endpoint AND e.org_id = p_org;
  END IF;
END
$$;

-- ── 7. Privileges of the new functions ───────────────────────────────────────────────────────────────────────────────────────────────
REVOKE ALL ON FUNCTION
  public.agent_hash_equal(text, text),
  public.agent_auth(uuid, text),
  public.agent_enrol(text, text, text, text, text, text, text),
  public.agent_authenticate(uuid, text),
  public.agent_checkin(uuid, text, uuid, bigint, text, text, jsonb, text, integer),
  public.agent_rotate(uuid, text, text),
  public.endpoint_token_create(uuid, uuid, text, uuid, integer, text),
  public.endpoint_token_revoke(uuid, uuid, uuid),
  public.endpoint_revoke(uuid, uuid, uuid, text),
  public.endpoint_request_rotation(uuid, uuid, uuid),
  public.endpoint_tokens_list(uuid, uuid),
  public.endpoint_age_test(uuid, uuid, uuid, integer)
FROM PUBLIC, anon, authenticated, service_role, app_web, media_service, monitor_worker, video_gateway, agent_service;
GRANT EXECUTE ON FUNCTION
  public.agent_enrol(text, text, text, text, text, text, text),
  public.agent_authenticate(uuid, text),
  public.agent_checkin(uuid, text, uuid, bigint, text, text, jsonb, text, integer),
  public.agent_rotate(uuid, text, text)
TO agent_service;
GRANT EXECUTE ON FUNCTION
  public.endpoint_token_create(uuid, uuid, text, uuid, integer, text),
  public.endpoint_token_revoke(uuid, uuid, uuid),
  public.endpoint_revoke(uuid, uuid, uuid, text),
  public.endpoint_request_rotation(uuid, uuid, uuid),
  public.endpoint_tokens_list(uuid, uuid)
TO app_web, service_role;
GRANT EXECUTE ON FUNCTION public.endpoint_age_test(uuid, uuid, uuid, integer) TO service_role;

-- ── 8. service_role_grants(): the new role too ───────────────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.service_role_grants()
 RETURNS TABLE(grantee text, relation text, privilege text, column_name text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  WITH r AS (
    SELECT oid, rolname FROM pg_catalog.pg_roles WHERE rolname IN ('app_web', 'media_service', 'monitor_worker', 'video_gateway', 'agent_service')
  )
  SELECT r.rolname::text, c.relname::text, a.privilege_type::text, NULL::text
  FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a JOIN r ON r.oid = a.grantee
  WHERE n.nspname = 'public'
  UNION ALL
  SELECT r.rolname::text, c.relname::text, a.privilege_type::text, at.attname::text
  FROM pg_catalog.pg_attribute at JOIN pg_catalog.pg_class c ON c.oid = at.attrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL pg_catalog.aclexplode(at.attacl) a JOIN r ON r.oid = a.grantee
  WHERE n.nspname = 'public' AND at.attacl IS NOT NULL AND NOT at.attisdropped
  UNION ALL
  SELECT r.rolname::text, 'schema:' || n.nspname::text, a.privilege_type::text, NULL::text
  FROM pg_catalog.pg_namespace n CROSS JOIN LATERAL pg_catalog.aclexplode(n.nspacl) a JOIN r ON r.oid = a.grantee
$function$;

-- ── 9. privilege_violations(): as in 20261021000051, plus the agent role and the endpoint tables ─────────────────────────────────────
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
                                    'endpoint_enrolment_tokens', 'endpoint_credentials')
    AND x.grantee = (SELECT oid FROM r WHERE rolname = 'authenticated')
  UNION ALL
  SELECT pg_catalog.format('%s: %s may %s (written by the database only)', x.relname, (SELECT rolname FROM r WHERE r.oid = x.grantee), x.privilege_type)
  FROM relacl x WHERE x.relname IN ('vault_reads', 'rate_limit_hits', 'sign_in_attempts', 'security_settings', 'worker_leases', 'test_fixture_switch', 'nvr_login_state',
                                    'endpoint_enrolment_tokens', 'endpoints', 'endpoint_credentials', 'endpoint_checkins', 'endpoint_telemetry')
    AND x.privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')
    AND x.grantee <> (SELECT c.relowner FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = x.relname)
  UNION ALL
  -- E-1: the token and credential hashes are read by the database itself and the service key (diagnostics) only.
  SELECT pg_catalog.format('%s: %s may %s (the hashes are read by the database only)', x.relname, (SELECT rolname FROM r WHERE r.oid = x.grantee), x.privilege_type)
  FROM relacl x WHERE x.relname IN ('endpoint_enrolment_tokens', 'endpoint_credentials')
    AND x.grantee NOT IN (SELECT oid FROM r WHERE rolname IN ('service_role', public.db_owner_role()))
  UNION ALL
  SELECT pg_catalog.format('%s (column): %s may %s (the hashes are read by the database only)', x.relname, (SELECT rolname FROM r WHERE r.oid = x.grantee), x.privilege_type)
  FROM colacl x WHERE x.relname IN ('endpoint_enrolment_tokens', 'endpoint_credentials')
  UNION ALL
  SELECT pg_catalog.format('%s: app_web may %s (observations are written by the worker)', x.relname, x.privilege_type)
  FROM relacl x WHERE x.relname IN ('check_state', 'outages', 'worker_state', 'monitor_gaps', 'media_sessions') AND x.privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')
    AND x.grantee = (SELECT oid FROM r WHERE rolname = 'app_web')
  UNION ALL
  -- Final clean-up (Y-R4): the inventory tables too, for INSERT and UPDATE.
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
  SELECT pg_catalog.format('%s: agent_service has %s (it may only call the four agent functions)', x.relname, x.privilege_type)
  FROM relacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'agent_service')
  UNION ALL
  SELECT pg_catalog.format('%s (column): agent_service has %s', x.relname, x.privilege_type) FROM colacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'agent_service')
  UNION ALL
  SELECT pg_catalog.format('function %s: agent_service may execute (only agent_enrol, agent_authenticate, agent_checkin, agent_rotate)', x.proname)
  FROM fnacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'agent_service')
    AND x.proname NOT IN ('agent_enrol', 'agent_authenticate', 'agent_checkin', 'agent_rotate')
  UNION ALL
  SELECT pg_catalog.format('function %s: %s may execute it (an agent function: agent_service only)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname IN ('agent_enrol', 'agent_authenticate', 'agent_checkin', 'agent_rotate')
    AND x.grantee <> x.proowner AND x.grantee <> (SELECT oid FROM r WHERE rolname = 'agent_service')
  UNION ALL
  SELECT pg_catalog.format('function %s: %s may execute it (internal; only the agent functions call it)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname IN ('agent_auth', 'agent_hash_equal') AND x.grantee <> x.proowner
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
  -- Final clean-up (Y-R3): the break-glass is the database owner's alone.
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

REVOKE ALL ON FUNCTION public.privilege_violations(), public.service_role_grants()
FROM PUBLIC, anon, authenticated, service_role, app_web, media_service, monitor_worker, video_gateway, agent_service;
GRANT EXECUTE ON FUNCTION public.privilege_violations(), public.service_role_grants() TO service_role;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.privilege_violations()) THEN
    RAISE EXCEPTION 'privilege_violations() is not empty after 0053: %', (SELECT string_agg(v, '; ') FROM public.privilege_violations() v);
  END IF;
END
$$;

NOTIFY pgrst, 'reload schema';

COMMIT;
