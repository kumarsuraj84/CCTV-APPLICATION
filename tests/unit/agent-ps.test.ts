import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

// E-1 brief item 6: the Windows agent scripts (agent/windows/agent), checked WITHOUT installing anything. The owner's antivirus rule
// for the default run: this file writes no .ps1 or .exe, compiles nothing, runs no icacls, takeown, junction, service or task command
// and never uses -ExecutionPolicy Bypass. It reads the files (static rules), asks the PowerShell parser (commands on standard input)
// and runs the PURE functions of the shared library on made-up data. Installing, the ACLs on a real folder, DPAPI and the scheduled
// task are in the opt-in lab suite (tests/windows-lab/agent.lab.test.ts), labelled unverified until run on a lab PC.

const ROOT = path.resolve(__dirname, '../..')
const DIR = path.join(ROOT, 'agent', 'windows', 'agent')
const FILES = ['Drishti-Agent.ps1', 'Drishti.Agent.Common.ps1', 'Install-DrishtiAgent.ps1', 'Uninstall-DrishtiAgent.ps1']
const src = (f: string) => readFileSync(path.join(DIR, f), 'utf8')
/** The code without comments (help blocks and # lines), so the rules judge what runs, not what is explained. */
const code = (f: string) => src(f).replace(/<#[\s\S]*?#>/g, '').split(/\r?\n/).map((l) => l.replace(/(^|\s)#.*$/, '')).join('\n')
const all = () => FILES.map((f) => ({ f, code: code(f), text: src(f) }))
const windows = process.platform === 'win32'
const quote = (s: string) => `'${s.replace(/'/g, "''")}'`
const psRun = (lines: string[]) => {
  const input = [`. ${quote(path.join(DIR, 'Drishti.Agent.Common.ps1'))}`, ...lines].join('\r\n')
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], { input, encoding: 'utf8', timeout: 120_000 })
  return `${r.stdout}\n${r.stderr}`
}

describe('Windows agent scripts: static rules (E-1)', () => {
  it('the four scripts exist and are plain ASCII (PowerShell 5.1 reads BOM-less files as ANSI)', () => {
    for (const { f, text } of all()) expect(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(text), f).toBe(true)
  })

  it('never Bypass, never Invoke-Expression or encoded commands; the execution policy is RemoteSigned for the process only', () => {
    for (const { f, code: c, text } of all()) {
      expect(text, f).not.toMatch(/Bypass/i)
      expect(c, f).not.toMatch(/Invoke-Expression|\biex\b|-EncodedCommand|\[ScriptBlock\]::Create|Add-Type\s+-TypeDefinition/i)
      expect(c, f).not.toMatch(/Set-ExecutionPolicy/i)
      for (const m of c.matchAll(/-ExecutionPolicy\s+(\w+)/gi)) expect(m[1], f).toBe('RemoteSigned')
    }
    expect(code('Install-DrishtiAgent.ps1')).toMatch(/-ExecutionPolicy RemoteSigned -File/)
  })

  it('never weakens antivirus, never asks for or handles a user password, never disables certificate checks', () => {
    for (const { f, code: c } of all()) {
      expect(c, f).not.toMatch(/Set-MpPreference|Add-MpPreference|Remove-MpPreference|DisableRealtimeMonitoring|ExclusionPath|Uninstall-WindowsFeature/i)
      expect(c, f).not.toMatch(/Get-Credential|Read-Host|AsPlainText|SecureString|NetworkCredential|password/i)
      expect(c, f).not.toMatch(/ServerCertificateValidationCallback|SkipCertificateCheck|CertificatePolicy|TrustAll|ICertificatePolicy/i)
      expect(c, f).not.toMatch(/icacls|takeown|mklink|sc\.exe|New-Service|Set-Service|reg(\.exe)?\s+(add|delete|load)/i)
    }
  })

  it('the only network call is Invoke-DrishtiPost (POST to the configured address, no redirect followed, TLS 1.2)', () => {
    for (const { f, code: c } of all()) {
      expect(c, f).not.toMatch(/Net\.WebClient|DownloadString|DownloadFile|Start-BitsTransfer|Invoke-RestMethod|System\.Net\.Sockets|Test-NetConnection|curl|wget/i)
      const calls = [...c.matchAll(/Invoke-WebRequest/g)].length
      expect(calls, f).toBe(f === 'Drishti.Agent.Common.ps1' ? 1 : 0)
    }
    const lib = code('Drishti.Agent.Common.ps1')
    expect(lib).toMatch(/Invoke-WebRequest -Uri \$uri -Method Post .*-MaximumRedirection 0/)
    expect(lib).toMatch(/SecurityProtocolType\]::Tls12/)
    // Every POST goes to the configured server address, to one of the two agent paths.
    for (const { f, code: c } of all()) {
      for (const m of c.matchAll(/Invoke-DrishtiPost -BaseUrl (\S+) -Path '([^']+)'/g)) {
        expect(['$Config.server_url', '$ServerUrl'], f).toContain(m[1])
        expect(['/api/agent/enrol', '/api/agent/checkin'], f).toContain(m[2])
      }
    }
  })

  it('the credential is DPAPI-protected (machine scope) and the private files are SYSTEM and Administrators only, by SID', () => {
    const lib = code('Drishti.Agent.Common.ps1')
    expect(lib).toMatch(/ProtectedData\]::Protect\(\$bytes, \$script:DrishtiEntropy, \[System\.Security\.Cryptography\.DataProtectionScope\]::LocalMachine\)/)
    expect(lib).toMatch(/SetAccessRuleProtection\(\$true, \$false\)/)
    expect(lib).toMatch(/'S-1-5-18'/)
    expect(lib).toMatch(/'S-1-5-32-544'/)
    expect(code('Install-DrishtiAgent.ps1')).toMatch(/New-DrishtiPrivateFolder -Path \$DataRoot\r?\n/)
    expect(code('Install-DrishtiAgent.ps1')).not.toMatch(/New-DrishtiPrivateFolder -Path \$DataRoot -UsersRead/)
    // The token and the secret are never printed or logged.
    for (const { f, code: c } of all()) {
      expect(c, f).not.toMatch(/Write-(Output|Host|Verbose|Warning|DrishtiLog)[^\n]*(\$EnrolmentToken|\$Secret|\.Secret|\$a\.secret|Bearer)/i)
    }
  })

  it('install and uninstall need an elevated administrator, support -WhatIf, and uninstall removes the task and both folders', () => {
    for (const f of ['Install-DrishtiAgent.ps1', 'Uninstall-DrishtiAgent.ps1']) {
      const c = code(f)
      expect(c, f).toMatch(/\[CmdletBinding\(SupportsShouldProcess = \$true\)\]/)
      expect(c, f).toMatch(/Test-DrishtiIsAdministrator/)
      expect(c, f).toMatch(/EndsWith\('Drishti\\Agent'\)/)
    }
    expect(code('Drishti.Agent.Common.ps1')).toMatch(/WindowsBuiltInRole\]::Administrator/)
    const install = code('Install-DrishtiAgent.ps1')
    expect(install).toMatch(/New-ScheduledTaskPrincipal -UserId 'S-1-5-18' -LogonType ServiceAccount/)
    expect(install).toMatch(/New-ScheduledTaskTrigger -AtStartup/)
    expect(install).toMatch(/-MultipleInstances IgnoreNew/)
    expect(install).toMatch(/-RestartCount \d+ -RestartInterval/)
    const un = code('Uninstall-DrishtiAgent.ps1')
    expect(un).toMatch(/Unregister-ScheduledTask -TaskPath \$TaskPath -TaskName \$TaskName -Confirm:\$false/)
    expect(un).toMatch(/foreach \(\$p in @\(\$DataRoot, \$InstallDir\)\)[\s\S]*Remove-Item -LiteralPath \$p -Recurse -Force/)
    // Every change of the install sits behind ShouldProcess (or a function that has its own).
    for (const verb of ['Copy-Item', 'Register-ScheduledTask', 'Start-ScheduledTask', 'Invoke-DrishtiPost', 'Save-DrishtiCredential']) {
      const at = install.indexOf(verb)
      expect(at, verb).toBeGreaterThan(-1)
      expect(install.lastIndexOf('ShouldProcess', at), verb).toBeGreaterThan(-1)
    }
  })

  it('the agent runs the read-only collector in-process, journals before sending, honours the server and backs off', () => {
    const agent = code('Drishti-Agent.ps1')
    expect(agent).toMatch(/& \$collector -Sections \$sections -OutFile \$out -Quiet/)
    expect(agent).toMatch(/\$Journal\.next_seq = \$seq \+ 1\s+Save-DrishtiJournal \$Journal[\s\S]*Write-DrishtiFileAtomic -Path \$file/)
    expect(agent).toMatch(/Get-DrishtiNextDelaySeconds -ServerSec \$journal\.next_checkin_sec/)
    expect(agent).toMatch(/Get-DrishtiBackoffSeconds -Attempt \$failures/)
    expect(agent).toMatch(/Select-DrishtiOutboxTrim/)
    // A new credential is saved before the outbox entry is removed.
    const send = agent.slice(agent.indexOf('function Send-DrishtiOutbox'))
    expect(send.indexOf('Save-DrishtiCredential')).toBeGreaterThan(-1)
    expect(send.indexOf('Save-DrishtiCredential')).toBeLessThan(send.indexOf('Remove-Item -LiteralPath $e.Path -Force'))
    // Commands are never run: the agent only logs that it ignored them.
    expect(agent).not.toMatch(/\$a\.commands\s*\|\s*ForEach|foreach \(\$\w+ in \$a\.commands\)|Start-Process|& \$a\./i)
    // The upgrade hook only reports the version.
    expect(code('Drishti.Agent.Common.ps1')).toMatch(/function Invoke-DrishtiUpgradeCheck[\s\S]*?return \$script:DrishtiAgentVersion\s*\}/)
  })
})

describe.skipIf(!windows)('Windows agent scripts: parser and pure functions (E-1; nothing installed, nothing changed)', () => {
  it('every script parses with the PowerShell parser', () => {
    const list = FILES.map((f) => quote(path.join(DIR, f))).join(',')
    const cmd = `$n=0; foreach ($f in @(${list})) { $t=$null; $e=$null; [System.Management.Automation.Language.Parser]::ParseFile($f,[ref]$t,[ref]$e) | Out-Null; foreach ($x in $e) { $n++; Write-Output "$f $($x.Extent.StartLineNumber): $($x.Message)" } }; Write-Output "errors=$n"`
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], { input: cmd, encoding: 'utf8' })
    expect(r.stdout.trim().split(/\r?\n/).at(-1), r.stdout).toBe('errors=0')
  })

  it('the server address policy: https always; plain http only with the switch and for a development host; production refuses http', () => {
    const cases: [string, boolean, boolean][] = [
      ['https://drishti.example.test', false, true], ['https://10.0.0.5:8443', false, true], ['http://localhost:3212', false, false],
      ['http://localhost:3212', true, true], ['http://127.0.0.1:3212', true, true], ['http://drishti.test', true, true],
      ['http://10.0.0.5:3212', true, false], ['http://drishti.example.com', true, false], ['ftp://x', true, false],
      ['https://user:pw@drishti.example.test', false, false], ['https://drishti.example.test/?a=1', false, false], ['', false, false],
    ]
    const lines = cases.map(([u, sw]) => `if ($null -eq (Test-DrishtiServerUrl -Url ${quote(u)} -AllowInsecureDevHttp:$${sw})) { 'ok' } else { 'no' }`)
    lines.push("try { Assert-DrishtiTransport -Url 'http://localhost:3212' -Environment 'production'; 'allowed' } catch { 'refused' }")
    lines.push("try { Assert-DrishtiTransport -Url 'https://x.test' -Environment 'production'; 'allowed' } catch { 'refused' }")
    const out = psRun(lines).trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    expect(out).toEqual([...cases.map(([, , ok]) => (ok ? 'ok' : 'no')), 'refused', 'allowed'])
  })

  it('back-off with jitter, the server interval bounded with jitter, the outbox bound, and SHA-256 equal to the server\'s', () => {
    const out = psRun([
      "'b0=' + (Get-DrishtiBackoffSeconds -Attempt 0 -Random 1)", "'b3=' + (Get-DrishtiBackoffSeconds -Attempt 3 -Random 0)", "'b20=' + (Get-DrishtiBackoffSeconds -Attempt 20 -Random 1)",
      "'d1=' + (Get-DrishtiNextDelaySeconds -ServerSec 5 -Random 0)", "'d2=' + (Get-DrishtiNextDelaySeconds -ServerSec 300 -Random 1)", "'d3=' + (Get-DrishtiNextDelaySeconds -ServerSec 99999 -Random 0)",
      "$e = @(1..5 | ForEach-Object { @{ Seq = [int64]$_; Bytes = [int64]10; Kind = $(if ($_ -eq 1) { 'inventory' } else { 'health' }) } })",
      "'trim=' + ((Select-DrishtiOutboxTrim -Entries $e -MaxCount 3 -MaxBytes 1000) -join ',')",
      "'trim2=' + ((Select-DrishtiOutboxTrim -Entries $e -MaxCount 10 -MaxBytes 25) -join ',')",
      "'none=' + ((Select-DrishtiOutboxTrim -Entries $e -MaxCount 10 -MaxBytes 1000) -join ',')",
      "'sha=' + (ConvertTo-DrishtiSha256Hex '{\"a\":\"Gr\\u00fc\\u00dfe\",\"b\":1}')",
    ])
    const v = Object.fromEntries(out.split(/\r?\n/).filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]))
    expect(v).toMatchObject({ b0: '30', b3: '120', b20: '900', d1: '60', d2: '330', d3: '3600', trim: '2,3', trim2: '2,3,4', none: '' })
    expect(v.sha).toBe(createHash('sha256').update('{"a":"Gr\\u00fc\\u00dfe","b":1}', 'utf8').digest('hex'))
  })
})
