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
-- not in a setting, not in pg_dump output. Only drishti_vault_keyholder (NOLOGIN, no members) may read it; vault._key() is executable
-- by nobody else, and no function returns the key.
-- Key rotation (a superuser, one transaction): SELECT vault.rotate_key('<absolute path of the NEW key file>'); see README.md.
\set ON_ERROR_STOP on

CREATE SCHEMA IF NOT EXISTS vault AUTHORIZATION drishti_vault_keyholder;
REVOKE ALL ON SCHEMA vault FROM PUBLIC;
-- The Health page (migration 20261021000066) reads the version from this comment: keep "version <n>" at its end.
COMMENT ON SCHEMA vault IS 'CityKart Drishti Vault replacement on pgcrypto, root key in a file (deploy/windows/postgres/vault.sql); version 3';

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
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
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
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $body$ SELECT vault._read_key(%L) $body$;
$fn$, :'key_path') \gexec
REVOKE ALL ON FUNCTION vault._key() FROM PUBLIC;

-- Equal byte strings, compared without an early exit (every byte is read whatever the first difference).
CREATE OR REPLACE FUNCTION vault._equal(a bytea, b bytea) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SECURITY DEFINER SET search_path = '' AS $$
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
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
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
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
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
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
  SELECT vault._encrypt_with(vault._key(), p_id, p_plain)
$$;
REVOKE ALL ON FUNCTION vault._encrypt(uuid, text) FROM PUBLIC;

-- Decrypts one stored value of one row. Executable by the application owner only (needed: a view's functions are checked against
-- the querying role). It can only decrypt values made with this key for that row id: a changed or moved value fails its check.
CREATE OR REPLACE FUNCTION vault._decrypt(p_id uuid, p_secret text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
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
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_id uuid := pg_catalog.gen_random_uuid();
BEGIN
  INSERT INTO vault.secrets (id, secret, name, description, key_id)
  VALUES (v_id, vault._encrypt(v_id, new_secret), new_name, new_description, new_key_id);
  RETURN v_id;
END
$$;
REVOKE ALL ON FUNCTION vault.create_secret(text, text, text, uuid) FROM PUBLIC;

-- DW-1: the same value saved again keeps the stored text (the random IV would otherwise change it). supabase_vault encrypts with the
-- secret's own fixed nonce, so there the same value gives the same text, and public.nvr_login_version() (migration 0048) hashes that
-- text: "a new saved password starts again at once; re-saving the same password does not" holds with this layer too. A stored value
-- that does not decrypt (another key) is replaced. A key rotation re-encrypts every secret, so each NVR's login state starts again
-- once (one probe each; the refusal times are kept).
CREATE OR REPLACE FUNCTION vault.update_secret(secret_id uuid, new_secret text DEFAULT NULL, new_name text DEFAULT NULL, new_description text DEFAULT NULL, new_key_id uuid DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_same boolean := false;
BEGIN
  IF new_secret IS NOT NULL THEN
    BEGIN
      SELECT vault._equal(pg_catalog.convert_to(vault._decrypt(s.id, s.secret), 'UTF8'), pg_catalog.convert_to(new_secret, 'UTF8'))
        INTO v_same FROM vault.secrets s WHERE s.id = secret_id AND s.secret IS NOT NULL;
    EXCEPTION WHEN OTHERS THEN
      v_same := false; -- the stored value does not decrypt with the key in use: it is replaced
    END;
  END IF;
  UPDATE vault.secrets s
  SET secret = CASE WHEN new_secret IS NULL OR coalesce(v_same, false) THEN s.secret ELSE vault._encrypt(s.id, new_secret) END,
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
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  k_old bytea := vault._key();
  k_new bytea;
  n integer := 0;
  r record;
BEGIN
  IF p_new_key_path IS NULL OR p_new_key_path !~ '^([A-Za-z]:)?[/\\]' THEN
    RAISE EXCEPTION 'vault: give the absolute path of the new key file' USING ERRCODE = '22023';
  END IF;
  k_new := vault._read_key(p_new_key_path);
  IF vault._equal(k_new, k_old) THEN
    RAISE EXCEPTION 'vault: the new key file holds the key in use now (make a new key)' USING ERRCODE = '22023';
  END IF;
  LOCK TABLE vault.secrets IN EXCLUSIVE MODE;
  FOR r IN SELECT s.id, s.secret FROM vault.secrets s WHERE s.secret IS NOT NULL ORDER BY s.id LOOP
    UPDATE vault.secrets s SET secret = vault._encrypt_with(k_new, r.id, vault._decrypt_with(k_old, r.id, r.secret)) WHERE s.id = r.id;
    n := n + 1;
  END LOOP;
  EXECUTE pg_catalog.format('CREATE OR REPLACE FUNCTION vault._key() RETURNS bytea LANGUAGE sql STABLE SECURITY DEFINER SET search_path = %L AS %L',
                            '', pg_catalog.format('SELECT vault._read_key(%L)', p_new_key_path));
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
