-- Package F-1 (Release 2): controlled fleet changes on Windows PCs (docs/drishti/fleet-changes.md). Builds on E-1 (device identity,
-- agent_auth, role agent_service), W-1 and the P7-0 engine (lib/jobs, docs/drishti/job-engine.md).
--
--  1. Role fleet_signer (JWT role claim, like the other service roles): EXECUTE on the fleet_signer_* functions only, no table. It is the
--     database identity of the separate signing service (services/signer). The private key is never in the database.
--  2. Approved library: fleet_artifacts (versioned, immutable but for review/archive, SHA-256, author, reviewer, risk, declared parameter
--     schema, run / uninstall / detection definition) + fleet_artifact_blobs (the bytes, at most 10 MB, read only by the database and the
--     service key). A reviewer other than the author approves a version (as the person, fleet_artifact_review) before it can be used.
--  3. The durable JobStore of the engine (lib/fleet/pg-store.ts implements lib/jobs/store.ts JobStore with these): fleet_store_ns
--     (namespace = one organisation's engine, its event and rollout sequences), fleet_rollouts / fleet_jobs (the engine records as jsonb,
--     with their version for compare-and-set), fleet_slots (counter slots), fleet_engine_leases (fencing leases), fleet_events
--     (append-only, gapless sequence per namespace). fleet_store_apply is the atomic commit: namespace row lock, fence, guards,
--     record versions, then writes, slot bumps and events in one transaction; a per-target partial unique index makes "two active jobs
--     on one computer" impossible in the database too. Triggers: a started rollout's plan never changes; a terminal rollout stays
--     terminal; events and approvals are never updated.
--  4. Approvals as the PERSON (role authenticated, auth.uid(), the session's aal2 and sign-in time): fleet_approval_record writes the
--     append-only ledger fleet_approvals bound to the rollout's current approval subject; the author ledger fleet_rollout_authors
--     (filled by trigger, only grows) excludes authors. The signer counts approvals from this ledger, never from the engine record.
--  5. Signing (fleet_signer): fleet_signer_prepare re-checks IN THE DATABASE that the job is offered with this lease, the rollout runs,
--     is not expired or superseded, the artifact version is approved, the endpoint is enrolled and ready, and enough non-author
--     approvals of the current subject exist; it allocates the per-device counter. fleet_signer_store re-checks and stores the signed
--     envelope (fleet_commands). Public keys: fleet_signing_keys (active / retiring until a bound expiry / revoked) with the signed
--     rotation and revocation messages the agents verify.
--  6. The agent (agent_service): agent_fleet_exchange (its reports in, its signed commands, read-only requests and key messages out) and
--     agent_fleet_artifact (bytes of an artifact named by one of ITS live commands only). No agent function creates, approves or signs.
--  7. The worker (monitor_worker; every function takes p_fencing_token and calls worker_fence): fleet_worker_store (engine reads and
--     commits), _orgs, _snapshot, _inbox, _reports_done, _request_open, _request_close, _prune.
--  8. The web app (app_web): fleet_store_read / fleet_store_commit / fleet_store_next_seq (engine lifecycle as the acting person, after
--     the person checks below), fleet_artifact_create / _archive, fleet_audit. As the person (authenticated): fleet_target_preview,
--     fleet_may_operate, fleet_artifact_review, fleet_approval_record. Row-level security: holders of a fleet capability see the library,
--     rollouts, approvals and events of their organisation, and the jobs of the computers their fleet capabilities cover.
--  9. privilege_violations() and service_role_grants() extended (fleet_signer, the fleet tables, the agent and signer functions).
--
-- SECURITY DEFINER functions use SET search_path = '' with qualified names; explicit REVOKE / GRANT on every new or replaced function.
-- Rollback: supabase/rollback/20261021000058_f1_fleet_changes_rollback.sql (dry run: -v drishti_dry_run=1).

BEGIN;

-- ── 1. Role ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'fleet_signer') THEN
    CREATE ROLE fleet_signer NOLOGIN NOINHERIT;
  END IF;
END $$;
ALTER ROLE fleet_signer NOLOGIN NOINHERIT NOBYPASSRLS NOCREATEROLE;
-- DW-1 (P3): NOCREATEDB only where it is set: PostgreSQL 16+ lets only a CREATEDB role name that attribute, and a plain server's
-- application owner has none (the roles made above never have it).
DO $$
DECLARE r text;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('fleet_signer') AND rolcreatedb LOOP
    EXECUTE pg_catalog.format('ALTER ROLE %I NOCREATEDB', r);
  END LOOP;
END $$;
GRANT fleet_signer TO authenticator;
GRANT USAGE ON SCHEMA public TO fleet_signer;

-- ── 2. Tables ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
CREATE TABLE public.fleet_settings (
  org_id uuid PRIMARY KEY REFERENCES public.organizations(id) ON DELETE CASCADE,
  -- The execution policy version plans are checked against (raising it blocks waiting jobs of older plans: policy_changed).
  policy_version integer NOT NULL DEFAULT 1 CHECK (policy_version BETWEEN 1 AND 1000000),
  -- A computer counts as online when it checked in within this many seconds.
  online_window_sec integer NOT NULL DEFAULT 900 CHECK (online_window_sec BETWEEN 120 AND 86400),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid
);
COMMENT ON TABLE public.fleet_settings IS 'F-1: per organisation, the fleet execution policy version and the online window.';

ALTER TABLE public.endpoints ADD COLUMN fleet_ready_at timestamptz;
COMMENT ON COLUMN public.endpoints.fleet_ready_at IS 'F-1: when the agent first said it holds the signing public keys (it can verify signed commands).';

CREATE TABLE public.fleet_artifacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  family_id uuid NOT NULL,
  version integer NOT NULL CHECK (version BETWEEN 1 AND 10000),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  description text CHECK (description IS NULL OR length(description) <= 1000),
  action text NOT NULL CHECK (action IN ('software.install', 'software.uninstall', 'script.run', 'config.deploy', 'diagnostics.run',
                                         'device.restart', 'windows.patch')),
  package_type text NOT NULL CHECK (package_type IN ('msi', 'exe', 'ps1', 'cmd', 'none')),
  file_name text CHECK (file_name IS NULL OR file_name ~ '^[A-Za-z0-9][A-Za-z0-9._ -]{0,119}$'),
  size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 0 AND 10485760),
  -- SHA-256 of the package bytes; for a built-in action without a package (restart, patching): of the canonical definition.
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  risk text NOT NULL CHECK (risk IN ('low', 'medium', 'high')),
  -- {params_schema, run, detection, uninstall?} validated by lib/fleet/library.ts before it reaches here.
  definition jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object' AND pg_column_size(definition) <= 16384),
  definition_sha256 text NOT NULL CHECK (definition_sha256 ~ '^[0-9a-f]{64}$'),
  -- The artifact family that undoes this one (an uninstall or restore), run as its own approved rollout.
  rollback_family_id uuid,
  status text NOT NULL DEFAULT 'pending_review' CHECK (status IN ('pending_review', 'approved', 'rejected', 'archived')),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  reviewed_by uuid,
  reviewed_at timestamptz,
  review_note text CHECK (review_note IS NULL OR length(review_note) <= 500),
  archived_at timestamptz,
  archived_by uuid,
  CONSTRAINT fleet_artifacts_family_version_key UNIQUE (family_id, version),
  CONSTRAINT fleet_artifacts_package CHECK ((package_type = 'none') = (size_bytes = 0) AND (package_type = 'none') = (file_name IS NULL)),
  CONSTRAINT fleet_artifacts_reviewer CHECK (reviewed_by IS NULL OR reviewed_by <> created_by),
  CONSTRAINT fleet_artifacts_reviewed CHECK ((reviewed_by IS NULL) = (reviewed_at IS NULL)),
  CONSTRAINT fleet_artifacts_archived CHECK ((archived_at IS NULL) = (archived_by IS NULL) AND (status = 'archived') = (archived_at IS NOT NULL))
);
CREATE INDEX fleet_artifacts_org_idx ON public.fleet_artifacts (org_id, family_id, version DESC);
CREATE INDEX fleet_artifacts_sha_idx ON public.fleet_artifacts (org_id, sha256);
COMMENT ON TABLE public.fleet_artifacts IS 'F-1: the approved library of versioned, immutable scripts, packages and built-in actions. Only review and archive marks change.';

CREATE TABLE public.fleet_artifact_blobs (
  artifact_id uuid PRIMARY KEY REFERENCES public.fleet_artifacts(id) ON DELETE CASCADE,
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  bytes bytea NOT NULL CHECK (octet_length(bytes) BETWEEN 1 AND 10485760)
);
COMMENT ON TABLE public.fleet_artifact_blobs IS 'F-1: package bytes. Read only by the database (agent_fleet_artifact, for a live command) and the service key.';

-- The engine store. ns = 'org:<organisation id>' (tests may use 'test:<uuid>' namespaces inside a test organisation).
CREATE TABLE public.fleet_store_ns (
  ns text PRIMARY KEY CHECK (ns ~ '^(org|test):[0-9a-z-]{1,64}$'),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  event_seq bigint NOT NULL DEFAULT 0,
  rollout_seq integer NOT NULL DEFAULT 0
);
CREATE INDEX fleet_store_ns_org_idx ON public.fleet_store_ns (org_id);

CREATE TABLE public.fleet_rollouts (
  ns text NOT NULL REFERENCES public.fleet_store_ns(ns) ON DELETE CASCADE,
  id text NOT NULL CHECK (length(id) BETWEEN 1 AND 200),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  seq integer NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  state text NOT NULL,
  payload_hash text NOT NULL,
  record jsonb NOT NULL CHECK (jsonb_typeof(record) = 'object' AND pg_column_size(record) <= 4194304),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (ns, id)
);
CREATE INDEX fleet_rollouts_org_idx ON public.fleet_rollouts (org_id, seq DESC);

CREATE TABLE public.fleet_jobs (
  ns text NOT NULL REFERENCES public.fleet_store_ns(ns) ON DELETE CASCADE,
  id text NOT NULL CHECK (length(id) BETWEEN 1 AND 200),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  rollout_id text NOT NULL,
  rollout_seq integer NOT NULL,
  ord integer NOT NULL,
  target_id text NOT NULL,
  location_id text NOT NULL,
  state text NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  record jsonb NOT NULL CHECK (jsonb_typeof(record) = 'object' AND pg_column_size(record) <= 262144),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (ns, id)
);
CREATE INDEX fleet_jobs_rollout_idx ON public.fleet_jobs (ns, rollout_id);
CREATE INDEX fleet_jobs_target_idx ON public.fleet_jobs (ns, target_id);
CREATE INDEX fleet_jobs_state_idx ON public.fleet_jobs (ns, state);
CREATE INDEX fleet_jobs_org_target_idx ON public.fleet_jobs (org_id, target_id);
-- Per-target exclusivity in the database (job-engine.md "Requirements for the database-backed implementation").
CREATE UNIQUE INDEX fleet_jobs_one_active_per_target ON public.fleet_jobs (ns, target_id)
  WHERE state IN ('offered', 'acked', 'running', 'verifying', 'unknown', 'reconciling');

CREATE TABLE public.fleet_slots (
  ns text NOT NULL REFERENCES public.fleet_store_ns(ns) ON DELETE CASCADE,
  key text NOT NULL CHECK (length(key) BETWEEN 1 AND 300),
  version bigint NOT NULL,
  PRIMARY KEY (ns, key)
);

CREATE TABLE public.fleet_engine_leases (
  ns text NOT NULL REFERENCES public.fleet_store_ns(ns) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  holder text NOT NULL CHECK (length(holder) BETWEEN 1 AND 200),
  token bigint NOT NULL,
  until_ms bigint NOT NULL,
  PRIMARY KEY (ns, name)
);

CREATE TABLE public.fleet_events (
  ns text NOT NULL REFERENCES public.fleet_store_ns(ns) ON DELETE CASCADE,
  seq bigint NOT NULL,
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  rollout_id text NOT NULL,
  job_id text,
  target_id text,
  record jsonb NOT NULL CHECK (jsonb_typeof(record) = 'object' AND pg_column_size(record) <= 65536),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (ns, seq)
);
CREATE INDEX fleet_events_rollout_idx ON public.fleet_events (ns, rollout_id, seq);
CREATE INDEX fleet_events_job_idx ON public.fleet_events (ns, job_id, seq) WHERE job_id IS NOT NULL;

-- Everyone who ever authored a version of a rollout (creator, amenders, target resolvers, submitter). Filled by trigger; never shrinks.
CREATE TABLE public.fleet_rollout_authors (
  ns text NOT NULL REFERENCES public.fleet_store_ns(ns) ON DELETE CASCADE,
  rollout_id text NOT NULL,
  author text NOT NULL,
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  PRIMARY KEY (ns, rollout_id, author)
);

-- The approval ledger: written only by fleet_approval_record, as the person; append-only.
CREATE TABLE public.fleet_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  ns text NOT NULL REFERENCES public.fleet_store_ns(ns) ON DELETE CASCADE,
  rollout_id text NOT NULL,
  approver uuid NOT NULL,
  decision text NOT NULL CHECK (decision IN ('approve', 'reject')),
  subject text NOT NULL CHECK (subject ~ '^[0-9a-f]{64}$'),
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  revision integer NOT NULL,
  acknowledged_impact boolean NOT NULL,
  aal2 boolean NOT NULL,
  signed_in_at timestamptz,
  note text CHECK (note IS NULL OR length(note) <= 500),
  at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fleet_approvals_once UNIQUE (ns, rollout_id, subject, approver)
);
CREATE INDEX fleet_approvals_rollout_idx ON public.fleet_approvals (ns, rollout_id);

-- The keys an organisation's agents trust (the signer's one key is published to every organisation; rotation and revocation are signed
-- messages per organisation). Per organisation so that one organisation's key history never touches another's.
CREATE TABLE public.fleet_signing_keys (
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  key_id text NOT NULL CHECK (key_id ~ '^[a-z0-9-]{8,64}$'),
  -- P-256 public point, base64url, 32 bytes each (the agent builds a CNG ECCPUBLICBLOB from them).
  public_x text NOT NULL CHECK (public_x ~ '^[A-Za-z0-9_-]{43}$'),
  public_y text NOT NULL CHECK (public_y ~ '^[A-Za-z0-9_-]{43}$'),
  status text NOT NULL CHECK (status IN ('active', 'retiring', 'revoked')),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- A retiring key is still accepted by agents until this instant (bound in the signed rotation message).
  not_after timestamptz,
  revoked_at timestamptz,
  -- {envelope, signature, signed_by}: the rotation message that introduced this key, signed by the key it replaces.
  rotation_message jsonb CHECK (rotation_message IS NULL OR jsonb_typeof(rotation_message) = 'object'),
  -- {envelope, signature, signed_by}: the revocation message, signed by another trusted key.
  revocation_message jsonb CHECK (revocation_message IS NULL OR jsonb_typeof(revocation_message) = 'object'),
  CONSTRAINT fleet_signing_keys_retiring CHECK (status <> 'retiring' OR not_after IS NOT NULL),
  CONSTRAINT fleet_signing_keys_revoked CHECK ((status = 'revoked') = (revoked_at IS NOT NULL)),
  PRIMARY KEY (org_id, key_id)
);
CREATE UNIQUE INDEX fleet_signing_keys_one_active ON public.fleet_signing_keys (org_id) WHERE status = 'active';

CREATE TABLE public.fleet_device_counters (
  endpoint_id uuid PRIMARY KEY REFERENCES public.endpoints(asset_id) ON DELETE CASCADE,
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  counter bigint NOT NULL CHECK (counter >= 1)
);

-- Signed commands for delivery. lease_token: the raw lease token of the offer (the worker reports the device's answers with it); read
-- only by the database, the worker's fenced functions and the service key; never sent to the device.
CREATE TABLE public.fleet_commands (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  ns text NOT NULL REFERENCES public.fleet_store_ns(ns) ON DELETE CASCADE,
  job_id text NOT NULL,
  rollout_id text NOT NULL,
  endpoint_id uuid NOT NULL REFERENCES public.endpoints(asset_id) ON DELETE CASCADE,
  attempt integer NOT NULL,
  lease_token text NOT NULL CHECK (length(lease_token) BETWEEN 8 AND 200),
  counter bigint NOT NULL,
  key_id text NOT NULL,
  envelope text NOT NULL CHECK (length(envelope) <= 32768),
  signature text NOT NULL CHECK (signature ~ '^[A-Za-z0-9_-]{86}$'),
  envelope_sha256 text NOT NULL CHECK (envelope_sha256 ~ '^[0-9a-f]{64}$'),
  artifact_sha256 text NOT NULL CHECK (artifact_sha256 ~ '^[0-9a-f]{64}$'),
  not_after timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  delivery_count integer NOT NULL DEFAULT 0,
  reported_at timestamptz,
  CONSTRAINT fleet_commands_counter_key UNIQUE (endpoint_id, counter),
  CONSTRAINT fleet_commands_key_fk FOREIGN KEY (org_id, key_id) REFERENCES public.fleet_signing_keys(org_id, key_id)
);
CREATE INDEX fleet_commands_endpoint_idx ON public.fleet_commands (endpoint_id, created_at DESC);
CREATE INDEX fleet_commands_job_idx ON public.fleet_commands (ns, job_id);

-- Read-only questions for the agent (reconcile: "what does your journal say about this job?"; verify: "run the detection rule";
-- stop: "abort a scheduled restart"). token: the engine's reconcile / verification token, used by the worker only.
CREATE TABLE public.fleet_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  ns text NOT NULL REFERENCES public.fleet_store_ns(ns) ON DELETE CASCADE,
  job_id text NOT NULL,
  endpoint_id uuid NOT NULL REFERENCES public.endpoints(asset_id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('reconcile', 'verify', 'stop')),
  token text CHECK (token IS NULL OR length(token) BETWEEN 8 AND 200),
  idempotency_key text NOT NULL CHECK (length(idempotency_key) <= 300),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  closed_at timestamptz
);
CREATE INDEX fleet_requests_endpoint_idx ON public.fleet_requests (endpoint_id) WHERE status = 'open';
CREATE INDEX fleet_requests_job_idx ON public.fleet_requests (ns, job_id) WHERE status = 'open';

-- What agents reported (idempotent per endpoint and report id); the worker feeds them to the engine.
CREATE TABLE public.fleet_agent_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  ns text NOT NULL REFERENCES public.fleet_store_ns(ns) ON DELETE CASCADE,
  endpoint_id uuid NOT NULL REFERENCES public.endpoints(asset_id) ON DELETE CASCADE,
  report_id text NOT NULL CHECK (report_id ~ '^[A-Za-z0-9:_.-]{8,160}$'),
  job_id text NOT NULL,
  command_id uuid,
  kind text NOT NULL CHECK (kind IN ('ack', 'start', 'result', 'verify', 'reconcile', 'refused', 'stopped')),
  body jsonb NOT NULL CHECK (jsonb_typeof(body) = 'object' AND pg_column_size(body) <= 8192),
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  outcome text CHECK (outcome IS NULL OR length(outcome) <= 200),
  CONSTRAINT fleet_agent_reports_once UNIQUE (endpoint_id, report_id)
);
CREATE INDEX fleet_agent_reports_todo_idx ON public.fleet_agent_reports (org_id, received_at) WHERE processed_at IS NULL;

-- ── 3. Integrity triggers ────────────────────────────────────────────────────────────────────────────────────────────────────────────
CREATE FUNCTION public.fleet_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_TABLE_NAME IN ('fleet_events', 'fleet_approvals', 'fleet_artifact_blobs') THEN
    RAISE EXCEPTION '% rows never change', TG_TABLE_NAME USING ERRCODE = 'DR058';
  END IF;
  IF TG_TABLE_NAME = 'fleet_artifacts' THEN
    IF (to_jsonb(NEW) - 'status' - 'reviewed_by' - 'reviewed_at' - 'review_note' - 'archived_at' - 'archived_by')
       IS DISTINCT FROM (to_jsonb(OLD) - 'status' - 'reviewed_by' - 'reviewed_at' - 'review_note' - 'archived_at' - 'archived_by') THEN
      RAISE EXCEPTION 'a library version never changes: upload a new version' USING ERRCODE = 'DR058';
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
         (OLD.status = 'pending_review' AND NEW.status IN ('approved', 'rejected', 'archived'))
      OR (OLD.status IN ('approved', 'rejected') AND NEW.status = 'archived')) THEN
      RAISE EXCEPTION 'a library version cannot go from % to %', OLD.status, NEW.status USING ERRCODE = 'DR058';
    END IF;
    IF OLD.reviewed_by IS NOT NULL AND NEW.reviewed_by IS DISTINCT FROM OLD.reviewed_by THEN
      RAISE EXCEPTION 'a review is never rewritten' USING ERRCODE = 'DR058';
    END IF;
    RETURN NEW;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER fleet_events_immutable BEFORE UPDATE ON public.fleet_events FOR EACH ROW EXECUTE FUNCTION public.fleet_immutable();
CREATE TRIGGER fleet_approvals_immutable BEFORE UPDATE ON public.fleet_approvals FOR EACH ROW EXECUTE FUNCTION public.fleet_immutable();
CREATE TRIGGER fleet_artifact_blobs_immutable BEFORE UPDATE ON public.fleet_artifact_blobs FOR EACH ROW EXECUTE FUNCTION public.fleet_immutable();
CREATE TRIGGER fleet_artifacts_immutable BEFORE UPDATE ON public.fleet_artifacts FOR EACH ROW EXECUTE FUNCTION public.fleet_immutable();

/** A started rollout's plan never changes; a terminal rollout stays terminal; every author is kept in the author ledger. */
CREATE FUNCTION public.fleet_rollout_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_author text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.state IN ('completed', 'completed_manually', 'partially_failed', 'failed', 'cancelled', 'superseded', 'expired')
       AND NEW.state IS DISTINCT FROM OLD.state THEN
      RAISE EXCEPTION 'a finished rollout stays finished (% to %)', OLD.state, NEW.state USING ERRCODE = 'DR058';
    END IF;
    IF jsonb_typeof(OLD.record->'started_at') = 'number'
       AND (NEW.record->'plan' IS DISTINCT FROM OLD.record->'plan' OR NEW.payload_hash IS DISTINCT FROM OLD.payload_hash) THEN
      RAISE EXCEPTION 'the plan of a started rollout never changes' USING ERRCODE = 'DR058';
    END IF;
  END IF;
  FOR v_author IN SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(NEW.record->'authors') = 'array' THEN NEW.record->'authors' ELSE '[]'::jsonb END) LOOP
    INSERT INTO public.fleet_rollout_authors (ns, rollout_id, author, org_id) VALUES (NEW.ns, NEW.id, left(v_author, 200), NEW.org_id)
    ON CONFLICT DO NOTHING;
  END LOOP;
  RETURN NEW;
END
$$;
CREATE TRIGGER fleet_rollouts_guard BEFORE INSERT OR UPDATE ON public.fleet_rollouts FOR EACH ROW EXECUTE FUNCTION public.fleet_rollout_guard();

-- ── 4. Row-level security and grants ─────────────────────────────────────────────────────────────────────────────────────────────────
ALTER TABLE public.fleet_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fleet_artifacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fleet_artifact_blobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fleet_store_ns ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fleet_rollouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fleet_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fleet_slots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fleet_engine_leases ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fleet_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fleet_rollout_authors ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fleet_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fleet_signing_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fleet_device_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fleet_commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fleet_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fleet_agent_reports ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.fleet_settings, public.fleet_artifacts, public.fleet_artifact_blobs, public.fleet_store_ns, public.fleet_rollouts, public.fleet_jobs,
              public.fleet_slots, public.fleet_engine_leases, public.fleet_events, public.fleet_rollout_authors, public.fleet_approvals,
              public.fleet_signing_keys, public.fleet_device_counters, public.fleet_commands, public.fleet_requests, public.fleet_agent_reports
FROM PUBLIC, anon, authenticated, service_role, app_web, media_service, monitor_worker, video_gateway, agent_service, fleet_signer;
GRANT SELECT ON public.fleet_settings, public.fleet_artifacts, public.fleet_artifact_blobs, public.fleet_store_ns, public.fleet_rollouts, public.fleet_jobs,
                public.fleet_slots, public.fleet_engine_leases, public.fleet_events, public.fleet_rollout_authors, public.fleet_approvals,
                public.fleet_signing_keys, public.fleet_device_counters, public.fleet_commands, public.fleet_requests, public.fleet_agent_reports
TO service_role;
-- Signed-in people: the library, rollouts, events and approvals of their organisation (fleet capability holders) and the jobs of the
-- computers their fleet capabilities cover. Never the bytes, commands, tokens, requests or raw reports.
GRANT SELECT ON public.fleet_settings, public.fleet_artifacts, public.fleet_rollouts, public.fleet_jobs, public.fleet_events, public.fleet_approvals,
                public.fleet_signing_keys TO authenticated;

CREATE FUNCTION public.fleet_capabilities() RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT ARRAY['it.software.manage', 'it.script.run', 'it.config.deploy', 'it.patch.manage', 'it.diagnostics']
$$;

/** The capability an action needs (restarts: it.script.run, see docs/drishti/fleet-changes.md "Permissions"). */
CREATE FUNCTION public.fleet_action_capability(p_action text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT CASE p_action
    WHEN 'software.install' THEN 'it.software.manage'
    WHEN 'software.uninstall' THEN 'it.software.manage'
    WHEN 'script.run' THEN 'it.script.run'
    WHEN 'device.restart' THEN 'it.script.run'
    WHEN 'config.deploy' THEN 'it.config.deploy'
    WHEN 'windows.patch' THEN 'it.patch.manage'
    WHEN 'diagnostics.run' THEN 'it.diagnostics'
  END
$$;

CREATE FUNCTION public.fleet_may_view() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM unnest(public.fleet_capabilities()) c WHERE public.has_capability(c))
$$;

/** Computers the caller's fleet capabilities cover (any of the five), as text ids. */
CREATE FUNCTION public.fleet_visible_targets() RETURNS SETOF text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT x::text FROM public.access_assets_for((SELECT auth.uid()), public.fleet_capabilities(), now(), false, public.access_caller_aal2()) AS x
$$;

CREATE POLICY fleet_settings_select ON public.fleet_settings FOR SELECT TO authenticated
  USING (org_id = (SELECT public.current_org_id()) AND (SELECT public.fleet_may_view()));
CREATE POLICY fleet_artifacts_select ON public.fleet_artifacts FOR SELECT TO authenticated
  USING (org_id = (SELECT public.current_org_id()) AND (SELECT public.fleet_may_view()));
CREATE POLICY fleet_rollouts_select ON public.fleet_rollouts FOR SELECT TO authenticated
  USING (org_id = (SELECT public.current_org_id()) AND ns = 'org:' || org_id::text AND (SELECT public.fleet_may_view()));
CREATE POLICY fleet_jobs_select ON public.fleet_jobs FOR SELECT TO authenticated
  USING (org_id = (SELECT public.current_org_id()) AND ns = 'org:' || org_id::text AND target_id IN (SELECT public.fleet_visible_targets()));
CREATE POLICY fleet_events_select ON public.fleet_events FOR SELECT TO authenticated
  USING (org_id = (SELECT public.current_org_id()) AND ns = 'org:' || org_id::text AND (SELECT public.fleet_may_view())
         AND (target_id IS NULL OR target_id IN (SELECT public.fleet_visible_targets())));
CREATE POLICY fleet_approvals_select ON public.fleet_approvals FOR SELECT TO authenticated
  USING (org_id = (SELECT public.current_org_id()) AND (SELECT public.fleet_may_view()));
CREATE POLICY fleet_signing_keys_select ON public.fleet_signing_keys FOR SELECT TO authenticated
  USING (org_id = (SELECT public.current_org_id()) AND (SELECT public.fleet_may_view()));

-- ── 5. Small helpers ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
CREATE FUNCTION public.fleet_token_hash(p_token text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT encode(sha256(convert_to('drishti.lease-token' || chr(10) || p_token, 'UTF8')), 'hex')
$$;

CREATE FUNCTION public.fleet_now_ms() RETURNS bigint
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT (extract(epoch FROM now()) * 1000)::bigint
$$;

CREATE FUNCTION public.fleet_fail(p_code text, p_message text, p_details jsonb DEFAULT NULL) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT jsonb_strip_nulls(jsonb_build_object('ok', false, 'code', p_code, 'message', p_message, 'details', p_details))
$$;

CREATE FUNCTION public.fleet_risk_rank(p_risk text) RETURNS integer
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT CASE p_risk WHEN 'high' THEN 2 WHEN 'medium' THEN 1 ELSE 0 END
$$;

/** Approvals a fleet change needs: every change one person other than its authors, high risk two (docs/drishti/fleet-changes.md). */
CREATE FUNCTION public.fleet_required_approvals(p_risk text) RETURNS integer
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT CASE WHEN p_risk = 'high' THEN 2 ELSE 1 END
$$;

/** Lock (and create on first use) a store namespace. A namespace belongs to one organisation; production uses 'org:<id>'. */
CREATE FUNCTION public.fleet_ns_lock(p_ns text, p_org uuid) RETURNS public.fleet_store_ns
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  n public.fleet_store_ns;
BEGIN
  IF p_ns IS NULL OR p_org IS NULL THEN RAISE EXCEPTION 'namespace and organisation' USING ERRCODE = '22023'; END IF;
  IF p_ns LIKE 'org:%' AND p_ns <> 'org:' || p_org::text THEN RAISE EXCEPTION 'namespace of another organisation' USING ERRCODE = '42501'; END IF;
  IF p_ns LIKE 'test:%' THEN PERFORM public.inventory_require_test_org(p_org); END IF;
  INSERT INTO public.fleet_store_ns (ns, org_id) VALUES (p_ns, p_org) ON CONFLICT (ns) DO NOTHING;
  SELECT * INTO n FROM public.fleet_store_ns x WHERE x.ns = p_ns FOR UPDATE;
  IF n.org_id <> p_org THEN RAISE EXCEPTION 'namespace of another organisation' USING ERRCODE = '42501'; END IF;
  RETURN n;
END
$$;

-- ── 6. The engine store (lib/jobs/store.ts JobStore; lib/fleet/pg-store.ts) ───────────────────────────────────────────────────────────
/**
 * The atomic commit (InMemoryJobStore.commit, in one transaction): the namespace row lock serialises commits of one engine; then the
 * fence (lease token), the guards (versions read by the caller), the record versions (compare-and-set); only when all hold: records
 * written at version + 1, slots bumped, events appended with the next sequence numbers. A refusal writes nothing.
 */
CREATE FUNCTION public.fleet_store_apply(p_ns text, p_org uuid, p_changes jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  n public.fleet_store_ns;
  f jsonb := p_changes->'fence';
  g jsonb;
  w jsonb;
  e record;
  v_token bigint;
  v_ver bigint;
  v_exp integer;
  v_id text;
  v_seen text[] := '{}';
  v_rec jsonb;
  v_seq bigint;
  v_key text;
  v_out_r jsonb := '[]'::jsonb;
  v_out_j jsonb := '[]'::jsonb;
  v_out_e jsonb := '[]'::jsonb;
BEGIN
  IF p_changes IS NULL OR jsonb_typeof(p_changes) <> 'object' THEN RAISE EXCEPTION 'changeset' USING ERRCODE = '22023'; END IF;
  n := public.fleet_ns_lock(p_ns, p_org);
  IF f IS NOT NULL AND jsonb_typeof(f) = 'object' THEN
    SELECT l.token INTO v_token FROM public.fleet_engine_leases l WHERE l.ns = p_ns AND l.name = f->>'name';
    IF v_token IS NULL OR v_token <> (f->>'token')::bigint THEN
      RETURN public.fleet_fail('stale_fence', format('The %s lease was taken over; this writer may no longer offer.', f->>'name'));
    END IF;
  END IF;
  FOR g IN SELECT x FROM jsonb_array_elements(coalesce(p_changes->'guards', '[]'::jsonb)) AS x LOOP
    v_ver := CASE g->>'kind'
      WHEN 'slot' THEN coalesce((SELECT s.version FROM public.fleet_slots s WHERE s.ns = p_ns AND s.key = g->>'key'), 0)
      WHEN 'rollout' THEN (SELECT r.version FROM public.fleet_rollouts r WHERE r.ns = p_ns AND r.id = g->>'id')
      WHEN 'job' THEN (SELECT j.version FROM public.fleet_jobs j WHERE j.ns = p_ns AND j.id = g->>'id') END;
    IF v_ver IS DISTINCT FROM (g->>'version')::bigint THEN
      RETURN public.fleet_fail('version_conflict', format('%s changed since it was read; decide again',
        CASE WHEN g->>'kind' = 'slot' THEN g->>'key' ELSE (g->>'kind') || ' ' || (g->>'id') END));
    END IF;
  END LOOP;
  FOR w IN SELECT x FROM jsonb_array_elements(coalesce(p_changes->'rollouts', '[]'::jsonb)) AS x LOOP
    v_id := w->'record'->>'id';
    IF v_id IS NULL THEN RAISE EXCEPTION 'record id' USING ERRCODE = '22023'; END IF;
    IF v_id = ANY (v_seen) THEN RETURN public.fleet_fail('version_conflict', format('rollout %s appears twice in one changeset', v_id)); END IF;
    v_seen := v_seen || v_id;
    v_ver := (SELECT r.version FROM public.fleet_rollouts r WHERE r.ns = p_ns AND r.id = v_id);
    IF (CASE WHEN jsonb_typeof(w->'expected_version') = 'number' THEN v_ver IS DISTINCT FROM (w->>'expected_version')::bigint ELSE v_ver IS NOT NULL END) THEN
      RETURN public.fleet_fail('version_conflict', format('rollout %s was changed by someone else; read it again', v_id),
                               jsonb_build_object('expected', w->'expected_version', 'actual', v_ver));
    END IF;
  END LOOP;
  v_seen := '{}';
  FOR w IN SELECT x FROM jsonb_array_elements(coalesce(p_changes->'jobs', '[]'::jsonb)) AS x LOOP
    v_id := w->'record'->>'id';
    IF v_id IS NULL THEN RAISE EXCEPTION 'record id' USING ERRCODE = '22023'; END IF;
    IF v_id = ANY (v_seen) THEN RETURN public.fleet_fail('version_conflict', format('job %s appears twice in one changeset', v_id)); END IF;
    v_seen := v_seen || v_id;
    v_ver := (SELECT j.version FROM public.fleet_jobs j WHERE j.ns = p_ns AND j.id = v_id);
    IF (CASE WHEN jsonb_typeof(w->'expected_version') = 'number' THEN v_ver IS DISTINCT FROM (w->>'expected_version')::bigint ELSE v_ver IS NOT NULL END) THEN
      RETURN public.fleet_fail('version_conflict', format('job %s was changed by someone else; read it again', v_id),
                               jsonb_build_object('expected', w->'expected_version', 'actual', v_ver));
    END IF;
  END LOOP;

  BEGIN
    FOR w IN SELECT x FROM jsonb_array_elements(coalesce(p_changes->'rollouts', '[]'::jsonb)) AS x LOOP
      v_exp := CASE WHEN jsonb_typeof(w->'expected_version') = 'number' THEN (w->>'expected_version')::integer ELSE 0 END;
      v_rec := jsonb_set(w->'record', '{version}', to_jsonb(v_exp + 1));
      IF jsonb_typeof(w->'expected_version') = 'number' THEN
        UPDATE public.fleet_rollouts r SET version = v_exp + 1, state = v_rec->>'state', payload_hash = v_rec->>'payload_hash', record = v_rec, updated_at = now()
        WHERE r.ns = p_ns AND r.id = v_rec->>'id';
      ELSE
        INSERT INTO public.fleet_rollouts (ns, id, org_id, seq, version, state, payload_hash, record)
        VALUES (p_ns, v_rec->>'id', p_org, (v_rec->>'seq')::integer, 1, v_rec->>'state', v_rec->>'payload_hash', v_rec);
      END IF;
      v_out_r := v_out_r || jsonb_build_array(v_rec);
    END LOOP;
    FOR w IN SELECT x FROM jsonb_array_elements(coalesce(p_changes->'jobs', '[]'::jsonb)) AS x LOOP
      v_exp := CASE WHEN jsonb_typeof(w->'expected_version') = 'number' THEN (w->>'expected_version')::integer ELSE 0 END;
      v_rec := jsonb_set(w->'record', '{version}', to_jsonb(v_exp + 1));
      IF jsonb_typeof(w->'expected_version') = 'number' THEN
        UPDATE public.fleet_jobs j SET version = v_exp + 1, state = v_rec->>'state', record = v_rec, updated_at = now()
        WHERE j.ns = p_ns AND j.id = v_rec->>'id';
      ELSE
        INSERT INTO public.fleet_jobs (ns, id, org_id, rollout_id, rollout_seq, ord, target_id, location_id, state, version, record)
        VALUES (p_ns, v_rec->>'id', p_org, v_rec->>'rollout_id', (v_rec->>'rollout_seq')::integer, (v_rec->>'order')::integer,
                v_rec->>'target_id', v_rec->>'location_id', v_rec->>'state', 1, v_rec);
      END IF;
      v_out_j := v_out_j || jsonb_build_array(v_rec);
    END LOOP;
    FOR v_key IN SELECT DISTINCT x FROM jsonb_array_elements_text(coalesce(p_changes->'bump_slots', '[]'::jsonb)) AS x LOOP
      INSERT INTO public.fleet_slots AS s (ns, key, version) VALUES (p_ns, v_key, 1)
      ON CONFLICT (ns, key) DO UPDATE SET version = s.version + 1;
    END LOOP;
    v_seq := n.event_seq;
    FOR e IN SELECT x, o FROM jsonb_array_elements(coalesce(p_changes->'events', '[]'::jsonb)) WITH ORDINALITY AS t(x, o) ORDER BY o LOOP
      v_seq := v_seq + 1;
      v_rec := e.x || jsonb_build_object('seq', v_seq);
      INSERT INTO public.fleet_events (ns, seq, org_id, rollout_id, job_id, target_id, record)
      VALUES (p_ns, v_seq, p_org, v_rec->>'rollout_id', v_rec->>'job_id', v_rec->>'target_id', v_rec);
      v_out_e := v_out_e || jsonb_build_array(v_rec);
    END LOOP;
    UPDATE public.fleet_store_ns x SET event_seq = v_seq WHERE x.ns = p_ns;
  EXCEPTION WHEN unique_violation THEN
    RETURN public.fleet_fail('version_conflict', 'another active job already holds this computer (database check); decide again');
  END;
  RETURN jsonb_build_object('ok', true, 'rollouts', v_out_r, 'jobs', v_out_j, 'events', v_out_e);
END
$$;

/** Reads of the engine store, in the in-memory store's orders. */
CREATE FUNCTION public.fleet_store_read(p_ns text, p_org uuid, p_op text, p_arg jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.fleet_store_ns x WHERE x.ns = p_ns AND x.org_id = p_org) THEN
    RETURN CASE WHEN p_op IN ('rollout', 'job') THEN NULL WHEN p_op = 'slots' THEN
      coalesce((SELECT jsonb_object_agg(k, 0) FROM jsonb_array_elements_text(coalesce(p_arg->'keys', '[]'::jsonb)) k), '{}'::jsonb)
      ELSE '[]'::jsonb END;
  END IF;
  CASE p_op
    WHEN 'rollout' THEN RETURN (SELECT r.record FROM public.fleet_rollouts r WHERE r.ns = p_ns AND r.id = p_arg->>'id');
    WHEN 'rollouts' THEN RETURN coalesce((SELECT jsonb_agg(r.record ORDER BY r.seq) FROM public.fleet_rollouts r WHERE r.ns = p_ns), '[]'::jsonb);
    WHEN 'job' THEN RETURN (SELECT j.record FROM public.fleet_jobs j WHERE j.ns = p_ns AND j.id = p_arg->>'id');
    WHEN 'jobs_by_rollout' THEN
      RETURN coalesce((SELECT jsonb_agg(j.record ORDER BY j.rollout_seq, j.ord, j.id COLLATE "C") FROM public.fleet_jobs j
                       WHERE j.ns = p_ns AND j.rollout_id = p_arg->>'rollout_id'), '[]'::jsonb);
    WHEN 'jobs_by_target' THEN
      RETURN coalesce((SELECT jsonb_agg(j.record ORDER BY j.rollout_seq, j.ord, j.id COLLATE "C") FROM public.fleet_jobs j
                       WHERE j.ns = p_ns AND j.target_id = p_arg->>'target_id'), '[]'::jsonb);
    WHEN 'jobs_in_states' THEN
      RETURN coalesce((SELECT jsonb_agg(j.record ORDER BY j.rollout_seq, j.ord, j.id COLLATE "C") FROM public.fleet_jobs j
                       WHERE j.ns = p_ns AND j.state = ANY (ARRAY(SELECT jsonb_array_elements_text(coalesce(p_arg->'states', '[]'::jsonb))))), '[]'::jsonb);
    WHEN 'events' THEN
      RETURN coalesce((SELECT jsonb_agg(v.record ORDER BY v.seq) FROM public.fleet_events v WHERE v.ns = p_ns
                         AND (p_arg->>'rollout_id' IS NULL OR v.rollout_id = p_arg->>'rollout_id')
                         AND (p_arg->>'job_id' IS NULL OR v.job_id = p_arg->>'job_id')), '[]'::jsonb);
    WHEN 'slots' THEN
      RETURN coalesce((SELECT jsonb_object_agg(k, coalesce((SELECT s.version FROM public.fleet_slots s WHERE s.ns = p_ns AND s.key = k), 0))
                       FROM jsonb_array_elements_text(coalesce(p_arg->'keys', '[]'::jsonb)) k), '{}'::jsonb);
    ELSE RAISE EXCEPTION 'unknown read %', p_op USING ERRCODE = '22023';
  END CASE;
END
$$;

/** Take or renew a named engine lease (InMemoryJobStore.acquireLease): another holder only after it ran out, with a higher token. */
CREATE FUNCTION public.fleet_store_lease_core(p_ns text, p_org uuid, p_name text, p_holder text, p_now bigint, p_ttl bigint) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  l public.fleet_engine_leases;
  v_token bigint;
BEGIN
  PERFORM public.fleet_ns_lock(p_ns, p_org);
  IF p_name IS NULL OR p_holder IS NULL OR p_now IS NULL OR p_ttl IS NULL OR p_ttl < 1 THEN RAISE EXCEPTION 'lease' USING ERRCODE = '22023'; END IF;
  SELECT * INTO l FROM public.fleet_engine_leases x WHERE x.ns = p_ns AND x.name = p_name FOR UPDATE;
  IF FOUND AND l.holder <> p_holder AND l.until_ms > p_now THEN
    RETURN public.fleet_fail('stale_fence', format('The %s lease is held by another worker until %s.', p_name,
      to_char(to_timestamp(l.until_ms / 1000.0) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')));
  END IF;
  v_token := CASE WHEN NOT FOUND THEN 1 WHEN l.holder = p_holder AND l.until_ms > p_now THEN l.token ELSE l.token + 1 END;
  INSERT INTO public.fleet_engine_leases AS x (ns, name, holder, token, until_ms) VALUES (p_ns, p_name, p_holder, v_token, p_now + p_ttl)
  ON CONFLICT (ns, name) DO UPDATE SET holder = EXCLUDED.holder, token = EXCLUDED.token, until_ms = EXCLUDED.until_ms;
  RETURN jsonb_build_object('ok', true, 'value', jsonb_build_object('name', p_name, 'holder', p_holder, 'token', v_token, 'until', p_now + p_ttl));
END
$$;

CREATE FUNCTION public.fleet_store_next_seq(p_ns text, p_org uuid) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v integer;
BEGIN
  PERFORM public.fleet_ns_lock(p_ns, p_org);
  UPDATE public.fleet_store_ns x SET rollout_seq = x.rollout_seq + 1 WHERE x.ns = p_ns RETURNING x.rollout_seq INTO v;
  RETURN v;
END
$$;

/** The web app's commit (engine lifecycle after the person checks; no fence: the web app never offers). */
CREATE FUNCTION public.fleet_store_commit(p_ns text, p_org uuid, p_changes jsonb) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
  SELECT public.fleet_store_apply(p_ns, p_org, p_changes)
$$;

/** Tests and diagnostics (service key): the engine lease without a worker lease. */
CREATE FUNCTION public.fleet_store_lease(p_ns text, p_org uuid, p_name text, p_holder text, p_now bigint, p_ttl bigint) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
  SELECT public.fleet_store_lease_core(p_ns, p_org, p_name, p_holder, p_now, p_ttl)
$$;

-- ── 7. The worker (monitor_worker; fenced by its worker lease) ──────────────────────────────────────────────────────────────────────
CREATE FUNCTION public.fleet_worker_store(p_lease_name text, p_fencing_token bigint, p_ns text, p_org uuid, p_op text, p_arg jsonb)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM public.worker_fence(p_lease_name, p_fencing_token);
  IF p_ns IS DISTINCT FROM 'org:' || p_org::text THEN RAISE EXCEPTION 'the worker uses the organisation namespace' USING ERRCODE = '42501'; END IF;
  CASE p_op
    WHEN 'commit' THEN RETURN public.fleet_store_apply(p_ns, p_org, p_arg);
    WHEN 'lease' THEN RETURN public.fleet_store_lease_core(p_ns, p_org, p_arg->>'name', p_arg->>'holder', (p_arg->>'now')::bigint, (p_arg->>'ttl')::bigint);
    WHEN 'next_seq' THEN RETURN to_jsonb(public.fleet_store_next_seq(p_ns, p_org));
    ELSE RETURN public.fleet_store_read(p_ns, p_org, p_op, coalesce(p_arg, '{}'::jsonb));
  END CASE;
END
$$;

/** Organisations with fleet work: an unfinished rollout, an unprocessed report or an open request. */
CREATE FUNCTION public.fleet_worker_orgs(p_lease_name text, p_fencing_token bigint) RETURNS SETOF uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM public.worker_fence(p_lease_name, p_fencing_token);
  RETURN QUERY
    SELECT r.org_id FROM public.fleet_rollouts r WHERE r.ns = 'org:' || r.org_id::text
      AND r.state NOT IN ('completed', 'completed_manually', 'partially_failed', 'failed', 'cancelled', 'superseded', 'expired')
    UNION
    SELECT x.org_id FROM public.fleet_agent_reports x WHERE x.processed_at IS NULL
    UNION
    SELECT q.org_id FROM public.fleet_requests q WHERE q.status = 'open'
    UNION
    SELECT j.org_id FROM public.fleet_jobs j WHERE j.ns = 'org:' || j.org_id::text AND j.state IN ('offered', 'acked', 'running', 'verifying', 'unknown', 'reconciling');
END
$$;

/** What the engine environment needs about the organisation's computers (presence, readiness) and the policy version. */
CREATE FUNCTION public.fleet_worker_snapshot(p_lease_name text, p_fencing_token bigint, p_org uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  s public.fleet_settings;
BEGIN
  PERFORM public.worker_fence(p_lease_name, p_fencing_token);
  SELECT * INTO s FROM public.fleet_settings x WHERE x.org_id = p_org;
  RETURN jsonb_build_object(
    'policy_version', coalesce(s.policy_version, 1),
    'online_window_sec', coalesce(s.online_window_sec, 900),
    'now_ms', public.fleet_now_ms(),
    'endpoints', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'id', e.asset_id, 'location_id', a.location_id, 'state', e.state, 'archived', a.archived_at IS NOT NULL,
        'last_checkin_ms', CASE WHEN e.last_checkin_at IS NULL THEN NULL ELSE (extract(epoch FROM e.last_checkin_at) * 1000)::bigint END,
        'next_checkin_sec', e.next_checkin_sec, 'fleet_ready', e.fleet_ready_at IS NOT NULL, 'agent_version', e.agent_version))
      FROM public.endpoints e JOIN public.assets a ON a.id = e.asset_id WHERE e.org_id = p_org), '[]'::jsonb));
END
$$;

/** Unprocessed agent reports of an organisation, oldest first, with the lease token of the command and the open request's token. */
CREATE FUNCTION public.fleet_worker_inbox(p_lease_name text, p_fencing_token bigint, p_org uuid, p_limit integer DEFAULT 500) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM public.worker_fence(p_lease_name, p_fencing_token);
  RETURN coalesce((SELECT jsonb_agg(x ORDER BY x.received_at, x.id) FROM (
    SELECT r.id, r.endpoint_id, r.report_id, r.job_id, r.command_id, r.kind, r.body, r.received_at,
           c.lease_token AS command_lease_token, c.attempt AS command_attempt,
           (SELECT q.token FROM public.fleet_requests q WHERE q.ns = r.ns AND q.job_id = r.job_id AND q.status = 'open'
              AND q.kind = CASE r.kind WHEN 'verify' THEN 'verify' WHEN 'reconcile' THEN 'reconcile' ELSE 'none' END
            ORDER BY q.created_at DESC LIMIT 1) AS request_token,
           (SELECT q.id FROM public.fleet_requests q WHERE q.ns = r.ns AND q.job_id = r.job_id AND q.status = 'open'
              AND q.kind = CASE r.kind WHEN 'verify' THEN 'verify' WHEN 'reconcile' THEN 'reconcile' ELSE 'none' END
            ORDER BY q.created_at DESC LIMIT 1) AS request_id
    FROM public.fleet_agent_reports r LEFT JOIN public.fleet_commands c ON c.id = r.command_id AND c.endpoint_id = r.endpoint_id
    WHERE r.org_id = p_org AND r.processed_at IS NULL
    ORDER BY r.received_at, r.id LIMIT greatest(1, least(coalesce(p_limit, 500), 2000))) x), '[]'::jsonb);
END
$$;

/** Marks reports processed ([{id, outcome}]); a processed result is audited as an execution (fleet_job_executed). */
CREATE FUNCTION public.fleet_worker_reports_done(p_lease_name text, p_fencing_token bigint, p_org uuid, p_done jsonb) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  d jsonb;
  r public.fleet_agent_reports;
  v_n integer := 0;
BEGIN
  PERFORM public.worker_fence(p_lease_name, p_fencing_token);
  FOR d IN SELECT x FROM jsonb_array_elements(coalesce(p_done, '[]'::jsonb)) AS x LOOP
    UPDATE public.fleet_agent_reports x SET processed_at = now(), outcome = left(coalesce(d->>'outcome', 'processed'), 200)
    WHERE x.id = (d->>'id')::uuid AND x.org_id = p_org AND x.processed_at IS NULL
    RETURNING * INTO r;
    IF NOT FOUND THEN CONTINUE; END IF;
    v_n := v_n + 1;
    IF r.kind IN ('result', 'refused', 'stopped') THEN
      UPDATE public.fleet_commands c SET reported_at = coalesce(c.reported_at, now()) WHERE c.id = r.command_id;
      INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
      VALUES (p_org, NULL, 'fleet_job_executed', 'asset', r.endpoint_id,
              jsonb_build_object('job_id', r.job_id, 'command_id', r.command_id, 'kind', r.kind, 'outcome', r.body->>'outcome',
                                 'exit_code', r.body->'exit_code', 'engine', left(coalesce(d->>'outcome', ''), 200)));
    END IF;
  END LOOP;
  RETURN v_n;
END
$$;

/** Opens a read-only request for the agent (closing an earlier open one of the same job and kind). */
CREATE FUNCTION public.fleet_worker_request_open(p_lease_name text, p_fencing_token bigint, p_org uuid, p_job text, p_kind text,
                                                 p_token text, p_idempotency_key text) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  j public.fleet_jobs;
  v_id uuid;
BEGIN
  PERFORM public.worker_fence(p_lease_name, p_fencing_token);
  SELECT * INTO j FROM public.fleet_jobs x WHERE x.ns = 'org:' || p_org::text AND x.id = p_job;
  IF NOT FOUND THEN RAISE EXCEPTION 'job not found' USING ERRCODE = 'P0002'; END IF;
  UPDATE public.fleet_requests q SET status = 'closed', closed_at = now() WHERE q.ns = j.ns AND q.job_id = p_job AND q.kind = p_kind AND q.status = 'open';
  INSERT INTO public.fleet_requests (org_id, ns, job_id, endpoint_id, kind, token, idempotency_key)
  VALUES (p_org, j.ns, p_job, j.target_id::uuid, p_kind, p_token, p_idempotency_key) RETURNING id INTO v_id;
  RETURN v_id;
END
$$;

CREATE FUNCTION public.fleet_worker_request_close(p_lease_name text, p_fencing_token bigint, p_org uuid, p_ids uuid[]) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_n integer;
BEGIN
  PERFORM public.worker_fence(p_lease_name, p_fencing_token);
  UPDATE public.fleet_requests q SET status = 'closed', closed_at = now() WHERE q.org_id = p_org AND q.id = ANY (p_ids) AND q.status = 'open';
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END
$$;

/** Open requests of an organisation (job, kind) so the worker does not ask twice. */
CREATE FUNCTION public.fleet_worker_open_requests(p_lease_name text, p_fencing_token bigint, p_org uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM public.worker_fence(p_lease_name, p_fencing_token);
  RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('id', q.id, 'job_id', q.job_id, 'kind', q.kind, 'created_at', q.created_at))
                   FROM public.fleet_requests q WHERE q.org_id = p_org AND q.status = 'open'), '[]'::jsonb);
END
$$;

/** Bounded history: processed reports and finished commands and requests older than 30 days go. */
CREATE FUNCTION public.fleet_worker_prune(p_lease_name text, p_fencing_token bigint) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_a integer;
  v_b integer;
  v_c integer;
BEGIN
  PERFORM public.worker_fence(p_lease_name, p_fencing_token);
  DELETE FROM public.fleet_agent_reports x WHERE x.processed_at < now() - interval '30 days';
  GET DIAGNOSTICS v_a = ROW_COUNT;
  DELETE FROM public.fleet_requests q WHERE q.status = 'closed' AND q.closed_at < now() - interval '30 days';
  GET DIAGNOSTICS v_b = ROW_COUNT;
  DELETE FROM public.fleet_commands c WHERE c.not_after < now() - interval '30 days';
  GET DIAGNOSTICS v_c = ROW_COUNT;
  RETURN v_a + v_b + v_c;
END
$$;

-- ── 8. The person's checks (authenticated: auth.uid(), the session's aal2 and sign-in time) ───────────────────────────────────────────
/** The latest sign-in or code of the caller's session (from the token's amr claims), or NULL. */
CREATE FUNCTION public.fleet_caller_signed_in_at() RETURNS timestamptz
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT max(pg_catalog.to_timestamp((e ->> 'timestamp')::bigint))
  FROM pg_catalog.jsonb_array_elements(CASE WHEN pg_catalog.jsonb_typeof((SELECT auth.jwt()) -> 'amr') = 'array' THEN (SELECT auth.jwt()) -> 'amr' ELSE '[]'::jsonb END) e
  WHERE (e ->> 'timestamp') ~ '^[0-9]{1,12}$'
$$;

/** The caller as an acting administrator: active, own password, administrative role. Returns the organisation. */
CREATE FUNCTION public.fleet_caller_admin() RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_org uuid;
  v_role public.user_role;
BEGIN
  SELECT p.org_id, p.role INTO v_org, v_role FROM public.profiles p
  WHERE p.id = (SELECT auth.uid()) AND p.is_active AND NOT p.must_reset_password;
  IF v_org IS NULL OR v_role NOT IN ('admin', 'platform_owner') THEN
    RAISE EXCEPTION 'only an administrator may change computers' USING ERRCODE = '42501';
  END IF;
  RETURN v_org;
END
$$;

/**
 * The computers under the chosen scopes (organisation, region, cluster, location, endpoint), each with whether the CALLER may run this
 * action there (administrative role AND the action's capability covering that computer, MFA counted as the session has it) and what
 * stops it otherwise. Camera access gives nothing here.
 */
CREATE FUNCTION public.fleet_target_preview(p_action text, p_scope_kind text, p_scope_ids uuid[])
RETURNS TABLE (endpoint_id uuid, computer_name text, location_id uuid, location_name text, agent_version text, fleet_ready boolean,
               last_checkin_at timestamptz, allowed boolean, reason text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := public.fleet_caller_admin();
  v_cap text := public.fleet_action_capability(p_action);
  v_aal2 boolean := public.access_caller_aal2();
  v_user uuid := (SELECT auth.uid());
BEGIN
  IF v_cap IS NULL THEN RAISE EXCEPTION 'unknown action' USING ERRCODE = '22023'; END IF;
  IF p_scope_kind NOT IN ('organization', 'region', 'cluster', 'location', 'endpoint') THEN RAISE EXCEPTION 'scope' USING ERRCODE = '22023'; END IF;
  RETURN QUERY
    WITH t AS (
      SELECT DISTINCT u.id FROM (
        SELECT x AS id FROM public.branding_endpoints_under(v_org, 'organization', v_org) x WHERE p_scope_kind = 'organization'
        UNION ALL
        SELECT x FROM unnest(coalesce(p_scope_ids, '{}'::uuid[])) s, public.branding_endpoints_under(v_org, p_scope_kind, s) x WHERE p_scope_kind <> 'organization'
      ) u
    )
    SELECT e.asset_id, e.computer_name, a.location_id, l.name, e.agent_version, e.fleet_ready_at IS NOT NULL, e.last_checkin_at,
           ok.allowed AND e.fleet_ready_at IS NOT NULL,
           CASE WHEN NOT ok.allowed THEN format('you do not hold %s for this computer', v_cap)
                WHEN e.fleet_ready_at IS NULL THEN 'the agent on this computer cannot verify signed commands yet (reinstall agent 0.4.0 or later)'
                ELSE NULL END
    FROM t JOIN public.endpoints e ON e.asset_id = t.id JOIN public.assets a ON a.id = e.asset_id
    LEFT JOIN public.locations l ON l.id = a.location_id
    CROSS JOIN LATERAL (SELECT public.has_capability_for_user(v_user, v_cap, 'asset', e.asset_id, v_aal2) AS allowed) ok
    ORDER BY l.name NULLS LAST, e.computer_name NULLS LAST, e.asset_id;
END
$$;

/** Whether the caller may operate (pause, resume, cancel, settle by hand) this rollout: administrator with the capability on every target. */
CREATE FUNCTION public.fleet_may_operate(p_rollout text) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_org uuid := public.fleet_caller_admin();
  r jsonb;
  v_cap text;
  v_aal2 boolean := public.access_caller_aal2();
BEGIN
  SELECT x.record INTO r FROM public.fleet_rollouts x WHERE x.ns = 'org:' || v_org::text AND x.id = p_rollout;
  IF r IS NULL THEN RETURN false; END IF;
  v_cap := public.fleet_action_capability(r->'plan'->>'kind');
  RETURN v_cap IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(coalesce(r->'targets', '[]'::jsonb)) t
    WHERE NOT public.has_capability_for_user((SELECT auth.uid()), v_cap, 'asset', (t->>'target_id')::uuid, v_aal2))
    AND (jsonb_array_length(coalesce(r->'targets', '[]'::jsonb)) > 0
         OR EXISTS (SELECT 1 FROM public.access_grants_of((SELECT auth.uid()), now(), false, v_aal2) g WHERE g.capability = v_cap));
END
$$;

/**
 * Records an approval or rejection of the rollout's CURRENT approval subject, as the signed-in person: administrator, the action's
 * capability on every target, never an author of any version (ledger), signed in within the last hour (the Server Action enforces the
 * configured fresh sign-in first), and a session confirmed with the authenticator app for a high-risk change. Append-only; audited.
 */
CREATE FUNCTION public.fleet_approval_record(p_rollout text, p_decision text, p_subject text, p_acknowledged boolean, p_note text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_org uuid := public.fleet_caller_admin();
  v_user uuid := (SELECT auth.uid());
  v_ns text := 'org:' || v_org::text;
  r jsonb;
  v_cap text;
  v_aal2 boolean := public.access_caller_aal2();
  v_at timestamptz := public.fleet_caller_signed_in_at();
  v_id uuid;
  v_approve boolean := p_decision = 'approve';
BEGIN
  IF p_decision NOT IN ('approve', 'reject') THEN RAISE EXCEPTION 'decision' USING ERRCODE = '22023'; END IF;
  IF p_note IS NOT NULL AND length(p_note) > 500 THEN RAISE EXCEPTION 'the note is too long' USING ERRCODE = '22023'; END IF;
  SELECT x.record INTO r FROM public.fleet_rollouts x WHERE x.ns = v_ns AND x.id = p_rollout FOR SHARE;
  IF r IS NULL THEN RAISE EXCEPTION 'rollout not found' USING ERRCODE = 'P0002'; END IF;
  IF r->>'state' <> 'pending_approval' THEN RAISE EXCEPTION 'this rollout is not waiting for approval' USING ERRCODE = 'P0001'; END IF;
  IF p_subject IS DISTINCT FROM r->>'approval_subject' THEN
    RAISE EXCEPTION 'the rollout changed since you looked at it: open it again' USING ERRCODE = 'P0001';
  END IF;
  IF v_at IS NULL OR v_at < now() - interval '60 minutes' THEN
    RAISE EXCEPTION 'confirm your sign-in again before approving a fleet change' USING ERRCODE = '42501';
  END IF;
  IF (r->>'effective_risk') = 'high' AND NOT v_aal2 THEN
    RAISE EXCEPTION 'a high-risk change is approved only in a session confirmed with your authenticator app' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM public.fleet_rollout_authors a WHERE a.ns = v_ns AND a.rollout_id = p_rollout AND a.author = v_user::text)
     OR coalesce(r->'authors', '[]'::jsonb) ? v_user::text THEN
    RAISE EXCEPTION 'nobody approves their own change' USING ERRCODE = '42501';
  END IF;
  v_cap := public.fleet_action_capability(r->'plan'->>'kind');
  IF v_cap IS NULL OR EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(r->'targets', '[]'::jsonb)) t
                              WHERE NOT public.has_capability_for_user(v_user, v_cap, 'asset', (t->>'target_id')::uuid, v_aal2)) THEN
    RAISE EXCEPTION 'you do not hold % for every computer in this rollout', coalesce(v_cap, 'the capability') USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM public.fleet_approvals a WHERE a.ns = v_ns AND a.rollout_id = p_rollout AND a.subject = p_subject AND a.approver = v_user) THEN
    RAISE EXCEPTION 'you already decided on this version' USING ERRCODE = 'P0001';
  END IF;
  INSERT INTO public.fleet_approvals (org_id, ns, rollout_id, approver, decision, subject, payload_hash, revision, acknowledged_impact, aal2, signed_in_at, note)
  VALUES (v_org, v_ns, p_rollout, v_user, p_decision, p_subject, r->>'payload_hash', (r->>'revision')::integer, coalesce(p_acknowledged, false), v_aal2, v_at, p_note)
  RETURNING id INTO v_id;
  INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
  VALUES (v_org, v_user, CASE WHEN v_approve THEN 'fleet_rollout_approved' ELSE 'fleet_rollout_rejected' END, 'fleet_rollout', NULL,
          jsonb_build_object('rollout_id', p_rollout, 'subject', p_subject, 'payload_hash', r->>'payload_hash', 'revision', r->'revision',
                             'effective_risk', r->'effective_risk', 'aal2', v_aal2, 'action', r->'plan'->'kind', 'artifact', r->'plan'->'artifact'));
  RETURN jsonb_build_object('id', v_id);
END
$$;

-- ── 9. The library ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────
/** Administrative role AND the action's capability for the whole organisation (the library is organisation-wide). */
CREATE FUNCTION public.fleet_check_author(p_org uuid, p_actor uuid, p_action text) RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_role public.user_role;
  v_cap text := public.fleet_action_capability(p_action);
BEGIN
  IF p_actor IS NULL OR v_cap IS NULL THEN RAISE EXCEPTION 'an acting person and a known action are required' USING ERRCODE = '42501'; END IF;
  SELECT p.role INTO v_role FROM public.profiles p WHERE p.id = p_actor AND p.org_id = p_org AND p.is_active AND NOT p.must_reset_password;
  IF v_role IS NULL OR v_role NOT IN ('admin', 'platform_owner') THEN
    RAISE EXCEPTION 'only an administrator may manage the library' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.access_grants_of(p_actor, now(), false, true) g
                 WHERE g.org_id = p_org AND g.capability = v_cap AND g.scope_kind = 'organization') THEN
    RAISE EXCEPTION 'only an administrator holding % for the whole organisation may add this to the library', v_cap USING ERRCODE = '42501';
  END IF;
END
$$;

CREATE FUNCTION public.fleet_artifact_create(p_org uuid, p_actor uuid, p_family uuid, p_name text, p_description text, p_action text,
                                             p_package_type text, p_file_name text, p_data_b64 text, p_sha256 text, p_risk text,
                                             p_definition jsonb, p_definition_sha256 text, p_rollback_family uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_bytes bytea;
  v_id uuid := gen_random_uuid();
  v_family uuid;
  v_version integer := 1;
  v_name text := btrim(coalesce(p_name, ''));
  v_size integer := 0;
BEGIN
  PERFORM public.fleet_check_author(p_org, p_actor, p_action);
  IF length(v_name) NOT BETWEEN 1 AND 120 THEN RAISE EXCEPTION 'a name of 1 to 120 characters' USING ERRCODE = '22023'; END IF;
  IF p_risk NOT IN ('low', 'medium', 'high') THEN RAISE EXCEPTION 'risk' USING ERRCODE = '22023'; END IF;
  IF p_definition_sha256 IS NULL OR p_definition_sha256 !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'definition hash' USING ERRCODE = '22023'; END IF;
  IF p_package_type = 'none' THEN
    IF p_data_b64 IS NOT NULL OR p_sha256 IS DISTINCT FROM p_definition_sha256 THEN RAISE EXCEPTION 'a built-in action has no package' USING ERRCODE = '22023'; END IF;
  ELSE
    IF p_data_b64 IS NULL OR length(p_data_b64) > 14000000 THEN RAISE EXCEPTION 'the package is too large' USING ERRCODE = '22023'; END IF;
    v_bytes := decode(p_data_b64, 'base64');
    v_size := octet_length(v_bytes);
    IF v_size NOT BETWEEN 1 AND 10485760 THEN RAISE EXCEPTION 'the package is too large' USING ERRCODE = '22023'; END IF;
    IF encode(sha256(v_bytes), 'hex') IS DISTINCT FROM p_sha256 THEN
      RAISE EXCEPTION 'the SHA-256 does not match the bytes' USING ERRCODE = '22023';
    END IF;
  END IF;
  IF p_family IS NOT NULL THEN
    PERFORM 1 FROM public.fleet_artifacts a WHERE a.family_id = p_family AND a.org_id = p_org FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'library item not found' USING ERRCODE = 'P0002'; END IF;
    IF EXISTS (SELECT 1 FROM public.fleet_artifacts a WHERE a.family_id = p_family AND a.action <> p_action) THEN
      RAISE EXCEPTION 'a new version keeps the action of the item' USING ERRCODE = '22023';
    END IF;
    v_family := p_family;
    v_version := (SELECT max(a.version) FROM public.fleet_artifacts a WHERE a.family_id = p_family) + 1;
  ELSE
    v_family := v_id;
  END IF;
  IF p_rollback_family IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.fleet_artifacts a WHERE a.family_id = p_rollback_family AND a.org_id = p_org) THEN
    RAISE EXCEPTION 'the rollback item is not in the library' USING ERRCODE = 'P0002';
  END IF;
  INSERT INTO public.fleet_artifacts (id, org_id, family_id, version, name, description, action, package_type, file_name, size_bytes, sha256, risk,
                                      definition, definition_sha256, rollback_family_id, created_by)
  VALUES (v_id, p_org, v_family, v_version, v_name, nullif(btrim(coalesce(p_description, '')), ''), p_action, p_package_type,
          CASE WHEN p_package_type = 'none' THEN NULL ELSE p_file_name END, v_size, p_sha256, p_risk, p_definition, p_definition_sha256,
          p_rollback_family, p_actor);
  IF v_bytes IS NOT NULL THEN INSERT INTO public.fleet_artifact_blobs (artifact_id, org_id, bytes) VALUES (v_id, p_org, v_bytes); END IF;
  INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
  VALUES (p_org, p_actor, 'fleet_artifact_created', 'fleet_artifact', v_id,
          jsonb_build_object('name', v_name, 'family_id', v_family, 'version', v_version, 'action', p_action, 'package_type', p_package_type,
                             'size_bytes', v_size, 'sha256', p_sha256, 'definition_sha256', p_definition_sha256, 'risk', p_risk));
  RETURN jsonb_build_object('id', v_id, 'version', v_version, 'family_id', v_family);
END
$$;

/** A reviewer other than the author approves or rejects a pending version, as the person (fresh sign-in, the action's capability). */
CREATE FUNCTION public.fleet_artifact_review(p_artifact uuid, p_decision text, p_note text DEFAULT NULL) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_org uuid := public.fleet_caller_admin();
  v_user uuid := (SELECT auth.uid());
  a public.fleet_artifacts;
  v_at timestamptz := public.fleet_caller_signed_in_at();
  v_approve boolean := p_decision = 'approved';
BEGIN
  IF p_decision NOT IN ('approved', 'rejected') THEN RAISE EXCEPTION 'decision' USING ERRCODE = '22023'; END IF;
  SELECT * INTO a FROM public.fleet_artifacts x WHERE x.id = p_artifact AND x.org_id = v_org FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'library item not found' USING ERRCODE = 'P0002'; END IF;
  IF a.status <> 'pending_review' THEN RAISE EXCEPTION 'this version was already reviewed' USING ERRCODE = 'P0001'; END IF;
  IF a.created_by = v_user THEN RAISE EXCEPTION 'nobody reviews their own upload' USING ERRCODE = '42501'; END IF;
  IF v_at IS NULL OR v_at < now() - interval '60 minutes' THEN
    RAISE EXCEPTION 'confirm your sign-in again before reviewing' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.access_grants_of(v_user, now(), false, public.access_caller_aal2()) g
                 WHERE g.org_id = v_org AND g.capability = public.fleet_action_capability(a.action) AND g.scope_kind = 'organization') THEN
    RAISE EXCEPTION 'only an administrator holding % for the whole organisation may review this', public.fleet_action_capability(a.action) USING ERRCODE = '42501';
  END IF;
  UPDATE public.fleet_artifacts x SET status = p_decision, reviewed_by = v_user, reviewed_at = now(), review_note = nullif(btrim(coalesce(p_note, '')), '')
  WHERE x.id = p_artifact;
  INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
  VALUES (v_org, v_user, CASE WHEN v_approve THEN 'fleet_artifact_approved' ELSE 'fleet_artifact_rejected' END, 'fleet_artifact', p_artifact,
          jsonb_build_object('name', a.name, 'version', a.version, 'sha256', a.sha256, 'author', a.created_by));
  RETURN true;
END
$$;

CREATE FUNCTION public.fleet_artifact_archive(p_org uuid, p_actor uuid, p_artifact uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  a public.fleet_artifacts;
BEGIN
  SELECT * INTO a FROM public.fleet_artifacts x WHERE x.id = p_artifact AND x.org_id = p_org FOR UPDATE;
  IF NOT FOUND OR a.status = 'archived' THEN RETURN false; END IF;
  PERFORM public.fleet_check_author(p_org, p_actor, a.action);
  IF EXISTS (SELECT 1 FROM public.fleet_rollouts r WHERE r.org_id = p_org AND r.record->'plan'->'artifact'->>'id' = p_artifact::text
               AND r.state NOT IN ('completed', 'completed_manually', 'partially_failed', 'failed', 'cancelled', 'superseded', 'expired')) THEN
    RAISE EXCEPTION 'an unfinished rollout uses this version: let it finish or cancel it first' USING ERRCODE = 'P0001';
  END IF;
  UPDATE public.fleet_artifacts x SET status = 'archived', archived_at = now(), archived_by = p_actor WHERE x.id = p_artifact;
  INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
  VALUES (p_org, p_actor, 'fleet_artifact_archived', 'fleet_artifact', p_artifact, jsonb_build_object('name', a.name, 'version', a.version, 'sha256', a.sha256));
  RETURN true;
END
$$;

/** Audit rows of the rollout lifecycle written by the web app after the engine accepted the change. */
CREATE FUNCTION public.fleet_audit(p_org uuid, p_actor uuid, p_action text, p_rollout text, p_detail jsonb) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF p_action NOT IN ('fleet_rollout_created', 'fleet_rollout_paused', 'fleet_rollout_resumed', 'fleet_rollout_cancelled', 'fleet_job_resolved_manually') THEN
    RAISE EXCEPTION 'unknown fleet audit action' USING ERRCODE = '22023';
  END IF;
  IF p_actor IS NULL OR NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = p_actor AND p.org_id = p_org) THEN
    RAISE EXCEPTION 'an acting person of the organisation' USING ERRCODE = '42501';
  END IF;
  INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
  VALUES (p_org, p_actor, CASE p_action WHEN 'fleet_rollout_created' THEN 'fleet_rollout_created' WHEN 'fleet_rollout_paused' THEN 'fleet_rollout_paused'
    WHEN 'fleet_rollout_resumed' THEN 'fleet_rollout_resumed' WHEN 'fleet_rollout_cancelled' THEN 'fleet_rollout_cancelled'
    WHEN 'fleet_job_resolved_manually' THEN 'fleet_job_resolved_manually' END,
          'fleet_rollout', NULL,
          jsonb_build_object('rollout_id', p_rollout) || CASE WHEN jsonb_typeof(p_detail) = 'object' AND pg_column_size(p_detail) <= 8192 THEN p_detail ELSE '{}'::jsonb END);
END
$$;

-- ── 10. The signer (fleet_signer) ────────────────────────────────────────────────────────────────────────────────────────────────────
/**
 * Re-checks IN THE DATABASE that this offered job may be signed now, and returns the facts the signer builds the envelope from:
 * job offered with this lease (token hash), rollout running, not before its start, not expired, not superseded by a started newer
 * rollout of the same key, payload and per-target effective hash consistent, endpoint enrolled, active and ready, artifact version
 * approved (not archived) and matching the plan's id, version, hash and action, enough approvals of the CURRENT subject in the ledger
 * by people who never authored the rollout (one; two at high risk, the higher of the rollout's and the artifact's risk), no rejection.
 * Allocates the per-device counter. Every refusal is audited (fleet_sign_refused).
 */
CREATE FUNCTION public.fleet_signer_prepare(p_org uuid, p_job text, p_lease_token text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_ns text := 'org:' || p_org::text;
  j public.fleet_jobs;
  r public.fleet_rollouts;
  jr jsonb;
  rr jsonb;
  plan jsonb;
  a public.fleet_artifacts;
  e public.endpoints;
  v_reason text;
  v_required integer;
  v_counted integer;
  v_counter bigint;
  v_now_ms bigint := public.fleet_now_ms();
  v_target text;
  v_approvals jsonb;
BEGIN
  SELECT * INTO j FROM public.fleet_jobs x WHERE x.ns = v_ns AND x.id = p_job FOR UPDATE;
  IF NOT FOUND THEN v_reason := 'job_not_found';
  ELSE
    jr := j.record;
    v_target := jr->>'target_id';
    SELECT * INTO r FROM public.fleet_rollouts x WHERE x.ns = v_ns AND x.id = j.rollout_id;
    rr := r.record;
    plan := rr->'plan';
    IF jr->>'state' <> 'offered' THEN v_reason := 'job_not_offered';
    ELSIF p_lease_token IS NULL OR jr->'lease'->>'token_hash' IS DISTINCT FROM public.fleet_token_hash(p_lease_token) THEN v_reason := 'lease_mismatch';
    ELSIF (jr->'lease'->>'until')::bigint <= v_now_ms THEN v_reason := 'lease_expired';
    ELSIF rr->>'state' NOT IN ('running_canary', 'running_batches', 'verifying') THEN v_reason := 'rollout_not_running';
    ELSIF now() >= (plan->>'expires_at')::timestamptz THEN v_reason := 'expired';
    ELSIF now() < (plan->'schedule'->>'not_before')::timestamptz THEN v_reason := 'not_yet';
    ELSIF jr->>'payload_hash' IS DISTINCT FROM rr->>'payload_hash' THEN v_reason := 'payload_changed';
    ELSIF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(rr->'targets') t WHERE t->>'target_id' = v_target AND t->>'effective_hash' = jr->>'effective_hash') THEN
      v_reason := 'target_changed';
    ELSIF plan->>'supersedes_key' IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.fleet_rollouts o WHERE o.ns = v_ns AND o.seq > r.seq AND o.record->'plan'->>'supersedes_key' = plan->>'supersedes_key'
        AND jsonb_typeof(o.record->'started_at') = 'number'
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(o.record->'targets') t WHERE t->>'target_id' = v_target)) THEN
      v_reason := 'superseded';
    END IF;
    IF v_reason IS NULL THEN
      SELECT * INTO e FROM public.endpoints x WHERE x.asset_id::text = v_target AND x.org_id = p_org;
      IF NOT FOUND OR e.state <> 'active' OR e.fleet_ready_at IS NULL
         OR EXISTS (SELECT 1 FROM public.assets s WHERE s.id = e.asset_id AND s.archived_at IS NOT NULL) THEN
        v_reason := 'endpoint_not_eligible';
      END IF;
    END IF;
    IF v_reason IS NULL THEN
      SELECT * INTO a FROM public.fleet_artifacts x WHERE x.org_id = p_org AND x.id::text = plan->'artifact'->>'id';
      IF NOT FOUND OR a.status <> 'approved' OR a.version::text <> plan->'artifact'->>'version' OR a.sha256 <> plan->'artifact'->>'sha256'
         OR a.action <> plan->>'kind' THEN
        v_reason := 'artifact_not_approved';
      END IF;
    END IF;
    IF v_reason IS NULL THEN
      IF EXISTS (SELECT 1 FROM public.fleet_approvals x WHERE x.ns = v_ns AND x.rollout_id = r.id AND x.subject = rr->>'approval_subject' AND x.decision = 'reject') THEN
        v_reason := 'rejected';
      ELSE
        v_required := public.fleet_required_approvals(CASE WHEN public.fleet_risk_rank(a.risk) > public.fleet_risk_rank(rr->>'effective_risk') THEN a.risk ELSE rr->>'effective_risk' END);
        SELECT count(DISTINCT x.approver), coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'approver', x.approver, 'at', x.at) ORDER BY x.at), '[]'::jsonb)
        INTO v_counted, v_approvals
        FROM public.fleet_approvals x
        WHERE x.ns = v_ns AND x.rollout_id = r.id AND x.subject = rr->>'approval_subject' AND x.decision = 'approve'
          AND x.payload_hash = rr->>'payload_hash'
          AND NOT EXISTS (SELECT 1 FROM public.fleet_rollout_authors au WHERE au.ns = v_ns AND au.rollout_id = r.id AND au.author = x.approver::text)
          AND NOT (coalesce(rr->'authors', '[]'::jsonb) ? x.approver::text);
        IF v_counted < v_required THEN v_reason := 'approvals_missing'; END IF;
      END IF;
    END IF;
  END IF;
  IF v_reason IS NOT NULL THEN
    INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
    VALUES (p_org, NULL, 'fleet_sign_refused', 'fleet_rollout', NULL, jsonb_build_object('job_id', p_job, 'rollout_id', j.rollout_id, 'reason', v_reason));
    RETURN jsonb_build_object('ok', false, 'reason', v_reason);
  END IF;
  INSERT INTO public.fleet_device_counters AS c (endpoint_id, org_id, counter) VALUES (e.asset_id, p_org, 1)
  ON CONFLICT (endpoint_id) DO UPDATE SET counter = c.counter + 1 RETURNING c.counter INTO v_counter;
  RETURN jsonb_build_object('ok', true, 'rollout', rr, 'job', jr, 'endpoint_id', e.asset_id, 'counter', v_counter, 'now_ms', v_now_ms,
    'policy_version', coalesce((SELECT s.policy_version FROM public.fleet_settings s WHERE s.org_id = p_org), 1),
    'approvals', v_approvals, 'required_approvals', v_required,
    'artifact', jsonb_build_object('id', a.id, 'family_id', a.family_id, 'version', a.version, 'name', a.name, 'action', a.action,
                                   'package_type', a.package_type, 'file_name', a.file_name, 'size_bytes', a.size_bytes, 'sha256', a.sha256,
                                   'risk', a.risk, 'definition', a.definition, 'definition_sha256', a.definition_sha256, 'reviewed_by', a.reviewed_by));
END
$$;

/** Stores a signed envelope after the same checks again (job still offered with this lease) and that the envelope names them. Audited. */
CREATE FUNCTION public.fleet_signer_store(p_org uuid, p_job text, p_lease_token text, p_command_id uuid, p_key_id text, p_envelope text,
                                          p_signature text, p_not_after timestamptz) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_ns text := 'org:' || p_org::text;
  j public.fleet_jobs;
  env jsonb;
  v_sha text;
BEGIN
  SELECT * INTO j FROM public.fleet_jobs x WHERE x.ns = v_ns AND x.id = p_job FOR UPDATE;
  IF NOT FOUND OR j.state <> 'offered' OR j.record->'lease'->>'token_hash' IS DISTINCT FROM public.fleet_token_hash(p_lease_token) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'job_changed');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.fleet_signing_keys k WHERE k.org_id = p_org AND k.key_id = p_key_id AND k.status = 'active') THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'key_not_active');
  END IF;
  BEGIN
    env := p_envelope::jsonb;
  EXCEPTION WHEN others THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'envelope');
  END;
  IF env->>'device_id' IS DISTINCT FROM j.target_id OR env->>'job_id' IS DISTINCT FROM p_job OR env->>'command_id' IS DISTINCT FROM p_command_id::text
     OR env->>'payload_hash' IS DISTINCT FROM j.record->>'payload_hash' OR env->>'org_id' IS DISTINCT FROM p_org::text
     OR (env->>'counter')::bigint IS DISTINCT FROM (SELECT c.counter FROM public.fleet_device_counters c WHERE c.endpoint_id = j.target_id::uuid)
     OR env->>'key_id' IS DISTINCT FROM p_key_id THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'envelope_mismatch');
  END IF;
  v_sha := encode(sha256(convert_to(p_envelope, 'UTF8')), 'hex');
  INSERT INTO public.fleet_commands (id, org_id, ns, job_id, rollout_id, endpoint_id, attempt, lease_token, counter, key_id, envelope, signature,
                                     envelope_sha256, artifact_sha256, not_after)
  VALUES (p_command_id, p_org, v_ns, p_job, j.rollout_id, j.target_id::uuid, (j.record->>'attempt')::integer, p_lease_token, (env->>'counter')::bigint,
          p_key_id, p_envelope, p_signature, v_sha, env->'artifact'->>'sha256', p_not_after);
  INSERT INTO public.admin_audit_log (org_id, actor_id, action, entity_type, entity_id, detail)
  VALUES (p_org, NULL, 'fleet_command_signed', 'asset', j.target_id::uuid,
          jsonb_build_object('job_id', p_job, 'rollout_id', j.rollout_id, 'command_id', p_command_id, 'key_id', p_key_id, 'envelope_sha256', v_sha,
                             'counter', env->'counter', 'artifact_sha256', env->'artifact'->'sha256', 'action', env->'action',
                             'approvers', env->'approval'->'approvers', 'not_after', env->'not_after'));
  RETURN jsonb_build_object('ok', true, 'envelope_sha256', v_sha);
END
$$;

/**
 * Publishes the signer's public key to an organisation (p_org) or to every organisation that has no active key yet (p_org NULL; the
 * signer does this at start and every few minutes, so new organisations' agents can be bootstrapped). The first key of an organisation is
 * published bare (agents learn it at enrolment / their first fleet check-in over the authenticated TLS channel, or pinned by the
 * installer). A later key needs a rotation message signed by the organisation's current active key (agents verify it); the current key
 * becomes retiring and is accepted until p_old_not_after (at most 30 days). Returns how many organisations got the key.
 */
CREATE FUNCTION public.fleet_signer_key_publish(p_org uuid, p_key_id text, p_x text, p_y text, p_rotation jsonb DEFAULT NULL, p_old_not_after timestamptz DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  cur public.fleet_signing_keys;
  v_org uuid;
  v_n integer := 0;
BEGIN
  IF p_org IS NULL THEN
    FOR v_org IN SELECT o.id FROM public.organizations o
                 WHERE NOT EXISTS (SELECT 1 FROM public.fleet_signing_keys k WHERE k.org_id = o.id AND k.status = 'active') LOOP
      INSERT INTO public.fleet_signing_keys (org_id, key_id, public_x, public_y, status) VALUES (v_org, p_key_id, p_x, p_y, 'active')
      ON CONFLICT DO NOTHING;
      v_n := v_n + 1;
    END LOOP;
    RETURN jsonb_build_object('ok', true, 'published', v_n);
  END IF;
  IF EXISTS (SELECT 1 FROM public.fleet_signing_keys k WHERE k.org_id = p_org AND k.key_id = p_key_id) THEN
    RETURN jsonb_build_object('ok', true, 'already', true, 'published', 0);
  END IF;
  SELECT * INTO cur FROM public.fleet_signing_keys k WHERE k.org_id = p_org AND k.status = 'active' FOR UPDATE;
  IF FOUND THEN
    IF p_rotation IS NULL OR jsonb_typeof(p_rotation) <> 'object' OR p_rotation->>'signed_by' IS DISTINCT FROM cur.key_id
       OR p_old_not_after IS NULL OR p_old_not_after > now() + interval '30 days' OR p_old_not_after < now() THEN
      RAISE EXCEPTION 'a new key needs a rotation message signed by the active key and a bound end for the old one' USING ERRCODE = '42501';
    END IF;
    UPDATE public.fleet_signing_keys k SET status = 'retiring', not_after = p_old_not_after WHERE k.org_id = p_org AND k.key_id = cur.key_id;
  END IF;
  INSERT INTO public.fleet_signing_keys (org_id, key_id, public_x, public_y, status, rotation_message) VALUES (p_org, p_key_id, p_x, p_y, 'active', p_rotation);
  RETURN jsonb_build_object('ok', true, 'already', false, 'published', 1);
END
$$;

/** Revokes a key of an organisation with a revocation message signed by another trusted (active or retiring) key of it. */
CREATE FUNCTION public.fleet_signer_key_revoke(p_org uuid, p_key_id text, p_message jsonb) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF p_message IS NULL OR jsonb_typeof(p_message) <> 'object' OR p_message->>'signed_by' = p_key_id
     OR NOT EXISTS (SELECT 1 FROM public.fleet_signing_keys k WHERE k.org_id = p_org AND k.key_id = p_message->>'signed_by' AND k.status IN ('active', 'retiring')) THEN
    RAISE EXCEPTION 'a revocation is signed by another trusted key' USING ERRCODE = '42501';
  END IF;
  UPDATE public.fleet_signing_keys k SET status = 'revoked', revoked_at = now(), revocation_message = p_message
  WHERE k.org_id = p_org AND k.key_id = p_key_id AND k.status <> 'revoked';
  RETURN FOUND;
END
$$;

/** The organisations where a key is known, with its status (the signer's CLI rotates and revokes per organisation). */
CREATE FUNCTION public.fleet_signer_keys(p_key_id text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object('org_id', k.org_id, 'key_id', k.key_id, 'status', k.status, 'not_after', k.not_after) ORDER BY k.org_id), '[]'::jsonb)
  FROM public.fleet_signing_keys k WHERE k.key_id = p_key_id
$$;

-- ── 11. The agent (agent_service) ────────────────────────────────────────────────────────────────────────────────────────────────────
/**
 * One exchange per check-in: the device's reports in (only about ITS jobs; idempotent per report id; every id is acknowledged, an id
 * about a job that is not its own is acknowledged and dropped), and out: its signed commands whose job is still offered and not past
 * their end, the ids of earlier commands that no longer apply (withdrawn: cancelled, expired, superseded), its open read-only
 * requests, the public keys when it has none, and signed key messages. Never creates, approves or signs anything.
 */
CREATE FUNCTION public.agent_fleet_exchange(p_endpoint uuid, p_secret_hash text, p_reports jsonb, p_has_keys boolean, p_key_ids text[] DEFAULT '{}')
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  au record;
  v_ns text;
  it jsonb;
  v_acked text[] := '{}';
  v_job public.fleet_jobs;
  v_cmd uuid;
  v_commands jsonb;
  v_withdrawn jsonb;
  v_requests jsonb;
  v_keys jsonb;
  v_messages jsonb;
  v_n integer := 0;
BEGIN
  SELECT * INTO au FROM public.agent_auth(p_endpoint, p_secret_hash);
  IF NOT au.ok THEN RETURN jsonb_build_object('ok', false); END IF;
  v_ns := 'org:' || au.org_id::text;
  IF coalesce(p_has_keys, false) THEN
    UPDATE public.endpoints x SET fleet_ready_at = coalesce(x.fleet_ready_at, now()) WHERE x.asset_id = p_endpoint;
  END IF;
  IF p_reports IS NOT NULL AND jsonb_typeof(p_reports) = 'array' THEN
    FOR it IN SELECT x FROM jsonb_array_elements(p_reports) AS x LOOP
      v_n := v_n + 1;
      EXIT WHEN v_n > 50;
      IF jsonb_typeof(it) <> 'object' OR coalesce(it->>'report_id', '') !~ '^[A-Za-z0-9:_.-]{8,160}$' THEN CONTINUE; END IF;
      v_acked := v_acked || (it->>'report_id');
      IF it->>'kind' NOT IN ('ack', 'start', 'result', 'verify', 'reconcile', 'refused', 'stopped') OR length(coalesce(it->>'job_id', '')) NOT BETWEEN 1 AND 200
         OR jsonb_typeof(coalesce(it->'body', '{}'::jsonb)) <> 'object' OR pg_column_size(coalesce(it->'body', '{}'::jsonb)) > 8192 THEN
        CONTINUE;
      END IF;
      SELECT * INTO v_job FROM public.fleet_jobs x WHERE x.ns = v_ns AND x.id = it->>'job_id' AND x.target_id = p_endpoint::text;
      IF NOT FOUND THEN CONTINUE; END IF;
      v_cmd := NULL;
      IF coalesce(it->>'command_id', '') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        SELECT c.id INTO v_cmd FROM public.fleet_commands c WHERE c.id = (it->>'command_id')::uuid AND c.endpoint_id = p_endpoint AND c.job_id = v_job.id;
      END IF;
      INSERT INTO public.fleet_agent_reports (org_id, ns, endpoint_id, report_id, job_id, command_id, kind, body)
      VALUES (au.org_id, v_ns, p_endpoint, it->>'report_id', v_job.id, v_cmd, it->>'kind', coalesce(it->'body', '{}'::jsonb))
      ON CONFLICT (endpoint_id, report_id) DO NOTHING;
    END LOOP;
  END IF;

  WITH live AS (
    SELECT c.* FROM public.fleet_commands c JOIN public.fleet_jobs j ON j.ns = c.ns AND j.id = c.job_id
    WHERE c.endpoint_id = p_endpoint AND c.reported_at IS NULL AND c.not_after > now() AND j.state = 'offered'
      AND (j.record->'lease'->>'token_hash') = public.fleet_token_hash(c.lease_token)
      -- Not again once this computer reported on it (its acknowledgement may still wait for the worker).
      AND NOT EXISTS (SELECT 1 FROM public.fleet_agent_reports x WHERE x.command_id = c.id)
    ORDER BY c.counter LIMIT 20
  ), upd AS (
    UPDATE public.fleet_commands c SET delivered_at = coalesce(c.delivered_at, now()), delivery_count = c.delivery_count + 1
    FROM live WHERE c.id = live.id RETURNING c.id, c.counter, c.key_id, c.envelope, c.signature
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object('command_id', upd.id, 'key_id', upd.key_id, 'envelope', upd.envelope, 'signature', upd.signature)
                            ORDER BY upd.counter), '[]'::jsonb) INTO v_commands FROM upd;

  SELECT coalesce(jsonb_agg(c.id), '[]'::jsonb) INTO v_withdrawn FROM (
    SELECT c.id FROM public.fleet_commands c JOIN public.fleet_jobs j ON j.ns = c.ns AND j.id = c.job_id
    WHERE c.endpoint_id = p_endpoint AND c.reported_at IS NULL AND c.delivered_at IS NOT NULL AND c.created_at > now() - interval '30 days'
      AND (j.state NOT IN ('offered', 'acked', 'running') OR (j.record->'lease'->>'token_hash') IS DISTINCT FROM public.fleet_token_hash(c.lease_token))
    ORDER BY c.counter LIMIT 50) c;

  WITH q AS (
    SELECT r.* FROM public.fleet_requests r JOIN public.fleet_jobs j ON j.ns = r.ns AND j.id = r.job_id
    WHERE r.endpoint_id = p_endpoint AND r.status = 'open'
      AND ((r.kind = 'reconcile' AND j.state = 'reconciling') OR (r.kind = 'verify' AND j.state = 'verifying') OR (r.kind = 'stop' AND j.state IN ('offered', 'acked', 'running')))
    ORDER BY r.created_at LIMIT 20
  ), upd AS (
    UPDATE public.fleet_requests r SET delivered_at = coalesce(r.delivered_at, now()) FROM q WHERE r.id = q.id
    RETURNING r.id, r.kind, r.job_id, r.idempotency_key, r.created_at
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object('request_id', upd.id, 'kind', upd.kind, 'job_id', upd.job_id, 'idempotency_key', upd.idempotency_key)
                            ORDER BY upd.created_at), '[]'::jsonb) INTO v_requests FROM upd;

  IF NOT coalesce(p_has_keys, false) THEN
    SELECT coalesce(jsonb_agg(jsonb_build_object('key_id', k.key_id, 'x', k.public_x, 'y', k.public_y, 'status', k.status,
                                                 'not_after', CASE WHEN k.not_after IS NULL THEN NULL ELSE to_char(k.not_after AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') END)
                              ORDER BY k.created_at), '[]'::jsonb)
    INTO v_keys FROM public.fleet_signing_keys k WHERE k.org_id = au.org_id AND (k.status = 'active' OR (k.status = 'retiring' AND k.not_after > now()));
  END IF;
  SELECT coalesce(jsonb_agg(m ORDER BY m->>'kind' DESC), '[]'::jsonb) INTO v_messages FROM (
    SELECT k.rotation_message || jsonb_build_object('kind', 'rotation') AS m FROM public.fleet_signing_keys k
    WHERE k.org_id = au.org_id AND coalesce(p_has_keys, false) AND k.rotation_message IS NOT NULL AND k.status = 'active' AND NOT (k.key_id = ANY (coalesce(p_key_ids, '{}')))
    UNION ALL
    SELECT k.revocation_message || jsonb_build_object('kind', 'revocation') FROM public.fleet_signing_keys k
    WHERE k.org_id = au.org_id AND k.status = 'revoked' AND k.revocation_message IS NOT NULL AND k.key_id = ANY (coalesce(p_key_ids, '{}'))) s;

  RETURN jsonb_build_object('ok', true, 'acked', to_jsonb(v_acked), 'commands', v_commands, 'withdrawn', v_withdrawn, 'requests', v_requests,
                            'keys', v_keys, 'key_messages', v_messages,
                            'busy', jsonb_array_length(v_commands) > 0 OR jsonb_array_length(v_requests) > 0
                                    OR EXISTS (SELECT 1 FROM public.fleet_jobs j WHERE j.ns = v_ns AND j.target_id = p_endpoint::text
                                               AND j.state IN ('offered', 'acked', 'running', 'verifying', 'reconciling')));
END
$$;

/** The bytes of an approved package named by one of THIS device's live commands (offered, acknowledged or running); else not found. */
CREATE FUNCTION public.agent_fleet_artifact(p_endpoint uuid, p_secret_hash text, p_sha256 text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  au record;
  a public.fleet_artifacts;
BEGIN
  SELECT * INTO au FROM public.agent_auth(p_endpoint, p_secret_hash);
  IF NOT au.ok THEN RETURN jsonb_build_object('ok', false); END IF;
  IF p_sha256 IS NULL OR p_sha256 !~ '^[0-9a-f]{64}$' OR NOT EXISTS (
    SELECT 1 FROM public.fleet_commands c JOIN public.fleet_jobs j ON j.ns = c.ns AND j.id = c.job_id
    WHERE c.endpoint_id = p_endpoint AND c.artifact_sha256 = p_sha256 AND c.not_after > now() AND j.state IN ('offered', 'acked', 'running')) THEN
    RETURN jsonb_build_object('ok', true, 'found', false);
  END IF;
  SELECT * INTO a FROM public.fleet_artifacts x WHERE x.org_id = au.org_id AND x.sha256 = p_sha256 AND x.status = 'approved' AND x.package_type <> 'none'
  ORDER BY x.created_at DESC LIMIT 1;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', true, 'found', false); END IF;
  RETURN jsonb_build_object('ok', true, 'found', true, 'sha256', a.sha256, 'package_type', a.package_type, 'size_bytes', a.size_bytes,
                            'data', (SELECT encode(b.bytes, 'base64') FROM public.fleet_artifact_blobs b WHERE b.artifact_id = a.id));
END
$$;

-- ── 12. Privileges of the new functions ──────────────────────────────────────────────────────────────────────────────────────────────
REVOKE ALL ON FUNCTION
  public.fleet_immutable(), public.fleet_rollout_guard(), public.fleet_capabilities(), public.fleet_action_capability(text), public.fleet_may_view(),
  public.fleet_visible_targets(), public.fleet_token_hash(text), public.fleet_now_ms(), public.fleet_fail(text, text, jsonb), public.fleet_risk_rank(text),
  public.fleet_required_approvals(text), public.fleet_ns_lock(text, uuid), public.fleet_store_apply(text, uuid, jsonb),
  public.fleet_store_read(text, uuid, text, jsonb), public.fleet_store_lease_core(text, uuid, text, text, bigint, bigint),
  public.fleet_store_next_seq(text, uuid), public.fleet_store_commit(text, uuid, jsonb), public.fleet_store_lease(text, uuid, text, text, bigint, bigint),
  public.fleet_worker_store(text, bigint, text, uuid, text, jsonb), public.fleet_worker_orgs(text, bigint), public.fleet_worker_snapshot(text, bigint, uuid),
  public.fleet_worker_inbox(text, bigint, uuid, integer), public.fleet_worker_reports_done(text, bigint, uuid, jsonb),
  public.fleet_worker_request_open(text, bigint, uuid, text, text, text, text), public.fleet_worker_request_close(text, bigint, uuid, uuid[]),
  public.fleet_worker_open_requests(text, bigint, uuid), public.fleet_worker_prune(text, bigint),
  public.fleet_caller_signed_in_at(), public.fleet_caller_admin(), public.fleet_target_preview(text, text, uuid[]), public.fleet_may_operate(text),
  public.fleet_approval_record(text, text, text, boolean, text), public.fleet_check_author(uuid, uuid, text),
  public.fleet_artifact_create(uuid, uuid, uuid, text, text, text, text, text, text, text, text, jsonb, text, uuid),
  public.fleet_artifact_review(uuid, text, text), public.fleet_artifact_archive(uuid, uuid, uuid), public.fleet_audit(uuid, uuid, text, text, jsonb),
  public.fleet_signer_prepare(uuid, text, text), public.fleet_signer_store(uuid, text, text, uuid, text, text, text, timestamptz),
  public.fleet_signer_key_publish(uuid, text, text, text, jsonb, timestamptz), public.fleet_signer_key_revoke(uuid, text, jsonb), public.fleet_signer_keys(text),
  public.agent_fleet_exchange(uuid, text, jsonb, boolean, text[]), public.agent_fleet_artifact(uuid, text, text)
FROM PUBLIC, anon, authenticated, service_role, app_web, media_service, monitor_worker, video_gateway, agent_service, fleet_signer;

-- Row-level security calls these as the person.
GRANT EXECUTE ON FUNCTION public.fleet_may_view(), public.fleet_visible_targets() TO authenticated;
-- As the person (auth.uid()).
GRANT EXECUTE ON FUNCTION public.fleet_target_preview(text, text, uuid[]), public.fleet_may_operate(text),
  public.fleet_approval_record(text, text, text, boolean, text), public.fleet_artifact_review(uuid, text, text) TO authenticated;
-- The web app (engine lifecycle after the person checks; library uploads; audit).
GRANT EXECUTE ON FUNCTION public.fleet_store_read(text, uuid, text, jsonb), public.fleet_store_commit(text, uuid, jsonb), public.fleet_store_next_seq(text, uuid),
  public.fleet_artifact_create(uuid, uuid, uuid, text, text, text, text, text, text, text, text, jsonb, text, uuid),
  public.fleet_artifact_archive(uuid, uuid, uuid), public.fleet_audit(uuid, uuid, text, text, jsonb) TO app_web, service_role;
-- Tests and diagnostics (service key).
GRANT EXECUTE ON FUNCTION public.fleet_store_lease(text, uuid, text, text, bigint, bigint) TO service_role;
-- The worker (fenced).
GRANT EXECUTE ON FUNCTION public.fleet_worker_store(text, bigint, text, uuid, text, jsonb), public.fleet_worker_orgs(text, bigint),
  public.fleet_worker_snapshot(text, bigint, uuid), public.fleet_worker_inbox(text, bigint, uuid, integer),
  public.fleet_worker_reports_done(text, bigint, uuid, jsonb), public.fleet_worker_request_open(text, bigint, uuid, text, text, text, text),
  public.fleet_worker_request_close(text, bigint, uuid, uuid[]), public.fleet_worker_open_requests(text, bigint, uuid), public.fleet_worker_prune(text, bigint)
TO monitor_worker;
-- The signer.
GRANT EXECUTE ON FUNCTION public.fleet_signer_prepare(uuid, text, text), public.fleet_signer_store(uuid, text, text, uuid, text, text, text, timestamptz),
  public.fleet_signer_key_publish(uuid, text, text, text, jsonb, timestamptz), public.fleet_signer_key_revoke(uuid, text, jsonb), public.fleet_signer_keys(text)
TO fleet_signer;
-- The agent.
GRANT EXECUTE ON FUNCTION public.agent_fleet_exchange(uuid, text, jsonb, boolean, text[]), public.agent_fleet_artifact(uuid, text, text) TO agent_service;

-- ── 13. service_role_grants(): the signer role too ───────────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.service_role_grants()
 RETURNS TABLE(grantee text, relation text, privilege text, column_name text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  WITH r AS (
    SELECT oid, rolname FROM pg_catalog.pg_roles WHERE rolname IN ('app_web', 'media_service', 'monitor_worker', 'video_gateway', 'agent_service', 'fleet_signer')
  )
  SELECT r.rolname::text, c.relname::text, a.privilege_type::text, NULL::text
  FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a JOIN r ON r.oid = a.grantee
  WHERE n.nspname = 'public'
  UNION ALL
  SELECT r.rolname::text, c.relname::text, a.privilege_type::text, at.attname::text
  FROM pg_catalog.pg_attribute at JOIN pg_catalog.pg_class c ON c.oid = at.attrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL pg_catalog.aclexplode(at.attacl) a JOIN r ON r.oid = a.grantee
  WHERE n.nspname = 'public' AND at.attacl IS NOT NULL AND NOT at.attisdropped
  UNION ALL
  SELECT r.rolname::text, 'schema:' || n.nspname::text, a.privilege_type::text, NULL::text
  FROM pg_catalog.pg_namespace n CROSS JOIN LATERAL pg_catalog.aclexplode(n.nspacl) a JOIN r ON r.oid = a.grantee
$function$;

-- ── 14. privilege_violations(): as in 20261021000055, plus F-1 ───────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.privilege_violations() RETURNS SETOF text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  WITH rel AS (
    SELECT c.oid, c.relname, c.relkind, c.relacl FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
  ), relacl AS (
    SELECT rel.relname, rel.relkind, a.grantee, a.privilege_type FROM rel CROSS JOIN LATERAL pg_catalog.aclexplode(rel.relacl) a
  ), colacl AS (
    SELECT c.relname, at.attname, a.grantee, a.privilege_type FROM pg_catalog.pg_attribute at JOIN pg_catalog.pg_class c ON c.oid = at.attrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace CROSS JOIN LATERAL pg_catalog.aclexplode(at.attacl) a
    WHERE n.nspname = 'public' AND at.attacl IS NOT NULL
  ), fn AS (
    SELECT p.oid, p.proname, p.prosecdef, p.proconfig, p.proacl, p.proowner, p.proargnames, p.prosrc FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public'
  ), fnacl AS (
    SELECT fn.proname, fn.proargnames, fn.prosrc, fn.proowner, a.grantee FROM fn CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(fn.proacl, pg_catalog.acldefault('f', fn.proowner))) a
    WHERE a.privilege_type = 'EXECUTE'
  ), r AS (
    SELECT rolname, oid FROM pg_catalog.pg_roles
  )
  SELECT pg_catalog.format('%s: authenticated has %s', x.relname, x.privilege_type) FROM relacl x
  WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'authenticated') AND x.privilege_type <> 'SELECT'
  UNION ALL
  SELECT pg_catalog.format('%s: anon has %s', x.relname, x.privilege_type) FROM relacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'anon')
  UNION ALL
  SELECT pg_catalog.format('%s: PUBLIC has %s', x.relname, x.privilege_type) FROM relacl x WHERE x.grantee = 0
  UNION ALL
  SELECT pg_catalog.format('%s (column): %s has %s', x.relname, CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE (SELECT rolname FROM r WHERE r.oid = x.grantee) END, x.privilege_type)
  FROM colacl x WHERE x.grantee IN (0, (SELECT oid FROM r WHERE rolname = 'anon'))
     OR (x.grantee = (SELECT oid FROM r WHERE rolname = 'authenticated') AND x.privilege_type <> 'SELECT')
  UNION ALL
  SELECT pg_catalog.format('sequence %s: %s has %s', x.relname, (SELECT rolname FROM r WHERE r.oid = x.grantee), x.privilege_type)
  FROM relacl x WHERE x.relkind = 'S' AND x.grantee IN (SELECT oid FROM r WHERE rolname IN ('authenticated', 'app_web', 'media_service', 'monitor_worker', 'video_gateway', 'agent_service', 'fleet_signer'))
  UNION ALL
  SELECT pg_catalog.format('%s: %s has %s (server-only table)', x.relname, (SELECT rolname FROM r WHERE r.oid = x.grantee), x.privilege_type)
  FROM relacl x WHERE x.relname IN ('vault_reads', 'rate_limit_hits', 'sign_in_attempts', 'security_settings', 'media_sessions', 'worker_state', 'monitor_gaps', 'worker_leases', 'test_fixture_switch', 'nvr_login_state',
                                    'endpoint_enrolment_tokens', 'endpoint_credentials', 'branding_asset_blobs',
                                    'fleet_artifact_blobs', 'fleet_store_ns', 'fleet_slots', 'fleet_engine_leases', 'fleet_rollout_authors', 'fleet_device_counters',
                                    'fleet_commands', 'fleet_requests', 'fleet_agent_reports')
    AND x.grantee = (SELECT oid FROM r WHERE rolname = 'authenticated')
  UNION ALL
  SELECT pg_catalog.format('%s: %s may %s (written by the database only)', x.relname, (SELECT rolname FROM r WHERE r.oid = x.grantee), x.privilege_type)
  FROM relacl x WHERE x.relname IN ('vault_reads', 'rate_limit_hits', 'sign_in_attempts', 'security_settings', 'worker_leases', 'test_fixture_switch', 'nvr_login_state',
                                    'endpoint_enrolment_tokens', 'endpoints', 'endpoint_credentials', 'endpoint_checkins', 'endpoint_telemetry',
                                    'branding_settings', 'branding_assets', 'branding_asset_blobs', 'branding_policies', 'branding_policy_versions',
                                    'branding_endpoint_state', 'branding_session_state', 'branding_deliveries',
                                    'fleet_settings', 'fleet_artifacts', 'fleet_artifact_blobs', 'fleet_store_ns', 'fleet_rollouts', 'fleet_jobs', 'fleet_slots',
                                    'fleet_engine_leases', 'fleet_events', 'fleet_rollout_authors', 'fleet_approvals', 'fleet_signing_keys', 'fleet_device_counters',
                                    'fleet_commands', 'fleet_requests', 'fleet_agent_reports')
    AND x.privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')
    AND x.grantee <> (SELECT c.relowner FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = x.relname)
  UNION ALL
  -- E-1: the token and credential hashes are read by the database itself and the service key (diagnostics) only. W-1: the image bytes
  -- too. F-1: the package bytes, the signed commands with their lease tokens, the requests with their tokens and the raw reports.
  SELECT pg_catalog.format('%s: %s may %s (read by the database and the service key only)', x.relname, (SELECT rolname FROM r WHERE r.oid = x.grantee), x.privilege_type)
  FROM relacl x WHERE x.relname IN ('endpoint_enrolment_tokens', 'endpoint_credentials', 'branding_asset_blobs',
                                    'fleet_artifact_blobs', 'fleet_commands', 'fleet_requests', 'fleet_agent_reports', 'fleet_engine_leases', 'fleet_device_counters')
    AND x.grantee NOT IN (SELECT oid FROM r WHERE rolname IN ('service_role', public.db_owner_role()))
  UNION ALL
  SELECT pg_catalog.format('%s (column): %s may %s (read by the database and the service key only)', x.relname, (SELECT rolname FROM r WHERE r.oid = x.grantee), x.privilege_type)
  FROM colacl x WHERE x.relname IN ('endpoint_enrolment_tokens', 'endpoint_credentials', 'branding_asset_blobs',
                                    'fleet_artifact_blobs', 'fleet_commands', 'fleet_requests', 'fleet_agent_reports', 'fleet_engine_leases', 'fleet_device_counters')
  UNION ALL
  SELECT pg_catalog.format('%s: app_web may %s (observations are written by the worker)', x.relname, x.privilege_type)
  FROM relacl x WHERE x.relname IN ('check_state', 'outages', 'worker_state', 'monitor_gaps', 'media_sessions') AND x.privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')
    AND x.grantee = (SELECT oid FROM r WHERE rolname = 'app_web')
  UNION ALL
  SELECT pg_catalog.format('%s: app_web may %s every column (column grants only; the rest goes through the audited functions)', x.relname, x.privilege_type)
  FROM relacl x WHERE ((x.relname IN ('recorders', 'profiles') AND x.privilege_type = 'UPDATE')
                       OR (x.relname IN ('regions', 'clusters', 'locations', 'cameras', 'assets') AND x.privilege_type IN ('INSERT', 'UPDATE')))
    AND x.grantee = (SELECT oid FROM r WHERE rolname = 'app_web')
  UNION ALL
  SELECT pg_catalog.format('%s.%s: app_web may %s it (archive state, organisation and ids change only through the audited functions)', x.relname, x.attname, x.privilege_type)
  FROM colacl x WHERE x.relname IN ('regions', 'clusters', 'locations', 'cameras', 'assets') AND x.grantee = (SELECT oid FROM r WHERE rolname = 'app_web')
    AND ((x.attname IN ('archived_at', 'archived_was_active', 'archived_was_enabled', 'id', 'is_recorder') AND x.privilege_type IN ('INSERT', 'UPDATE'))
         OR (x.attname = 'org_id' AND x.privilege_type = 'UPDATE'))
  UNION ALL
  SELECT pg_catalog.format('%s: monitor_worker may %s (the worker writes only through fenced functions)', x.relname, x.privilege_type)
  FROM relacl x WHERE x.privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE') AND x.grantee = (SELECT oid FROM r WHERE rolname = 'monitor_worker')
  UNION ALL
  SELECT pg_catalog.format('%s (column): monitor_worker may %s (the worker writes only through fenced functions)', x.relname, x.privilege_type)
  FROM colacl x WHERE x.privilege_type IN ('INSERT', 'UPDATE') AND x.grantee = (SELECT oid FROM r WHERE rolname = 'monitor_worker')
  UNION ALL
  SELECT pg_catalog.format('%s: video_gateway has %s (it may only call its functions)', x.relname, x.privilege_type)
  FROM relacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'video_gateway')
  UNION ALL
  SELECT pg_catalog.format('%s (column): video_gateway has %s', x.relname, x.privilege_type) FROM colacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'video_gateway')
  UNION ALL
  -- E-1: the agent's role holds no table, column or sequence at all. F-1: nor does the signer's.
  SELECT pg_catalog.format('%s: agent_service has %s (it may only call the agent functions)', x.relname, x.privilege_type)
  FROM relacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'agent_service')
  UNION ALL
  SELECT pg_catalog.format('%s (column): agent_service has %s', x.relname, x.privilege_type) FROM colacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'agent_service')
  UNION ALL
  SELECT pg_catalog.format('%s: fleet_signer has %s (it may only call the signer functions)', x.relname, x.privilege_type)
  FROM relacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'fleet_signer')
  UNION ALL
  SELECT pg_catalog.format('%s (column): fleet_signer has %s', x.relname, x.privilege_type) FROM colacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'fleet_signer')
  UNION ALL
  SELECT pg_catalog.format('function %s: agent_service may execute (only agent_enrol, agent_authenticate, agent_checkin, agent_rotate, agent_branding_desired, agent_branding_asset, agent_branding_report, agent_fleet_exchange, agent_fleet_artifact)', x.proname)
  FROM fnacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'agent_service')
    AND x.proname NOT IN ('agent_enrol', 'agent_authenticate', 'agent_checkin', 'agent_rotate', 'agent_branding_desired', 'agent_branding_asset', 'agent_branding_report',
                          'agent_fleet_exchange', 'agent_fleet_artifact')
  UNION ALL
  SELECT pg_catalog.format('function %s: %s may execute it (an agent function: agent_service only)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname IN ('agent_enrol', 'agent_authenticate', 'agent_checkin', 'agent_rotate', 'agent_branding_desired', 'agent_branding_asset', 'agent_branding_report',
                                   'agent_fleet_exchange', 'agent_fleet_artifact')
    AND x.grantee <> x.proowner AND x.grantee <> (SELECT oid FROM r WHERE rolname = 'agent_service')
  UNION ALL
  -- F-1: the signer's functions belong to the signer alone; the signer calls nothing else (it cannot create or approve a rollout).
  SELECT pg_catalog.format('function %s: fleet_signer may execute (only the fleet_signer_* functions)', x.proname)
  FROM fnacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'fleet_signer') AND x.proname NOT LIKE 'fleet\_signer\_%'
  UNION ALL
  SELECT pg_catalog.format('function %s: %s may execute it (a signer function: fleet_signer only)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname LIKE 'fleet\_signer\_%' AND x.grantee <> x.proowner AND x.grantee <> (SELECT oid FROM r WHERE rolname = 'fleet_signer')
  UNION ALL
  -- F-1: approvals and library reviews are the PERSON's (authenticated, auth.uid()); no service role may record one.
  SELECT pg_catalog.format('function %s: %s may execute it (as the signed-in person only)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname IN ('fleet_approval_record', 'fleet_artifact_review', 'fleet_target_preview', 'fleet_may_operate')
    AND x.grantee <> x.proowner AND x.grantee <> (SELECT oid FROM r WHERE rolname = 'authenticated')
  UNION ALL
  -- F-1: the engine store and the library are written by the web app (after the person checks) and the fenced worker functions only.
  SELECT pg_catalog.format('function %s: %s may execute it (fleet store and library: app_web and the service key only)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname IN ('fleet_store_read', 'fleet_store_commit', 'fleet_store_next_seq', 'fleet_artifact_create', 'fleet_artifact_archive', 'fleet_audit')
    AND x.grantee <> x.proowner AND x.grantee NOT IN (SELECT oid FROM r WHERE rolname IN ('app_web', 'service_role'))
  UNION ALL
  SELECT pg_catalog.format('function %s: %s may execute it (internal; only the fleet functions call it)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname IN ('fleet_store_apply', 'fleet_store_lease_core', 'fleet_ns_lock', 'fleet_immutable', 'fleet_rollout_guard', 'fleet_check_author',
                                   'fleet_caller_admin', 'fleet_caller_signed_in_at', 'fleet_token_hash', 'fleet_fail', 'fleet_required_approvals', 'fleet_risk_rank',
                                   'fleet_now_ms', 'fleet_action_capability', 'fleet_capabilities')
    AND x.grantee <> x.proowner
  UNION ALL
  SELECT pg_catalog.format('function %s: %s may execute it (internal; only the agent and branding functions call it)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname IN ('agent_auth', 'agent_hash_equal', 'branding_check_admin', 'branding_readback_problem', 'branding_scope_ok', 'branding_endpoints_under',
                                   'branding_immutable') AND x.grantee <> x.proowner
  UNION ALL
  SELECT pg_catalog.format('function %s: %s may execute it (branding administration: app_web and the service key only)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname IN ('branding_asset_create', 'branding_asset_archive', 'branding_policy_publish', 'branding_policy_withdraw', 'branding_settings_set', 'branding_effective_preview')
    AND x.grantee <> x.proowner AND x.grantee NOT IN (SELECT oid FROM r WHERE rolname IN ('app_web', 'service_role'))
  UNION ALL
  SELECT pg_catalog.format('function %s: PUBLIC may execute', x.proname) FROM fnacl x WHERE x.grantee = 0
  UNION ALL
  SELECT pg_catalog.format('function %s: anon may execute', x.proname) FROM fnacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'anon')
  UNION ALL
  SELECT pg_catalog.format('function %s: video_gateway may execute (only media_session_open, media_sessions_still_valid, media_session_close, media_session_login_check, media_session_login_refused, media_session_login_report)', x.proname)
  FROM fnacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'video_gateway')
    AND x.proname NOT IN ('media_session_open', 'media_sessions_still_valid', 'media_session_close', 'media_session_login_check', 'media_session_login_refused', 'media_session_login_report')
  UNION ALL
  SELECT pg_catalog.format('function %s: media_service may execute (only the web app counts sign-ins and limits)', x.proname)
  FROM fnacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'media_service')
    AND x.proname IN ('rate_limit_hit', 'rate_limit_state', 'rate_limit_clear', 'sign_in_gate', 'sign_in_finish')
  UNION ALL
  SELECT pg_catalog.format('function %s: monitor_worker may execute it without a fencing token (every worker write takes p_fencing_token)', x.proname)
  FROM fnacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'monitor_worker')
    AND NOT ('p_fencing_token' = ANY (coalesce(x.proargnames, '{}'::text[])))
    AND x.proname NOT IN ('worker_acquire_lease', 'recorder_credential_read', 'media_sessions_prune', 'rate_limit_prune', 'vault_reads_prune', 'nvr_login_gate', 'nvr_login_report')
  UNION ALL
  SELECT pg_catalog.format('function %s: monitor_worker may execute it, and it takes p_fencing_token but never calls the fence', x.proname)
  FROM fnacl x WHERE x.grantee = (SELECT oid FROM r WHERE rolname = 'monitor_worker')
    AND 'p_fencing_token' = ANY (coalesce(x.proargnames, '{}'::text[]))
    AND pg_catalog.strpos(coalesce(x.prosrc, ''), 'worker_fence') = 0
    AND x.proname NOT IN ('worker_renew_lease', 'worker_release_lease')
  UNION ALL
  SELECT pg_catalog.format('function %s: %s may execute it (internal; only the fenced functions call it)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname IN ('worker_fence', 'worker_fence_global', 'worker_fence_org', 'worker_rows_guard') AND x.grantee <> x.proowner
  UNION ALL
  SELECT pg_catalog.format('function %s: %s may execute it (internal; only the login functions call it)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname IN ('nvr_login_version', 'nvr_login_current', 'nvr_login_path_ok') AND x.grantee <> x.proowner
  UNION ALL
  SELECT pg_catalog.format('function %s: %s may execute it (break-glass: the database owner only)', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname = 'mfa_code_lock_owner_clear' AND x.grantee <> x.proowner
  UNION ALL
  SELECT pg_catalog.format('function %s reads NVR logins: %s may execute it', x.proname, (SELECT rolname FROM r WHERE r.oid = x.grantee))
  FROM fnacl x WHERE x.proname IN ('recorder_credential_read', 'recorder_read_credential', 'recorder_secret_equals')
    AND x.grantee NOT IN (SELECT oid FROM r WHERE rolname IN ('service_role', 'media_service', 'monitor_worker', public.db_owner_role()))
  UNION ALL
  SELECT pg_catalog.format('function %s: SECURITY DEFINER without search_path = ''''', f.proname) FROM fn f
  WHERE f.prosecdef AND NOT coalesce('search_path=""' = ANY (f.proconfig), false)
  UNION ALL
  SELECT 'default privileges: new functions are executable by PUBLIC (no global default for postgres revokes it)'
  WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_default_acl d WHERE d.defaclrole = (SELECT oid FROM r WHERE rolname = public.db_owner_role())
                    AND d.defaclnamespace = 0 AND d.defaclobjtype = 'f')
  UNION ALL
  SELECT 'default privileges: the global default for postgres still gives PUBLIC EXECUTE on new functions'
  FROM pg_catalog.pg_default_acl d CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) a
  WHERE d.defaclrole = (SELECT oid FROM r WHERE rolname = public.db_owner_role()) AND d.defaclnamespace = 0 AND d.defaclobjtype = 'f' AND a.grantee = 0
  UNION ALL
  SELECT pg_catalog.format('default privileges still give %s access to new objects of kind %s', CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE (SELECT rolname FROM r WHERE r.oid = a.grantee) END, d.defaclobjtype)
  FROM pg_catalog.pg_default_acl d JOIN pg_catalog.pg_namespace n ON n.oid = d.defaclnamespace
  CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) a
  WHERE n.nspname = 'public' AND d.defaclrole = (SELECT oid FROM r WHERE rolname = public.db_owner_role())
    AND (a.grantee = 0 OR a.grantee IN (SELECT oid FROM r WHERE rolname IN ('anon', 'authenticated', 'app_web', 'media_service', 'monitor_worker', 'video_gateway', 'agent_service', 'fleet_signer')))
  UNION ALL
  SELECT pg_catalog.format('schema vault: %s has USAGE', rolname) FROM r
  WHERE rolname IN ('anon', 'authenticated', 'app_web', 'media_service', 'monitor_worker', 'video_gateway', 'agent_service', 'fleet_signer')
    AND pg_catalog.has_schema_privilege(r.oid, 'vault', 'USAGE')
  UNION ALL
  SELECT pg_catalog.format('role %s: %s', x.rolname, x.what) FROM (
    SELECT r.rolname, 'can log in' AS what FROM r JOIN pg_catalog.pg_roles pr ON pr.oid = r.oid WHERE r.rolname IN ('agent_service', 'fleet_signer') AND pr.rolcanlogin
    UNION ALL SELECT r.rolname, 'bypasses row-level security' FROM r JOIN pg_catalog.pg_roles pr ON pr.oid = r.oid WHERE r.rolname IN ('agent_service', 'fleet_signer') AND pr.rolbypassrls
    UNION ALL SELECT r.rolname, pg_catalog.format('is a member of %s', g.rolname) FROM pg_catalog.pg_auth_members m JOIN r ON r.oid = m.member
      JOIN pg_catalog.pg_roles g ON g.oid = m.roleid WHERE r.rolname IN ('agent_service', 'fleet_signer')
  ) x
  UNION ALL
  SELECT pg_catalog.format('auth.users: %s sign-in account(s) carry the role %s (PostgREST would switch their sessions to it)', pg_catalog.count(*), u.role)
  FROM auth.users u WHERE u.role IS NOT NULL AND u.role NOT IN ('', 'authenticated') GROUP BY u.role
  UNION ALL
  SELECT 'auth.users: the trigger drishti_users_role_check (no service role on a sign-in account) is missing'
  WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgrelid = 'auth.users'::regclass AND t.tgname = 'drishti_users_role_check' AND t.tgenabled <> 'D')
$$;

REVOKE ALL ON FUNCTION public.privilege_violations(), public.service_role_grants()
FROM PUBLIC, anon, authenticated, service_role, app_web, media_service, monitor_worker, video_gateway, agent_service, fleet_signer;
GRANT EXECUTE ON FUNCTION public.privilege_violations(), public.service_role_grants() TO service_role;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.privilege_violations()) THEN
    RAISE EXCEPTION 'privilege_violations() is not empty after 0058: %', (SELECT string_agg(v, '; ') FROM public.privilege_violations() v);
  END IF;
END
$$;

NOTIFY pgrst, 'reload schema';

COMMIT;
