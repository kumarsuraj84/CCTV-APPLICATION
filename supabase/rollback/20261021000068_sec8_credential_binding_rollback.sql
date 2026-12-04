-- Rollback of 20261021000068_sec8_credential_binding.sql: back to the definitions before it (20261021000035 for the two readers,
-- 20261021000033 for recorder_secret_equals; taken with pg_get_functiondef from the dev stack before 0068). Grants are kept by
-- CREATE OR REPLACE. Run as the application's owner: psql -v ON_ERROR_STOP=1 [-v drishti_dry_run=1] -f this file.
BEGIN;

CREATE OR REPLACE FUNCTION public.recorder_credential_read(p_recorder uuid, p_purpose text, p_actor uuid DEFAULT NULL::uuid)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_role text := public.service_caller_role();
  v_org uuid;
  v_secret uuid;
  v_on boolean;
  v text;
BEGIN
  IF p_purpose IS NULL OR NOT public.credential_purpose_allowed(v_role, p_purpose) THEN
    RAISE LOG 'drishti: NVR login read refused (role %, recorder %, purpose %, reason purpose_not_allowed)', v_role, p_recorder, coalesce(p_purpose, 'none');
    RAISE EXCEPTION 'this service may not read NVR logins for this purpose' USING ERRCODE = '42501';
  END IF;
  SELECT r.org_id, r.secret_id, r.monitoring_enabled INTO v_org, v_secret, v_on FROM public.recorders r WHERE r.id = p_recorder;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF v_role = 'service_role' AND NOT public.service_role_may_read_credentials(v_org) THEN
    RAISE LOG 'drishti: NVR login read refused (role %, recorder %, purpose %, reason service_key_locked)', v_role, p_recorder, p_purpose;
    RAISE EXCEPTION 'NVR logins are not read with the service key in this organisation' USING ERRCODE = '42501';
  END IF;
  IF NOT v_on THEN
    RAISE LOG 'drishti: NVR login read refused (role %, recorder %, purpose %, reason monitoring_off)', v_role, p_recorder, p_purpose;
    RAISE EXCEPTION 'monitoring is switched off for this NVR: its login is not read' USING ERRCODE = '55000';
  END IF;
  SELECT ds.decrypted_secret INTO v FROM vault.decrypted_secrets ds WHERE ds.id = v_secret;
  INSERT INTO public.vault_reads (org_id, recorder_id, db_role, actor_id, purpose, outcome)
  VALUES (v_org, p_recorder, v_role, p_actor, p_purpose, CASE WHEN v IS NULL THEN 'none' ELSE 'read' END);
  RETURN v;
END
$function$;

CREATE OR REPLACE FUNCTION public.recorder_read_credential(p_recorder uuid)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_role text := public.service_caller_role();
  v_org uuid;
  v_secret uuid;
  v_on boolean;
  v text;
BEGIN
  SELECT r.org_id, r.secret_id, r.monitoring_enabled INTO v_org, v_secret, v_on FROM public.recorders r WHERE r.id = p_recorder;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF v_role = 'service_role' AND NOT public.service_role_may_read_credentials(v_org) THEN
    RAISE LOG 'drishti: NVR login read refused (role %, recorder %, purpose unspecified, reason service_key_locked)', v_role, p_recorder;
    RAISE EXCEPTION 'NVR logins are not read with the service key in this organisation' USING ERRCODE = '42501';
  END IF;
  IF NOT v_on THEN
    RAISE LOG 'drishti: NVR login read refused (role %, recorder %, purpose unspecified, reason monitoring_off)', v_role, p_recorder;
    RAISE EXCEPTION 'monitoring is switched off for this NVR: its login is not read' USING ERRCODE = '55000';
  END IF;
  SELECT ds.decrypted_secret INTO v FROM vault.decrypted_secrets ds WHERE ds.id = v_secret;
  INSERT INTO public.vault_reads (org_id, recorder_id, db_role, purpose, outcome)
  VALUES (v_org, p_recorder, v_role, 'unspecified', CASE WHEN v IS NULL THEN 'none' ELSE 'read' END);
  RETURN v;
END
$function$;

CREATE OR REPLACE FUNCTION public.recorder_secret_equals(p_org uuid, p_recorder uuid, p_secret text, p_actor uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_same boolean;
BEGIN
  SELECT EXISTS (SELECT 1 FROM public.recorders r JOIN vault.decrypted_secrets ds ON ds.id = r.secret_id
                 WHERE r.id = p_recorder AND r.org_id = p_org AND ds.decrypted_secret = p_secret) INTO v_same;
  INSERT INTO public.vault_reads (org_id, recorder_id, db_role, actor_id, purpose, outcome)
  VALUES (p_org, p_recorder, public.service_caller_role(), p_actor, 'import_compare', 'compared');
  RETURN v_same;
END
$function$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.privilege_violations()) THEN
    RAISE EXCEPTION 'privilege_violations() is not empty after the rollback of 0068';
  END IF;
END
$$;

DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261021000068';
NOTIFY pgrst, 'reload schema';

\if :{?drishti_dry_run}
ROLLBACK;
\else
COMMIT;
\endif
