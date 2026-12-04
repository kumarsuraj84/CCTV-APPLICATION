-- Package E-1, review fix round 1 (.superpowers/sdd/drishti2/e1-review.md).
--
--  1. I-3: an enrolled Windows PC keeps its asset type and its management mode. A direct write by any API role (the web app's Assets
--     screen, the service key) can neither make an asset a windows_pc nor turn a windows_pc into something else, nor change its
--     management mode 'agent' (trigger assets_endpoint_guard; SQLSTATE DR053). Only enrolment (agent_enrol, owned by the database owner)
--     makes such rows.
--  2. M-4: agent_auth locks the endpoint row FIRST (as endpoint_revoke and agent_rotate do), so a first use of a new credential at the
--     same moment as a revocation can no longer deadlock (endpoints, then endpoint_credentials, everywhere).
--  3. M-2: presenting a revoked credential (a revoked endpoint, a superseded or never-received generation) is audited as
--     endpoint_revoked_credential_presented, at most once an hour per credential (column revoked_presented_at): the signal that a copied
--     secret is being used. The answer to the device stays the same generic refusal.
--  4. M-5: the comment of agent_auth no longer claims equal work for unknown and known endpoints (it reveals only whether a random,
--     unguessable endpoint id exists).
-- SECURITY DEFINER functions use SET search_path = '' with qualified names; explicit REVOKE / GRANT on every new or replaced function.
-- Rollback: supabase/rollback/20261021000054_e1_review_fixes_rollback.sql (dry run: -v drishti_dry_run=1).

BEGIN;

-- ── 1. I-3: the asset type of an enrolled PC ─────────────────────────────────────────────────────────────────────────────────────────
CREATE FUNCTION public.assets_endpoint_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  -- The database owner's functions (agent_enrol, the archive, the purge of test organisations) may.
  IF current_user IN ((SELECT pg_catalog.pg_get_userbyid(d.datdba) FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database()), 'supabase_admin') THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.type::text = 'windows_pc' THEN
      RAISE EXCEPTION 'a Windows PC with the agent is added by enrolment (Endpoints page), not here' USING ERRCODE = 'DR053';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.type::text = 'windows_pc' AND (NEW.type IS DISTINCT FROM OLD.type OR NEW.management_mode IS DISTINCT FROM OLD.management_mode) THEN
    RAISE EXCEPTION 'an enrolled Windows PC keeps its type and management mode (manage it under Endpoints)' USING ERRCODE = 'DR053';
  END IF;
  IF NEW.type::text = 'windows_pc' AND OLD.type::text <> 'windows_pc' THEN
    RAISE EXCEPTION 'an asset becomes a Windows PC with the agent only by enrolment' USING ERRCODE = 'DR053';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER assets_endpoint_guard BEFORE INSERT OR UPDATE OF type, management_mode ON public.assets
  FOR EACH ROW EXECUTE FUNCTION public.assets_endpoint_guard();

-- ── 2 and 3. agent_auth: endpoint row first; a presented revoked credential is audited ───────────────────────────────────────────────
ALTER TABLE public.endpoint_credentials ADD COLUMN revoked_presented_at timestamptz;
COMMENT ON COLUMN public.endpoint_credentials.revoked_presented_at IS
  'E-1 fix round 1 (M-2): the last time this revoked credential was presented (audited at most once an hour).';

/**
 * Who is this device (every agent function calls it first, in its own transaction, no cache: a revocation counts from the next request).
 * ok only when the endpoint exists, is active, its asset is not archived, and the hash matches its active credential or a retired one
 * still inside its grace window. Every candidate is compared (no early exit). Using the active credential for the first time confirms
 * it and ends the grace of the older ones at once (the device evidently has the new secret).
 * Fix round 1: the endpoint row is locked first (M-4: the same order as endpoint_revoke and agent_rotate); a revoked credential that is
 * presented again is audited (M-2, at most once an hour per credential). An unknown endpoint costs one hash, a known one a few more:
 * the difference says only whether a random 122-bit endpoint id exists (M-5).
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
    -- M-2: a revoked (or grace-expired) credential of this endpoint presented again: someone holds a copy, or a device was left behind.
    FOR c IN SELECT k.id, k.generation, k.status, k.secret_hash, k.revoke_reason, k.revoked_presented_at FROM public.endpoint_credentials k
             WHERE k.endpoint_id = p_endpoint AND (k.status = 'revoked' OR (k.status = 'retired' AND k.grace_until <= v_now) OR NOT v_live) LOOP
      IF public.agent_hash_equal(c.secret_hash, p_secret_hash) THEN
        IF c.revoked_presented_at IS NULL OR c.revoked_presented_at < v_now - interval '1 hour' THEN
          UPDATE public.endpoint_credentials k SET revoked_presented_at = v_now WHERE k.id = c.id;
          INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
          VALUES (e.org_id, NULL, 'endpoint_revoked_credential_presented', 'asset', p_endpoint,
                  jsonb_build_object('generation', c.generation, 'status', c.status, 'revoke_reason', c.revoke_reason, 'endpoint_state', e.state));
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

REVOKE ALL ON FUNCTION public.agent_auth(uuid, text), public.assets_endpoint_guard()
FROM PUBLIC, anon, authenticated, service_role, app_web, media_service, monitor_worker, video_gateway, agent_service;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.privilege_violations()) THEN
    RAISE EXCEPTION 'privilege_violations() is not empty after 0054: %', (SELECT string_agg(v, '; ') FROM public.privilege_violations() v);
  END IF;
END
$$;

NOTIFY pgrst, 'reload schema';

COMMIT;
