-- DW-2 security round (security review 1, SEC-2 follow-up): the Health page's "Last backup" without the backup login writing anything.
-- deploy/windows/backup.ps1 used to INSERT its run into public.housekeeping_runs as the backup login; on a plain PostgreSQL server that
-- login now writes nothing (deploy/windows/postgres/backup-login.sql: the owner could put a trigger on that table and so run code with
-- the backup login's rights). After a good dump backup.ps1 records it through the app's own API instead, as service_role (the key of
-- web.env, in the locked configuration folder), with this function: it records the run as the owner (SECURITY DEFINER), and writes an
-- audit row 'backup_recorded' in the owner organisation with what was backed up. On the Supabase stack (MigrationMode DbUrl/Local)
-- backup.ps1 calls it the same way through psql as the database's superuser.
--   public.backup_run_record(p_test, p_folder, p_dump_sha256, p_dump_bytes, p_migration) -> the task recorded ('backup' or 'backup:test')
-- service_role only; SET search_path = '' as every SECURITY DEFINER function of the owner (privilege_violations()), every name
-- schema-qualified. Every argument is checked (a folder name as backup.ps1 makes it, a SHA-256, a size, a migration version).
--
-- Rollback: supabase/rollback/20261021000072_dw2_backup_run_record_rollback.sql (dry run: -v drishti_dry_run=1).

BEGIN;

CREATE OR REPLACE FUNCTION public.backup_run_record(p_test boolean, p_folder text, p_dump_sha256 text, p_dump_bytes bigint, p_migration text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_task text := CASE WHEN coalesce(p_test, false) THEN 'backup:test' ELSE 'backup' END;
  v_role text := public.service_caller_role();
  v_org uuid;
BEGIN
  IF p_folder IS NULL OR p_folder !~ '^[0-9]{8}-[0-9]{6}-[a-z0-9-]{1,60}$' THEN
    RAISE EXCEPTION 'backup_run_record: the backup folder name <yyyyMMdd-HHmmss>-<tag> is needed' USING ERRCODE = '22023';
  END IF;
  IF p_dump_sha256 IS NULL OR p_dump_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'backup_run_record: the dump''s SHA-256 (64 lower-case hexadecimal characters) is needed' USING ERRCODE = '22023';
  END IF;
  IF p_dump_bytes IS NULL OR p_dump_bytes <= 0 THEN
    RAISE EXCEPTION 'backup_run_record: the dump''s size is needed' USING ERRCODE = '22023';
  END IF;
  IF p_migration IS NULL OR p_migration !~ '^[0-9]{14}$' THEN
    RAISE EXCEPTION 'backup_run_record: the migration level of the backup is needed' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.housekeeping_runs AS h (task, last_run_at, last_removed, db_role)
  VALUES (v_task, pg_catalog.now(), 0, v_role)
  ON CONFLICT (task) DO UPDATE SET last_run_at = EXCLUDED.last_run_at, last_removed = 0, db_role = EXCLUDED.db_role, runs = h.runs + 1;
  SELECT o.id INTO v_org FROM public.organizations o WHERE o.is_owner ORDER BY o.created_at LIMIT 1;
  IF v_org IS NOT NULL THEN
    INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
    VALUES (v_org, NULL, 'backup_recorded', 'backup', NULL, pg_catalog.jsonb_build_object(
      'task', v_task, 'folder', p_folder, 'dump_sha256', p_dump_sha256, 'dump_bytes', p_dump_bytes, 'migration', p_migration,
      'db_role', v_role, 'path', 'backup.ps1'));
  END IF;
  RETURN v_task;
END
$$;
REVOKE ALL ON FUNCTION public.backup_run_record(boolean, text, text, bigint, text) FROM PUBLIC, anon, authenticated, service_role, app_web, media_service, monitor_worker, video_gateway;
GRANT EXECUTE ON FUNCTION public.backup_run_record(boolean, text, text, bigint, text) TO service_role;
COMMENT ON FUNCTION public.backup_run_record(boolean, text, text, bigint, text) IS 'DW-2: deploy/windows/backup.ps1 records a good backup (Health "Last backup"), as service_role; audited as backup_recorded.';

NOTIFY pgrst, 'reload schema';

COMMIT;
