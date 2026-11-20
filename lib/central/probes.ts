// M-1: the real network probes of central monitoring. Reachability uses exactly what the existing monitor uses (lib/monitor/probes.ts:
// TCP connect to the registered port, else ping), so nothing new can be reached. The certificate check opens a TLS connection to a
// registered host:port (asked of lib/security/targets.ts first, purpose device_tcp), reads the peer certificate's end date and closes:
// no data is sent, no credential exists, and the certificate is not trusted for anything (devices often use their own).
import tls from 'node:tls'
import { isIP } from 'node:net'
import { describeTcpError, clampMs } from '@/lib/probes'
import { realProbes } from '@/lib/monitor/probes'
import { checkTarget } from '@/lib/security/targets'
import { notProvidedRecordingHealth, type CentralProbes, type CertAnswer } from '@/lib/central/checks'

function readCert(address: string, servername: string | undefined, port: number, timeoutMs: number): Promise<CertAnswer> {
  return new Promise((resolve) => {
    let done = false
    const finish = (r: CertAnswer, s?: tls.TLSSocket) => {
      if (done) return
      done = true
      s?.destroy()
      resolve(r)
    }
    let socket: tls.TLSSocket
    try {
      socket = tls.connect({ host: address, port, servername, rejectUnauthorized: false, timeout: clampMs(timeoutMs, 5000) })
    } catch {
      return finish({ ok: false, error: 'The connection failed.' })
    }
    socket.once('secureConnect', () => {
      const c = socket.getPeerCertificate()
      finish(c && c.valid_to ? { ok: true, validTo: new Date(c.valid_to).toISOString() } : { ok: false, error: 'The connection failed.' }, socket)
    })
    socket.once('timeout', () => finish({ ok: false, error: 'No answer in time.' }, socket))
    socket.on('error', (e: NodeJS.ErrnoException) => finish({ ok: false, error: describeTcpError(e) }, socket))
  })
}

export const realCentralProbes: CentralProbes = {
  tcp: (host, port, timeoutMs) => realProbes.tcp(host, port, timeoutMs),
  icmp: (host, timeoutMs) => realProbes.icmp(host, timeoutMs),
  cert: async (host, port, timeoutMs) => {
    const t = await checkTarget({ host, port, purpose: 'device_tcp' })
    if (!t.ok) return { ok: false, error: t.error }
    return readCert(t.address, isIP(host) === 0 ? host : undefined, port, timeoutMs)
  },
  recording: notProvidedRecordingHealth,
}
