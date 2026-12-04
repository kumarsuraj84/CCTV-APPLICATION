-- DW-1 part 1, fix round 1 (review DW1-R1): the application's owner is the OWNER OF public.organizations, not the database's owner.
-- public.db_owner_role() (20261021000004, 20261021000066) named pg_database.datdba. That is a different role when a superuser created
-- the database (a restore with -CreateDatabase on the plain server: the objects keep their owner, the database gets the superuser) or
-- when a Supabase stack applies migrations with a login that does not own the database. Then the guards would refuse the owner's own
-- functions and privilege_violations() would look at the wrong role's default privileges. The owner of the first table (migration
-- 0001, created by the login that applies the migrations; only that owner or a superuser can change it) is what the migrations mean.
-- On the dev stack both are "postgres": nothing changes there. 20261021000004 now defines it the same way (a new database);
-- this file brings a database that already has 0066 to it, with the two caller-rights triggers that use the expression inline.
-- scripts/db-migrate.mjs refuses a login that is not this owner.
--
-- Rollback: supabase/rollback/20261021000067_dw1_owner_of_objects_rollback.sql (dry run: -v drishti_dry_run=1).

BEGIN;

DO $$
BEGIN
  IF to_regclass('public.organizations') IS NULL THEN
    RAISE EXCEPTION '0067: public.organizations is missing';
  END IF;
  IF (SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c WHERE c.oid = pg_catalog.to_regclass('public.organizations')) IS DISTINCT FROM current_user::text THEN
    RAISE EXCEPTION 'migrations are applied by the owner of public.organizations (%), not %',
      (SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c WHERE c.oid = pg_catalog.to_regclass('public.organizations')), current_user;
  END IF;
END
$$;

-- db_owner_role(): as in 20261021000004_hardening.sql.
CREATE OR REPLACE FUNCTION public.db_owner_role() RETURNS text
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT pg_catalog.pg_get_userbyid(c.relowner)::text FROM pg_catalog.pg_class c WHERE c.oid = pg_catalog.to_regclass('public.organizations')
$$;
REVOKE ALL ON FUNCTION public.db_owner_role() FROM PUBLIC, anon, authenticated;

-- inventory_write_guard(): 20261021000066's definition, the owner of public.organizations instead of the database's owner.
CREATE OR REPLACE FUNCTION public.inventory_write_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_parent_archived boolean;
BEGIN
  IF current_user IN ((SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c WHERE c.oid = pg_catalog.to_regclass('public.organizations')), 'supabase_admin') THEN RETURN NEW; END IF;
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

-- assets_endpoint_guard(): 20261021000066's definition, the owner of public.organizations instead of the database's owner.
CREATE OR REPLACE FUNCTION public.assets_endpoint_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  -- The database owner's functions (agent_enrol, the archive, the purge of test organisations) may.
  IF current_user IN ((SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c WHERE c.oid = pg_catalog.to_regclass('public.organizations')), 'supabase_admin') THEN RETURN NEW; END IF;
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
  IF public.db_owner_role() IS DISTINCT FROM current_user::text THEN
    RAISE EXCEPTION '0067 self-test: db_owner_role() is %, the applying login is %', public.db_owner_role(), current_user;
  END IF;
  IF EXISTS (SELECT 1 FROM public.privilege_violations()) THEN
    RAISE EXCEPTION 'privilege_violations() is not empty after 0067: %', (SELECT string_agg(v, '; ') FROM public.privilege_violations() v);
  END IF;
END
$$;

NOTIFY pgrst, 'reload schema';

COMMIT;
