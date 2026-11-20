import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { checkinRequest } from '@/lib/agent/protocol'
import { applyDecision, policyConflicts, POLICY_VALUES, type DecisionInput } from '@/lib/branding/apply'
import { readbackProblem, STYLE_REGISTRY, STYLES, type DesiredBranding } from '@/lib/branding/protocol'

// W-1 brief items 3 and 5: the Windows side of wallpaper / screensaver (agent/windows/agent/Drishti.Agent.Branding.ps1,
// Drishti-UserHelper.ps1, the agent loop, the installer and uninstaller) and the carried-over E-1 minors N-1..N-5, checked WITHOUT
// installing or running anything for real (the owner's antivirus rule: no .ps1 or .exe written, nothing compiled, no icacls, takeown,
// junction, task, service or Bypass). Static rules on the files, and the PURE functions run in PowerShell on made-up data, against the
// SAME cases as the TypeScript rules the server and the simulator use (lib/branding/apply.ts, lib/branding/protocol.ts). Real
// multi-user runs are in tests/windows-lab/branding.lab.test.ts (opt-in, UNVERIFIED until run on a lab PC).

const ROOT = path.resolve(__dirname, '../..')
const DIR = path.join(ROOT, 'agent', 'windows', 'agent')
const src = (f: string) => readFileSync(path.join(DIR, f), 'utf8')
const code = (f: string) => src(f).replace(/<#[\s\S]*?#>/g, '').split(/\r?\n/).map((l) => l.replace(/(^|\s)#.*$/, '')).join('\n')
const windows = process.platform === 'win32'
const quote = (s: string) => `'${s.replace(/'/g, "''")}'`
const ps = (lines: string[]) => {
  const input = [`. ${quote(path.join(DIR, 'Drishti.Agent.Common.ps1'))}`, `. ${quote(path.join(DIR, 'Drishti.Agent.Branding.ps1'))}`, ...lines].join('\r\n')
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], { input, encoding: 'utf8', timeout: 120_000 })
  return `${r.stdout}\n${r.stderr}`
}
const lines = (out: string) => out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
const json = (o: unknown) => `(${quote(JSON.stringify(o))} | ConvertFrom-Json)`

const SHA_A = 'a'.repeat(64)
const SHA_B = 'b'.repeat(64)
const desired: DesiredBranding = {
  version_id: '0b9f3d1e-0000-4000-8000-000000000001', policy_id: '0b9f3d1e-0000-4000-8000-000000000002', policy_version: 3, mode: 'enforced',
  published_at: '2026-11-20T10:00:00Z', wallpaper: { sha256: SHA_A, format: 'png', size_bytes: 1000, style: 'fill' },
  screensaver: { saver: 'photos', timeout_sec: 600, secure: true, slideshow: [{ sha256: SHA_B, format: 'jpg', size_bytes: 2000 }, { sha256: SHA_A, format: 'png', size_bytes: 1000 }] },
  enforce: { max_attempts: 5, backoff_sec: 300 },
}
const goodReadback = { wallpaper_path: `C:\\ProgramData\\Drishti\\Agent\\assets\\${SHA_A}.png`, style: 'fill', saver: 'photos', timeout_sec: 600, secure: true, active: true }

describe('W-1 Windows side: static rules', () => {
  const helper = code('Drishti-UserHelper.ps1')
  const branding = code('Drishti.Agent.Branding.ps1')
  const agent = code('Drishti-Agent.ps1')
  const install = code('Install-DrishtiAgent.ps1')
  const common = code('Drishti.Agent.Common.ps1')

  it('the helper identifies the user by SID and session id, refuses SYSTEM, and never runs with an administrator token', () => {
    expect(helper).toMatch(/\$sid = \$me\.User\.Value/)
    expect(helper).toMatch(/\$sessionId = \(Get-Process -Id \$PID\)\.SessionId/)
    expect(helper).toMatch(/if \(\$sid -eq 'S-1-5-18' -or \$sid -notmatch \$script:SidPattern\) \{ exit 0 \}/)
    expect(helper).toMatch(/WindowsBuiltInRole\]::Administrator/)
    // No account name is ever read or used.
    expect(helper + branding).not.toMatch(/\$env:USERNAME|UserName\b|\.Name -eq|whoami|Get-LocalUser|Win32_UserAccount|NTAccount/)
  })

  it('the helper writes only its own HKCU values, through SystemParametersInfo with update and broadcast; never another hive, never a logoff or a restart', () => {
    expect(helper).toMatch(/\$Desktop = 'HKCU:\\Control Panel\\Desktop'/)
    for (const m of helper.matchAll(/(Set-ItemProperty|New-ItemProperty|New-Item) -(Literal)?Path (\S+)/g)) {
      expect(['$Desktop', '$key', '$stateDir'], m[0]).toContain(m[3])
    }
    expect(helper).toMatch(/\$key = 'HKCU:\\Software\\Microsoft\\Windows Photo Viewer\\Slideshow\\Screensaver'/)
    expect(helper).toMatch(/\$SPIF_UPDATE_AND_SEND = 0x0003/)
    expect(helper).toMatch(/SpiString\(\$SPI_SETDESKWALLPAPER, 0, \$file, \$SPIF_UPDATE_AND_SEND\)/)
    for (const f of ['Drishti-UserHelper.ps1', 'Drishti.Agent.Branding.ps1', 'Drishti-Agent.ps1', 'Install-DrishtiAgent.ps1', 'Uninstall-DrishtiAgent.ps1']) {
      const c = code(f)
      expect(c, f).not.toMatch(/HKEY_USERS|HKU:|Registry::|\.DEFAULT|reg(\.exe)?\s+load|NTUSER\.DAT/i)
      expect(c, f).not.toMatch(/logoff|shutdown(\.exe)?\s|Restart-Computer|Stop-Computer|tsdiscon|LockWorkStation|WTSLogoffSession|WTSDisconnectSession/i)
      expect(c, f).not.toMatch(/Stop-Process|taskkill|explorer\.exe['"]?\s*\)|Start-Process/i)
      expect(c, f).not.toMatch(/HKLM:[^']*'\s*-Name|Set-ItemProperty -(Literal)?Path 'HKLM/i)
    }
  })

  it('a changed screensaver is never started: only its settings change (no SC_SCREENSAVE, no .scr run)', () => {
    expect(helper).not.toMatch(/0xF140|SC_SCREENSAVE|WM_SYSCOMMAND|& \$scr|\/s['"]/i)
    expect(helper).toMatch(/SpiPointer\(\$SPI_SETSCREENSAVEACTIVE, 1, \[IntPtr\]::Zero, \$SPIF_UPDATE_AND_SEND\)/)
    expect(helper).toMatch(/Set-ItemProperty -LiteralPath \$Desktop -Name 'SCRNSAVE\.EXE' -Value \$scr/)
    // Only an installed, allow-listed Windows screensaver from System32.
    expect(helper).toMatch(/\$scr = Join-Path \$env:SystemRoot \('System32\\' \+ \$script:BrandingSavers\[/)
    expect(branding).toMatch(/\$script:BrandingSavers = @\{ blank = 'scrnsave\.scr'; bubbles = 'Bubbles\.scr'; mystify = 'Mystify\.scr'; ribbons = 'Ribbons\.scr'; photos = 'PhotoScreensaver\.scr' \}/)
  })

  it('the Windows functions are declared in memory (Reflection.Emit), nothing is compiled; the read-back follows the write in the same run', () => {
    for (const f of ['Drishti-UserHelper.ps1', 'Drishti.Agent.Branding.ps1', 'Drishti-Agent.ps1']) {
      expect(code(f), f).not.toMatch(/Add-Type\s+-(TypeDefinition|MemberDefinition|Path|OutputAssembly)|csc\.exe|CSharpCodeProvider|CompileAssembly/i)
    }
    expect(helper).toMatch(/DefinePInvokeMethod/)
    expect(helper).toMatch(/AssemblyBuilderAccess\]::Run\)/)
    const apply = helper.slice(helper.indexOf("'apply' {"))
    expect(apply.indexOf('Invoke-DrishtiApply -Policy $policy')).toBeGreaterThan(-1)
    expect(apply.indexOf('Invoke-DrishtiApply -Policy $policy')).toBeLessThan(apply.indexOf('$after = Get-DrishtiReadback'))
    expect(apply.indexOf('$after = Get-DrishtiReadback')).toBeLessThan(apply.indexOf("$result.State = 'configuration_verified'"))
    // The result file is created new, never opened if it exists.
    expect(helper).toMatch(/\[System\.IO\.FileMode\]::CreateNew/)
  })

  it('the SYSTEM side writes no registry value at all, stages by SHA-256, and starts the helper through its registered task only', () => {
    for (const c of [branding, agent]) {
      expect(c).not.toMatch(/Set-ItemProperty|New-ItemProperty|Remove-ItemProperty|HKCU:|HKLM:\\Software\\.*-Value/)
    }
    expect(branding).toMatch(/if \(\$len -gt \$script:MaxAssetBytes -or \(Get-DrishtiFileSha256 \$part\) -ne \$a\.Sha256\)/)
    expect(branding).toMatch(/Start-ScheduledTask -TaskPath \$script:HelperTaskPath -TaskName \$script:HelperTaskName/)
    // policy.json is written last (the helper only ever sees a complete version).
    const stage = branding.slice(branding.indexOf('function Invoke-DrishtiStageBranding'), branding.indexOf('function Remove-DrishtiPolicyCache'))
    expect(stage.lastIndexOf('Write-DrishtiFileAtomic -Path $Paths.Policy')).toBeGreaterThan(stage.lastIndexOf('Move-Item -LiteralPath $part'))
    // Result files are believed only when their owner is the SID they name.
    expect(branding).toMatch(/Test-DrishtiResultFacts -FileName \$f\.Name -OwnerSid \$owner -ContentSid/)
  })

  it('the installer registers the per-user helper for every current and future user (Users group by SID, limited), at sign-in, unlock and reconnect; the uninstaller removes it', () => {
    expect(install).toMatch(/\(New-Object System\.Security\.Principal\.SecurityIdentifier\('S-1-5-32-545'\)\)\.Translate/)
    expect(install).toMatch(/New-ScheduledTaskPrincipal -GroupId \$usersGroup -RunLevel Limited/)
    expect(install).toMatch(/New-ScheduledTaskTrigger -AtLogOn/)
    expect(install).toMatch(/MSFT_TaskSessionStateChangeTrigger/)
    expect(install).toMatch(/@\(8, 1, 3\)/)
    expect(install).toMatch(/Drishti-UserHelper\.ps1/)
    expect(install).toMatch(/New-DrishtiPrivateFolder -Path \$bp\.Results -UsersCreate/)
    expect(install).toMatch(/foreach \(\$d in @\(\$bp\.Assets, \$bp\.Slideshow, \$bp\.Branding\)\) \{ New-DrishtiPrivateFolder -Path \$d -UsersRead \}/)
    expect(install).not.toMatch(/New-DrishtiPrivateFolder -Path \$DataRoot -UsersRead/)
    expect(install).toMatch(/Register-ScheduledTask -TaskPath \$TaskPath -TaskName \$HelperTaskName/)
    expect(code('Uninstall-DrishtiAgent.ps1')).toMatch(/'DrishtiUserHelper'/)
    // Never the machine Run key, never all users' hives.
    expect(install).not.toMatch(/CurrentVersion\\Run|Default User|ntuser/i)
  })

  it('N-1: folders are created and then verified (no -Force on creation; ACL refused on a junction; checked again after)', () => {
    const fn = common.slice(common.indexOf('function New-DrishtiPrivateFolder'), common.indexOf('function Set-DrishtiResultsAcl'))
    expect(fn).toMatch(/try \{ New-Item -ItemType Directory -Path \$Path \| Out-Null \}/)
    expect(fn).not.toMatch(/-Force/)
    expect(fn.indexOf('Get-DrishtiFolderProblem -Path $Path')).toBeGreaterThan(fn.indexOf('Set-DrishtiPrivateAcl -Path $Path'))
    expect(common.slice(common.indexOf('function Set-DrishtiPrivateAcl'))).toMatch(/ReparsePoint\) -ne 0\) \{ throw/)
    expect(install).toMatch(/catch \{ Stop-DrishtiInstall \('a folder of the agent could not be made safely/)
  })

  it('N-2, N-4, N-5: the inventory hold, the growing wait after refused credentials, the token file deleted after enrolment', () => {
    expect(agent).toMatch(/\$kind = Get-DrishtiInventoryKind -InventoryDue/)
    expect(agent).toMatch(/inventory_hold_until = \[int64\]\(Get-DrishtiNowSec\) \+ 3600/)
    expect(agent).toMatch(/\$delay = Get-DrishtiUnauthorisedDelaySeconds -Count \$unauthorised/)
    expect(agent).not.toMatch(/\$delay = 3600\b/)
    const at = install.indexOf('Remove-Item -LiteralPath $tokenFilePath -Force')
    expect(at).toBeGreaterThan(install.indexOf('Save-DrishtiCredential'))
    expect(src('Install-DrishtiAgent.ps1')).toMatch(/The file is deleted once the computer is enrolled/)
  })
})

describe.skipIf(!windows)('W-1 Windows side: pure functions, the same cases as the TypeScript rules (nothing installed, nothing changed)', () => {
  it('apply decisions: wait, conflict, apply, verified, drift, back-off, stopped, gave up (Get-DrishtiApplyDecision = applyDecision)', () => {
    const base: DecisionInput = { mode: 'enforced', sameVersion: true, verifiedOnce: false, attempts: 1, recentApplies: 1, lastAttemptMs: 1_000_000, nowMs: 1_000_000 + 400_000, maxAttempts: 5, backoffSec: 300, conflict: false, locked: false, matches: false }
    const cases: DecisionInput[] = [
      { ...base, locked: true, conflict: true },
      { ...base, conflict: true },
      { ...base, sameVersion: false, matches: true },
      { ...base, matches: true },
      { ...base, mode: 'default', verifiedOnce: true },
      { ...base, mode: 'enforced', verifiedOnce: true },
      { ...base, attempts: 2, nowMs: 1_000_000 + 500_000 },
      { ...base, attempts: 2, nowMs: 1_000_000 + 700_000 },
      { ...base, attempts: 5 },
      { ...base, mode: 'default', attempts: 5 },
      { ...base, lastAttemptMs: null, attempts: 0 },
      // Fix round 1 (review I-2): a verified read-back reset the consecutive count (0), but 5 applies in 24 h still stop it; 4 do not.
      { ...base, verifiedOnce: true, attempts: 0, recentApplies: 5, lastAttemptMs: null },
      { ...base, verifiedOnce: true, attempts: 0, recentApplies: 4, lastAttemptMs: null },
    ]
    const sec = (ms: number | null) => (ms === null ? -1 : ms / 1000)
    const out = lines(ps(cases.map((c) => `Get-DrishtiApplyDecision -Mode '${c.mode}' -SameVersion $${c.sameVersion} -VerifiedOnce $${c.verifiedOnce} -Attempts ${c.attempts} -RecentApplies ${c.recentApplies} -LastAttemptSec ${sec(c.lastAttemptMs)} -NowSec ${c.nowMs / 1000} -MaxAttempts ${c.maxAttempts} -BackoffSec ${c.backoffSec} -Conflict $${c.conflict} -Locked $${c.locked} -Matches $${c.matches}`)))
    const expected = cases.map(applyDecision)
    expect(expected).toEqual(['wait', 'conflict', 'apply', 'verified', 'drift', 'apply', 'backoff', 'apply', 'stopped', 'gave_up', 'apply', 'stopped', 'apply'])
    expect(out).toEqual(expected)
  })

  it('Group Policy / MDM conflicts: the same values, only for the settings the version sets', () => {
    expect(POLICY_VALUES.wallpaper.length + POLICY_VALUES.screensaver.length).toBe(15)
    const present = [POLICY_VALUES.wallpaper[0], POLICY_VALUES.screensaver[4], 'HKCU\\Software\\Something\\Else']
    const cases: [boolean, boolean][] = [[true, true], [true, false], [false, true], [false, false]]
    const out = lines(ps(cases.map(([w, s]) => `'r=' + ((Get-DrishtiPolicyConflicts -Present @(${present.map(quote).join(',')}) -Wallpaper $${w} -Screensaver $${s}) -join '|')`)))
    expect(out).toEqual(cases.map(([w, s]) => `r=${policyConflicts(present, { wallpaper: w, screensaver: s }).join('|')}`))
    // The PowerShell list is the TypeScript list, value for value.
    const listed = lines(ps(["($script:PolicyValuesWallpaper + $script:PolicyValuesScreensaver) | ForEach-Object { $_ }"]))
    expect(listed).toEqual([...POLICY_VALUES.wallpaper, ...POLICY_VALUES.screensaver])
  })

  it('read-back: only the policy\'s own staged file, style and screensaver values prove it (Test-DrishtiReadback = readbackProblem)', () => {
    const rbs = [
      goodReadback,
      { ...goodReadback, wallpaper_path: `C:\\Users\\Public\\${SHA_A.slice(1)}b.png` },
      { ...goodReadback, wallpaper_path: 'C:\\Windows\\Web\\Wallpaper\\Windows\\img0.jpg' },
      { ...goodReadback, style: 'tile' },
      { ...goodReadback, timeout_sec: 900 },
      { ...goodReadback, active: false },
      { ...goodReadback, secure: false },
    ]
    const out = lines(ps(rbs.map((rb) => `$x = Test-DrishtiReadback -Desired ${json(desired)} -Readback ${json(rb)}; if ($null -eq $x) { 'ok' } else { $x }`)))
    expect(out).toEqual(rbs.map((rb) => readbackProblem(desired, rb as never) ?? 'ok'))
    expect(out[0]).toBe('ok')
  })

  it('display styles and screensavers map to the registry values both ways; only System32 savers count', () => {
    const out = lines(ps([
      ...STYLES.map((s) => `$v = ConvertTo-DrishtiStyleValues -Style '${s}'; '${s}=' + $v.WallpaperStyle + '/' + $v.TileWallpaper + '/' + (ConvertFrom-DrishtiStyleValues -WallpaperStyle $v.WallpaperStyle -TileWallpaper $v.TileWallpaper)`),
      "'s1=' + (Get-DrishtiSaverName -ScrPath 'C:\\Windows\\System32\\Bubbles.scr' -SystemRoot 'C:\\Windows')",
      "'s2=' + (Get-DrishtiSaverName -ScrPath 'C:\\Windows\\System32\\PhotoScreensaver.scr' -SystemRoot 'C:\\Windows')",
      "'s3=' + (Get-DrishtiSaverName -ScrPath 'C:\\Users\\x\\Downloads\\Bubbles.scr' -SystemRoot 'C:\\Windows')",
      "'s4=' + (Get-DrishtiSaverName -ScrPath 'C:\\Windows\\System32\\evil.scr' -SystemRoot 'C:\\Windows')",
      "'s5=' + (Get-DrishtiSaverName -ScrPath '' -SystemRoot 'C:\\Windows')",
    ]))
    for (const s of STYLES) expect(out).toContain(`${s}=${STYLE_REGISTRY[s].style}/${STYLE_REGISTRY[s].tile}/${s}`)
    expect(out).toEqual(expect.arrayContaining(['s1=bubbles', 's2=photos', 's3=', 's4=', 's5=']))
  })

  it('sessions from query.exe: id, Active or Disc, console or remote; the user name column is dropped', () => {
    const text = [
      ' USERNAME              SESSIONNAME        ID  STATE   IDLE TIME  LOGON TIME',
      '>cashier1              console             1  Active      none   20/11/2026 09:12',
      ' manager2              rdp-tcp#3           2  Active          5  20/11/2026 10:01',
      ' trainee3                                  3  Disc           1:02  20/11/2026 08:00',
    ]
    const out = lines(ps([`$r = ConvertFrom-DrishtiQueryUser -Lines @(${text.map(quote).join(',')}); foreach ($s in $r) { [string]$s.SessionId + ':' + $s.State + ':' + $s.Kind + ':' + ($s.Keys -join ',') }`]))
    expect(out.map((l) => l.split(':').slice(0, 3).join(':'))).toEqual(['1:Active:console', '2:Active:rdp', '3:Disc:unknown'])
    for (const l of out) expect(l).not.toMatch(/cashier|manager|trainee|Name/i)
  })

  it('result files: believed only when name, owner and content name the same account; no link; small', () => {
    const sid = 'S-1-5-21-1111111111-2222222222-3333333333-1001'
    const other = 'S-1-5-21-1111111111-2222222222-3333333333-1002'
    const name = `${sid}_2_${'0'.repeat(32)}.json`
    const cases: [string, string, string, boolean, number][] = [
      [name, sid, sid, false, 300], [name, other, sid, false, 300], [name, sid, other, false, 300], [name, sid, sid, true, 300],
      [name, sid, sid, false, 99999], ['S-1-5-80-1-2-3-4-5_0_' + '0'.repeat(32) + '.json', 'S-1-5-80-1-2-3-4-5', 'S-1-5-80-1-2-3-4-5', false, 300], ['..\\x.json', sid, sid, false, 300],
    ]
    const out = lines(ps(cases.map(([f, o, c, r, s]) => `$x = Test-DrishtiResultFacts -FileName ${quote(f)} -OwnerSid '${o}' -ContentSid '${c}' -IsReparse $${r} -Size ${s}; if ($null -eq $x) { 'ok' } else { $x }`)))
    expect(out).toEqual(['ok', 'was not written by the account it names', 'speaks for another account', 'is a link', 'has an unexpected size', 'names no user account', 'has an unexpected name'])
  })

  it('a desired state is checked before use: hashes become file names, so only 64 hex characters and a known format pass', () => {
    const bad = (patch: Record<string, unknown>) => ({ ...desired, ...patch })
    const cases = [
      desired,
      bad({ wallpaper: { ...desired.wallpaper, sha256: '..\\..\\Windows\\System32\\x' } }),
      bad({ wallpaper: { ...desired.wallpaper, format: 'exe' } }),
      bad({ screensaver: { ...desired.screensaver, saver: 'custom' } }),
      bad({ screensaver: { ...desired.screensaver, timeout_sec: 5 } }),
      bad({ wallpaper: null, screensaver: null }),
      bad({ version_id: 'x' }),
      bad({ enforce: { max_attempts: 0, backoff_sec: 300 } }),
    ]
    const out = lines(ps(cases.map((c) => `$x = Test-DrishtiDesired ${json(c)}; if ($null -eq $x) { 'ok' } else { $x }`)))
    expect(out).toEqual(['ok', 'an image hash is not valid', 'an image format is not png, jpg or bmp', 'a screensaver that is not on the allow-list', 'screensaver idle time', 'nothing to set', 'no version id', 'enforce limits'])
    const need = lines(ps([`foreach ($a in (Get-DrishtiNeededAssets ${json(desired)})) { $a.Sha256.Substring(0, 4) + '.' + $a.Format }`, "try { Get-DrishtiStagedName -Sha256 '..\\x' -Format 'png' } catch { 'refused' }"]))
    expect(need).toEqual(['aaaa.png', 'bbbb.jpg', 'refused'])
  })

  it('N-2: health only inside the hold after a refused inventory; N-4: 1, 2, 4 ... hours after refused credentials, at most a day', () => {
    const out = lines(ps([
      "'a=' + (Get-DrishtiInventoryKind -InventoryDue $true -LastInventorySec -1 -HoldUntilSec 0 -NowSec 1000)",
      "'b=' + (Get-DrishtiInventoryKind -InventoryDue $true -LastInventorySec -1 -HoldUntilSec 4600 -NowSec 1000)",
      "'c=' + (Get-DrishtiInventoryKind -InventoryDue $true -LastInventorySec -1 -HoldUntilSec 4600 -NowSec 4600)",
      "'d=' + (Get-DrishtiInventoryKind -InventoryDue $false -LastInventorySec 1000 -HoldUntilSec 0 -NowSec 2000)",
      "'e=' + (Get-DrishtiInventoryKind -InventoryDue $false -LastInventorySec 1000 -HoldUntilSec 0 -NowSec 90000)",
      "'u=' + ((1..8 | ForEach-Object { Get-DrishtiUnauthorisedDelaySeconds -Count $_ }) -join ',')",
    ]))
    expect(out).toEqual(['a=inventory', 'b=health', 'c=inventory', 'd=health', 'e=inventory', 'u=3600,7200,14400,28800,57600,86400,86400,86400'])
  })

  it('the results folder rule: Users may only create files there; CREATOR OWNER is fine; anything more is a writer', () => {
    const out = lines(ps([
      "Test-DrishtiUsersCreateRule -Sid 'S-1-5-32-545' -Rights ([int64][System.Security.AccessControl.FileSystemRights]'CreateFiles, Traverse, ReadAttributes, Synchronize') -Inheritance 'None'",
      "Test-DrishtiUsersCreateRule -Sid 'S-1-5-32-545' -Rights ([int64][System.Security.AccessControl.FileSystemRights]'CreateFiles, ReadData') -Inheritance 'None'",
      "Test-DrishtiUsersCreateRule -Sid 'S-1-5-32-545' -Rights ([int64][System.Security.AccessControl.FileSystemRights]'CreateFiles') -Inheritance 'ObjectInherit'",
      "Test-DrishtiUsersCreateRule -Sid 'S-1-5-32-545' -Rights ([int64][System.Security.AccessControl.FileSystemRights]'Modify') -Inheritance 'None'",
      "Test-DrishtiUsersCreateRule -Sid 'S-1-3-0' -Rights ([int64][System.Security.AccessControl.FileSystemRights]'FullControl') -Inheritance 'ObjectInherit'",
      "Test-DrishtiUsersCreateRule -Sid 'S-1-1-0' -Rights ([int64][System.Security.AccessControl.FileSystemRights]'CreateFiles') -Inheritance 'None'",
    ]))
    expect(out).toEqual(['True', 'False', 'False', 'False', 'True', 'False'])
  })

  it('the helpers are started again: at once for a new version, then every 15 min (enforced) or hour (default)', () => {
    const out = lines(ps([
      'Get-DrishtiHelperDue -NewlyStaged $true -Mode default -LastStartSec 1000 -NowSec 1001',
      'Get-DrishtiHelperDue -NewlyStaged $false -Mode enforced -LastStartSec 1000 -NowSec 1899',
      'Get-DrishtiHelperDue -NewlyStaged $false -Mode enforced -LastStartSec 1000 -NowSec 1900',
      'Get-DrishtiHelperDue -NewlyStaged $false -Mode default -LastStartSec 1000 -NowSec 1900',
      'Get-DrishtiHelperDue -NewlyStaged $false -Mode default -LastStartSec -1 -NowSec 1900',
    ]))
    expect(out).toEqual(['True', 'False', 'True', 'False', 'True'])
  })

  it('a PowerShell 5.1 check-in body with a branding report is exactly what the server accepts (strict schema)', () => {
    const sid = 'S-1-5-21-1111111111-2222222222-3333333333-1001'
    const out = ps([
      `$s = [ordered]@{ sid = '${sid}'; session_id = 2; session_kind = 'rdp'; state = 'configuration_verified'; drift = $false; attempts = 1; observed_at = '2026-11-20T10:00:05Z'; readback = ${json(goodReadback)} }`,
      `$w = [ordered]@{ sid = 'S-1-5-21-1111111111-2222222222-3333333333-1002'; session_id = 3; session_kind = 'unknown'; state = 'waiting_for_login'; observed_at = '2026-11-20T10:00:05Z' }`,
      `$rep = New-DrishtiBrandingReport -VersionId '${desired.version_id}' -EndpointState 'staged' -EndpointReason '' -Sessions @($s, $w) -ObservedAt '2026-11-20T10:00:06Z'`,
      "$b = New-DrishtiCheckinBody -JournalId '0b9f3d1e-0000-4000-8000-000000000001' -Seq 9 -Kind 'health' -Document '' -SentAt '2026-11-20T10:00:06Z' -BrandingReport $rep",
      "'b64=' + [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($b))",
    ])
    const body = JSON.parse(Buffer.from(/b64=(\S+)/.exec(out)![1], 'base64').toString('utf8'))
    const parsed = checkinRequest.safeParse(body)
    expect(parsed.success, JSON.stringify(parsed.error?.issues ?? [])).toBe(true)
    expect(body.branding_report.sessions).toHaveLength(2)
    expect(body.branding_report.sessions[0].readback).toEqual(goodReadback)
  })
})

describe('W-1 fix round 1: static rules', () => {
  const helper = code('Drishti-UserHelper.ps1')
  const agent = code('Drishti-Agent.ps1')
  it('I-1: drift is never reported as verified, and with the CURRENT read-back (no stored read-back is ever sent)', () => {
    expect(helper).toMatch(/'drift' \{ \$result\.State = 'applied_awaiting_verification'; \$result\.Drift = \$true/)
    expect(helper).not.toMatch(/verified_readback/)
  })
  it('I-2 / M-11: a verified read-back resets the count; a try is remembered before the write', () => {
    expect(helper).toMatch(/'verified' \{[^}]*\$memory\.attempts = 0/)
    expect(helper).toMatch(/if \(\$null -eq \$why\) \{ \$memory\.verified_once = \$true; \$memory\.attempts = 0/)
    const apply = helper.slice(helper.indexOf("'apply' {"))
    expect(apply.indexOf('Write-DrishtiFileAtomic -Path $statePath')).toBeLessThan(apply.indexOf('Invoke-DrishtiApply -Policy $policy'))
    expect(helper).toMatch(/-RecentApplies \(@\(\$memory\.applies\)\.Count\)/)
  })
  it('I-4: only a staged file name or "other" leaves the session as a path', () => {
    expect(helper).toMatch(/wallpaper_path = \(ConvertTo-DrishtiSafePath \$path\)/)
  })
  it('C-1: every report entry is rebuilt and checked before it is sent; one that fails is forgotten; a refused report pauses reports', () => {
    expect(agent).toMatch(/\$item = ConvertTo-DrishtiSessionItem -Item \$b\.sessions\[\$sid\] -Sid \$sid/)
    expect(agent).toMatch(/if \(\$null -eq \$item\) \{\s+\$b\.sessions\.Remove\(\$sid\)/)
    // Fix round 2: forget-and-pause only when the server took the check-in WITHOUT the report (see the round-2 rules below).
    expect(agent).toMatch(/report_paused_until = \(Get-DrishtiNowSec\) \+ 86400/)
    // M-8: the document is fitted to what the report leaves.
    // F-1: minus the fleet part too.
    expect(agent).toMatch(/Get-DrishtiSendableDocument -Document \$Document -MaxBytes \(240000 - \(Get-DrishtiReportBytes \$BrandingReport\) - \$fleetBytes\)/)
  })
  it('I-5 / M-9: the agent declares the branding feature; a helper task that cannot start is logged', () => {
    // Fix round 2 (re-review N-1): as a request header, never a body field.
    // F-1: 'branding,fleet' (the fleet agent declares both).
    expect(code('Drishti.Agent.Common.ps1')).toMatch(/'X-Drishti-Features' = 'branding,fleet'/)
    expect(agent).toMatch(/\$why = Start-DrishtiUserHelpers/)
    expect(code('Drishti.Agent.Branding.ps1')).toMatch(/is not registered \(reinstall the agent\)/)
  })
})

describe.skipIf(!windows)('W-1 fix round 1: report entries on the PowerShell side (pure functions)', () => {
  const sid = 'S-1-5-21-1111111111-2222222222-3333333333-1001'
  const nowSec = Math.floor(Date.parse('2026-11-20T12:00:00Z') / 1000)
  const item = (o: Record<string, unknown>) => json({ state: 'configuration_verified', session_id: 2, session_kind: 'console', observed_at: '2026-11-20T11:59:00Z', attempts: 1, ...o })
  const run = (o: Record<string, unknown>, extra = '') => `$x = ConvertTo-DrishtiSessionItem -Item ${item(o)} -Sid '${sid}' -NowSec ${nowSec}${extra}; if ($null -eq $x) { 'null' } else { 'b64=' + [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes(($x | ConvertTo-Json -Compress -Depth 5))) }`
  const decode = (l: string) => (l === 'null' ? null : JSON.parse(Buffer.from(l.slice(4), 'base64').toString('utf8')))

  it('C-1: a poison entry (session id "x", unknown state, unreal time, future time) is null; a good one is rebuilt to the schema, extra fields gone', () => {
    const out = lines(ps([
      run({ session_id: 'x' }), run({ state: 'owned' }), run({ observed_at: '2026-02-30T10:00:00Z' }), run({ observed_at: '2030-01-01T00:00:00Z' }),
      `$x = ConvertTo-DrishtiSessionItem -Item ${item({})} -Sid 'cashier1' -NowSec ${nowSec}; if ($null -eq $x) { 'null' } else { 'kept' }`,
      run({ readback: { wallpaper_path: `C:\\Users\\priya.sharma\\Pictures\\${'x'.repeat(600)}.jpg`, style: 'fill', saver: 'evil', timeout_sec: 'ten', secure: true, active: 'maybe', extra: 1 }, reason: 'r'.repeat(900), user_name: 'priya' }),
    ]))
    expect(out.slice(0, 5)).toEqual(['null', 'null', 'null', 'null', 'null'])
    const good = decode(out[5])
    expect(good.readback).toEqual({ wallpaper_path: 'other', style: 'fill', saver: null, timeout_sec: null, secure: true, active: null })
    expect(good.reason).toHaveLength(500)
    expect('user_name' in good).toBe(false)
    expect(JSON.stringify(good)).not.toMatch(/priya/)
  })

  it('I-4: a staged path leaves as <sha256>.<ext> only; any other path as "other"', () => {
    const out = lines(ps([
      `ConvertTo-DrishtiSafePath 'C:\\ProgramData\\Drishti\\Agent\\assets\\${SHA_A}.png'`, "ConvertTo-DrishtiSafePath 'C:\\Users\\priya.sharma\\Pictures\\me.jpg'",
      "if ($null -eq (ConvertTo-DrishtiSafePath $null)) { 'null' }",
    ]))
    expect(out).toEqual([`${SHA_A}.png`, 'other', 'null'])
  })

  it('I-5: an account not signed in now whose last result is over 12 hours old is reported as waiting for its next sign-in', () => {
    const out = lines(ps([
      run({ state: 'applied_awaiting_verification', observed_at: '2026-11-19T20:00:00Z' }, ' -Present $false'),
      run({ state: 'applied_awaiting_verification', observed_at: '2026-11-20T11:00:00Z' }, ' -Present $false'),
      run({ state: 'applied_awaiting_verification', observed_at: '2026-11-19T20:00:00Z' }, ' -Present $true'),
    ])).map(decode)
    expect(out.map((x) => x.state)).toEqual(['waiting_for_login', 'applied_awaiting_verification', 'applied_awaiting_verification'])
    expect(out[0].readback).toBeUndefined()
  })
})
// Fix round 2 (re-review N-1): the E-1 server's check-in schema exactly as it was at 0296070 (lib/agent/protocol.ts): strict, no
// `features`, no `branding_report`. A W-1 agent must still be accepted by it after a web-app rollback.
const e1CheckinRequest = z.strictObject({
  protocol: z.literal(1),
  journal_id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
  seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  agent_version: z.string().regex(/^[0-9A-Za-z.+-]{1,32}$/),
  sent_at: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/).optional(),
  telemetry: z.strictObject({ kind: z.enum(['inventory', 'health']), sha256: z.string().regex(/^[0-9a-f]{64}$/), document: z.string().min(2).max(256 * 1024) }).optional(),
})

describe('W-1 fix round 2: an older (E-1) server still takes a W-1 agent\'s check-ins (static rules)', () => {
  it('N-1: the capability is a request header, never a body field; a 400 with a report is retried once without the report', () => {
    const common = code('Drishti.Agent.Common.ps1')
    expect(common).toMatch(/\$headers = @\{ 'X-Drishti-Features' = 'branding,fleet' \}/)
    expect(common).not.toMatch(/\$body\['features'\]/)
    const send = code('Drishti-Agent.ps1').slice(code('Drishti-Agent.ps1').indexOf('function Send-DrishtiOutbox'))
    expect(send).toMatch(/if \(\$r\.Status -eq 400\) \{\s+\$bare = Remove-DrishtiBrandingReport -Json \$json/)
    expect(send).toMatch(/if \(\$r2\.Status -eq 200\) \{\s+\$script:brand\.sessions = @\{\}\s+\$script:brand\.report_paused_until/)
    // M-R2: the pause happens only when the server took the check-in WITHOUT the report (the old unconditional pause is gone).
    expect(send).not.toMatch(/\.Contains\('"branding_report"'\)/)
  })
  it('M-R1, M-R4: results counted per real owner; a busy image server leaves the PC downloading, not failed', () => {
    const br = code('Drishti.Agent.Branding.ps1')
    expect(br).toMatch(/if \(\$owner -ne \$x\.Name\.Substring\(0, \$x\.Name\.IndexOf\('_'\)\)\)/)
    expect(br).toMatch(/\$perOwner\[\$owner\] \+= , \$x/)
    expect(br).toMatch(/if \(@\(0, 429, 502, 503, 504\) -contains \$status\) \{ return @\{ State = 'downloading'/)
  })
})

describe.skipIf(!windows)('W-1 fix round 2: the E-1 schema accepts the W-1 agent\'s bodies (PowerShell 5.1 built)', () => {
  it('N-1: a W-1 body without a report passes the E-1 strict schema; with a report it does not, and the retry body (report removed) does, document unchanged', () => {
    const sid = 'S-1-5-21-1111111111-2222222222-3333333333-1001'
    const out = ps([
      "$doc = '{\"collected_at\":\"2026-11-20T10:00:00Z\",\"name\":\"Gr' + [char]0x00FC + 'n <b> & \\\"q\\\"\"}'",
      "$plain = New-DrishtiCheckinBody -JournalId '0b9f3d1e-0000-4000-8000-000000000001' -Seq 3 -Kind 'health' -Document $doc -SentAt '2026-11-20T10:00:06Z'",
      `$rep = New-DrishtiBrandingReport -VersionId '${desired.version_id}' -EndpointState 'staged' -EndpointReason '' -Sessions @([ordered]@{ sid = '${sid}'; session_id = 1; session_kind = 'console'; state = 'staged'; observed_at = '2026-11-20T10:00:05Z' }) -ObservedAt '2026-11-20T10:00:06Z'`,
      "$with = New-DrishtiCheckinBody -JournalId '0b9f3d1e-0000-4000-8000-000000000001' -Seq 4 -Kind 'health' -Document $doc -SentAt '2026-11-20T10:00:06Z' -BrandingReport $rep",
      '$bare = Remove-DrishtiBrandingReport -Json $with',
      "'none=' + ($null -eq (Remove-DrishtiBrandingReport -Json $plain))",
      "foreach ($p in @(@('plain', $plain), @('with', $with), @('bare', $bare))) { $p[0] + '=' + [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($p[1])) }",
    ])
    const get = (k: string) => JSON.parse(Buffer.from(new RegExp(`^${k}=(\\S+)`, 'm').exec(out)![1], 'base64').toString('utf8'))
    const plain = get('plain')
    const withReport = get('with')
    const bare = get('bare')
    expect(e1CheckinRequest.safeParse(plain).success).toBe(true)
    expect(e1CheckinRequest.safeParse(withReport).success).toBe(false)
    expect(e1CheckinRequest.safeParse(bare).success).toBe(true)
    expect(bare.telemetry.document).toBe(withReport.telemetry.document)
    expect(bare.telemetry.sha256).toBe(withReport.telemetry.sha256)
    expect(out).toMatch(/none=True/)
    // And the W-1 server takes all three.
    for (const b of [plain, withReport, bare]) expect(checkinRequest.safeParse(b).success).toBe(true)
  })
})