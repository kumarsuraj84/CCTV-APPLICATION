import { describe, expect, it } from 'vitest'
import { agentServerUrl, tokenState } from '@/lib/agent/admin'
import { installCommand, presenceOf } from '@/lib/agent/status'
import { sampleDocument } from '@/lib/agent/simulator'
import { allSections, sectionView } from '@/lib/agent/telemetry-view'

// E-1 brief item 5: the Endpoints screens' plain rules — Online / Not checked in lately / Never checked in, the install command, the
// token states — and the endpoint page's telemetry view, where every unavailable value shows its reason.

const NOW = Date.parse('2026-11-20T10:00:00Z')
const ago = (s: number) => new Date(NOW - s * 1000).toISOString()

describe('presence', () => {
  it('online within two intervals plus two minutes; not checked in lately after; never before the first; revoked wins', () => {
    expect(presenceOf({ state: 'active', last_checkin_at: null, next_checkin_sec: 300 }, NOW)).toBe('never')
    expect(presenceOf({ state: 'active', last_checkin_at: ago(60), next_checkin_sec: 300 }, NOW)).toBe('online')
    expect(presenceOf({ state: 'active', last_checkin_at: ago(720), next_checkin_sec: 300 }, NOW)).toBe('online')
    expect(presenceOf({ state: 'active', last_checkin_at: ago(721), next_checkin_sec: 300 }, NOW)).toBe('late')
    expect(presenceOf({ state: 'revoked', last_checkin_at: ago(1), next_checkin_sec: 300 }, NOW)).toBe('revoked')
  })
})

describe('install command and tokens', () => {
  it('uses process-scoped RemoteSigned (never Bypass); a plain http address needs the explicit development switch', () => {
    const https = installCommand('https://drishti.example.test/', 'dke1_abc')
    expect(https).toBe('powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\\Install-DrishtiAgent.ps1 -ServerUrl "https://drishti.example.test" -EnrolmentToken "dke1_abc"')
    expect(https).not.toMatch(/Bypass|AllowInsecure/)
    expect(installCommand('http://localhost:3212', 'dke1_abc')).toMatch(/ -AllowInsecureDevHttp$/)
    expect(agentServerUrl({ NEXT_PUBLIC_APP_URL: 'https://drishti.example.test/' })).toBe('https://drishti.example.test')
    expect(agentServerUrl({})).toBe('http://localhost:3212')
  })
  it('a token is used, revoked, expired or open', () => {
    const t = { used_at: null, revoked_at: null, expires_at: new Date(NOW + 1000).toISOString() }
    expect(tokenState(t, NOW)).toBe('open')
    expect(tokenState({ ...t, expires_at: new Date(NOW).toISOString() }, NOW)).toBe('expired')
    expect(tokenState({ ...t, revoked_at: ago(1) }, NOW)).toBe('revoked')
    expect(tokenState({ ...t, used_at: ago(1), revoked_at: ago(1) }, NOW)).toBe('used')
  })
})

describe('the telemetry view', () => {
  const doc = sampleDocument({ kind: 'inventory' })
  const latest = Object.fromEntries(Object.entries(doc).filter(([k]) => !['schema_version', 'collected_at', 'collector_version', 'collection'].includes(k)).map(([k, v]) => [
    k, { value: v, collected_at: doc.collected_at, items: doc.collection.items.filter((i) => i.section === k || i.section.startsWith(`${k}.`)) },
  ]))

  it('every unavailable or unreported value carries a reason: its own item, else the section\'s, else a plain sentence', () => {
    for (const v of allSections(latest)) {
      for (const f of v.fields.filter((x) => x.unknown)) expect(f.reason, `${v.section} ${f.label}`).toBeTruthy()
    }
    const host = sectionView(latest, 'host')
    expect(host.fields.find((f) => f.label === 'Serial number')).toEqual({ label: 'Serial number', value: 'Not reported', reason: 'The firmware reports a placeholder serial number.', unknown: true })
    const sec = sectionView(latest, 'security')
    expect(sec.fields.find((f) => f.label === 'Bitlocker system drive' || f.label === 'BitLocker system drive')?.reason).toBe('Needs an elevated or SYSTEM run.')
    expect(sec.fields.find((f) => f.label === 'TPM')).toMatchObject({ value: 'Unavailable', unknown: true })
  })

  it('a section never sent, and a section the computer could not collect, say so', () => {
    expect(sectionView({}, 'software')).toMatchObject({ state: 'missing' })
    const failed = sectionView({ updates: { value: null, collected_at: doc.collected_at, items: [{ section: 'updates', status: 'error', reason: 'Windows Update did not answer.' }] } }, 'updates')
    expect(failed).toMatchObject({ state: 'unavailable', reason: 'Windows Update did not answer.' })
  })

  it('lists become tables, capped at 100 rows with the total kept', () => {
    const many = { software: { value: Array.from({ length: 150 }, (_, i) => ({ name: `App ${i}` })), collected_at: doc.collected_at, items: [] } }
    const t = sectionView(many, 'software').tables[0]
    expect(t.rows).toHaveLength(100)
    expect(t.total).toBe(150)
  })
})
