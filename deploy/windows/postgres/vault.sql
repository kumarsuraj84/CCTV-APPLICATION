-- CityKart Drishti: a replacement for Supabase Vault (supabase_vault 0.3.1) on plain PostgreSQL + pgcrypto.
-- DRAFT, NOT REVIEWED (feasibility proof 2026-11-26, docs/drishti/winpg-proof.md). Run by a SUPERUSER (bootstrap.sql includes it),
-- connected to the application database, with the psql variables :owner and :key_path set.
--
-- Same objects and signatures as used by the migrations:
--   vault.secrets (id, name, description, secret, key_id, nonce, created_at, updated_at), unique name when not null
--   vault.decrypted_secrets (the same columns plus decrypted_secret)
--   vault.create_secret(new_secret text, new_name text = NULL, new_description text = '', new_key_id uuid = NULL) RETURNS uuid
--   vault.update_secret(secret_id uuid, new_secret text = NULL, new_name text = NULL, new_description text = NULL, new_key_id uuid = NULL)
-- Encryption: AES-256-CBC (pgcrypto encrypt_iv, random 16-byte IV per write) then HMAC-SHA-256 over IV, ciphertext and the row id
-- (encrypt-then-MAC; the id binding stops a ciphertext being moved to another row, like supabase_vault's AEAD additional data).
-- Separate encryption and MAC keys are derived from the 32-byte root key with HMAC-SHA-256.
-- The root key: a FILE outside the data directory (64 hex characters), read by vault._key() with pg_read_file. It is not in a table,
-- not in a setting, not in pg_dump output. Only drishti_vault_keyholder (NOLOGIN, no members) may read it; vault._key() is executable
-- by nobody else, and no function returns the key.
\set ON_ERROR_STOP on

CREATE SCHEMA IF NOT EXISTS vault AUTHORIZATION drishti_vault_keyholder;
REVOKE ALL ON SCHEMA vault FROM PUBLIC;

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

-- The root key, read from the file. PRIVATE: executable only by its owner (the key holder), so only the SECURITY DEFINER functions
-- below (same owner) can call it. The path is a literal written into the body when this file runs (no setting to change it).
SELECT pg_catalog.format($fn$
CREATE OR REPLACE FUNCTION vault._key() RETURNS bytea
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $body$
DECLARE
  k bytea;
BEGIN
  k := pg_catalog.decode(pg_catalog.btrim(pg_catalog.pg_read_file(%L), E' \r\n\t'), 'hex');
  IF pg_catalog.length(k) <> 32 THEN
    RAISE EXCEPTION 'vault: the key file does not hold a 32-byte key' USING ERRCODE = '39000';
  END IF;
  RETURN k;
END
$body$;
$fn$, :'key_path') \gexec
REVOKE ALL ON FUNCTION vault._key() FROM PUBLIC;

CREATE OR REPLACE FUNCTION vault._encrypt(p_id uuid, p_plain text) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  k bytea;
  iv bytea;
  ct bytea;
BEGIN
  IF p_plain IS NULL THEN
    RETURN NULL;
  END IF;
  k := vault._key();
  iv := extensions.gen_random_bytes(16);
  ct := extensions.encrypt_iv(pg_catalog.convert_to(p_plain, 'UTF8'), extensions.hmac('drishti-vault-enc-v1'::bytea, k, 'sha256'), iv, 'aes-cbc/pad:pkcs');
  RETURN 'v1:' || pg_catalog.translate(pg_catalog.encode(
    iv || ct || extensions.hmac(iv || ct || pg_catalog.convert_to(p_id::text, 'UTF8'), extensions.hmac('drishti-vault-mac-v1'::bytea, k, 'sha256'), 'sha256'),
    'base64'), E'\n', '');
END
$$;
REVOKE ALL ON FUNCTION vault._encrypt(uuid, text) FROM PUBLIC;

-- Decrypts one stored value of one row. Executable by the application owner only (needed: a view's functions are checked against
-- the querying role). It can only decrypt values made with this key for that row id: a changed or moved value fails its check.
CREATE OR REPLACE FUNCTION vault._decrypt(p_id uuid, p_secret text) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  k bytea;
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
  k := vault._key();
  iv := pg_catalog.substr(raw, 1, 16);
  ct := pg_catalog.substr(raw, 17, n - 48);
  tag := pg_catalog.substr(raw, n - 31, 32);
  IF extensions.hmac(iv || ct || pg_catalog.convert_to(p_id::text, 'UTF8'), extensions.hmac('drishti-vault-mac-v1'::bytea, k, 'sha256'), 'sha256') <> tag THEN
    RAISE EXCEPTION 'vault: secret % failed its integrity check (wrong key, or the value was changed or moved)', p_id USING ERRCODE = '22023';
  END IF;
  RETURN pg_catalog.convert_from(extensions.decrypt_iv(ct, extensions.hmac('drishti-vault-enc-v1'::bytea, k, 'sha256'), iv, 'aes-cbc/pad:pkcs'), 'UTF8');
END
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

CREATE OR REPLACE FUNCTION vault.update_secret(secret_id uuid, new_secret text DEFAULT NULL, new_name text DEFAULT NULL, new_description text DEFAULT NULL, new_key_id uuid DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  UPDATE vault.secrets s
  SET secret = CASE WHEN new_secret IS NULL THEN s.secret ELSE vault._encrypt(s.id, new_secret) END,
      name = coalesce(new_name, s.name),
      description = coalesce(new_description, s.description),
      updated_at = pg_catalog.now()
  WHERE s.id = secret_id;
END
$$;
REVOKE ALL ON FUNCTION vault.update_secret(uuid, text, text, text, uuid) FROM PUBLIC;

RESET ROLE;

-- What the application owner may do (the migrations' SECURITY DEFINER functions run as the owner): read and delete rows, read the
-- decrypted view, create and update secrets. No INSERT/UPDATE on the table: a value can only be written encrypted, by the functions.
-- Nothing for anon, authenticated, service_role or the service roles: they reach NVR logins only through the app's own functions.
SELECT pg_catalog.format('GRANT USAGE ON SCHEMA vault TO %I', :'owner') \gexec
SELECT pg_catalog.format('GRANT SELECT, DELETE ON vault.secrets TO %I', :'owner') \gexec
SELECT pg_catalog.format('GRANT SELECT ON vault.decrypted_secrets TO %I', :'owner') \gexec
SELECT pg_catalog.format('GRANT EXECUTE ON FUNCTION vault.create_secret(text, text, text, uuid), vault.update_secret(uuid, text, text, text, uuid), vault._decrypt(uuid, text) TO %I', :'owner') \gexec
