import { spawnSync } from 'node:child_process'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { reconcileAnswer } from '@/lib/fleet/agent-sim'
import { argumentProblem, checkParams, buildArguments, processArguments, type ArtifactDefinition } from '@/lib/fleet/library'
import { canonicalize } from '@/lib/jobs/canonical'
import { keyIdOf, rotationMessage, revocationMessage, generateSigningKey } from '@/lib/fleet/envelope'
import { redactText } from '@/lib/jobs/redact'

// F-1: the Windows agent's fleet executor (agent/windows/agent/Drishti.Agent.Fleet.ps1), checked WITHOUT executing anything on this
// computer. The owner's antivirus rule for the default run: this file writes no .ps1 or .exe, compiles nothing, runs no icacls, takeown,
// junction, service, task, msiexec, shutdown or Windows Update call and never uses -ExecutionPolicy Bypass. It reads the files (static
// rules), asks the PowerShell parser, and runs the PURE functions (signature verification with Windows CNG on made-up keys, envelope
// checks, parameter rules, argument building, redaction, journal and reconcile decisions, restart plan) with commands on standard input,
// each matched against its TypeScript twin. The only files written are plain data files (.json, .txt, .out, .log) in a temporary
// folder, removed afterwards. Installing, staging, running packages, restarts and Windows Update are in the opt-in lab
// suite (tests/windows-lab/fleet.lab.test.ts), UNVERIFIED until run on a lab PC.

const ROOT = path.resolve(__dirname, '../..')
const DIR = path.join(ROOT, 'agent', 'windows', 'agent')
const src = (f: string) => readFileSync(path.join(DIR, f), 'utf8')
const code = (f: string) => src(f).replace(/<#[\s\S]*?#>/g, '').split(/\r?\n/).map((l) => l.replace(/(^|\s)#.*$/, '')).join('\n')
const windows = process.platform === 'win32'
const q = (s: string) => `'${s.replace(/'/g, "''")}'`
const psRun = (lines: string[]) => {
  const input = [
    `. ${q(path.join(DIR, 'Drishti.Agent.Common.ps1'))}`, `. ${q(path.join(DIR, 'Drishti.Agent.Branding.ps1'))}`, `. ${q(path.join(DIR, 'Drishti.Agent.Fleet.ps1'))}`, ...lines,
  ].join('\r\n')
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], { input, encoding: 'utf8', timeout: 120_000 })
  return `${r.stdout}\n${r.stderr}`
}
const values = (out: string) => Object.fromEntries(out.split(/\r?\n/).filter((l) => /^[a-z0-9_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]))
const sig = (domain: string, text: string, key: ReturnType<typeof generateKeyPairSync>['privateKey']) =>
  sign('sha256', Buffer.from(`${domain}\n${text}`, 'utf8'), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')

describe('fleet executor: static rules', () => {
  const c = code('Drishti.Agent.Fleet.ps1')
  const text = src('Drishti.Agent.Fleet.ps1')

  it('plain ASCII; never Bypass, Invoke-Expression, encoded commands, compiled code; RemoteSigned only', () => {
    expect(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(text)).toBe(true)
    expect(text).not.toMatch(/Bypass/i)
    expect(c).not.toMatch(/Invoke-Expression|\biex\b|-EncodedCommand|\[ScriptBlock\]::Create|Add-Type|csc\.exe/i)
    for (const m of c.matchAll(/'-ExecutionPolicy', '(\w+)'/g)) expect(m[1]).toBe('RemoteSigned')
    expect(c).toMatch(/'-ExecutionPolicy', 'RemoteSigned', '-File'/)
  })

  it('no network call of its own: the package comes through the one download function, from /api/agent/artifact only', () => {
    expect(c).not.toMatch(/Invoke-WebRequest|Invoke-RestMethod|Net\.WebClient|DownloadFile|Start-BitsTransfer|\bcurl\b|\bwget\b/i)
    expect(c).toMatch(/Invoke-DrishtiDownload -BaseUrl \$BaseUrl -Bearer \$Bearer -Sha256 \$sha -OutFile \$tmp -Path '\/api\/agent\/artifact'/)
    expect(code('Drishti.Agent.Branding.ps1')).toMatch(/\[ValidateSet\('\/api\/agent\/asset', '\/api\/agent\/artifact'\)\]/)
  })

  it('never asks for or handles a user sign-in secret, never touches local accounts or antivirus, never restarts at once', () => {
    expect(c).not.toMatch(/Get-Credential|Read-Host|AsPlainText|SecureString|NetworkCredential|password/i)
    expect(c).not.toMatch(/net(\.exe)?\s+user|Enable-LocalUser|Set-LocalUser|New-LocalUser|Add-LocalGroupMember|Win32_UserAccount/i)
    expect(c).not.toMatch(/Set-MpPreference|Add-MpPreference|DisableRealtimeMonitoring|ExclusionPath/i)
    expect(c).not.toMatch(/Restart-Computer|Stop-Computer|\/r', '\/t', '0'|shutdown(\.exe)?\s+\/r\s+\/t\s+0/i)
    expect(c).not.toMatch(/icacls|\btakeown\b|mklink|sc\.exe|New-Service|Set-Service|reg(\.exe)?\s+(add|delete|load)/i)
    // The restart: shutdown.exe /r with the computed delay and a message; the abort: shutdown.exe /a.
    expect(c).toMatch(/'\/r', '\/t', \[string\]\$plan\.DelaySec, '\/c'/)
    expect(c).toMatch(/ArgumentList @\('\/a'\)/)
  })

  it('order: verify, then stage (hash checked), then the intent in the journal BEFORE acting, then the outcome, then the detection rule', () => {
    const fn = c.slice(c.indexOf('function Invoke-DrishtiFleetCommand'), c.indexOf('function Invoke-DrishtiFleetAnswer'))
    const at = (s: string) => fn.indexOf(s)
    expect(at('Get-DrishtiJournalDecision')).toBeGreaterThan(-1)
    expect(at('Invoke-DrishtiStagePackage')).toBeGreaterThan(at('Get-DrishtiJournalDecision'))
    expect(at("state = 'intent'")).toBeGreaterThan(at('Invoke-DrishtiStagePackage'))
    expect(at('Save-DrishtiJournalEntry -Paths $Paths -Entry $j')).toBeGreaterThan(at("state = 'intent'"))
    // Review I-5: the process plan is decided (and refused) BEFORE the intent: a refused argument runs nothing.
    expect(at('Get-DrishtiPackagePlan')).toBeGreaterThan(at('Invoke-DrishtiStagePackage'))
    expect(at('Get-DrishtiPackagePlan')).toBeLessThan(at("state = 'intent'"))
    // Review I-4: the acknowledgement leaves in a check-in sent at once, after the intent and BEFORE the action; then "launched".
    expect(at('Invoke-DrishtiFleetHeartbeat @beat')).toBeGreaterThan(at('Save-DrishtiJournalEntry -Paths $Paths -Entry $j'))
    expect(at('$j.launched = $true')).toBeGreaterThan(at('Invoke-DrishtiFleetHeartbeat @beat'))
    expect(at('Invoke-DrishtiPackage')).toBeGreaterThan(at('$j.launched = $true'))
    expect(at("$j.state = 'done'")).toBeGreaterThan(at('Invoke-DrishtiPackage'))
    expect(fn.indexOf('Get-DrishtiDetection', at("$j.state = 'done'"))).toBeGreaterThan(at("$j.state = 'done'"))
    // Review I-3: a recorded outcome is reported against the command now delivered, never the old command id.
    const rep = fn.slice(at("if ($decision -eq 'report')"), at("if ($decision -eq 'wait')"))
    expect(rep).toMatch(/-Kind 'result' -JobId \$e\.job_id -CommandId \$e\.command_id/)
    expect(rep).not.toMatch(/\$entry\.command_id/)
    // Every command is checked before it is queued; the queue re-checks the end before running.
    const ans = c.slice(c.indexOf('function Invoke-DrishtiFleetAnswer'))
    expect(ans.indexOf('Get-DrishtiEnvelopeCheck')).toBeLessThan(ans.indexOf('$state.queued += '))
    expect(ans).toMatch(/if \(\$now -ge \(ConvertFrom-DrishtiUtc \(\[string\]\$e\.not_after\)\)\)/)
    // The stage step checks the SHA-256 before the file is moved into place; only <sha>.<type> names inside the staging folder.
    const st = c.slice(c.indexOf('function Invoke-DrishtiStagePackage'), c.indexOf('function Invoke-DrishtiPackage'))
    expect(st.indexOf('Get-DrishtiFileSha256 -Path $tmp')).toBeLessThan(st.indexOf('Move-Item -LiteralPath $tmp -Destination $final'))
    expect(st).toMatch(/Test-DrishtiStagedPath -Path \$final -StagingRoot \$Paths\.Staging/)
    // A busy or unreachable package server is not a refusal: the command goes back to the front of the queue for the next check-in.
    expect(st).toMatch(/if \(@\(0, 429, 502, 503, 504\) -contains \$status\) \{ return @\{ Path = \$null; Reason = 'download_busy' \} \}/)
    expect(c).toMatch(/if \(\$st\.Reason -eq 'download_busy'\) \{ return 'busy' \}/)
    expect(c).toMatch(/if \(\$res -eq 'busy'\) \{\s+[^\n]*\n\s+\$state\.queued = @\(@\(\$item\) \+ @\(\$state\.queued\)\)/)
    // Packages run with a timeout and are ended with their children when it passes; while they run the agent keeps checking in.
    const pk = c.slice(c.indexOf('function Invoke-DrishtiPackage'), c.indexOf('function Invoke-DrishtiRestartCommand'))
    expect(pk).toMatch(/\$deadline = \[DateTime\]::UtcNow\.AddSeconds\(\$timeout\)/)
    expect(pk).toMatch(/while \(-not \$p\.WaitForExit\(5000\)\) \{\s+if \(\[DateTime\]::UtcNow -ge \$deadline\) \{ \$timedOut = \$true; break \}/)
    expect(pk).toMatch(/Invoke-DrishtiFleetHeartbeat @Beat/)
    expect(c).toMatch(/taskkill\.exe'\) -ArgumentList @\('\/PID', \[string\]\$p\.Id, '\/T', '\/F'\)/)
    // Review M-9: output files are never read whole, and a program writing past the limit is ended.
    expect(pk).not.toMatch(/ReadAllText/)
    expect(pk).toMatch(/Read-DrishtiFileTail -Path \$f/)
    expect(pk).toMatch(/if \(\$size -gt \$script:FleetMaxOutputFileBytes\) \{ \$tooMuch = \$true; break \}/)
    // Review I-4: Windows Update runs in a background job with a deadline (stopped past it); never the synchronous calls in the loop.
    const wu = c.slice(c.indexOf('function Invoke-DrishtiWindowsUpdate'), c.indexOf('function Read-DrishtiFleetState'))
    expect(wu).toMatch(/Start-Job -ScriptBlock \$script:WindowsUpdateJob/)
    expect(wu).toMatch(/Wait-Job -Job \$job -Timeout/)
    expect(wu).toMatch(/Stop-Job -Job \$job/)
    expect(wu).not.toMatch(/\.Install\(\)|\.Download\(\)/)
  })

  it('the agent loop wires it in: the fleet folders are checked at start, the upload rides in the journaled check-in, the answer is handled after branding', () => {
    const agent = code('Drishti-Agent.ps1')
    expect(agent).toMatch(/\$fp\.Root, \$fp\.Staging, \$fp\.Journal, \$fp\.Work\)\) \{\s*\$p = Get-DrishtiFolderProblem/)
    expect(agent).toMatch(/Add-DrishtiCheckin -Journal \$journal -Kind \$kind -Document \$doc -BrandingReport \$report -Fleet \$fleetUpload/)
    expect(agent).toMatch(/Invoke-DrishtiFleetAnswer -Answer \$sent\.Response[^\n]*-Heartbeat \$fleetHeartbeat/)
    // Review I-4: the heartbeat is the agent's own journaled check-in (health) carrying the fleet reports, sent at once.
    expect(agent).toMatch(/\$fleetHeartbeat = \{\s+param\(\$Upload\)[\s\S]*?Add-DrishtiCheckin -Journal \$journal -Kind 'health' -Document \$hdoc -BrandingReport \$null -Fleet \$Upload\s+\$hsent = Send-DrishtiOutbox/)
    expect(agent).toMatch(/Remove-DrishtiFleetPart -Json \$json/)
    expect(code('Drishti.Agent.Common.ps1')).toMatch(/'X-Drishti-Features' = 'branding,fleet'/)
    expect(code('Drishti.Agent.Common.ps1')).toMatch(/\$script:DrishtiAgentVersion = '0\.4\.0'/)
    const inst = code('Install-DrishtiAgent.ps1')
    expect(inst).toMatch(/'Drishti\.Agent\.Fleet\.ps1'/)
    expect(inst).toMatch(/foreach \(\$d in @\(\$fp\.Root, \$fp\.Staging, \$fp\.Journal, \$fp\.Work\)\) \{ New-DrishtiPrivateFolder -Path \$d \}/)
    expect(inst).toMatch(/Add-DrishtiTrustedKeys -Paths \$fp -KeyList \$a\.signing_keys/)
  })

  it('parses with the PowerShell parser', { skip: !windows }, () => {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], {
      input: `$e=$null; $t=$null; [void][System.Management.Automation.Language.Parser]::ParseFile(${q(path.join(DIR, 'Drishti.Agent.Fleet.ps1'))},[ref]$t,[ref]$e); 'errors=' + ($e | Measure-Object).Count`,
      encoding: 'utf8',
    })
    expect(r.stdout.trim().split(/\r?\n/).at(-1)).toBe('errors=0')
  })
})

describe.skipIf(!windows)('fleet executor: pure functions in PowerShell 5.1, matched against the TypeScript twins', () => {
  it('ECDSA P-256: a Node signature verifies with Windows CNG; any change to text, signature, key or domain does not', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string }
    const other = (generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' }) as { x: string; y: string })
    const text = canonicalize({ device_id: 'd', note: 'umlaut \u00e4 and quotes "x"', v: 1 })
    const s = sig('drishti.command.v1', text, privateKey)
    // The text travels as base64 (standard input is not UTF-8 in PowerShell 5.1); the agent receives it as UTF-8 over HTTPS.
    const b64 = (t: string) => `([System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(t, 'utf8').toString('base64')}')))`
    const call = (t: string, sg: string, k: { x: string; y: string }, d = 'drishti.command.v1') => `Test-DrishtiSignature -Domain ${q(d)} -Text ${b64(t)} -Signature ${q(sg)} -X ${q(k.x)} -Y ${q(k.y)}`
    const out = psRun([
      `'good=' + (${call(text, s, jwk)})`,
      `'text=' + (${call(text.replace('"v":1', '"v":2'), s, jwk)})`,
      `'sig=' + (${call(text, s.slice(0, 10) + (s[10] === 'A' ? 'B' : 'A') + s.slice(11), jwk)})`,
      `'key=' + (${call(text, s, other)})`,
      `'domain=' + (${call(text, s, jwk, 'drishti.key.v1')})`,
      `'junk=' + (${call(text, 'not-a-signature', jwk)})`,
      `'keyid=' + (Get-DrishtiKeyId -X ${q(jwk.x)} -Y ${q(jwk.y)})`,
    ])
    const v = values(out)
    expect(v, out).toEqual({ good: 'True', text: 'False', sig: 'False', key: 'False', domain: 'False', junk: 'False', keyid: keyIdOf(jwk) })
  })

  it('envelope checks in the agent\'s order: unknown / revoked / retired key, signature, device, window, replay, counter, hash form, parameters', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string }
    const kid = keyIdOf(jwk)
    const now = 1_800_000_000
    const utc = (s: number) => new Date(s * 1000).toISOString().replace('.000Z', 'Z')
    const def = { params_schema: { channel: { type: 'string', label: 'Channel', required: false, max_length: 20, enum: ['stable', 'beta'] } }, run: { args: ['/qn', 'CHANNEL={channel}'], timeout_sec: 60, success_exit_codes: [0], reboot_exit_codes: [] }, detection: { type: 'none', reason: 'test' } }
    const env = (o: Record<string, unknown> = {}) => canonicalize({
      v: 1, type: 'command', command_id: 'c1', key_id: kid, device_id: 'dev-1', job_id: 'j1', not_before: utc(now - 60), not_after: utc(now + 3600), counter: 7,
      artifact: { sha256: 'a'.repeat(64), package_type: 'msi' }, definition: def, params: { channel: 'stable' }, ...o,
    })
    const cmd = (text: string, o: { kid?: string; s?: string } = {}) => `@{ command_id = 'c1'; key_id = ${q(o.kid ?? kid)}; envelope = ${q(text)}; signature = ${q(o.s ?? sig('drishti.command.v1', text, privateKey))} }`
    const keys = (o: { revoked?: boolean; notAfter?: number } = {}) => `@{ ${q(kid)} = @{ x = ${q(jwk.x)}; y = ${q(jwk.y)}; not_after = ${o.notAfter ?? '$null'}; revoked = $${o.revoked ? 'true' : 'false'} } }`
    const check = (name: string, c: string, o: { keys?: string; seen?: string; floor?: number; device?: string; now?: number } = {}) =>
      `'${name}=' + (Get-DrishtiEnvelopeCheck -Command ${c} -DeviceId ${q(o.device ?? 'dev-1')} -Keys ${o.keys ?? keys()} -Seen ${o.seen ?? '@{}'} -CounterFloor ${o.floor ?? 0} -NowSec ${o.now ?? now}).Reason`
    const good = env()
    const out = psRun([
      check('ok', cmd(good)),
      check('unknown_key', cmd(good, { kid: 'k-000000000000000000000000' })),
      check('revoked_key', cmd(good), { keys: keys({ revoked: true }) }),
      check('retired_key', cmd(good), { keys: keys({ notAfter: now - 1 }) }),
      check('bad_signature', cmd(good.replace('"stable"', '"beta"'), { s: sig('drishti.command.v1', good, privateKey) })),
      check('wrong_device', cmd(good), { device: 'dev-2' }),
      check('not_yet', cmd(env({ not_before: utc(now + 3600) }))),
      check('expired', cmd(good), { now: now + 3600 }),
      check('replayed', cmd(good), { seen: "@{ 'c1' = @{ counter = 7; not_after = 0 } }" }),
      check('counter_too_old', cmd(good), { floor: 7 }),
      check('unknown_artifact_hash', cmd(env({ artifact: { sha256: 'xyz', package_type: 'msi' } }))),
      check('bad_parameters', cmd(env({ params: { channel: 'stable & del' } }))),
      check('bad_parameters2', cmd(env({ params: { other: 'x' } }))),
      check('malformed', cmd(env({ command_id: 'other' }))),
    ])
    const v = values(out)
    expect(v, out).toEqual({
      ok: '', unknown_key: 'unknown_key', revoked_key: 'revoked_key', retired_key: 'retired_key', bad_signature: 'bad_signature', wrong_device: 'wrong_device',
      not_yet: 'not_yet', expired: 'expired', replayed: 'replayed', counter_too_old: 'counter_too_old', unknown_artifact_hash: 'unknown_artifact_hash',
      bad_parameters: 'bad_parameters', bad_parameters2: 'bad_parameters', malformed: 'malformed',
    })
  })

  it('parameter values and arguments: the same verdicts and the same argument list as lib/fleet/library.ts', () => {
    const schema = { dir: { type: 'string' as const, label: 'Dir', required: false, max_length: 100 } }
    const cases = ['C:\\Program Files\\App', 'a&b', '"q"', '-Force', '/x', 'x|y', 'ok_value-1.2', '%PATH%', "it's", 'a;b', '$(x)']
    const ts = cases.map((v) => checkParams(schema, { dir: v }).ok)
    const out = psRun(cases.map((v, i) => `'v${i}=' + (Test-DrishtiParamValue ${q(v)})`))
    const v = values(out)
    expect(cases.map((_, i) => v[`v${i}`] === 'True'), out).toEqual(ts)
    const def = { params_schema: {}, run: { args: ['/qn', 'INSTALLDIR={dir}', 'MODE={mode}'], timeout_sec: 60, success_exit_codes: [0], reboot_exit_codes: [] }, detection: { type: 'none', reason: 'x' } } as unknown as ArtifactDefinition
    const params = { dir: 'C:\\Program Files\\App', mode: 2 }
    const expected = buildArguments(def, params)
    const out2 = psRun([
      `$d = ${q(JSON.stringify(def))} | ConvertFrom-Json; $p = ${q(JSON.stringify(params))} | ConvertFrom-Json`,
      `$a = Get-DrishtiCommandArguments -Definition $d -Params $p; 'args=' + ($a -join '|')`,
      `'quoted=' + (($a | ForEach-Object { ConvertTo-DrishtiArgument $_ }) -join ' ')`,
      `$pl = Get-DrishtiProcessPlan -PackageType 'ps1' -Action 'script.run' -StagedPath 'C:\\ProgramData\\Drishti\\Agent\\fleet\\staging\\a.ps1' -Arguments $a; 'ps1=' + ($pl.Args -join ' ')`,
      `$pl = Get-DrishtiProcessPlan -PackageType 'msi' -Action 'software.uninstall' -StagedPath 'C:\\x\\b.msi' -Arguments @(); 'msi=' + ($pl.Args -join ' ')`,
      // Review I-5 / M-10: an msi always runs /qn /norestart, a property value with spaces is quoted as PROP="value"; a restart
      // property, a switch or a restart switch is refused (no plan: nothing runs); an exe runs its reviewed silent switches first.
      `$pl = Get-DrishtiProcessPlan -PackageType 'msi' -Action 'software.install' -StagedPath 'C:\\x\\b.msi' -Arguments @('INSTALLDIR=C:\\Program Files\\App', 'MODE=2'); 'msi_install=' + ($pl.Args -join ' ')`,
      `'msi_reboot=' + ($null -eq (Get-DrishtiProcessPlan -PackageType 'msi' -Action 'software.install' -StagedPath 'C:\\x\\b.msi' -Arguments @('REBOOT=Force')))`,
      `'msi_switch=' + ($null -eq (Get-DrishtiProcessPlan -PackageType 'msi' -Action 'software.install' -StagedPath 'C:\\x\\b.msi' -Arguments @('/qb')))`,
      `'msi_silent=' + ($null -eq (Get-DrishtiProcessPlan -PackageType 'msi' -Action 'software.install' -StagedPath 'C:\\x\\b.msi' -Arguments @() -SilentArgs @('/S')))`,
      `$pl = Get-DrishtiProcessPlan -PackageType 'exe' -Action 'software.install' -StagedPath 'C:\\x\\c.exe' -Arguments @('--channel=stable') -SilentArgs @('/S', '/norestart'); 'exe=' + ($pl.Args -join ' ')`,
      `'exe_restart=' + ($null -eq (Get-DrishtiProcessPlan -PackageType 'exe' -Action 'software.install' -StagedPath 'C:\\x\\c.exe' -Arguments @('/forcerestart')))`,
      `'msi_3010=' + (Get-DrishtiExitOutcome -Run @{ success_exit_codes = @(0); reboot_exit_codes = @() } -ExitCode 3010 -TimedOut $false -PackageType 'msi').RebootPending`,
      `'msi_1641=' + (Get-DrishtiExitOutcome -Run @{ success_exit_codes = @(0); reboot_exit_codes = @() } -ExitCode 1641 -TimedOut $false -PackageType 'msi').Outcome`,
    ])
    const w = values(out2)
    expect(w.args, out2).toBe(expected.join('|'))
    expect(w.quoted).toBe('/qn "INSTALLDIR=C:\\Program Files\\App" MODE=2')
    expect(w.ps1).toBe('-NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File C:\\ProgramData\\Drishti\\Agent\\fleet\\staging\\a.ps1 /qn "INSTALLDIR=C:\\Program Files\\App" MODE=2')
    expect(w.msi).toBe('/x C:\\x\\b.msi /qn /norestart')
    expect(w.msi_install).toBe('/i C:\\x\\b.msi /qn /norestart INSTALLDIR="C:\\Program Files\\App" MODE=2')
    expect([w.msi_reboot, w.msi_switch, w.msi_silent, w.exe_restart]).toEqual(['True', 'True', 'True', 'True'])
    expect(w.exe).toBe('/S /norestart --channel=stable')
    expect([w.msi_3010, w.msi_1641]).toEqual(['True', 'applied'])
    // The same verdicts as the library's own rule (lib/fleet/library.ts argumentProblem / processArguments).
    const d = { params_schema: {}, run: { args: ['--channel=stable'], timeout_sec: 60, success_exit_codes: [0], silent_args: ['/S', '/norestart'], restart: 'none' }, detection: { type: 'none', reason: 'x' } } as unknown as ArtifactDefinition
    expect(processArguments('exe', 'software.install', d, {})?.join(' ')).toBe(w.exe)
    expect(['REBOOT=Force', '/qb'].map((a) => argumentProblem('msi', a) !== null)).toEqual([true, true])
  })

  it('journal decisions and reconcile answers never re-run a possibly completed action', () => {
    const out = psRun([
      `'none=' + (Get-DrishtiJournalDecision -Entry $null -Attempt 1)`,
      `'done=' + (Get-DrishtiJournalDecision -Entry @{ state = 'done'; attempt = 1 } -Attempt 1)`,
      `'intent=' + (Get-DrishtiJournalDecision -Entry @{ state = 'intent'; attempt = 1 } -Attempt 2)`,
      `'na_same=' + (Get-DrishtiJournalDecision -Entry @{ state = 'not_applied'; attempt = 1 } -Attempt 1)`,
      `'na_later=' + (Get-DrishtiJournalDecision -Entry @{ state = 'not_applied'; attempt = 1 } -Attempt 2)`,
      `'r_none=' + (Get-DrishtiReconcileAnswer -Entry $null -Detection 'match')`,
      `'r_done=' + (Get-DrishtiReconcileAnswer -Entry @{ state = 'done'; outcome = 'applied' } -Detection 'mismatch')`,
      `'r_failed=' + (Get-DrishtiReconcileAnswer -Entry @{ state = 'done'; outcome = 'failed' } -Detection 'match')`,
      // Review I-3: a run that timed out or failed is never "not applied" (that would re-queue it and loop to "attempts exhausted").
      `'r_failed_mismatch=' + (Get-DrishtiReconcileAnswer -Entry @{ state = 'done'; outcome = 'failed' } -Detection 'mismatch')`,
      `'r_timeout_mismatch=' + (Get-DrishtiReconcileAnswer -Entry @{ state = 'done'; outcome = 'unknown' } -Detection 'mismatch')`,
      `'r_partial=' + (Get-DrishtiReconcileAnswer -Entry @{ state = 'done'; outcome = 'partial' } -Detection 'mismatch')`,
      `'r_intent_match=' + (Get-DrishtiReconcileAnswer -Entry @{ state = 'intent' } -Detection 'match')`,
      `'r_intent_mismatch=' + (Get-DrishtiReconcileAnswer -Entry @{ state = 'intent' } -Detection 'mismatch')`,
      `'r_launched_mismatch=' + (Get-DrishtiReconcileAnswer -Entry @{ state = 'intent'; launched = $true } -Detection 'mismatch')`,
      `'r_intent_inc=' + (Get-DrishtiReconcileAnswer -Entry @{ state = 'intent' } -Detection 'inconclusive')`,
      `'exit_ok=' + (Get-DrishtiExitOutcome -Run @{ success_exit_codes = @(0, 3010); reboot_exit_codes = @(3010) } -ExitCode 3010 -TimedOut $false).Outcome`,
      `'exit_bad=' + (Get-DrishtiExitOutcome -Run @{ success_exit_codes = @(0); reboot_exit_codes = @() } -ExitCode 1603 -TimedOut $false).Outcome`,
      `'exit_timeout=' + (Get-DrishtiExitOutcome -Run @{ success_exit_codes = @(0); reboot_exit_codes = @() } -ExitCode 0 -TimedOut $true).Outcome`,
    ])
    expect(values(out), out).toEqual({
      none: 'run', done: 'report', intent: 'wait', na_same: 'wait', na_later: 'run',
      r_none: 'not_applied', r_done: 'applied', r_failed: 'applied', r_failed_mismatch: 'unknown', r_timeout_mismatch: 'unknown', r_partial: 'partial',
      r_intent_match: 'applied', r_intent_mismatch: 'not_applied', r_launched_mismatch: 'unknown', r_intent_inc: 'unknown',
      exit_ok: 'applied', exit_bad: 'failed', exit_timeout: 'unknown',
    })
    // The TypeScript twin (lib/fleet/agent-sim.ts reconcileAnswer) gives the same answers.
    const ts = {
      r_failed_mismatch: reconcileAnswer({ state: 'done', outcome: { outcome: 'failed' } }, 'mismatch'),
      r_timeout_mismatch: reconcileAnswer({ state: 'done', outcome: { outcome: 'unknown' } }, 'mismatch'),
      r_launched_mismatch: reconcileAnswer({ state: 'intent', launched: true, outcome: null }, 'mismatch'),
      r_intent_mismatch: reconcileAnswer({ state: 'intent', outcome: null }, 'mismatch'),
    }
    expect(ts).toEqual({ r_failed_mismatch: 'unknown', r_timeout_mismatch: 'unknown', r_launched_mismatch: 'unknown', r_intent_mismatch: 'not_applied' })
  })

  it('review I-4: the heartbeat check-in carries the pending reports at once and applies the acknowledgements of its answer', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'drishti-fleet-hb-'))
    try {
      const out = psRun([
        `$paths = @{ Root = ${q(dir)}; State = ${q(path.join(dir, 'state.json'))}; Keys = ${q(path.join(dir, 'keys.json'))} }`,
        `$state = @{ seen = @{}; counter_floor = 0; pending = @([ordered]@{ report_id = 'ack:c1:aaaa1111'; job_id = 'j1'; kind = 'ack'; body = @{} }, [ordered]@{ report_id = 'start:c1:bbbb2222'; job_id = 'j1'; kind = 'start'; body = @{} }); queued = @() }`,
        `$script:sentIds = ''`,
        `$hb = { param($Upload) $script:sentIds = (@($Upload.reports) | ForEach-Object { $_.report_id }) -join ','; return [pscustomobject]@{ fleet = [pscustomobject]@{ acked = @('ack:c1:aaaa1111') } } }`,
        `Invoke-DrishtiFleetHeartbeat -Paths $paths -State $state -Heartbeat $hb -LogPath (Join-Path ${q(dir)} 'x.log')`,
        `'sent=' + $script:sentIds`,
        `'left=' + ((@($state.pending) | ForEach-Object { $_.report_id }) -join ',')`,
      ])
      expect(values(out), out).toEqual({ sent: 'ack:c1:aaaa1111,start:c1:bbbb2222', left: 'start:c1:bbbb2222' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('review M-9 / M-11: only the tail of an output file is read; a damaged state file raises the floor to the highest accepted counter', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'drishti-fleet-st-'))
    try {
      const outFile = path.join(dir, 'c1.out')
      writeFileSync(outFile, `${'x'.repeat(100_000)}THE-END`)
      mkdirSync(path.join(dir, 'journal'))
      writeFileSync(path.join(dir, 'state.json'), '{ damaged')
      const out = psRun([
        `'tail=' + (Read-DrishtiFileTail -Path ${q(outFile)} -MaxBytes 7)`,
        `'tail_len=' + (Read-DrishtiFileTail -Path ${q(outFile)}).Length`,
        `$paths = @{ Root = ${q(dir)}; State = ${q(path.join(dir, 'state.json'))}; Journal = ${q(path.join(dir, 'journal'))}; Floor = ${q(path.join(dir, 'accepted-counter.txt'))} }`,
        `Save-DrishtiAcceptedCounter -Paths $paths -Counter 41`,
        `Save-DrishtiAcceptedCounter -Paths $paths -Counter 12`,
        `'accepted=' + (Read-DrishtiAcceptedCounter -Paths $paths)`,
        `$s = Read-DrishtiFleetState -Paths $paths -LogPath (Join-Path ${q(dir)} 'x.log'); 'floor=' + $s.counter_floor`,
      ])
      expect(values(out), out).toEqual({ tail: 'THE-END', tail_len: '16384', accepted: '41', floor: '41' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('controlled restart: never under five minutes, never past the signed end; output is bounded and scrubbed like redactText', () => {
    const out = psRun([
      `$r = Get-DrishtiRestartPlan -WarningMinutes 1 -MinWarningMinutes 5 -NotAfterSec 10000 -NowSec 0; 'min=' + $r.DelaySec`,
      `$r = Get-DrishtiRestartPlan -WarningMinutes 20 -MinWarningMinutes 5 -NotAfterSec 10000 -NowSec 0; 'twenty=' + $r.DelaySec`,
      `$r = Get-DrishtiRestartPlan -WarningMinutes 15 -MinWarningMinutes 5 -NotAfterSec 600 -NowSec 0; 'late=' + $r.Ok`,
      `'red=' + (Get-DrishtiRedactedOutput 'ok password=hunter2 token: abc Bearer xyz.123 done')`,
      `'len=' + (Get-DrishtiRedactedOutput ('x' * 10000)).Length`,
      `'staged_ok=' + (Test-DrishtiStagedPath -Path 'C:\\D\\fleet\\staging\\a.msi' -StagingRoot 'C:\\D\\fleet\\staging')`,
      `'staged_up=' + (Test-DrishtiStagedPath -Path 'C:\\D\\fleet\\staging\\..\\x.msi' -StagingRoot 'C:\\D\\fleet\\staging')`,
      `'staged_sub=' + (Test-DrishtiStagedPath -Path 'C:\\D\\fleet\\staging\\sub\\x.msi' -StagingRoot 'C:\\D\\fleet\\staging')`,
      `'ver=' + (Compare-DrishtiVersion '24.8.0' '24.08') + ',' + (Compare-DrishtiVersion '1.10' '1.9') + ',' + (Compare-DrishtiVersion '1.0' '1.0.1')`,
    ])
    const v = values(out)
    expect(v.min).toBe('300')
    expect(v.twenty).toBe('1200')
    expect(v.late).toBe('False')
    expect(v.red).not.toMatch(/hunter2|abc\b|xyz/)
    expect(redactText('ok password=hunter2 token: abc done')).not.toMatch(/hunter2|abc /)
    expect(v.len).toBe('4096')
    expect([v.staged_ok, v.staged_up, v.staged_sub]).toEqual(['True', 'False', 'False'])
    expect(v.ver).toBe('0,1,-1')
  })

  it('key messages: a rotation by a trusted key adds the new key and bounds the old; a forged one or a self-revocation is refused', () => {
    const a = generateSigningKey()
    const b = generateSigningKey()
    const rogue = generateSigningKey()
    const now = Date.now()
    const rot = rotationMessage({ keyId: a.keyId, privateKey: a.privateKey, generation: 1 }, b, now + 86_400_000, now)
    const forged = rotationMessage({ keyId: rogue.keyId, privateKey: rogue.privateKey, generation: 1 }, b, now + 86_400_000, now)
    const selfRevoke = revocationMessage(a.keyId, { keyId: a.keyId, privateKey: a.privateKey }, now)
    const revokeA = revocationMessage(a.keyId, { keyId: b.keyId, privateKey: b.privateKey }, now)
    const msg = (m: { envelope: string; signature: string; signed_by: string }) => `([pscustomobject]@{ envelope = ${q(m.envelope)}; signature = ${q(m.signature)}; signed_by = ${q(m.signed_by)} })`
    const sec = Math.floor(now / 1000)
    const out = psRun([
      `$k = @{ ${q(a.keyId)} = @{ x = ${q(a.x)}; y = ${q(a.y)}; not_after = $null; revoked = $false; generation = 1 } }`,
      `'forged=' + (Get-DrishtiKeyMessageResult -Keys $k -Message ${msg(forged)} -NowSec ${sec}).Ok`,
      `'self=' + (Get-DrishtiKeyMessageResult -Keys $k -Message ${msg(selfRevoke)} -NowSec ${sec}).Ok`,
      `$r = Get-DrishtiKeyMessageResult -Keys $k -Message ${msg(rot)} -NowSec ${sec}; 'rot=' + $r.Ok + ',' + $k.ContainsKey(${q(b.keyId)}) + ',' + ($k[${q(a.keyId)}].not_after -gt 0) + ',' + $k[${q(b.keyId)}].generation`,
      `$r = Get-DrishtiKeyMessageResult -Keys $k -Message ${msg(revokeA)} -NowSec ${sec}; 'rev=' + $r.Ok + ',' + $k[${q(a.keyId)}].revoked`,
    ])
    expect(values(out), out).toEqual({ forged: 'False', self: 'False', rot: 'True,True,True,2', rev: 'True,True' })
  })

  it('review I-1: after K1 -> K2, a K1 holder can neither revoke K2 nor rotate in K3; a compromise rotation revokes K1 at once', () => {
    const k1 = generateSigningKey()
    const k2 = generateSigningKey()
    const k3 = generateSigningKey()
    const now = Date.now()
    const sec = Math.floor(now / 1000)
    const msg = (m: { envelope: string; signature: string; signed_by: string }) => `([pscustomobject]@{ envelope = ${q(m.envelope)}; signature = ${q(m.signature)}; signed_by = ${q(m.signed_by)} })`
    const rot12 = rotationMessage({ ...k1, generation: 1 }, k2, now + 7 * 86_400_000, now)
    const k1RevokesK2 = revocationMessage(k2.keyId, k1, now)
    const k1RotatesK3 = rotationMessage({ ...k1, generation: 1 }, k3, now + 86_400_000, now)
    const k1RotatesK3g2 = rotationMessage({ ...k1, generation: 2 }, k3, now + 86_400_000, now)
    const k2RevokesK1 = revocationMessage(k1.keyId, k2, now)
    const compromise = rotationMessage({ ...k1, generation: 1 }, k2, now + 86_400_000, now, { revokeOld: true })
    const k1Key = `${q(k1.keyId)} = @{ x = ${q(k1.x)}; y = ${q(k1.y)}; not_after = $null; revoked = $false; generation = 1 }`
    const out = psRun([
      `$k = @{ ${k1Key} }`,
      `'rot12=' + (Get-DrishtiKeyMessageResult -Keys $k -Message ${msg(rot12)} -NowSec ${sec}).Ok`,
      `$r = Get-DrishtiKeyMessageResult -Keys $k -Message ${msg(k1RevokesK2)} -NowSec ${sec}; 'k1_revokes_k2=' + $r.Ok + ',' + $r.Reason + ',' + $k[${q(k2.keyId)}].revoked`,
      `$r = Get-DrishtiKeyMessageResult -Keys $k -Message ${msg(k1RotatesK3)} -NowSec ${sec}; 'k1_rotates_k3=' + $r.Ok + ',' + $k.ContainsKey(${q(k3.keyId)})`,
      `$r = Get-DrishtiKeyMessageResult -Keys $k -Message ${msg(k1RotatesK3g2)} -NowSec ${sec}; 'k1_rotates_k3g2=' + $r.Ok + ',' + $k.ContainsKey(${q(k3.keyId)})`,
      `$k[${q(k1.keyId)}].not_after = $null; $r = Get-DrishtiKeyMessageResult -Keys $k -Message ${msg(k1RevokesK2)} -NowSec ${sec}; 'stale_k1=' + $r.Ok + ',' + $r.Reason`,
      `'k2_revokes_k1=' + (Get-DrishtiKeyMessageResult -Keys $k -Message ${msg(k2RevokesK1)} -NowSec ${sec}).Ok + ',' + $k[${q(k1.keyId)}].revoked`,
      `$c = @{ ${k1Key} }; $r = Get-DrishtiKeyMessageResult -Keys $c -Message ${msg(compromise)} -NowSec ${sec}; 'compromise=' + $r.Ok + ',' + $c[${q(k1.keyId)}].revoked + ',' + $c[${q(k2.keyId)}].generation`,
    ])
    expect(values(out), out).toEqual({
      rot12: 'True', k1_revokes_k2: 'False,retiring signer,False', k1_rotates_k3: 'False,False', k1_rotates_k3g2: 'False,False',
      stale_k1: 'False,newer key held', k2_revokes_k1: 'True,True', compromise: 'True,True,2',
    })
  })
})
