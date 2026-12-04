-- Hardening carried over from Plan 1: closed default privileges, foreign-key indexes, device uniqueness, safer vault helper.
-- Rollback: supabase/rollback/20261021000004_hardening_rollback.sql
BEGIN;

-- New tables, sequences and functions created by this role in `public` no longer start open to anon and authenticated.
-- Every migration must grant explicitly (SELECT to authenticated where people may read, everything to service_role).
-- DW-1 (P2): the application's owner, the role that applies these migrations and owns their objects ("postgres" on Supabase; the
-- application's owner login on a plain PostgreSQL server, where "postgres" is the superuser): the owner of public.organizations
-- (migration 0001). Not the database's owner (datdba): a restore into a database a superuser created keeps the objects' owners but not
-- the database's (DW-1 fix round 1, R1). Only that owner or a superuser can change it. NULL before 0001 (every check then refuses).
-- Used instead of the name 'postgres' in default privileges and role checks; caller-rights triggers use the same expression inline.
CREATE OR REPLACE FUNCTION public.db_owner_role() RETURNS text
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT pg_catalog.pg_get_userbyid(c.relowner)::text FROM pg_catalog.pg_class c WHERE c.oid = pg_catalog.to_regclass('public.organizations')
$$;
REVOKE ALL ON FUNCTION public.db_owner_role() FROM PUBLIC, anon, authenticated;

DO $$
DECLARE
  o text := public.db_owner_role();
BEGIN
  -- Fail closed: the default privileges below are set for the role that creates the objects, which must be that owner.
  IF o IS DISTINCT FROM current_user::text THEN
    RAISE EXCEPTION 'migrations are applied by the owner of public.organizations (%), not %', coalesce(o, 'none'), current_user;
  END IF;
  EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated', o);
  EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated', o);
  EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated', o);
  -- Functions are executable by PUBLIC by default; close that too (global default for this role).
  EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC', o);
END
$$;

-- A check that fails when any public table can be written by signed-in users, is readable by anon, or when default access is open.
CREATE OR REPLACE FUNCTION public.privilege_violations() RETURNS SETOF text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT format('%s: authenticated has %s', c.relname, a.privilege_type)
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL aclexplode(c.relacl) a
  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm')
    AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'authenticated')
    AND a.privilege_type <> 'SELECT'
  UNION ALL
  SELECT format('%s: anon has %s', c.relname, a.privilege_type)
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL aclexplode(c.relacl) a
  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm')
    AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'anon')
  UNION ALL
  SELECT format('default privileges still give %s access to new objects of kind %s', r.rolname, d.defaclobjtype)
  FROM pg_default_acl d
  JOIN pg_namespace n ON n.oid = d.defaclnamespace
  CROSS JOIN LATERAL aclexplode(d.defaclacl) a
  JOIN pg_roles r ON r.oid = a.grantee
  WHERE n.nspname = 'public' AND d.defaclrole = (SELECT oid FROM pg_roles WHERE rolname = public.db_owner_role())
    AND r.rolname IN ('anon', 'authenticated')
$$;

REVOKE EXECUTE ON FUNCTION public.privilege_violations() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.privilege_violations() TO service_role;

-- Foreign-key columns without an index make deletes of stores and cameras scan these tables.
CREATE INDEX IF NOT EXISTS user_store_access_store_idx ON public.user_store_access (store_id);
CREATE INDEX IF NOT EXISTS user_camera_access_camera_idx ON public.user_camera_access (camera_id);
CREATE INDEX IF NOT EXISTS profiles_store_idx ON public.profiles (store_id);

-- One device per address and port; two devices with no port and the same address count as the same device (PostgreSQL 15+).
ALTER TABLE public.devices
  ADD CONSTRAINT devices_org_ip_port_key UNIQUE NULLS NOT DISTINCT (org_id, ip, tcp_port);

-- Safer vault helper: locks the store row, refuses an empty secret, and recovers from a pointer to a vault row that is gone.
CREATE OR REPLACE FUNCTION public.nvr_store_credential(p_store uuid, p_secret text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, vault AS $$
DECLARE
  v_existing uuid;
  v_id uuid;
BEGIN
  IF p_secret IS NULL OR btrim(p_secret) = '' THEN RAISE EXCEPTION 'empty secret'; END IF;
  SELECT nvr_secret_id INTO v_existing FROM stores WHERE id = p_store FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown store'; END IF;
  IF v_existing IS NOT NULL AND NOT EXISTS (SELECT 1 FROM vault.secrets WHERE id = v_existing) THEN
    v_existing := NULL;
  END IF;
  IF v_existing IS NULL THEN
    DELETE FROM vault.secrets WHERE name = 'nvr:' || p_store::text;
    v_id := vault.create_secret(p_secret, 'nvr:' || p_store::text, 'NVR login for a store');
    UPDATE stores SET nvr_secret_id = v_id WHERE id = p_store;
  ELSE
    PERFORM vault.update_secret(v_existing, p_secret);
    v_id := v_existing;
  END IF;
  RETURN v_id;
END
$$;

COMMIT;
