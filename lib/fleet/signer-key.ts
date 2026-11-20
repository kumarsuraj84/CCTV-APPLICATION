// F-1: where the signer's private key lives (docs/drishti/signer-runbook.md). The key is NEVER in the web app, the worker, the agent's
// role, the database or the repository.
//
//   file   development (and, only when explicitly allowed, a hardened server): a PKCS#8 PEM in a file OUTSIDE the repository, made by
//          `node scripts/signer-keygen.mjs`, readable only by the signer's service account. The signer refuses a key file inside the
//          project folder.
//   cng    production design: a non-exportable key in the Windows CNG key store (Microsoft Software Key Storage Provider, machine key,
//          ACL to the signer's service account, optionally DPAPI-NG/TPM-backed). NOT BUILT: Node cannot sign with a CNG key without a
//          native module or a helper process, and building or running one is outside what this build PC may do. The store answers with
//          a plain refusal; the runbook says what to build and how to pilot it. Production therefore refuses to start with a file key
//          unless DRISHTI_SIGNER_ALLOW_FILE_KEY=1 is set deliberately (a recorded, owner-accepted risk).
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { loadPrivateKeyPem } from '@/lib/fleet/envelope'
import type { SigningKey } from '@/lib/fleet/signer-core'
import { isProductionMode } from '@/lib/runtime-mode'

type Env = Record<string, string | undefined>
export type KeyStoreAnswer = { ok: true; key: SigningKey; store: 'file' } | { ok: false; error: string }

const inside = (child: string, parent: string) => {
  const rel = path.relative(path.resolve(parent), path.resolve(child))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

export function loadSigningKey(env: Env = process.env, projectRoot = process.cwd()): KeyStoreAnswer {
  const store = (env.DRISHTI_SIGNER_KEY_SOURCE ?? 'file').trim().toLowerCase()
  if (store === 'cng') {
    return { ok: false, error: 'DRISHTI_SIGNER_KEY_SOURCE=cng is the production design but is not built yet (docs/drishti/signer-runbook.md, "Production key container").' }
  }
  if (store !== 'file') return { ok: false, error: `unknown DRISHTI_SIGNER_KEY_SOURCE "${store}" (file or cng)` }
  if (isProductionMode(env) && env.DRISHTI_SIGNER_ALLOW_FILE_KEY !== '1') {
    return { ok: false, error: 'production refuses a file key: set up the CNG key container (not built yet) or accept the risk with DRISHTI_SIGNER_ALLOW_FILE_KEY=1 (signer runbook).' }
  }
  const file = env.DRISHTI_SIGNER_KEY_FILE?.trim()
  if (!file) return { ok: false, error: 'DRISHTI_SIGNER_KEY_FILE is not set (make a key with: node scripts/signer-keygen.mjs).' }
  return loadKeyFile(file, projectRoot)
}

/**
 * A key file under the same rules as the serving key (review M-4: the --rotate-to key too): an absolute path outside the project
 * folder, a regular file, a P-256 PKCS#8 PEM.
 */
export function loadKeyFile(file: string, projectRoot = process.cwd()): KeyStoreAnswer {
  if (!path.isAbsolute(file)) return { ok: false, error: 'the key file must be an absolute path outside the project folder.' }
  if (inside(file, projectRoot)) return { ok: false, error: 'the signing key file is inside the project folder: move it outside (it must never be committed).' }
  try {
    if (!statSync(file).isFile()) return { ok: false, error: 'the key file is not a file.' }
    const k = loadPrivateKeyPem(readFileSync(file, 'utf8'))
    return { ok: true, store: 'file', key: { keyId: k.keyId, privateKey: k.privateKey, x: k.x, y: k.y } }
  } catch {
    return { ok: false, error: 'the signing key file cannot be read as a P-256 private key (PKCS#8 PEM).' }
  }
}
