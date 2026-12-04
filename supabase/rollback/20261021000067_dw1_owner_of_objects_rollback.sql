-- Rollback of 20261021000067_dw1_owner_of_objects.sql: back to 20261021000066's definitions (the database's owner, datdba).
-- Run as the application's owner: psql -v ON_ERROR_STOP=1 [-v drishti_dry_run=1] -f this file (a dry run rolls back at the end).
BEGIN;

CREATE OR REPLACE FUNCTION public.db_owner_role() RETURNS text
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT pg_catalog.pg_get_userbyid(d.datdba)::text FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database()
$$;
REVOKE ALL ON FUNCTION public.db_owner_role() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.inventory_write_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_parent_archived boolean;
BEGIN
  IF current_user IN ((SELECT pg_catalog.pg_get_userbyid(d.datdba) FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database()), 'supabase_admin') THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.org_id IS DISTINCT FROM OLD.org_id THEN
      RAISE EXCEPTION 'an inventory item never moves to another organisation' USING ERRCODE = '42501';
    END IF;
    IF NEW.archived_at IS DISTINCT FROM OLD.archived_at THEN
      RAISE EXCEPTION 'archiving and restoring go through inventory_archive and inventory_restore (admin.inventory)' USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'a new inventory item is never archived' USING ERRCODE = '42501';
  END IF;
  IF NEW.archived_at IS NOT NULL THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME = 'clusters' THEN
    IF NEW.region_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.region_id IS DISTINCT FROM OLD.region_id) THEN
      SELECT x.archived_at IS NOT NULL INTO v_parent_archived FROM public.regions x WHERE x.id = NEW.region_id;
    END IF;
  ELSIF TG_TABLE_NAME = 'locations' THEN
    IF NEW.cluster_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.cluster_id IS DISTINCT FROM OLD.cluster_id) THEN
      SELECT x.archived_at IS NOT NULL INTO v_parent_archived FROM public.clusters x WHERE x.id = NEW.cluster_id;
    END IF;
  ELSIF TG_TABLE_NAME IN ('cameras', 'assets') THEN
    IF NEW.location_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.location_id IS DISTINCT FROM OLD.location_id) THEN
      SELECT x.archived_at IS NOT NULL INTO v_parent_archived FROM public.locations x WHERE x.id = NEW.location_id;
    END IF;
  END IF;
  IF coalesce(v_parent_archived, false) THEN
    RAISE EXCEPTION 'its parent is archived: restore the parent first' USING ERRCODE = 'DR040';
  END IF;
  RETURN NEW;
END
$$;

CREATE OR REPLACE FUNCTION public.assets_endpoint_guard() RETURNS trigger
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

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.privilege_violations()) THEN
    RAISE EXCEPTION 'privilege_violations() is not empty after the rollback of 0067';
  END IF;
END
$$;

DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261021000067';
NOTIFY pgrst, 'reload schema';

\if :{?drishti_dry_run}
ROLLBACK;
\else
COMMIT;
\endif
