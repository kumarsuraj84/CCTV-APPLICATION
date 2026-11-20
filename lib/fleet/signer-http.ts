// F-1: the signer's narrow interface (one operation) and the worker's client for it. The signer listens on the loopback address only;
// every request carries the shared client token (SIGNER_CLIENT_TOKEN, 256 bits, constant-time compare). The web app never talks to it;
// the agent's role has no path to it. A body is at most 4 KB and strictly shaped; the answer names a reason word only.
import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { z } from 'zod'
import type { FleetSigner, SignAnswer, SignRequest } from '@/lib/fleet/signer-core'

export const SIGNER_DEFAULT_PORT = 3512
const MAX_BODY = 4096

const signRequest = z.object({
  org_id: z.string().uuid(),
  job_id: z.string().min(1).max(200),
  lease_token: z.string().min(8).max(200),
}).strict()

const tokenOk = (presented: string | undefined, expected: string): boolean => {
  if (!presented?.startsWith('Bearer ')) return false
  const a = createHash('sha256').update(presented.slice(7)).digest()
  const b = createHash('sha256').update(expected).digest()
  return timingSafeEqual(a, b)
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}

async function readBody(req: IncomingMessage): Promise<string | null> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const c of req) {
    size += (c as Buffer).length
    if (size > MAX_BODY) return null
    chunks.push(c as Buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** The request handler (POST /sign, GET /health), separate from listening so tests drive it on an ephemeral port. */
export function signerHandler(signer: FleetSigner, clientToken: string, log: (e: Record<string, unknown>) => void = () => {}) {
  if (clientToken.length < 32) throw new Error('SIGNER_CLIENT_TOKEN must be at least 32 characters (node scripts/gen-secrets.mjs makes one).')
  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      if (!tokenOk(req.headers.authorization, clientToken)) {
        log({ event: 'signer_request_refused', reason: 'client' })
        return send(res, 401, { error: 'unauthorised' })
      }
      if (req.method === 'GET' && req.url === '/health') return send(res, 200, { ok: true, key_id: signer.keyId })
      if (req.method !== 'POST' || req.url !== '/sign') return send(res, 404, { error: 'not found' })
      if (!/^application\/json(\s*;|$)/i.test(req.headers['content-type'] ?? '')) return send(res, 415, { error: 'json only' })
      const text = await readBody(req)
      if (text === null) return send(res, 413, { error: 'too large' })
      let parsed: SignRequest
      try {
        const p = signRequest.safeParse(JSON.parse(text))
        if (!p.success) return send(res, 400, { error: 'bad request' })
        parsed = p.data
      } catch {
        return send(res, 400, { error: 'bad request' })
      }
      const answer = await signer.sign(parsed)
      return send(res, 200, answer)
    } catch (e) {
      log({ event: 'signer_failed', code: e instanceof Error ? e.name : 'error' })
      return send(res, 503, { error: 'unavailable' })
    }
  }
}

/** Listens on 127.0.0.1 only. */
export function startSignerServer(signer: FleetSigner, clientToken: string, port: number, log?: (e: Record<string, unknown>) => void): Promise<Server> {
  const server = createServer(signerHandler(signer, clientToken, log))
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve(server))
  })
}

export interface SignerClient {
  health(): Promise<{ ok: boolean; key_id?: string }>
  sign(req: SignRequest): Promise<SignAnswer>
}

/** The worker's client (10 s timeout; any failure is "try again later", never a reason to fail a job). */
export function httpSignerClient(baseUrl: string, clientToken: string, timeoutMs = 10_000): SignerClient {
  const call = async (path: string, init: RequestInit): Promise<Response> =>
    fetch(`${baseUrl.replace(/\/$/, '')}${path}`, { ...init, headers: { ...(init.headers ?? {}), Authorization: `Bearer ${clientToken}` }, signal: AbortSignal.timeout(timeoutMs) })
  return {
    async health() {
      try {
        const r = await call('/health', { method: 'GET' })
        return r.ok ? ((await r.json()) as { ok: boolean; key_id?: string }) : { ok: false }
      } catch {
        return { ok: false }
      }
    },
    async sign(req) {
      try {
        const r = await call('/sign', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(req) })
        if (!r.ok) return { ok: false, reason: `signer_http_${r.status}`, retry: true }
        return (await r.json()) as SignAnswer
      } catch {
        return { ok: false, reason: 'signer_unreachable', retry: true }
      }
    },
  }
}

/** In-process client (tests and the simulator drive the real signer code without HTTP). */
export const directSignerClient = (signer: FleetSigner): SignerClient => ({
  health: async () => ({ ok: true, key_id: signer.keyId }),
  sign: (req) => signer.sign(req),
})
