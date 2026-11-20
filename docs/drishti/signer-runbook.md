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

Keys have a **generation** per organisation (1 for the first key, +1 per rotation). Agents and the database accept a key message only
from the **active** key of the **newest** generation: a retiring key can neither rotate nor revoke, and a key revokes only an **older**
generation (fix round 1, review I-1).

1. Make a new key file (section 2), outside the project folder (`--rotate-to` refuses a relative path or a file inside the project, as the
   serving key does).
2. With the CURRENT key configured: `npm run signer -- --rotate-to C:\DrishtiSigner\keys\signer-2027-11.pem --old-days 7`.
   For every organisation where the current key is active, the current key signs a rotation message introducing the new key as the next
   generation and bounding its own acceptance (`--old-days`, at most 30). Agents apply it at their next check-in (they verify it with the
   key they trust; an agent that missed earlier rotations receives every rotation message it lacks, oldest generation first).
3. Point `DRISHTI_SIGNER_KEY_FILE` at the new file and restart the signer. Commands already delivered and signed with the old key are
   accepted until their own end or the bound, whichever comes first.
4. After the bound has passed, archive the old key file offline (never delete it before then).

## 5. Revocation (a lost or suspected key)

**Suspected current key: a compromise rotation.** `npm run signer -- --rotate-to <new key file> --compromise` (with the suspected key
still configured, because only the active key can introduce the next one): the same signed message introduces the new key AND revokes the
old one, so there is no window in which the old key is still accepted. Then serve with the new key. Commands signed with the old key are
refused by the agents (`revoked_key`) and by the database (`key_not_active`).

**An older key** (a retired one found lost): with the ACTIVE key configured, `npm run signer -- --revoke <old key id>`. Every organisation's
agents receive a revocation message signed by their newest key and refuse the old key from then on. The database and the agents refuse a
revocation of the active key or of any newer key.

**Limits (stated honestly).** If a thief holds the active key **before** you rotate, they can rotate first (to a key of their own), and
your rotation is then refused by the agents: only an offline root key or an installer-pinned key would prevent that, and neither is built.
If the ONLY key is compromised or the race was lost: stop the signer, stop the fleet loop (the worker offers nothing without the signer),
re-establish the computers' trust by reinstalling the agent (it takes the keys from its enrolment answer: trust on first use over the
authenticated TLS channel; **the installer has no key-pin parameter yet**), and treat it as an incident (docs/drishti/runbooks). A
compromised key can sign commands only for jobs the database has offered with a valid lease and approvals in the ledger (the store re-checks
the job before it stores an envelope), but an attacker with the key and a way to deliver could bypass that: protect the key accordingly.

**What the signer's database identity alone can do (review M-5).** The database cannot verify an ECDSA signature. Someone holding only
`SUPABASE_FLEET_SIGNER_KEY` (not the private key) can publish a "rotation" whose signature is junk: agents refuse it (they verify), but the
database marks the real key retiring and, after its bound, `fleet_signer_store` refuses to store new commands (`key_not_active`): a denial of
service, not a way to run anything. The signer itself never sends a message its own key does not verify. Protect that key like the
private key, and if this happens, rotate the database key and publish a fresh key with a compromise rotation from the real key.

## 6. Operations

- Health: the worker calls `GET /health` every cycle; without an answer it offers nothing (reports and deadlines still progress).
- Logs: `fleet_command_signed` / `fleet_sign_refused` (reason word, job id, key id; never a token or the envelope). The database audits
  every signature and refusal in `admin_audit_log`.
- Secret rotation: `SIGNER_SECRET` (both the signer and the worker), `SUPABASE_FLEET_SIGNER_KEY` (yearly): `node scripts/gen-secrets.mjs
  --rotate=SIGNER_SECRET` / `--rotate=SUPABASE_FLEET_SIGNER_KEY`, then restart both processes.
- Rollback of migration 0058: stop the signer and the worker's fleet loop first (`supabase/rollback/20261021000058_f1_fleet_changes_rollback.sql`).
  Roll back 0059 first (`supabase/rollback/20261021000059_f1_review_fixes_rollback.sql`; it drops the key generations, requester
  confirmations and upload tickets, and needs the web app of before the fix round).
- Refusals added by fix round 1: `policy_changed` (the plan was made under an older execution policy, review M-1) and
  `authorship_unclaimed` (the requester has not confirmed the current version as themselves, review I-2); both are final.
