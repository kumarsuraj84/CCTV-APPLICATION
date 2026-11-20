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

Start: `npm run signer`. At start it **proposes** its public key to every organisation that has no active key and no proposal yet (and
again every 5 minutes, for new organisations); it logs the key id. **A proposal signs nothing and reaches no computer** (fix round 2,
re-review N-1). An administrator holding `it.script.run` for the whole organisation opens **Fleet changes > Signing keys** in a session
confirmed with the authenticator app (signed in within the hour), compares the key id with the one the signer logged, and confirms it.
Only then do agents receive it (enrolment answer or first fleet check-in) and can the signer's commands be stored.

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
   generation and bounding its own acceptance (`--old-days`, at most 30). This only **proposes** the new key: the current key stays
   active and nothing reaches the computers yet.
3. In every organisation, an administrator confirms the proposal on **Fleet changes > Signing keys** (the page shows "Signed by the active
   key" only when the rotation's signature verifies; a proposal that does not verify can only be rejected). From that moment the old key
   is retiring until its bound, the new one is active, and agents apply the rotation at their next check-in (they verify it with the key
   they trust; an agent that missed rotations receives the whole confirmed chain it lacks, revoked intermediates included, oldest
   generation first, at most 50 links).
4. Point `DRISHTI_SIGNER_KEY_FILE` at the new file and restart the signer. Commands already delivered and signed with the old key are
   accepted until their own end or the bound, whichever comes first.
5. After the bound has passed, archive the old key file offline (never delete it before then).

## 5. Revocation (a lost or suspected key)

**Suspected current key: a compromise rotation.** `npm run signer -- --rotate-to <new key file> --compromise` (with the suspected key
still configured, because only the active key can introduce the next one): the same signed message introduces the new key AND revokes the
old one. An administrator confirms it at once (Signing keys); from the confirmation on, the old key is revoked in the database and, at their
next check-in, on every computer. Then serve with the new key. Commands signed with the old key are
refused by the agents (`revoked_key`) and by the database (`key_not_active`).

**An older key** (a retiring one found lost): with the ACTIVE key configured, `npm run signer -- --revoke <old key id>`. Every organisation's
agents receive a revocation message signed by their newest key and refuse the old key from then on. The database refuses a revocation by
anything but the active key, of the active key itself, of a newer key, or of a proposal; the agents refuse the same.

**Limits (stated honestly).** If a thief holds the active key **before** you rotate, they can rotate first (to a key of their own), and
your rotation is then refused by the agents: only an offline root key or an installer-pinned key would prevent that, and neither is built.
If the ONLY key is compromised or the race was lost: stop the signer, stop the fleet loop (the worker offers nothing without the signer),
re-establish the computers' trust by reinstalling the agent (it takes the keys from its enrolment answer: trust on first use over the
authenticated TLS channel; **the installer has no key-pin parameter yet**), and treat it as an incident (docs/drishti/runbooks). A
compromised key can sign commands only for jobs the database has offered with a valid lease and approvals in the ledger (the store re-checks
the job before it stores an envelope), but an attacker with the key and a way to deliver could bypass that: protect the key accordingly.

**What the signer's database identity alone can do (re-review N-1; this corrects the earlier text).** The database cannot verify an ECDSA
signature. Before fix round 2, someone holding only `SUPABASE_FLEET_SIGNER_KEY` (not the private key) could publish a "compromise
rotation" with a junk signature that revoked the real key **at once** (no recovery through the signer) and made their own key the only one
newly enrolled computers trusted. Since migration 0060 that identity can only **propose**: a proposal changes nothing about the active
key, signs nothing, is never handed to a computer, and at most five can wait per organisation. What it can no longer do: revoke or
replace the active key, or decide which key new computers trust. What it **can** still do, all availability only (exact, re-review 2):
- **Fill the proposal slots.** Five open proposals per organisation make `fleet_signer_key_publish` refuse any further one, including the
  real signer's rotation or compromise rotation, until an administrator rejects them; the attacker can refill them at once.
- **Pre-empt a first key.** The signer proposes its key at start only to organisations with no active key **and no proposal**: an
  organisation where the attacker proposed first gets no proposal from the real signer until the forged one is rejected (then restart
  the signer, or run `npm run signer -- --publish`).
- **Mark an older retiring key revoked in the database** with a junk revocation. Agents verify revocations and refuse that one, so they
  keep accepting the key until its signed bound; commands are delivered regardless of key status. The real effects are only that the key
  leaves the bootstrap list for computers enrolling from then on, and that the junk revocation is sent again to every computer holding
  the key at each check-in (each refuses it and logs it).

**Recovery when that identity leaked.**
1. On **Fleet changes > Signing keys**, reject every proposal you did not start (a forged rotation shows "Does not verify" and cannot be
   confirmed).
2. **Cut the leaked key off.** A rotated `SUPABASE_FLEET_SIGNER_KEY` alone does NOT do that: the keys are stateless signed tokens valid
   for a year, so the old one keeps working until its `exp`. Follow `docs/drishti/runbooks/secret-rotation.md` section 3: revoke the role
   from the API (`REVOKE fleet_signer FROM authenticator`), rotate the project JWT secret (every service key and the full service key
   change: re-make them all with `gen-secrets`), grant the role back (`GRANT fleet_signer TO authenticator`), then restart the signer
   (and every other service with its new key). Until that is done, step 1 may have to be repeated.
3. Check the audit log for `fleet_signing_key_confirmed` / `fleet_signing_key_rejected` and the signer's own log.

**Break-glass: a wrong key was confirmed** (an administrator was deceived about a first key, or their MFA session was stolen). As the
database owner (psql as `postgres` on the database host; no API role can call it):
`SELECT public.fleet_key_owner_restore('<organisation id>', '<the right key id>', '<why>');` The named key (one that was confirmed
before) becomes active again; every key of a later generation is revoked and **withdrawn** (its messages are never delivered again);
open proposals are rejected; the call is audited (`fleet_signing_key_restored`). Computers that had already applied the wrong key's
rotation still trust it: reinstall them (their keys come from the enrolment answer again). If the right key itself is lost, there is no
recovery short of reinstalling every computer with a new first key: an offline root key that could re-certify keys is **not built**.

## 6. Operations

- Health: the worker calls `GET /health` every cycle; without an answer it offers nothing (reports and deadlines still progress).
- Logs: `fleet_command_signed` / `fleet_sign_refused` (reason word, job id, key id; never a token or the envelope). The database audits
  every signature and refusal in `admin_audit_log`.
- Secret rotation: `SIGNER_SECRET` (both the signer and the worker), `SUPABASE_FLEET_SIGNER_KEY` (yearly): `node scripts/gen-secrets.mjs
  --rotate=SIGNER_SECRET` / `--rotate=SUPABASE_FLEET_SIGNER_KEY`, then restart both processes.
- Rollback of migration 0058: stop the signer and the worker's fleet loop first (`supabase/rollback/20261021000058_f1_fleet_changes_rollback.sql`).
  Roll back 0060, then 0059 first (`supabase/rollback/20261021000060_f1_review_fixes_2_rollback.sql`: drops key proposals and
  confirmations and refuses while a key is withdrawn by the owner's restore; `supabase/rollback/20261021000059_f1_review_fixes_rollback.sql`:
  drops the key generations, requester confirmations and upload tickets). Each needs the web app of before its fix round.
- Refusals added by fix round 1: `policy_changed` (the plan was made under an older execution policy, review M-1) and
  `authorship_unclaimed` (the requester has not confirmed the current version as themselves, review I-2); both are final.
