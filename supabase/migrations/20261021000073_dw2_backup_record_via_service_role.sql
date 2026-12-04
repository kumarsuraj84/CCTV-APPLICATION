-- DW-2 fix round 2 (re-review 2, RR2-N3): public.backup_run_record's audit row no longer claims where the call came from.
-- The function is EXECUTE for service_role only, and service_role is fully trusted by design (the web app's server holds its key too):
-- any holder of that key can record "a backup happened" with well-formed values. 0072's audit detail said 'path': 'backup.ps1', which
-- the database cannot know. The row now says what it can know: the call came through service_role (recorded_via, and the caller's
-- database role in db_role), and the values are what the caller supplied (caller_supplied: folder, dump SHA-256, size, migration).
-- "Last backup" on the Health page is therefore a service_role assertion, not a proof (backup-restore.md says so; a proof would read
-- the backup folder itself). Everything else is as in 0072: SECURITY DEFINER, SET search_path = '', every argument checked.
--
-- Rollback: supabase/rollback/20261021000073_dw2_backup_record_via_service_role_rollback.sql (puts 0072's body back; dry run:
-- -v drishti_dry_run=1).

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
      'task', v_task, 'recorded_via', 'service_role', 'db_role', v_role,
      'caller_supplied', pg_catalog.jsonb_build_object('folder', p_folder, 'dump_sha256', p_dump_sha256, 'dump_bytes', p_dump_bytes, 'migration', p_migration)));
  END IF;
  RETURN v_task;
END
$$;
REVOKE ALL ON FUNCTION public.backup_run_record(boolean, text, text, bigint, text) FROM PUBLIC, anon, authenticated, service_role, app_web, media_service, monitor_worker, video_gateway;
GRANT EXECUTE ON FUNCTION public.backup_run_record(boolean, text, text, bigint, text) TO service_role;
COMMENT ON FUNCTION public.backup_run_record(boolean, text, text, bigint, text) IS 'DW-2: records a good backup (Health "Last backup") as asserted by a service_role caller (backup.ps1 after each good dump); audited as backup_recorded with recorded_via service_role and the caller-supplied values. Not a proof that the backup exists.';

NOTIFY pgrst, 'reload schema';

COMMIT;
