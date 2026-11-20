-- Rollback of 20261021000054_e1_review_fixes.sql (E-1 review fix round 1). Runs in its own transaction.
-- Dry run first (everything is undone at the end):  psql -v ON_ERROR_STOP=1 -v drishti_dry_run=1 -f <this file>
-- For real:                                         psql -v ON_ERROR_STOP=1 -f <this file>
-- Puts back verbatim agent_auth of 0053 (no endpoint lock first, no audit of a presented revoked credential), drops the asset guard
-- (the Assets screen's own refusal in lib/inventory/assets.ts stays in the code) and the column revoked_presented_at. The audit rows
-- endpoint_revoked_credential_presented stay (append-only).

BEGIN;

DROP TRIGGER assets_endpoint_guard ON public.assets;
DROP FUNCTION public.assets_endpoint_guard();

-- agent_auth as in 20261021000053.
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
REVOKE ALL ON FUNCTION public.agent_auth(uuid, text)
FROM PUBLIC, anon, authenticated, service_role, app_web, media_service, monitor_worker, video_gateway, agent_service;

ALTER TABLE public.endpoint_credentials DROP COLUMN revoked_presented_at;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.privilege_violations()) THEN RAISE EXCEPTION 'rollback of 0054: privilege_violations() is not empty'; END IF;
END
$$;

NOTIFY pgrst, 'reload schema';

\if :{?drishti_dry_run}
ROLLBACK;
\else
COMMIT;
\endif
