-- DW-2 fix round 1 (review DW2-R7): the first super administrator of a new installation (scripts/create-first-admin.mjs) is claimed in
-- the database before anything is made, so two runs at the same time can never make two first owners, and a run that stopped half way
-- (the user made, the rights not granted) is completed by running the same command again instead of being refused.
-- public.first_owner_claim(email), service_role only, under an advisory lock for the transaction:
--   'claimed'  nobody claimed it and no super administrator exists: this address is now the first owner (one row, for good);
--   'resume'   this same address claimed it before: the script completes what is missing (organisation, user, profile, rights);
--   'taken'    another address claimed it: refused;
--   'exists'   a super administrator exists already (an installation set up before this migration, or the dev seed): refused.
-- The claim records the address only (no password, no id). Nobody reads the table through the API (RLS on, every right revoked).
--
-- Rollback: supabase/rollback/20261021000070_dw2_first_owner_guard_rollback.sql (dry run: -v drishti_dry_run=1).

BEGIN;

CREATE TABLE IF NOT EXISTS public.install_first_owner (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  email text NOT NULL CHECK (email = lower(btrim(email)) AND length(email) BETWEEN 3 AND 320),
  claimed_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.install_first_owner IS 'DW-2 fix round 1: the one claim of the first super administrator (scripts/create-first-admin.mjs); at most one row.';
ALTER TABLE public.install_first_owner ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.install_first_owner FROM PUBLIC, anon, authenticated, service_role, app_web, media_service, monitor_worker, video_gateway;

CREATE OR REPLACE FUNCTION public.first_owner_claim(p_email text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_claimed text;
BEGIN
  IF v_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' OR length(v_email) > 320 THEN
    RAISE EXCEPTION 'not an e-mail address' USING ERRCODE = '22023';
  END IF;
  -- One claim at a time (two runs at once: the second waits, then sees the first one's row).
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('drishti.first_owner_claim'));
  SELECT f.email INTO v_claimed FROM public.install_first_owner f WHERE f.id;
  IF v_claimed IS NOT NULL THEN
    RETURN CASE WHEN v_claimed = v_email THEN 'resume' ELSE 'taken' END;
  END IF;
  IF EXISTS (SELECT 1 FROM public.profiles p WHERE p.role = 'platform_owner') THEN
    RETURN 'exists';
  END IF;
  INSERT INTO public.install_first_owner (email) VALUES (v_email);
  RETURN 'claimed';
END
$$;
REVOKE ALL ON FUNCTION public.first_owner_claim(text) FROM PUBLIC, anon, authenticated, service_role, app_web, media_service, monitor_worker, video_gateway;
GRANT EXECUTE ON FUNCTION public.first_owner_claim(text) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
