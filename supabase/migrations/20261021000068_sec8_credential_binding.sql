-- Security review 1, SEC-8: an NVR login is read only through the secret that belongs to that NVR.
-- The credential readers (recorder_credential_read and recorder_read_credential, 20261021000035) and the import comparison
-- (recorder_secret_equals, 20261021000033) decrypted whatever vault secret public.recorders.secret_id pointed to. That pointer is
-- guarded only by a trigger that a session can switch off with its own setting (drishti.vault_write, 20261021000019), so a direct SQL
-- session as service_role or the owner could point one NVR at another organisation's secret and read it through an NVR whose
-- organisation allows service-key reads. Every secret is written by the owner's functions under the name 'recorder:<recorder id>'
-- (recorder_store_credential, 20261021000019/0021/0022); a role that is not the owner cannot rename a secret. Now each reader also
-- requires that name, so a pointer to another NVR's secret reads nothing: the readers refuse (and log the refusal), the comparison
-- answers false. No session setting is involved. Behaviour is unchanged for every correctly stored login (dev stack: 231 of 231
-- recorders with a secret carry their own name). Same on Supabase Vault and on the plain-PostgreSQL Vault replacement.
--
-- Rollback: supabase/rollback/20261021000068_sec8_credential_binding_rollback.sql (dry run: -v drishti_dry_run=1).

BEGIN;

CREATE OR REPLACE FUNCTION public.recorder_credential_read(p_recorder uuid, p_purpose text, p_actor uuid DEFAULT NULL) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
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
  -- SEC-8: the secret must be this NVR's own ('recorder:<id>', written only by the owner's functions).
  IF v_secret IS NOT NULL AND NOT EXISTS (SELECT 1 FROM vault.secrets s WHERE s.id = v_secret AND s.name = 'recorder:' || p_recorder::text) THEN
    RAISE LOG 'drishti: NVR login read refused (role %, recorder %, purpose %, reason secret_not_bound)', v_role, p_recorder, p_purpose;
    RAISE EXCEPTION 'this NVR''s login pointer does not name its own secret: not read' USING ERRCODE = '42501';
  END IF;
  SELECT ds.decrypted_secret INTO v FROM vault.decrypted_secrets ds WHERE ds.id = v_secret AND ds.name = 'recorder:' || p_recorder::text;
  INSERT INTO public.vault_reads (org_id, recorder_id, db_role, actor_id, purpose, outcome)
  VALUES (v_org, p_recorder, v_role, p_actor, p_purpose, CASE WHEN v IS NULL THEN 'none' ELSE 'read' END);
  RETURN v;
END
$$;

CREATE OR REPLACE FUNCTION public.recorder_read_credential(p_recorder uuid) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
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
  -- SEC-8: the secret must be this NVR's own ('recorder:<id>', written only by the owner's functions).
  IF v_secret IS NOT NULL AND NOT EXISTS (SELECT 1 FROM vault.secrets s WHERE s.id = v_secret AND s.name = 'recorder:' || p_recorder::text) THEN
    RAISE LOG 'drishti: NVR login read refused (role %, recorder %, purpose unspecified, reason secret_not_bound)', v_role, p_recorder;
    RAISE EXCEPTION 'this NVR''s login pointer does not name its own secret: not read' USING ERRCODE = '42501';
  END IF;
  SELECT ds.decrypted_secret INTO v FROM vault.decrypted_secrets ds WHERE ds.id = v_secret AND ds.name = 'recorder:' || p_recorder::text;
  INSERT INTO public.vault_reads (org_id, recorder_id, db_role, purpose, outcome)
  VALUES (v_org, p_recorder, v_role, 'unspecified', CASE WHEN v IS NULL THEN 'none' ELSE 'read' END);
  RETURN v;
END
$$;

CREATE OR REPLACE FUNCTION public.recorder_secret_equals(p_org uuid, p_recorder uuid, p_secret text, p_actor uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_same boolean;
BEGIN
  -- SEC-8: only this NVR's own secret ('recorder:<id>') is compared.
  SELECT EXISTS (SELECT 1 FROM public.recorders r JOIN vault.decrypted_secrets ds ON ds.id = r.secret_id AND ds.name = 'recorder:' || r.id::text
                 WHERE r.id = p_recorder AND r.org_id = p_org AND ds.decrypted_secret = p_secret) INTO v_same;
  INSERT INTO public.vault_reads (org_id, recorder_id, db_role, actor_id, purpose, outcome)
  VALUES (p_org, p_recorder, public.service_caller_role(), p_actor, 'import_compare', 'compared');
  RETURN v_same;
END
$$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.privilege_violations()) THEN
    RAISE EXCEPTION 'privilege_violations() is not empty after 0068: %', (SELECT string_agg(v, '; ') FROM public.privilege_violations() v);
  END IF;
END
$$;

NOTIFY pgrst, 'reload schema';

COMMIT;
