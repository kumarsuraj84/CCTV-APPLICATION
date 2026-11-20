// E-1 Windows lab (opt-in, DRISHTI_WINDOWS_LAB=1 npm run test:windows-lab): the agent scripts on a REAL Windows file system. NOT part of
// the default run (the owner's antivirus rule) and NOT yet run on a lab PC: every result here is UNVERIFIED until the lab run is
// recorded in docs/drishti/agent-enrolment.md. It changes access lists of scratch folders it makes itself and runs the installer and
// uninstaller with -WhatIf only (no task is registered, nothing is enrolled). A full install against a development server is the
// manual lab procedure in docs/drishti/agent-enrolment.md ("Lab validation").
import { spawnSync } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { assertLab, quote, ROOT, scratch } from './lab'

assertLab()

const DIR = path.join(ROOT, 'agent', 'windows', 'agent')
const POWERSHELL = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const run = (lines: string[]) => {
  const input = [`. ${quote(path.join(DIR, 'Drishti.Agent.Common.ps1'))}`, ...lines].join('\r\n')
  const r = spawnSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', '-'], { input, encoding: 'utf8', timeout: 180_000 })
  return `${r.stdout}\n${r.stderr}`
}
const script = (name: string, args: string[]) => {
  const input = `try { & ${quote(path.join(DIR, name))} ${args.join(' ')}; exit $LASTEXITCODE } catch { [Console]::Error.WriteLine(($_ | Out-String)); exit 1 }`
  const r = spawnSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', '-'], { input, encoding: 'utf8', timeout: 180_000 })
  return { status: r.status, out: `${r.stdout}\n${r.stderr}` }
}

const dir = scratch('agent')
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('Windows lab: the agent scripts (E-1, UNVERIFIED until run on a lab PC)', () => {
  it('a private folder is SYSTEM and Administrators only, inheritance off; a file in it too', () => {
    const p = path.join(dir, 'Drishti', 'Agent')
    const out = run([
      `New-DrishtiPrivateFolder -Path ${quote(p)} -Confirm:$false`,
      `Write-DrishtiFileAtomic -Path ${quote(path.join(p, 'x.json'))} -Text '{}'`,
      `Set-DrishtiPrivateAcl -Path ${quote(path.join(p, 'x.json'))} -Confirm:$false`,
      `foreach ($x in @(${quote(p)}, ${quote(path.join(p, 'x.json'))})) { $a = Get-Acl -LiteralPath $x; 'protected=' + $a.AreAccessRulesProtected; foreach ($r in $a.Access) { 'rule=' + $r.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value + ':' + $r.FileSystemRights } }`,
    ])
    expect(out.match(/protected=True/g)?.length, out).toBe(2)
    const sids = [...out.matchAll(/rule=(S-[\d-]+):/g)].map((m) => m[1])
    expect(new Set(sids), out).toEqual(new Set(['S-1-5-18', 'S-1-5-32-544']))
  })

  it('DPAPI (machine scope) round trip of a credential; the file holds no clear text', () => {
    const p = path.join(dir, 'cred')
    const out = run([
      `New-DrishtiPrivateFolder -Path ${quote(p)} -Confirm:$false`,
      `Save-DrishtiCredential -Path ${quote(path.join(p, 'credential.bin'))} -EndpointId '00000000-0000-4000-8000-000000000001' -Secret 'lab-secret-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' -Generation 3`,
      `$c = Read-DrishtiCredential -Path ${quote(path.join(p, 'credential.bin'))}; 'gen=' + $c.Generation; 'same=' + ($c.Secret -eq 'lab-secret-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')`,
      `'clear=' + ((Get-Content -LiteralPath ${quote(path.join(p, 'credential.bin'))} -Raw) -match 'lab-secret')`,
    ])
    expect(out).toMatch(/gen=3/)
    expect(out).toMatch(/same=True/)
    expect(out).toMatch(/clear=False/)
  })

  it('fix round 1 (review I-2): a junction or a folder another account may change is refused; our own locked folder is accepted', () => {
    const own = path.join(dir, 'own', 'Drishti')
    const target = path.join(dir, 'elsewhere')
    const link = path.join(dir, 'link')
    const open = path.join(dir, 'open')
    const out = run([
      `New-DrishtiPrivateFolder -Path ${quote(own)} -Confirm:$false`,
      `New-Item -ItemType Directory -Path ${quote(target)} | Out-Null`,
      `New-Item -ItemType Junction -Path ${quote(link)} -Target ${quote(target)} | Out-Null`,
      `New-Item -ItemType Directory -Path ${quote(open)} | Out-Null`,
      `'own=' + (Get-DrishtiFolderProblem -Path ${quote(own)})`,
      `'link=' + (Get-DrishtiFolderProblem -Path ${quote(link)})`,
      // A folder made by a standard process under the scratch folder inherits the repository folder's entries (Users may write there).
      `'open=' + (Get-DrishtiFolderProblem -Path ${quote(open)})`,
    ])
    expect(out).toMatch(/own=\s*$/m)
    expect(out).toMatch(/link=.*is a junction or link/)
    expect(out).toMatch(/open=.*(owned by another account|can be changed by another account)/)
  })

  it('install -WhatIf and uninstall -WhatIf change nothing (no task, no folder)', () => {
    const install = path.join(dir, 'wi', 'Program Files', 'Drishti', 'Agent')
    const data = path.join(dir, 'wi', 'ProgramData', 'Drishti', 'Agent')
    const token = `dke1_${'A'.repeat(43)}`
    const i = script('Install-DrishtiAgent.ps1', ['-ServerUrl', quote('https://drishti.example.test'), '-EnrolmentToken', quote(token), '-InstallDir', quote(install), '-DataRoot', quote(data), '-WhatIf'])
    expect(i.out).toMatch(/Dry run finished: nothing was changed/)
    expect(i.out).not.toContain(token)
    expect(existsSync(install) || existsSync(data)).toBe(false)
    const u = script('Uninstall-DrishtiAgent.ps1', ['-InstallDir', quote(install), '-DataRoot', quote(data), '-WhatIf'])
    expect(u.out).toMatch(/Dry run finished: nothing was changed/)
    const bad = script('Install-DrishtiAgent.ps1', ['-ServerUrl', quote('http://drishti.example.com'), '-EnrolmentToken', quote(token), '-AllowInsecureDevHttp', '-WhatIf'])
    expect(bad.status).toBe(1)
    expect(bad.out).toMatch(/Plain http is allowed only for a development server/)
  })
})
