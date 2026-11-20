// F-1: makes a new P-256 signing key for the signer service, as a PKCS#8 PEM file OUTSIDE the repository (docs/drishti/signer-runbook.md).
// Prints only the file path, the key id and the public point (never the private key). Refuses to write inside the project folder or
// over an existing file. On Windows the file's ACL is then limited to SYSTEM, Administrators and the signer's service account by the
// runbook's icacls step (this script does not change ACLs).
//
//   node scripts/signer-keygen.mjs --out C:\DrishtiSigner\keys\signer-2026-11.pem
import { createHash, generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const i = args.indexOf('--out')
const out = i >= 0 ? args[i + 1] : undefined
if (!out || !path.isAbsolute(out)) {
  console.error('Usage: node scripts/signer-keygen.mjs --out <absolute path outside the project folder>')
  process.exit(1)
}
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const rel = path.relative(repo, path.resolve(out))
if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
  console.error('Refused: the key file must be outside the project folder (it must never be committed).')
  process.exit(1)
}
if (existsSync(out)) {
  console.error('Refused: the file exists already (a key is never overwritten).')
  process.exit(1)
}
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const jwk = publicKey.export({ format: 'jwk' })
// Same derivation as lib/fleet/envelope.ts keyIdOf.
const keyId = `k-${createHash('sha256').update(`drishti.key.v1\n${jwk.x}.${jwk.y}`).digest('hex').slice(0, 24)}`
mkdirSync(path.dirname(out), { recursive: true })
writeFileSync(out, privateKey.export({ format: 'pem', type: 'pkcs8' }), { flag: 'wx', mode: 0o600 })
console.log(JSON.stringify({ file: out, key_id: keyId, x: jwk.x, y: jwk.y }))
