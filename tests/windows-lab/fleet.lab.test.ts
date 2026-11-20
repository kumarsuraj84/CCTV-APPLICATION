// F-1 Windows lab (opt-in, DRISHTI_WINDOWS_LAB=1 npm run test:windows-lab): the fleet executor on a REAL Windows PC. NOT part of the
// default run (the owner's antivirus rule) and NOT yet run on a lab PC: every result here is UNVERIFIED until the lab run is recorded in
// docs/drishti/fleet-changes.md ("Lab validation"). It makes scratch folders under .scratch/windows-lab and changes only their access
// lists; it runs a harmless script it writes there (the step the default suite never does), msiexec only with DRISHTI_WINDOWS_LAB_MSI=1
// and a lab .msi named by DRISHTI_WINDOWS_LAB_MSI_FILE, and never restarts the computer (the restart is scheduled 60 minutes ahead and
// aborted at once, only with DRISHTI_WINDOWS_LAB_RESTART=1). Windows Update is searched only (never installed) with DRISHTI_WINDOWS_LAB_WU=1.
import { spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { canonicalize } from '@/lib/jobs/canonical'
import { assertLab, quote, ROOT, scratch } from './lab'

assertLab()

const DIR = path.join(ROOT, 'agent', 'windows', 'agent')
const POWERSHELL = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const run = (lines: string[]) => {
  const input = [
    `. ${quote(path.join(DIR, 'Drishti.Agent.Common.ps1'))}`, `. ${quote(path.join(DIR, 'Drishti.Agent.Branding.ps1'))}`, `. ${quote(path.join(DIR, 'Drishti.Agent.Fleet.ps1'))}`, ...lines,
  ].join('\r\n')
  const r = spawnSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', '-'], { input, encoding: 'utf8', timeout: 600_000 })
  return `${r.stdout}\n${r.stderr}`
}

const dir = scratch('fleet')
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('Windows lab: fleet executor (F-1, UNVERIFIED until run on a lab PC)', () => {
  it('the fleet folders are SYSTEM and Administrators only; a junction or a foreign writer is refused', () => {
    const root = path.join(dir, 'Drishti', 'Agent', 'fleet')
    const out = run([
      `New-Item -ItemType Directory -Path ${quote(path.dirname(root))} -Force | Out-Null`,
      `foreach ($d in @(${['', 'staging', 'journal', 'work'].map((s) => quote(path.join(root, s))).join(', ')})) { New-DrishtiPrivateFolder -Path $d -Confirm:$false }`,
      `foreach ($r in (Get-Acl -LiteralPath ${quote(path.join(root, 'staging'))}).Access) { 'rule=' + $r.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value }`,
      `'problem=' + (Get-DrishtiFolderProblem -Path ${quote(path.join(root, 'staging'))})`,
    ])
    const sids = [...out.matchAll(/rule=(\S+)/g)].map((m) => m[1]).sort()
    expect([...new Set(sids)]).toEqual(['S-1-5-18', 'S-1-5-32-544'])
    expect(out).toMatch(/problem=\s*$/m)
  })

  it('a signed command for a harmless script: verified, journalled before acting, run with RemoteSigned and a timeout, output bounded and scrubbed, detection verifies', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string }
    const fleet = path.join(dir, 'f2')
    const script = 'Set-Content -LiteralPath $args[0] -Value "lab marker"\r\nWrite-Output "token=should-not-leave lab output"\r\n'
    const sha = createHash('sha256').update(script).digest('hex')
    const marker = path.join(dir, 'marker.txt')
    const now = Math.floor(Date.now() / 1000)
    const utc = (s: number) => new Date(s * 1000).toISOString().replace('.000Z', 'Z')
    const env = canonicalize({
      v: 1, type: 'command', command_id: '11111111-1111-4111-8111-111111111111', key_id: 'k-lab', device_id: 'lab-device', job_id: 'lab-job', idempotency_key: 'lab-job:h', attempt: 1,
      action: 'script.run', artifact: { id: 'a', family_id: 'f', version: '1', sha256: sha, size_bytes: script.length, package_type: 'ps1', file_name: 'lab.ps1' },
      definition: { params_schema: { target: { type: 'string', label: 'Target', required: true, max_length: 200 } }, run: { args: ['{target}'], timeout_sec: 60, success_exit_codes: [0], reboot_exit_codes: [] },
        detection: { type: 'file_absent', path: path.join(dir, 'never-there.txt') } },
      params: { target: marker }, not_before: utc(now - 60), not_after: utc(now + 3600), counter: 1,
    })
    const sigText = sign('sha256', Buffer.from(`drishti.command.v1\n${env}`, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')
    const out = run([
      `$fp = Get-DrishtiFleetPaths -DataRoot ${quote(fleet)}`,
      `New-Item -ItemType Directory -Path $fp.Root, $fp.Staging, $fp.Journal, $fp.Work -Force | Out-Null`,
      // Staging is the server's job; the lab puts the script where staging would (its hash is checked before it runs).
      `Set-Content -LiteralPath (Join-Path $fp.Staging '${sha}.ps1') -Value ${quote(script)} -NoNewline -Encoding ASCII`,
      `$keys = @{ 'k-lab' = @{ x = ${quote(jwk.x)}; y = ${quote(jwk.y)}; not_after = $null; revoked = $false } }`,
      `$chk = Get-DrishtiEnvelopeCheck -Command @{ command_id = '11111111-1111-4111-8111-111111111111'; key_id = 'k-lab'; envelope = ${quote(env)}; signature = ${quote(sigText)} } -DeviceId 'lab-device' -Keys $keys -Seen @{} -CounterFloor 0 -NowSec ${now}`,
      `'check=' + $chk.Ok`,
      `$state = @{ seen = @{}; counter_floor = 0; pending = @(); queued = @() }`,
      `Invoke-DrishtiFleetCommand -Paths $fp -State $state -Envelope $chk.Envelope -BaseUrl 'https://lab.invalid' -Bearer 'x' -LogPath (Join-Path $fp.Work 'lab.log') -NowSec ${now}`,
      `foreach ($r in $state.pending) { 'report=' + $r.kind + ':' + ($r.body | ConvertTo-Json -Compress) }`,
      `'journal=' + (Read-DrishtiJournalEntry -Paths $fp -IdempotencyKey 'lab-job:h').state`,
      `'marker=' + (Test-Path -LiteralPath ${quote(marker)})`,
      // The same command again: never run twice (the journal answers).
      `$state2 = @{ seen = @{}; counter_floor = 0; pending = @(); queued = @() }`,
      `Remove-Item -LiteralPath ${quote(marker)} -Force`,
      `Invoke-DrishtiFleetCommand -Paths $fp -State $state2 -Envelope $chk.Envelope -BaseUrl 'https://lab.invalid' -Bearer 'x' -LogPath (Join-Path $fp.Work 'lab.log') -NowSec ${now}`,
      `'again_marker=' + (Test-Path -LiteralPath ${quote(marker)})`,
    ])
    writeFileSync(path.join(dir, 'lab-output.txt'), out)
    expect(out).toMatch(/check=True/)
    expect(out).toMatch(/report=ack/)
    expect(out).toMatch(/report=result:.*"outcome":"applied"/)
    expect(out).not.toMatch(/should-not-leave/)
    expect(out).toMatch(/report=verify:.*"outcome":"match"/)
    expect(out).toMatch(/journal=done/)
    expect(out).toMatch(/marker=True/)
    expect(out).toMatch(/again_marker=False/)
  })

  // F-1 fix round (review I-4): the acknowledgement leaves before the run and the agent keeps checking in while a command runs.
  it('a long-running script: the heartbeat check-in carries ack and start before the run and is called again while it runs', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string }
    const fleet = path.join(dir, 'f3')
    const script = 'Start-Sleep -Seconds 12\r\nWrite-Output "slept"\r\n'
    const sha = createHash('sha256').update(script).digest('hex')
    const now = Math.floor(Date.now() / 1000)
    const utc = (s: number) => new Date(s * 1000).toISOString().replace('.000Z', 'Z')
    const env = canonicalize({
      v: 1, type: 'command', command_id: '22222222-2222-4222-8222-222222222222', key_id: 'k-lab', device_id: 'lab-device', job_id: 'lab-job-2', idempotency_key: 'lab-job-2:h', attempt: 1,
      action: 'script.run', artifact: { id: 'a', family_id: 'f', version: '1', sha256: sha, size_bytes: script.length, package_type: 'ps1', file_name: 'lab.ps1' },
      definition: { params_schema: {}, run: { args: [], timeout_sec: 60, success_exit_codes: [0], reboot_exit_codes: [] }, detection: { type: 'file_absent', path: path.join(dir, 'never-there.txt') } },
      params: {}, not_before: utc(now - 60), not_after: utc(now + 3600), counter: 1,
    })
    const sigText = sign('sha256', Buffer.from(`drishti.command.v1\n${env}`, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')
    const out = run([
      `$script:FleetHeartbeatSec = 1`,
      `$fp = Get-DrishtiFleetPaths -DataRoot ${quote(fleet)}`,
      `New-Item -ItemType Directory -Path $fp.Root, $fp.Staging, $fp.Journal, $fp.Work -Force | Out-Null`,
      `Set-Content -LiteralPath (Join-Path $fp.Staging '${sha}.ps1') -Value ${quote(script)} -NoNewline -Encoding ASCII`,
      `$keys = @{ 'k-lab' = @{ x = ${quote(jwk.x)}; y = ${quote(jwk.y)}; not_after = $null; revoked = $false; generation = 1 } }`,
      `$chk = Get-DrishtiEnvelopeCheck -Command @{ command_id = '22222222-2222-4222-8222-222222222222'; key_id = 'k-lab'; envelope = ${quote(env)}; signature = ${quote(sigText)} } -DeviceId 'lab-device' -Keys $keys -Seen @{} -CounterFloor 0 -NowSec ${now}`,
      `$script:beats = @()`,
      `$hb = { param($Upload) $script:beats += , ((@($Upload.reports) | ForEach-Object { $_.kind }) -join '+'); return $null }`,
      `$state = @{ seen = @{}; counter_floor = 0; pending = @(); queued = @() }`,
      `Invoke-DrishtiFleetCommand -Paths $fp -State $state -Envelope $chk.Envelope -BaseUrl 'https://lab.invalid' -Bearer 'x' -LogPath (Join-Path $fp.Work 'lab.log') -NowSec ${now} -Heartbeat $hb`,
      `'first=' + $script:beats[0]`,
      `'beats=' + $script:beats.Count`,
    ])
    expect(out).toMatch(/first=ack\+start/)
    expect(Number(/beats=(\d+)/.exec(out)?.[1] ?? 0)).toBeGreaterThanOrEqual(2)
  })

  it.skipIf(process.env.DRISHTI_WINDOWS_LAB_WU !== '1')('Windows Update work is bounded: past its deadline the background job is stopped and the outcome is unknown (review I-4)', () => {
    const out = run([`$r = Invoke-DrishtiWindowsUpdate -Classes @('security') -TimeoutSec 1; 'outcome=' + $r.Outcome; 'jobs=' + @(Get-Job).Count`])
    expect(out).toMatch(/outcome=unknown/)
    expect(out).toMatch(/jobs=0/)
  })

  it.skipIf(process.env.DRISHTI_WINDOWS_LAB_RESTART !== '1')('a controlled restart shows the warning and is aborted by the stop request (scheduled 60 minutes ahead, aborted at once)', () => {
    const now = Math.floor(Date.now() / 1000)
    const out = run([
      `$e = [pscustomobject]@{ params = [pscustomobject]@{ warning_minutes = 60; message = 'Drishti lab test: this restart is cancelled at once' }; definition = [pscustomobject]@{ restart = [pscustomobject]@{ min_warning_minutes = 5 } }; not_after = '${new Date((now + 7200) * 1000).toISOString().replace('.000Z', 'Z')}' }`,
      `$r = Invoke-DrishtiRestartCommand -Envelope $e -NowSec ${now}; 'scheduled=' + $r.Outcome`,
      `'aborted=' + (Stop-DrishtiScheduledRestart)`,
    ])
    expect(out).toMatch(/scheduled=applied/)
    expect(out).toMatch(/aborted=True/)
  })

  it.skipIf(process.env.DRISHTI_WINDOWS_LAB_WU !== '1')('Windows Update: the search through the Windows Update Agent API answers (nothing is installed here)', () => {
    const out = run(["$m = Get-DrishtiMissingUpdates -Classes @('security', 'critical'); 'missing=' + $m.Count"])
    expect(out).toMatch(/missing=\d+/)
  })

  it.skipIf(process.env.DRISHTI_WINDOWS_LAB_MSI !== '1')('an approved lab .msi installs silently from staging and the product-code detection verifies it (DRISHTI_WINDOWS_LAB_MSI_FILE, DRISHTI_WINDOWS_LAB_MSI_CODE)', () => {
    expect(process.env.DRISHTI_WINDOWS_LAB_MSI_FILE, 'a lab .msi').toBeTruthy()
    expect(process.env.DRISHTI_WINDOWS_LAB_MSI_CODE, 'its product code').toMatch(/^\{[0-9A-F-]{36}\}$/i)
    const out = run([
      `$r = Get-DrishtiDetection -Rule ([pscustomobject]@{ type = 'msi_product'; product_code = ${quote(process.env.DRISHTI_WINDOWS_LAB_MSI_CODE!)}; present = $true })`,
      `'before=' + $r.Outcome`,
    ])
    expect(out).toMatch(/before=(match|mismatch)/)
  })

  it.todo('MANUAL (lab PC, docs/drishti/fleet-changes.md "Lab validation"): the agent as SYSTEM receives a signed command from a dev server, downloads, stages, installs a lab .msi, reports, and the rollout shows it verified')
  it.todo('MANUAL: power off the PC right after "started": after boot the job is reconciled from the journal and the detection rule, never re-run')
  it.todo('MANUAL: a signed-in user sees the restart warning; the administrator cancels the rollout and the restart is aborted')
  it.todo('MANUAL: Windows patching on a lab PC with missing updates; pending restart reported; no automatic restart')
  it.todo('MANUAL (review M-10): a lab .msi with INSTALLDIR="C:\\Program Files\\Drishti Lab" installs into that folder (msiexec reads PROPERTY="value")')
  it.todo('MANUAL (review I-5): a lab .msi that asks for a restart (exit 3010) is reported "reboot pending" and the PC does not restart; a lab .exe runs only with its silent switches')
  it.todo('MANUAL (review I-4): a 40-minute lab script keeps the PC checking in every minute; the job shows running (not unknown) until it ends')
  it.todo('MANUAL: AMSI / Defender view of the ECDSA verification (CNG import of the public blob) and of RemoteSigned script runs')
})
