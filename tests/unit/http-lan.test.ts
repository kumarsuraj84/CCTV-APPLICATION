import { describe, expect, it } from 'vitest'
import { httpLanAllowed, isHttpLanAddress, isPrivateIPv4 } from '../../scripts/lib/http-lan.mjs'
import { dataServiceSettings, productionEnvFiles } from '../../scripts/lib/prod-env.mjs'
import { productionConfigFindings } from '@/lib/security/production-checks'

// Temporary plain http on the OFFICE network only: allowed for one private IPv4 address with the switch on, refused for everything else.

describe('private network address', () => {
  it('accepts the three private IPv4 ranges only', () => {
    for (const ok of ['10.0.1.98', '10.255.255.255', '172.16.0.1', '172.31.255.1', '192.168.0.10']) expect(isPrivateIPv4(ok), ok).toBe(true)
    for (const no of ['8.8.8.8', '172.15.0.1', '172.32.0.1', '192.169.0.1', '11.0.0.1', '10.0.1', '10.0.1.256', '010.0.1.98', '10.0.1.98.1', 'localhost', '', '127.0.0.1']) expect(isPrivateIPv4(no), no).toBe(false)
  })
  it('an address is http://<private ip>[:port] and nothing else', () => {
    for (const ok of ['http://10.0.1.98:3214', 'http://10.0.1.98', 'http://192.168.1.5:80']) expect(isHttpLanAddress(ok), ok).toBe(true)
    for (const no of ['https://10.0.1.98:3214', 'http://drishti.citykart.example', 'http://8.8.8.8:3214', 'http://10.0.1.98:3214/', 'http://10.0.1.98:3214/x', 'http://10.0.1.98:0', 'http://10.0.1.98:70000', 'http://user@10.0.1.98', 'http://10.0.1.98:3214?a=1']) expect(isHttpLanAddress(no), no).toBe(false)
  })
  it('needs the switch as well', () => {
    expect(httpLanAllowed('http://10.0.1.98:3214', { DRISHTI_ALLOW_HTTP_LAN: '1' })).toBe(true)
    for (const v of [undefined, '', '0', 'true', 'yes']) expect(httpLanAllowed('http://10.0.1.98:3214', { DRISHTI_ALLOW_HTTP_LAN: v }), String(v)).toBe(false)
  })
})

describe('production start-up with plain http on the office network', () => {
  const base = { DRISHTI_ENV: 'production', NEXT_PUBLIC_APP_URL: 'http://10.0.1.98:3214', NEXT_PUBLIC_STREAM_GATEWAY_URL: '/' }
  it('is refused without the switch', () => {
    const r = productionConfigFindings('web', base)
    expect(r.problems.join(' ')).toMatch(/must be an https address/)
    expect(r.warnings).toEqual([])
  })
  it('is allowed with the switch, with a loud warning', () => {
    const r = productionConfigFindings('web', { ...base, DRISHTI_ALLOW_HTTP_LAN: '1' })
    expect(r.problems).toEqual([])
    expect(r.warnings.join(' ')).toMatch(/Plain http on the office network/)
    expect(r.warnings.join(' ')).toMatch(/never through a public address/)
  })
  it('is still refused for a public address, a name or a private address with a path, even with the switch', () => {
    for (const url of ['http://8.8.8.8:3214', 'http://drishti.citykart.example', 'http://203.0.113.5:3214']) {
      const r = productionConfigFindings('web', { ...base, NEXT_PUBLIC_APP_URL: url, DRISHTI_ALLOW_HTTP_LAN: '1' })
      expect(r.problems.join(' '), url).toMatch(/must be an https address/)
      expect(r.problems.join(' '), url).toMatch(/private IPv4/)
    }
  })
  it('video must still be on the same address (never another plain http address)', () => {
    const r = productionConfigFindings('web', { ...base, DRISHTI_ALLOW_HTTP_LAN: '1', NEXT_PUBLIC_STREAM_GATEWAY_URL: 'http://10.0.1.98:3412' })
    expect(r.problems.join(' ')).toMatch(/NEXT_PUBLIC_STREAM_GATEWAY_URL/)
  })
  it('the gateway still listens on this computer only', () => {
    expect(productionConfigFindings('gateway', { DRISHTI_ENV: 'production', DRISHTI_ALLOW_HTTP_LAN: '1', GATEWAY_HOST: '10.0.1.98' }).problems.join(' ')).toMatch(/GATEWAY_HOST/)
  })
  it('https needs no switch and no warning', () => {
    expect(productionConfigFindings('web', { ...base, NEXT_PUBLIC_APP_URL: 'https://10.0.1.98:3214' })).toEqual({ problems: [], warnings: [] })
  })
})

describe('gen-secrets settings', () => {
  const o = { dbHost: '127.0.0.1' }
  it('writes the web port, the switch and the http address into web.env and the gateway origin', () => {
    const ds = dataServiceSettings({ ...o, publicUrl: 'http://10.0.1.98:3214', allowHttpLan: true, webPort: 3230 })
    const f = productionEnvFiles({ jwtSecret: ds.jwtSecret, set: ds.set })
    const web = f['web.env'].split('\r\n')
    for (const line of ['PORT=3230', 'HOSTNAME=127.0.0.1', 'DRISHTI_ALLOW_HTTP_LAN=1', 'NEXT_PUBLIC_APP_URL=http://10.0.1.98:3214', 'DRISHTI_ENV=production']) expect(web, line).toContain(line)
    expect(f['gateway.env'].split('\r\n')).toContain('GATEWAY_ALLOWED_ORIGINS=http://10.0.1.98:3214')
    expect(f['gateway.env'].split('\r\n')).toContain('GATEWAY_HOST=127.0.0.1')
  })
  it('https leaves the switch empty and the port at its default', () => {
    const ds = dataServiceSettings({ ...o, publicUrl: 'https://drishti.citykart.example' })
    const web = productionEnvFiles({ jwtSecret: ds.jwtSecret, set: ds.set })['web.env'].split('\r\n')
    expect(web).toContain('DRISHTI_ALLOW_HTTP_LAN=')
    expect(web).toContain('PORT=3212')
  })
  it('refuses plain http without the flag, and the flag with anything but a private http address', () => {
    expect(() => dataServiceSettings({ ...o, publicUrl: 'http://10.0.1.98:3214' })).toThrow(/https/)
    expect(() => dataServiceSettings({ ...o, publicUrl: 'http://8.8.8.8:3214', allowHttpLan: true })).toThrow(/https/)
    expect(() => dataServiceSettings({ ...o, publicUrl: 'https://drishti.citykart.example', allowHttpLan: true })).toThrow(/allow-http-lan/)
    expect(() => dataServiceSettings({ ...o, allowHttpLan: true })).toThrow(/allow-http-lan/)
    for (const p of [80, 'abc', 70000]) expect(() => dataServiceSettings({ ...o, publicUrl: 'https://drishti.citykart.example', webPort: p })).toThrow(/web port/)
  })
})
