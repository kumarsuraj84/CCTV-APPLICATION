import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

// E-1 brief item 6: the Windows agent scripts (agent/windows/agent), checked WITHOUT installing anything. The owner's antivirus rule
// for the default run: this file writes no .ps1 or .exe, compiles nothing, runs no icacls, takeown, junction, service or task command
// and never uses -ExecutionPolicy Bypass. It reads the files (static rules), asks the PowerShell parser (commands on standard input)
// and runs the PURE functions of the shared library on made-up data. Installing, the ACLs on a real folder, DPAPI and the scheduled
// task are in the opt-in lab suite (tests/windows-lab/agent.lab.test.ts), labelled unverified until run on a lab PC.

const ROOT = path.resolve(__dirname, '../..')
const DIR = path.join(ROOT, 'agent', 'windows', 'agent')
// W-1: plus the branding library and the per-user helper (every rule below holds for them too).
// F-1: plus the fleet executor (every rule below holds for it too).
const FILES = ['Drishti-Agent.ps1', 'Drishti.Agent.Common.ps1', 'Install-DrishtiAgent.ps1', 'Uninstall-DrishtiAgent.ps1', 'Drishti.Agent.Branding.ps1', 'Drishti-UserHelper.ps1', 'Drishti.Agent.Fleet.ps1']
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
      expect(c, f).not.toMatch(/icacls|\btakeown\b|mklink|sc\.exe|New-Service|Set-Service|reg(\.exe)?\s+(add|delete|load)/i)
    }
  })

  it('the only network calls are Invoke-DrishtiPost and (W-1) Invoke-DrishtiDownload: POST to the configured address, no redirect followed, TLS 1.2', () => {
    for (const { f, code: c } of all()) {
      expect(c, f).not.toMatch(/Net\.WebClient|DownloadString|DownloadFile|Start-BitsTransfer|Invoke-RestMethod|System\.Net\.Sockets|Test-NetConnection|curl|wget/i)
      const calls = [...c.matchAll(/Invoke-WebRequest/g)].length
      expect(calls, f).toBe(f === 'Drishti.Agent.Common.ps1' || f === 'Drishti.Agent.Branding.ps1' ? 1 : 0)
    }
    const lib = code('Drishti.Agent.Common.ps1')
    expect(lib).toMatch(/Invoke-WebRequest -Uri \$uri -Method Post .*-MaximumRedirection 0/)
    expect(lib).toMatch(/SecurityProtocolType\]::Tls12/)
    // W-1: the image download goes to the configured server's /api/agent/asset only, with certificate checks on, no redirect.
    const br = code('Drishti.Agent.Branding.ps1')
    // F-1: the same function fetches a signed command's package; its path is one of exactly two.
    expect(br).toMatch(/\[ValidateSet\('\/api\/agent\/asset', '\/api\/agent\/artifact'\)\]\[string\]\$Path = '\/api\/agent\/asset'/)
    expect(br).toMatch(/\$uri = \$BaseUrl\.TrimEnd\('\/'\) \+ \$Path/)
    expect(br).toMatch(/Invoke-WebRequest -Uri \$uri -Method Post .*-MaximumRedirection 0/)
    expect(br).toMatch(/SecurityProtocolType\]::Tls12/)
    expect(code('Drishti-Agent.ps1')).toMatch(/Invoke-DrishtiStageBranding -BaseUrl \$Config\.server_url/)
    // The helper makes no network call at all.
    expect(code('Drishti-UserHelper.ps1')).not.toMatch(/Invoke-DrishtiPost|Invoke-DrishtiDownload|Invoke-WebRequest/)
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
    // W-1: both tasks (the agent and the per-user helper registration) are removed.
    expect(un).toMatch(/foreach \(\$name in @\(\$TaskName, 'DrishtiUserHelper'\)\)[\s\S]*Unregister-ScheduledTask -TaskPath \$TaskPath -TaskName \$name -Confirm:\$false/)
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

describe('Windows agent scripts: review fix round 1 (static rules)', () => {
  it('I-2: the installer refuses an unsafe existing folder and locks the Drishti parents; the agent checks its folders before it starts', () => {
    const install = code('Install-DrishtiAgent.ps1')
    expect(install).toMatch(/foreach \(\$d in @\(\$dataParent, \$DataRoot, \$paths\.Outbox, \$paths\.Work, \$paths\.Logs, \$paths\.Dead, \$bp\.Assets, \$bp\.Slideshow, \$bp\.Branding, \$fp\.Root, \$fp\.Staging, \$fp\.Journal, \$fp\.Work, \$installParent, \$InstallDir\)\) \{\s+\$p = Get-DrishtiFolderProblem/)
    expect(install).toMatch(/Get-DrishtiFolderProblem -Path \$bp\.Results -AllowUsersCreate/)
    expect(install.indexOf('Get-DrishtiFolderProblem')).toBeLessThan(install.indexOf('New-DrishtiPrivateFolder -Path $dataParent'))
    expect(install).toMatch(/New-DrishtiPrivateFolder -Path \$dataParent\r?\n/)
    const agent = code('Drishti-Agent.ps1')
    const main = agent.slice(agent.indexOf('$unsafe = @()'))
    expect(main).toMatch(/Get-DrishtiFolderProblem -Path \$d/)
    expect(main.indexOf('exit 3')).toBeLessThan(main.indexOf('Read-DrishtiJson $paths.Config'))
    expect(code('Drishti.Agent.Common.ps1')).toMatch(/FileAttributes\]::ReparsePoint/)
  })

  it('I-1 / I-5: the agent fits the document before queueing, drops 400/413/415, dead-letters a repeated refusal, reads the journal safely', () => {
    const agent = code('Drishti-Agent.ps1')
    expect(agent).toMatch(/\$fit = Get-DrishtiSendableDocument -Document \$Document/)
    expect(agent).toMatch(/Get-DrishtiOutboxDecision -Status \$r\.Status -Fails \$fails/)
    expect(agent).toMatch(/Move-DrishtiDeadEntry \$e/)
    expect(agent).toMatch(/Read-DrishtiJournal -Path \$paths\.Journal -LogPath \$paths\.Log/)
    expect(code('Drishti.Agent.Common.ps1')).toMatch(/\$fs\.Flush\(\$true\)/)
  })
})

describe.skipIf(!windows)('Windows agent scripts: review fix round 1 (pure functions; temporary .json files only)', () => {
  it('I-2: folder facts: a junction, a foreign owner or a foreign writer is refused; SYSTEM and Administrators are fine', () => {
    const out = psRun([
      "'a=' + (Test-DrishtiFolderFacts -IsReparse $true -OwnerSid 'S-1-5-18' -WriterSids @())",
      "'b=' + (Test-DrishtiFolderFacts -IsReparse $false -OwnerSid 'S-1-5-21-1-2-3-1001' -WriterSids @())",
      "'c=' + (Test-DrishtiFolderFacts -IsReparse $false -OwnerSid 'S-1-5-32-544' -WriterSids @('S-1-5-18', 'S-1-5-32-545'))",
      "'d=' + (Test-DrishtiFolderFacts -IsReparse $false -OwnerSid 'S-1-5-32-544' -WriterSids @('S-1-5-18', 'S-1-5-32-544'))",
    ])
    expect(out).toMatch(/a=is a junction or link/)
    expect(out).toMatch(/b=is owned by another account/)
    expect(out).toMatch(/c=can be changed by another account/)
    expect(out).toMatch(/d=\s*$/m)
  })

  it('I-1 / N-3: outbox decisions: 400/413/415 dropped, no answer/401/429/502/503/504 never counted, another repeated refusal dead-lettered after 30', () => {
    // W-1 (E-1 re-review N-3): 502/503/504 are "the server is away": never counted, never dead-lettered, whatever the count.
    const cases: [number, number, string][] = [[200, 0, 'sent'], [400, 0, 'drop'], [413, 0, 'drop'], [415, 5, 'drop'], [0, 99, 'stop'], [401, 99, 'stop'], [429, 99, 'stop'],
      [503, 0, 'stop'], [503, 29, 'stop'], [502, 500, 'stop'], [504, 29, 'stop'], [500, 0, 'retry'], [500, 28, 'retry'], [500, 29, 'dead'], [409, 40, 'dead']]
    const out = psRun(cases.map(([s, f]) => `Get-DrishtiOutboxDecision -Status ${s} -Fails ${f}`)).trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    expect(out).toEqual(cases.map((c) => c[2]))
  })

  it('I-1: a 2,000-application inventory is fitted under the send limit, the application list reported unavailable with the reason', () => {
    const doc = { schema_version: '1.0', collected_at: '2026-11-20T10:00:00Z', collector_version: '0.1.0', host: { computer_name: 'PC', join_type: 'workgroup' },
      software: Array.from({ length: 2000 }, (_, i) => ({ name: `App "${i}" <x64> & ${'n'.repeat(80)}`, version: '1.0' })), updates: { hotfixes: [{ id: 'KB1' }] },
      collection: { duration_ms: 1, items: [{ section: 'software', status: 'ok', reason: null }] } }
    const dir = mkdtempSync(path.join(os.tmpdir(), 'drishti-fit-'))
    const file = path.join(dir, 'telemetry.json')
    writeFileSync(file, JSON.stringify(doc))
    const out = psRun([
      `$doc = [System.IO.File]::ReadAllText(${quote(file)})`,
      '$r = Get-DrishtiSendableDocument -Document $doc',
      "'trimmed=' + (@($r.Trimmed) -join ',')",
      "'fits=' + ((Get-DrishtiBodyBytes $r.Text) -le 240000)",
      "'b64=' + [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($r.Text))",
    ])
    expect(out).toMatch(/trimmed=software\s/)
    expect(out).toMatch(/fits=True/)
    const fitted = JSON.parse(Buffer.from(/b64=(\S+)/.exec(out)![1], 'base64').toString('utf8'))
    expect(fitted.software).toBeNull()
    expect(fitted.updates.hotfixes).toEqual([{ id: 'KB1' }])
    expect(fitted.collection.items).toEqual([{ section: 'software', status: 'unavailable', reason: 'The application list (2000 entries) was too large to send; it is left out of this inventory.' }])
    rmSync(dir, { recursive: true, force: true })
  })

  it('I-5: a damaged journal is kept aside as .corrupt and a new journal starts; a good one is read back', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'drishti-journal-'))
    try {
      const j = path.join(dir, 'journal.json')
      const log = path.join(dir, 'agent.log')
      for (const bad of ['', '{"journal_id":"x"', '{"journal_id":"not-a-guid","next_seq":5}', '{"journal_id":"0b9f3d1e-0000-4000-8000-000000000001","next_seq":0}']) {
        writeFileSync(j, bad)
        const out = psRun([`$n = Read-DrishtiJournal -Path ${quote(j)} -LogPath ${quote(log)}`, "'seq=' + $n.next_seq", "'id=' + $n.journal_id"])
        expect(out, bad).toMatch(/seq=1\s/)
        expect(out).toMatch(/id=[0-9a-f-]{36}/)
        expect(existsSync(j), bad).toBe(false)
        expect(readdirSync(dir).filter((f) => f.startsWith('journal.json.corrupt-')).length).toBeGreaterThan(0)
      }
      expect(readFileSync(log, 'utf8')).toMatch(/journal\.json was damaged/)
      writeFileSync(j, '{"journal_id":"0b9f3d1e-0000-4000-8000-000000000001","next_seq":42,"inventory_due":false,"head_seq":42,"head_fails":3}')
      const ok = psRun([`$n = Read-DrishtiJournal -Path ${quote(j)} -LogPath ${quote(log)}`, "'seq=' + $n.next_seq", "'fails=' + $n.head_fails"])
      expect(ok).toMatch(/seq=42/)
      expect(ok).toMatch(/fails=3/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('M-10: a check-in body built by PowerShell 5.1 (non-ASCII, quotes, <, >, &) carries the exact document whose SHA-256 the server recomputes', () => {
    const out = psRun([
      "$t = '{\"name\":\"Gr' + [char]0x00FC + [char]0x00DF + 'e <b> & \"q\" ' + [char]0x0915 + [char]0x093F + '\",\"x\":1}'",
      "$b = New-DrishtiCheckinBody -JournalId '0b9f3d1e-0000-4000-8000-000000000001' -Seq 7 -Kind 'health' -Document $t -SentAt '2026-11-20T10:00:00Z'",
      "'b64=' + [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($b))",
    ])
    const body = JSON.parse(Buffer.from(/b64=(\S+)/.exec(out)![1], 'base64').toString('utf8'))
    expect(body.telemetry.document).toBe('{"name":"Grüße <b> & "q" कि","x":1}')
    expect(createHash('sha256').update(body.telemetry.document, 'utf8').digest('hex')).toBe(body.telemetry.sha256)
    expect(body).toMatchObject({ protocol: 1, seq: 7, journal_id: '0b9f3d1e-0000-4000-8000-000000000001' })
  })
})
