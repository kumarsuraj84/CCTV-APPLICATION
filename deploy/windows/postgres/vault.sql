-- CityKart Drishti: a replacement for Supabase Vault (supabase_vault 0.3.1) on plain PostgreSQL + pgcrypto.
-- DRAFT, NOT REVIEWED (feasibility proof 2026-11-26, docs/drishti/winpg-proof.md; finished in DW-1 part 1: key rotation, constant-time
-- MAC comparison). Run by a SUPERUSER (bootstrap.sql includes it), connected to the application database, with the psql variables
-- :owner and :key_path set. Safe to run again (an upgrade of the functions; the table and its rows are kept).
--
-- Same objects and signatures as used by the migrations:
--   vault.secrets (id, name, description, secret, key_id, nonce, created_at, updated_at), unique name when not null
--   vault.decrypted_secrets (the same columns plus decrypted_secret)
--   vault.create_secret(new_secret text, new_name text = NULL, new_description text = '', new_key_id uuid = NULL) RETURNS uuid
--   vault.update_secret(secret_id uuid, new_secret text = NULL, new_name text = NULL, new_description text = NULL, new_key_id uuid = NULL)
-- Encryption: AES-256-CBC (pgcrypto encrypt_iv, random 16-byte IV per write) then HMAC-SHA-256 over IV, ciphertext and the row id
-- (encrypt-then-MAC; the id binding stops a ciphertext being moved to another row, like supabase_vault's AEAD additional data).
-- Separate encryption and MAC keys are derived from the 32-byte root key with HMAC-SHA-256. The MAC is compared without an early exit.
-- The root key: a FILE outside the data directory (64 hex characters), read by vault._key() with pg_read_file. It is not in a table,
-- not in a setting, not in pg_dump output. Of the database roles, only drishti_vault_keyholder (NOLOGIN, no members) may read it;
-- vault._key() is executable by nobody else, and no function returns the key. Superusers and the server's Windows administrators can
-- still read it, and the application owner decrypts every secret by design: README.md "Who can read NVR passwords".
-- Key rotation (a superuser, one transaction): SELECT vault.rotate_key('<absolute path of the NEW key file>'); see README.md.
-- Security re-review 1, R1-N1 (version 5): every function here runs with search_path = pg_catalog, pg_temp, pg_temp named explicitly
-- and LAST. With search_path = '' PostgreSQL still searches the caller's temporary schema FIRST for type and relation names, so a
-- temporary domain named bytea or text (with a CHECK calling the caller's function) ran that function as the key holder with the key
-- as its value. Listed last, pg_temp can no longer shadow a built-in type (functions and operators are never looked up there).
\set ON_ERROR_STOP on
SET search_path = pg_catalog, pg_temp;
-- Security review 1, SEC-4: refused with event triggers on (PostgreSQL 17+; README.md: $env:PGOPTIONS='-c event_triggers=off').
SELECT (pg_catalog.current_setting('server_version_num')::integer >= 170000
        AND coalesce(pg_catalog.current_setting('event_triggers', true), 'on') <> 'off') AS drishti_evt_on \gset
\if :drishti_evt_on
DO $$ BEGIN RAISE EXCEPTION 'event triggers are on for this superuser session: set PGOPTIONS=-c event_triggers=off (README.md)'; END $$;
\endif

-- Security review 1, SEC-1: the schema the key holder's functions call pgcrypto in belongs to this superuser, nobody else may create
-- in it, and it holds only the extensions' own functions. On an install made before this fix (the schema owned by the application
-- owner) the ownership is taken back here; a function in it that no extension owns is refused (it may have been planted: look at it
-- before anything else, and do not run the Vault with it).
CREATE SCHEMA IF NOT EXISTS extensions;
ALTER SCHEMA extensions OWNER TO CURRENT_USER;
-- Security re-review 1, R1-N2: every grant on the schema is removed (PUBLIC, the owner, and any role the owner gave CREATE to before),
-- then only USAGE is given back to PUBLIC.
REVOKE ALL ON SCHEMA extensions FROM PUBLIC;
SELECT pg_catalog.format('REVOKE ALL ON SCHEMA extensions FROM %I', :'owner') \gexec
SELECT DISTINCT pg_catalog.format('REVOKE ALL ON SCHEMA extensions FROM %I CASCADE', pg_catalog.pg_get_userbyid(a.grantee))
FROM pg_catalog.pg_namespace n CROSS JOIN LATERAL pg_catalog.aclexplode(n.nspacl) a
WHERE n.nspname = 'extensions' AND a.grantee <> 0 AND a.grantee <> n.nspowner \gexec
GRANT USAGE ON SCHEMA extensions TO PUBLIC;
SELECT coalesce(pg_catalog.string_agg(p.oid::pg_catalog.regprocedure::text, ', '), '') AS drishti_foreign_functions
FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'extensions'
  AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND d.objid = p.oid AND d.deptype = 'e') \gset
SELECT (SELECT count(*) FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_roles r ON r.oid = e.extowner JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
        WHERE e.extname = 'pgcrypto' AND n.nspname = 'extensions' AND r.rolsuper) = 1 AS drishti_pgcrypto_ok \gset
\if :drishti_pgcrypto_ok
\else
DO $$ BEGIN RAISE EXCEPTION 'vault: pgcrypto must be installed in schema extensions by a superuser (CREATE EXTENSION pgcrypto WITH SCHEMA extensions, as a superuser)'; END $$;
\endif
SELECT :'drishti_foreign_functions' <> '' AS drishti_has_foreign \gset
\if :drishti_has_foreign
\echo 'Refused: schema extensions holds functions that belong to no extension:' :drishti_foreign_functions
DO $$ BEGIN RAISE EXCEPTION 'vault: schema extensions holds functions that belong to no extension (see above)'; END $$;
\endif

CREATE SCHEMA IF NOT EXISTS vault AUTHORIZATION drishti_vault_keyholder;
ALTER SCHEMA vault OWNER TO drishti_vault_keyholder;
REVOKE ALL ON SCHEMA vault FROM PUBLIC;
-- The Health page (migration 20261021000066) reads the version from this comment: keep "version <n>" at its end.
COMMENT ON SCHEMA vault IS 'CityKart Drishti Vault replacement on pgcrypto, root key in a file (deploy/windows/postgres/vault.sql); version 5';

SET ROLE drishti_vault_keyholder;

CREATE TABLE IF NOT EXISTS vault.secrets (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  name text,
  description text DEFAULT ''::text,
  secret text,                                  -- 'v1:' || base64(iv || ciphertext || hmac); never the plain value
  key_id uuid,                                  -- kept for compatibility; one root key only
  nonce bytea,                                  -- kept for compatibility; unused (the IV is inside secret)
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS secrets_name_idx ON vault.secrets (name) WHERE name IS NOT NULL;
REVOKE ALL ON vault.secrets FROM PUBLIC;

-- Reads a key file (64 hex characters, surrounding white space ignored). PRIVATE, like every function below that handles a key.
CREATE OR REPLACE FUNCTION vault._read_key(p_path text) RETURNS bytea
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  t text;
  k bytea;
BEGIN
  t := pg_catalog.btrim(pg_catalog.pg_read_file(p_path), E' \r\n\t');
  IF t !~ '^[0-9A-Fa-f]{64}$' THEN
    RAISE EXCEPTION 'vault: the key file does not hold a 32-byte key (64 hexadecimal characters)' USING ERRCODE = '39000';
  END IF;
  k := pg_catalog.decode(t, 'hex');
  RETURN k;
END
$$;
REVOKE ALL ON FUNCTION vault._read_key(text) FROM PUBLIC;

-- The root key, read from the file. PRIVATE: executable only by its owner (the key holder), so only the SECURITY DEFINER functions
-- below (same owner) can call it. The path is a literal written into the body when this file runs (no setting to change it);
-- vault.rotate_key() rewrites it.
SELECT pg_catalog.format($fn$
CREATE OR REPLACE FUNCTION vault._key() RETURNS bytea
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $body$ SELECT vault._read_key(%L) $body$;
$fn$, :'key_path') \gexec
REVOKE ALL ON FUNCTION vault._key() FROM PUBLIC;

-- Equal byte strings, compared without an early exit (every byte is read whatever the first difference).
CREATE OR REPLACE FUNCTION vault._equal(a bytea, b bytea) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  d integer := 0;
BEGIN
  IF a IS NULL OR b IS NULL OR pg_catalog.length(a) <> pg_catalog.length(b) THEN
    RETURN false;
  END IF;
  FOR i IN 0 .. pg_catalog.length(a) - 1 LOOP
    d := d | (pg_catalog.get_byte(a, i) # pg_catalog.get_byte(b, i));
  END LOOP;
  RETURN d = 0;
END
$$;
REVOKE ALL ON FUNCTION vault._equal(bytea, bytea) FROM PUBLIC;

CREATE OR REPLACE FUNCTION vault._encrypt_with(k bytea, p_id uuid, p_plain text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  iv bytea;
  ct bytea;
BEGIN
  IF p_plain IS NULL THEN
    RETURN NULL;
  END IF;
  iv := extensions.gen_random_bytes(16);
  ct := extensions.encrypt_iv(pg_catalog.convert_to(p_plain, 'UTF8'), extensions.hmac('drishti-vault-enc-v1'::bytea, k, 'sha256'), iv, 'aes-cbc/pad:pkcs');
  RETURN 'v1:' || pg_catalog.translate(pg_catalog.encode(
    iv || ct || extensions.hmac(iv || ct || pg_catalog.convert_to(p_id::text, 'UTF8'), extensions.hmac('drishti-vault-mac-v1'::bytea, k, 'sha256'), 'sha256'),
    'base64'), E'\n', '');
END
$$;
REVOKE ALL ON FUNCTION vault._encrypt_with(bytea, uuid, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION vault._decrypt_with(k bytea, p_id uuid, p_secret text) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  raw bytea;
  n integer;
  iv bytea;
  ct bytea;
  tag bytea;
BEGIN
  IF p_secret IS NULL THEN
    RETURN NULL;
  END IF;
  IF pg_catalog.left(p_secret, 3) <> 'v1:' THEN
    RAISE EXCEPTION 'vault: secret % is not in a known format', p_id USING ERRCODE = '22023';
  END IF;
  raw := pg_catalog.decode(pg_catalog.substr(p_secret, 4), 'base64');
  n := pg_catalog.length(raw);
  IF n < 16 + 16 + 32 THEN
    RAISE EXCEPTION 'vault: secret % is damaged', p_id USING ERRCODE = '22023';
  END IF;
  iv := pg_catalog.substr(raw, 1, 16);
  ct := pg_catalog.substr(raw, 17, n - 48);
  tag := pg_catalog.substr(raw, n - 31, 32);
  IF NOT vault._equal(extensions.hmac(iv || ct || pg_catalog.convert_to(p_id::text, 'UTF8'), extensions.hmac('drishti-vault-mac-v1'::bytea, k, 'sha256'), 'sha256'), tag) THEN
    RAISE EXCEPTION 'vault: secret % failed its integrity check (wrong key, or the value was changed or moved)', p_id USING ERRCODE = '22023';
  END IF;
  RETURN pg_catalog.convert_from(extensions.decrypt_iv(ct, extensions.hmac('drishti-vault-enc-v1'::bytea, k, 'sha256'), iv, 'aes-cbc/pad:pkcs'), 'UTF8');
END
$$;
REVOKE ALL ON FUNCTION vault._decrypt_with(bytea, uuid, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION vault._encrypt(p_id uuid, p_plain text) RETURNS text
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT vault._encrypt_with(vault._key(), p_id, p_plain)
$$;
REVOKE ALL ON FUNCTION vault._encrypt(uuid, text) FROM PUBLIC;

-- Security review 1, SEC-6 (version 4): writes fail closed when the key in use is not the key of the stored data. When the canary
-- secret (drishti_vault_canary, made by migration 20261021000041) exists, it must decrypt to its value with key k, otherwise this
-- raises: nothing is written under a wrong key. Answers true when the canary was there and verified, false when there is none yet.
CREATE OR REPLACE FUNCTION vault._check_key(k bytea) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  c record;
  v text;
BEGIN
  SELECT s.id, s.secret INTO c FROM vault.secrets s WHERE s.name = 'drishti_vault_canary' AND s.secret IS NOT NULL;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  BEGIN
    v := vault._decrypt_with(k, c.id, c.secret);
  EXCEPTION WHEN OTHERS THEN
    v := NULL;
  END;
  IF v IS DISTINCT FROM 'drishti-vault-canary-v1' THEN
    RAISE EXCEPTION 'vault: the key in use does not decrypt the canary secret (wrong key file?): nothing was written' USING ERRCODE = '39000';
  END IF;
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION vault._check_key(bytea) FROM PUBLIC;

-- Decrypts one stored value of one row. Executable by the application owner only (needed: a view's functions are checked against
-- the querying role). It can only decrypt values made with this key for that row id: a changed or moved value fails its check.
CREATE OR REPLACE FUNCTION vault._decrypt(p_id uuid, p_secret text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT vault._decrypt_with(vault._key(), p_id, p_secret)
$$;
REVOKE ALL ON FUNCTION vault._decrypt(uuid, text) FROM PUBLIC;

CREATE OR REPLACE VIEW vault.decrypted_secrets AS
  SELECT s.id, s.name, s.description, s.secret, vault._decrypt(s.id, s.secret) AS decrypted_secret, s.key_id, s.nonce, s.created_at, s.updated_at
  FROM vault.secrets s;
REVOKE ALL ON vault.decrypted_secrets FROM PUBLIC;

-- Same behaviour as supabase_vault 0.3.1, except that the plain value is never written to the table (supabase_vault inserts it, then
-- encrypts it with an UPDATE in the same transaction, so the plain value reaches the WAL).
CREATE OR REPLACE FUNCTION vault.create_secret(new_secret text, new_name text DEFAULT NULL, new_description text DEFAULT '', new_key_id uuid DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_id uuid := pg_catalog.gen_random_uuid();
  k bytea := vault._key();
BEGIN
  PERFORM vault._check_key(k); -- SEC-6: never write under a key that does not decrypt the canary
  INSERT INTO vault.secrets (id, secret, name, description, key_id)
  VALUES (v_id, vault._encrypt_with(k, v_id, new_secret), new_name, new_description, new_key_id);
  RETURN v_id;
END
$$;
REVOKE ALL ON FUNCTION vault.create_secret(text, text, text, uuid) FROM PUBLIC;

-- DW-1: the same value saved again keeps the stored text (the random IV would otherwise change it). supabase_vault encrypts with the
-- secret's own fixed nonce, so there the same value gives the same text, and public.nvr_login_version() (migration 0048) hashes that
-- text: "a new saved password starts again at once; re-saving the same password does not" holds with this layer too. A key rotation
-- re-encrypts every secret, so each NVR's login state starts again once (one probe each; the refusal times are kept).
-- SEC-6 (version 4): fails closed. The key in use must decrypt the canary (vault._check_key); a stored value that then still does not
-- decrypt is damaged under the right key and is replaced. Without a canary (before migration 20261021000041), a stored value that does
-- not decrypt raises instead: a wrong key cannot be told from a damaged value, so nothing is written.
CREATE OR REPLACE FUNCTION vault.update_secret(secret_id uuid, new_secret text DEFAULT NULL, new_name text DEFAULT NULL, new_description text DEFAULT NULL, new_key_id uuid DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_same boolean := false;
  k bytea;
  v_canary boolean := false;
BEGIN
  IF new_secret IS NOT NULL THEN
    k := vault._key();
    v_canary := vault._check_key(k);
    BEGIN
      SELECT vault._equal(pg_catalog.convert_to(vault._decrypt_with(k, s.id, s.secret), 'UTF8'), pg_catalog.convert_to(new_secret, 'UTF8'))
        INTO v_same FROM vault.secrets s WHERE s.id = secret_id AND s.secret IS NOT NULL;
    EXCEPTION WHEN OTHERS THEN
      IF NOT v_canary THEN
        RAISE EXCEPTION 'vault: secret % does not decrypt with the key in use, and there is no canary to tell a wrong key from a damaged value: nothing was written', secret_id USING ERRCODE = '39000';
      END IF;
      v_same := false; -- the key is right (the canary decrypts): the stored value is damaged and is replaced
    END;
  END IF;
  UPDATE vault.secrets s
  SET secret = CASE WHEN new_secret IS NULL OR coalesce(v_same, false) THEN s.secret ELSE vault._encrypt_with(k, s.id, new_secret) END,
      name = coalesce(new_name, s.name),
      description = coalesce(new_description, s.description),
      updated_at = pg_catalog.now()
  WHERE s.id = secret_id;
END
$$;
REVOKE ALL ON FUNCTION vault.update_secret(uuid, text, text, text, uuid) FROM PUBLIC;

-- Key rotation, by a SUPERUSER only (executable by nobody else): every secret is decrypted with the current key and encrypted again
-- with the key in p_new_key_path, then vault._key() is pointed at that file, and every secret is read back with it, all in the
-- caller's one transaction: any failure (a wrong or unreadable file, a secret that does not decrypt) changes nothing. Writes to the
-- table wait for it (EXCLUSIVE lock; readers continue). Returns the number of secrets re-encrypted. The old key file is not touched:
-- keep it (encrypted, apart from the dumps) until the backups made with it have expired.
CREATE OR REPLACE FUNCTION vault.rotate_key(p_new_key_path text) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  k_old bytea := vault._key();
  k_new bytea;
  n integer := 0;
  r record;
BEGIN
  IF p_new_key_path IS NULL OR p_new_key_path !~ '^([A-Za-z]:)?[/\\]' THEN
    RAISE EXCEPTION 'vault: give the absolute path of the new key file' USING ERRCODE = '22023';
  END IF;
  PERFORM vault._check_key(k_old); -- SEC-6: the key in use must be the key of the data (every secret is also decrypted below)
  k_new := vault._read_key(p_new_key_path);
  IF vault._equal(k_new, k_old) THEN
    RAISE EXCEPTION 'vault: the new key file holds the key in use now (make a new key)' USING ERRCODE = '22023';
  END IF;
  LOCK TABLE vault.secrets IN EXCLUSIVE MODE;
  FOR r IN SELECT s.id, s.secret FROM vault.secrets s WHERE s.secret IS NOT NULL ORDER BY s.id LOOP
    UPDATE vault.secrets s SET secret = vault._encrypt_with(k_new, r.id, vault._decrypt_with(k_old, r.id, r.secret)) WHERE s.id = r.id;
    n := n + 1;
  END LOOP;
  EXECUTE pg_catalog.format('CREATE OR REPLACE FUNCTION vault._key() RETURNS bytea LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS %L',
                            pg_catalog.format('SELECT vault._read_key(%L)', p_new_key_path));
  -- Read back with the key now in use (raises on the first secret that does not decrypt).
  PERFORM vault._decrypt(s.id, s.secret) FROM vault.secrets s;
  RETURN n;
END
$$;
REVOKE ALL ON FUNCTION vault.rotate_key(text) FROM PUBLIC;

RESET ROLE;

-- What the application owner may do (the migrations' SECURITY DEFINER functions run as the owner): read and delete rows, read the
-- decrypted view, create and update secrets. No INSERT/UPDATE on the table: a value can only be written encrypted, by the functions.
-- Nothing for anon, authenticated, service_role or the service roles: they reach NVR logins only through the app's own functions.
SELECT pg_catalog.format('GRANT USAGE ON SCHEMA vault TO %I', :'owner') \gexec
SELECT pg_catalog.format('GRANT SELECT, DELETE ON vault.secrets TO %I', :'owner') \gexec
SELECT pg_catalog.format('GRANT SELECT ON vault.decrypted_secrets TO %I', :'owner') \gexec
SELECT pg_catalog.format('GRANT EXECUTE ON FUNCTION vault.create_secret(text, text, text, uuid), vault.update_secret(uuid, text, text, text, uuid), vault._decrypt(uuid, text) TO %I', :'owner') \gexec
