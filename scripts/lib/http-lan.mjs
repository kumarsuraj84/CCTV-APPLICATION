// A temporary, narrow exception to "production needs an https address": plain http on the OFFICE NETWORK only.
//
// Allowed only when ALL of these hold:
//   - DRISHTI_ALLOW_HTTP_LAN=1 is set on purpose (one line in web.env, written by gen-secrets --allow-http-lan),
//   - the address people open is http://<a private IPv4 address>[:port] (10.x.x.x, 172.16-31.x.x or 192.168.x.x), no path.
// A public address, a name (the name could point anywhere) or any other form is still refused: passwords, sessions and video would
// cross the internet in clear text. The exception exists so the install can be tried on the office network first; https is the
// target (docs/drishti/runbook-tls.md, "Temporary plain http on the office network").
// Shared by the web app's start-up check (lib/security/production-checks.ts) and scripts/gen-secrets.mjs.

export const HTTP_LAN_ENV = 'DRISHTI_ALLOW_HTTP_LAN'

/** True for a dotted IPv4 literal inside 10.0.0.0/8, 172.16.0.0/12 or 192.168.0.0/16 (each part 0 to 255, no leading zeros). */
export function isPrivateIPv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(host ?? ''))
  if (!m) return false
  const p = m.slice(1).map((x) => (x.length > 1 && x.startsWith('0') ? NaN : Number(x)))
  if (p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false
  return p[0] === 10 || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168)
}

/** `http://10.0.1.98:3214`: an http address of a private IPv4 host with an optional port and nothing else. */
export function isHttpLanAddress(text) {
  const m = /^http:\/\/([0-9.]+)(?::(\d{1,5}))?$/.exec(String(text ?? '').trim())
  if (!m || !isPrivateIPv4(m[1])) return false
  return m[2] === undefined || (Number(m[2]) >= 1 && Number(m[2]) <= 65535)
}

/**
 * The switch is on AND the address is a private-network http address.
 * @param {string | undefined} appUrl
 * @param {Record<string, string | undefined>} [env]
 */
export function httpLanAllowed(appUrl, env = process.env) {
  return String(env[HTTP_LAN_ENV] ?? '').trim() === '1' && isHttpLanAddress(appUrl)
}
