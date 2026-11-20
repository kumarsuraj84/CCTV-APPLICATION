// F-1 tests: a fetch over node:http with a kept-alive pool for the local stack. The contract and performance tests make tens of
// thousands of database calls; the built-in fetch (undici) opens a new connection for most of them here, and Windows then runs out of
// local ports (EADDRINUSE on 127.0.0.1, about 16,000 ports each held two minutes in TIME_WAIT). node:http's keep-alive agent reuses a
// few connections (the gateway still closes one every 100 requests). Loopback only (the egress guard still applies). Enough of fetch for
// supabase-js: method, headers, a string or byte body, status, headers and body of the answer.
import http from 'node:http'

const agent = new http.Agent({ keepAlive: true, maxSockets: 8, keepAliveMsecs: 30_000 })

export const keepAliveFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
  if (url.protocol !== 'http:') throw new Error('keepAliveFetch: http only (the local stack)')
  const headers = Object.fromEntries(new Headers(init?.headers ?? {}).entries())
  const body = init?.body == null ? undefined : typeof init.body === 'string' ? Buffer.from(init.body) : Buffer.from(await new Response(init.body as BodyInit).arrayBuffer())
  if (body) headers['content-length'] = String(body.length)
  return new Promise<Response>((resolve, reject) => {
    const req = http.request({ agent, hostname: url.hostname, port: url.port, path: url.pathname + url.search, method: init?.method ?? 'GET', headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('error', reject)
      res.on('end', () => {
        const h = new Headers()
        for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) for (const x of Array.isArray(v) ? v : [v]) h.append(k, x)
        const status = res.statusCode ?? 0
        resolve(new Response(status === 204 || status === 304 ? null : Buffer.concat(chunks), { status, statusText: res.statusMessage, headers: h }))
      })
    })
    req.on('error', reject)
    init?.signal?.addEventListener('abort', () => req.destroy(new Error('aborted')), { once: true })
    req.end(body)
  })
}) as typeof fetch
