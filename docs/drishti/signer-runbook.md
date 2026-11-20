# Signer runbook (F-1, decision D-9)

The signer is the **only** holder of the private key that Windows agents trust for fleet commands. It is a separate Node process
(`services/signer/index.ts`, `npm run signer`) with its own database role `fleet_signer` (key `SUPABASE_FLEET_SIGNER_KEY`, EXECUTE on the
five `fleet_signer_*` functions only, no table). It listens on `127.0.0.1` only and offers one operation to the worker: sign the offer of
one job, after the database re-checked it (`docs/drishti/fleet-changes.md` section 6). The web app never talks to it; the agent's role
has no path to it.

## 1. Environment (signer.env, its own file, its own service account)

| Variable | Meaning |
|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | the database API address |
| `SUPABASE_FLEET_SIGNER_KEY` | the signer's database key (`node scripts/gen-secrets.mjs` makes it; role claim `fleet_signer`) |
| `SIGNER_SECRET` | the client token the worker presents (32+ characters; the SAME value in the worker's environment) |
| `SIGNER_PORT` | default 3512 (the worker's `SIGNER_URL` defaults to `http://127.0.0.1:3512`) |
| `DRISHTI_SIGNER_KEY_SOURCE` | `file` (development / accepted risk) or `cng` (production design, **not built**) |
| `DRISHTI_SIGNER_KEY_FILE` | absolute path of the PKCS#8 PEM key, **outside the project folder** (refused inside it) |
| `DRISHTI_SIGNER_ALLOW_FILE_KEY` | `1` only: production refuses a file key without it (a recorded, owner-accepted risk) |
| `DRISHTI_ENV` | `production` on a server |

The full service key (`SUPABASE_SERVICE_ROLE_KEY`) must not be in the signer's environment in production (start-up check).

## 2. First key (development)

```
node scripts/signer-keygen.mjs --out C:\DrishtiSigner\keys\signer-2026-11.pem
```

Prints the file path, the key id and the public point; never the private key. It refuses a path inside the project and never
overwrites a file. Then restrict the file (as an administrator, on the signer host; the build PC's default tests never do this):

```
icacls C:\DrishtiSigner\keys\signer-2026-11.pem /inheritance:r /grant:r "SYSTEM:F" "Administrators:F" "NT SERVICE\DrishtiSigner:R"
```

Start: `npm run signer`. At start it publishes its public key to every organisation that has no active key yet (and again every
5 minutes, for new organisations). Agents receive it in their enrolment answer or their first fleet check-in.

## 3. Production key container (design; NOT BUILT)

The intended store is a **non-exportable** P-256 key in the Windows CNG key storage provider (Microsoft Software Key Storage Provider,
machine key, ACL to `NT SERVICE\DrishtiSigner` only; TPM-backed (Microsoft Platform Crypto Provider) where available), created once with
`New-SelfSignedCertificate -KeyAlgorithm ECDSA_nistP256 -KeyExportPolicy NonExportable -Provider ...` or `certreq`, and used through a
small signing helper (a signed .NET helper or a native module) that the Node signer calls with the bytes to sign. Node cannot use a CNG
key directly; building and code-signing that helper is outside what the build PC may do (antivirus rule). Until it exists:
`DRISHTI_SIGNER_KEY_SOURCE=cng` refuses to start with that message, and production needs `DRISHTI_SIGNER_ALLOW_FILE_KEY=1` and the file
ACL above (DPAPI-protecting the PEM with the service account's machine scope is a reasonable interim step; also not built).

## 4. Rotation (planned, every 12 months or on staff change)

1. Make a new key file (section 2).
2. With the CURRENT key configured: `npm run signer -- --rotate-to C:\DrishtiSigner\keys\signer-2027-11.pem --old-days 7`.
   For every organisation where the current key is active, the current key signs a rotation message introducing the new key and bounding
   its own acceptance (`--old-days`, at most 30). Agents apply it at their next check-in (they verify it with the key they trust).
3. Point `DRISHTI_SIGNER_KEY_FILE` at the new file and restart the signer. Commands already delivered and signed with the old key are
   accepted until their own end or the bound, whichever comes first.
4. After the bound has passed, archive the old key file offline (never delete it before then).

## 5. Revocation (a lost or suspected key)

With the OTHER (new) key configured: `npm run signer -- --revoke <old key id>`. Every organisation's agents receive a revocation message
signed by a key they trust and refuse the revoked key from then on. If the ONLY key is compromised (no other trusted key exists): stop the
signer, stop the fleet loop (the worker offers nothing without the signer), revoke the computers' trust by reinstalling the agent with a
new key pinned at enrolment, and treat it as an incident (docs/drishti/runbooks). A compromised key can sign commands only for jobs the
database has offered with a valid lease and approvals in the ledger (the store re-checks the job before it stores an envelope), but an
attacker with the key and a way to deliver could bypass that: protect the key accordingly.

## 6. Operations

- Health: the worker calls `GET /health` every cycle; without an answer it offers nothing (reports and deadlines still progress).
- Logs: `fleet_command_signed` / `fleet_sign_refused` (reason word, job id, key id; never a token or the envelope). The database audits
  every signature and refusal in `admin_audit_log`.
- Secret rotation: `SIGNER_SECRET` (both the signer and the worker), `SUPABASE_FLEET_SIGNER_KEY` (yearly): `node scripts/gen-secrets.mjs
  --rotate=SIGNER_SECRET` / `--rotate=SUPABASE_FLEET_SIGNER_KEY`, then restart both processes.
- Rollback of migration 0058: stop the signer and the worker's fleet loop first (`supabase/rollback/20261021000058_f1_fleet_changes_rollback.sql`).
