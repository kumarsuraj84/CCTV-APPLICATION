// P5.4 brief items 1, 2 and 4: the Windows deployment scripts (deploy/windows) checked WITHOUT touching this computer's services,
// accounts, firewall, scheduled tasks or registry: the PowerShell parser on every script, the review rules PSScriptAnalyzer would
// apply (it is not installed here and nothing is installed for this), and the dry runs (-WhatIf / -DryRun) of the install, the update
// with its roll back, and the retention of backups. Every run uses a scratch configuration under the system temp folder.
// P5.4 fix round 3 and re-review 3 m-f (the owner's antivirus), exactly what this default file does: it writes no script or program
// file (only .psd1 and other data files, a made-up CA certificate among them, and plain folders under the temp folder), compiles nothing, runs no icacls, takeown, sc, mklink or
// whoami, makes no junction or hard link, grants nobody, and never uses -ExecutionPolicy Bypass, -EncodedCommand or Invoke-Expression.
// PowerShell reads its commands from standard input (-Command -) and parses, plans (-WhatIf / -DryRun), reads, or runs the pure
// decisions on made-up data with fake providers. A dry run may create its own scratch folders; nothing here changes an access list.
// The behaviour on the real file system (locks, junctions, hard links, the service host) is the lab suite: tests/windows-lab (opt-in,
// DRISHTI_WINDOWS_LAB=1, run on the production server before the install). Elsewhere in the default run, the integration backup test
// lets backup.ps1 lock its own new folders under the temp folder through .NET (no icacls), and execSync starts cmd.exe as its shell.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const ROOT = path.resolve(__dirname, '../..')
const WIN = path.join(ROOT, 'deploy', 'windows')
const windows = process.platform === 'win32'
const scripts = (dir = WIN): string[] =>
  readdirSync(dir).flatMap((f) => (statSync(path.join(dir, f)).isDirectory() ? scripts(path.join(dir, f)) : f.endsWith('.ps1') ? [path.join(dir, f)] : []))
const TOP = ['drishti-services.ps1', 'update.ps1', 'backup.ps1', 'restore.ps1']

let dir = ''
let config = ''
// DW-2 security round: a remote Direct server needs Database.CaFile (verify-full); a made-up CA certificate (a data file, never used
// for a connection here: no connection is made).
let caFile = ''
const quote = (s: string) => `'${s.replace(/'/g, "''")}'`
/** Runs one repo script with its arguments, the command given on standard input (no script file written, no policy switch). */
const ps = (script: string, args: string[], pre = '') => {
  const call = `& ${quote(path.join(WIN, script))} ${args.map((a) => (a.startsWith('-') ? a : quote(a))).join(' ')}`
  const input = `${pre}try { ${call}; exit $LASTEXITCODE } catch { [Console]::Error.WriteLine(($_ | Out-String)); exit 1 }`
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], { input, encoding: 'utf8', timeout: 120_000 })
  return { status: r.status, out: `${r.stdout}\n${r.stderr}` }
}
/** Commands for one PowerShell process that dot-sources the shared library (read from standard input; nothing written). */
const psCommon = (lines: string[]) => {
  const input = [`. ${quote(path.join(WIN, 'lib', 'Drishti.Common.ps1'))}`, ...lines].join('\r\n')
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], { input, encoding: 'utf8', timeout: 120_000 })
  return `${r.stdout}\n${r.stderr}`
}
/** PowerShell wraps a long error at the console width: compare messages with the whitespace collapsed. */
const flat = (s: string) => s.replace(/\s+/g, ' ')
const order = (text: string, parts: string[]) => {
  let at = -1
  for (const p of parts) {
    const i = text.indexOf(p, at + 1)
    expect(i, `"${p}" after position ${at}`).toBeGreaterThan(at)
    at = i
  }
}

beforeAll(() => {
  if (!windows) return
  dir = mkdtempSync(path.join(os.tmpdir(), 'drishti-scripts-'))
  config = path.join(dir, 'drishti.config.psd1')
  caFile = path.join(dir, 'db-ca.crt')
  writeFileSync(caFile, '-----BEGIN CERTIFICATE-----\nnot a real certificate\n-----END CERTIFICATE-----\n')
  writeFileSync(config, [
    '@{',
    `  InstallRoot = '${dir}\\Drishti'; ConfigDir = '${dir}\\Drishti\\config'; DataDir = '${dir}\\data'; LogDir = '${dir}\\logs'; BackupDir = '${dir}\\backups'`,
    `  NodeExe = 'C:\\Program Files\\nodejs\\node.exe'; Go2rtcExe = '${dir}\\Drishti\\go2rtc\\go2rtc.exe'`,
    "  Services = @('DrishtiGo2rtc', 'DrishtiWorker', 'DrishtiGateway', 'DrishtiWeb')",
    "  Database = @{ Mode = 'Direct'; PgBin = 'C:\\pg\\bin'; Host = '127.0.0.1'; Port = 5432; User = 'postgres'; Name = 'postgres'; PasswordEnv = 'DRISHTI_DB_PASSWORD' }",
    "  MigrationMode = 'DbUrl'",
    `  VaultKey = @{ Mode = 'File'; Path = 'C:\\pg\\pgsodium_root.key'; KeyBackupDir = '${dir}\\keys' }`,
    '  Retention = @{ Days = 30; KeepAtLeast = 3 }',
    '}',
  ].join('\r\n'))
})
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
})

describe.skipIf(!windows)('Windows deployment scripts (P5.4; nothing installed, nothing changed)', () => {
  it('every script parses with the PowerShell parser', () => {
    const files = scripts()
    // DW-2: plus the Supabase Auth build script (deploy/windows/auth; parsed here, never run by the tests).
    expect(files.map((f) => path.basename(f)).sort()).toEqual(['Drishti.Common.ps1', 'build-auth.ps1', ...TOP].sort())
    const list = files.map((f) => `'${f.replace(/'/g, "''")}'`).join(',')
    const cmd = `$n=0; foreach ($f in @(${list})) { $t=$null; $e=$null; [System.Management.Automation.Language.Parser]::ParseFile($f,[ref]$t,[ref]$e) | Out-Null; foreach ($x in $e) { $n++; Write-Output "$f $($x.Extent.StartLineNumber): $($x.Message)" } }; Write-Output "errors=$n"`
    // Parsing only (nothing runs), one process for every script, the command on standard input.
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], { input: cmd, encoding: 'utf8' })
    expect(r.stdout.trim().split(/\r?\n/).at(-1), r.stdout).toBe('errors=0')
  })

  it('review rules (what PSScriptAnalyzer would flag): ShouldProcess, stop on errors, no Invoke-Expression, no plain-text secrets, no $args', () => {
    for (const f of scripts()) {
      const t = readFileSync(f, 'utf8')
      const name = path.basename(f)
      expect(t, name).not.toMatch(/Invoke-Expression|\biex\b/i)
      expect(t, name).not.toMatch(/ConvertTo-SecureString[^\n]*-AsPlainText/i)
      expect(t, name).not.toMatch(/^\s*\$args\s*=/m) // PSAvoidAssignmentToAutomaticVariable
      expect(t, name).not.toMatch(/password\s*=\s*['"][^'"$<]/i)
      expect(t, name).not.toMatch(/Write-(Output|Host)[^\n]*\$env:[A-Z_]*(SECRET|PASSWORD|KEY)/i)
      if (TOP.includes(name)) {
        expect(t, name).toMatch(/\[CmdletBinding\(SupportsShouldProcess = \$true\)\]/)
        expect(t, name).toMatch(/\$ErrorActionPreference = 'Stop'/)
        expect(t, name).toMatch(/\[switch\]\$DryRun/)
        expect(t, name).toMatch(/\.SYNOPSIS/)
      }
    }
    const example = readFileSync(path.join(WIN, 'drishti.config.example.psd1'), 'utf8')
    expect(example).not.toMatch(/Password\s*=/)
    expect(example).toMatch(/PasswordEnv\s*=\s*'DRISHTI_DB_PASSWORD'/)
    // Review M-11: well-known SIDs, never the localised names, in every icacls grant.
    for (const f of scripts()) expect(readFileSync(f, 'utf8'), path.basename(f)).not.toMatch(/['"](Administrators|SYSTEM):/)
    // Re-review M-new-6: no tool taken from PATH (a nightly SYSTEM task runs these): the Windows tools by full path, docker, git, npm
    // and npx from the configuration.
    for (const f of scripts()) {
      const code = readFileSync(f, 'utf8').split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n')
      expect(code, path.basename(f)).not.toMatch(/-FilePath '(icacls|robocopy|sc|cmd|takeown|npm|npx)\.(exe|cmd)'|& (icacls|robocopy|sc|cmd|takeown|powershell)\.exe |& (docker|git) |FileName = 'docker'/)
    }
  })

  // P5.4 fix round 3: the rules behind the locks, the retention and the update, on made-up data (one PowerShell process; it changes
  // nothing and reads no folder). The same rules on the real file system: tests/windows-lab.
  describe('the decisions, on made-up data', () => {
    let out = ''
    const line = (key: string) => (new RegExp(`^${key}=(.*)$`, 'm').exec(out)?.[1] ?? '<missing>').trim()
    beforeAll(() => {
      out = psCommon([
        // Write and read rights, owners, secrets (review C-2, N-1).
        "$s = @(Find-DrishtiAclProblems -Rules @([pscustomobject]@{Sid='S-1-5-32-545';Rights='Modify';Type='Allow'}, [pscustomobject]@{Sid='S-1-5-11';Rights=-536805376;Type='Allow'}, [pscustomobject]@{Sid='S-1-5-11';Rights='ReadAndExecute';Type='Allow'}, [pscustomobject]@{Sid='S-1-5-18';Rights='FullControl';Type='Allow'}, [pscustomobject]@{Sid='S-1-5-32-545';Rights='Modify';Type='Deny'}, [pscustomobject]@{Sid='S-1-5-80-1';Rights='Modify';Type='Allow'}) -AllowedSids @('S-1-5-80-1'))",
        '"synthetic=$($s.Count)"',
        "$o = @(Find-DrishtiAclProblems -Owner 'S-1-5-21-1-2-3-1001' -Rules @([pscustomobject]@{Sid='S-1-5-32-545';Rights='Read';Type='Allow'}, [pscustomobject]@{Sid='S-1-5-80-7';Rights='Read';Type='Allow'}) -Secret -ReaderSids @('S-1-5-80-7'))",
        '"secret=$($o -join \' | \')"',
        '"admins-owner=$(@(Find-DrishtiAclProblems -Owner \'S-1-5-32-544\' -Rules @()).Count)"',
        // The tree below a folder (review 2 N-3): only the checked app\\current may be a link; a hard link refuses; an unreadable item too.
        "$tree = @([pscustomobject]@{Path='C:\\D\\app\\current';IsDirectory=$true;IsReparse=$true;IsHardLink=$false;Error=$null}, [pscustomobject]@{Path='C:\\D\\app\\releases\\b1\\evil';IsDirectory=$true;IsReparse=$true;IsHardLink=$false;Error=$null}, [pscustomobject]@{Path='C:\\D\\logs\\x.log';IsDirectory=$false;IsReparse=$false;IsHardLink=$true;Error=$null}, [pscustomobject]@{Path='C:\\D\\bin\\host.exe';IsDirectory=$false;IsReparse=$false;IsHardLink=$false;Error=$null}, [pscustomobject]@{Path='C:\\D\\locked';IsDirectory=$true;IsReparse=$false;IsHardLink=$false;Error='cannot be read'})",
        "$tp = @(Get-DrishtiTreeProblems -Entries $tree -AllowedLinks @('C:\\D\\app\\current'))",
        '"tree=$($tp -join \' | \')"',
        '"tree-none=$(@(Get-DrishtiTreeProblems -Entries @($tree[3])).Count)"',
        // Rebuild rules: an own entry, a protected list or another owner needs a reset; a plain inherited item does not.
        '"reset=$((Test-DrishtiNeedsReset -ExplicitRules 1 -Protected $false -Owner \'S-1-5-32-544\' -WantedOwner \'S-1-5-32-544\')),$((Test-DrishtiNeedsReset -ExplicitRules 0 -Protected $true -Owner \'x\' -WantedOwner \'\')),$((Test-DrishtiNeedsReset -ExplicitRules 0 -Protected $false -Owner \'S-1-5-21-9\' -WantedOwner \'S-1-5-32-544\')),$((Test-DrishtiNeedsReset -ExplicitRules 0 -Protected $false -Owner \'S-1-5-21-9\' -WantedOwner \'\'))"',
        // Owners of a folder that existed already: SYSTEM, Administrators, TrustedInstaller (and the operator in tests) only.
        '"owners=$((Test-DrishtiTrustedOwner -Owner \'S-1-5-18\')),$((Test-DrishtiTrustedOwner -Owner \'S-1-5-32-544\')),$((Test-DrishtiTrustedOwner -Owner \'S-1-5-21-1-2-3-1001\')),$((Test-DrishtiTrustedOwner -Owner \'S-1-5-21-1-2-3-1001\' -Operator @(\'S-1-5-21-1-2-3-1001\')))"',
        // The one link update.ps1 makes: a junction to a folder directly under app\\releases.
        "$rel = 'C:\\D\\app\\releases'",
        '"link=$((Test-DrishtiReleaseLink -IsJunction $true -Target \'C:\\D\\app\\releases\\b1\' -ReleasesDir $rel -TargetIsPlainFolder $true)),$((Test-DrishtiReleaseLink -IsJunction $true -Target \'\\??\\C:\\D\\app\\releases\\b1\' -ReleasesDir $rel -TargetIsPlainFolder $true)),$((Test-DrishtiReleaseLink -IsJunction $true -Target \'C:\\\' -ReleasesDir $rel -TargetIsPlainFolder $true)),$((Test-DrishtiReleaseLink -IsJunction $true -Target \'C:\\D\\app\\releases\\b1\\sub\' -ReleasesDir $rel -TargetIsPlainFolder $true)),$((Test-DrishtiReleaseLink -IsJunction $false -Target \'C:\\D\\app\\releases\\b1\' -ReleasesDir $rel -TargetIsPlainFolder $true)),$((Test-DrishtiReleaseLink -IsJunction $true -Target \'C:\\D\\app\\releases\\b1\' -ReleasesDir $rel -TargetIsPlainFolder $false))"',
        // Retention (review I-6): only folders the backup made; a link is never a candidate; a candidate holding a link is kept.
        "$now = [datetime]'2026-10-23T06:00:00'",
        "$f = @([pscustomobject]@{Name='20261022-020000-nightly';IsReparse=$false;ManifestKind='drishti-backup';HasReparseBelow=$false}, [pscustomobject]@{Name='20260901-020000-nightly';IsReparse=$false;ManifestKind='drishti-backup';HasReparseBelow=$false}, [pscustomobject]@{Name='20260902-020000-nightly';IsReparse=$false;ManifestKind='drishti-backup';HasReparseBelow=$true}, [pscustomobject]@{Name='20260801-020000-trap';IsReparse=$true;ManifestKind=$null;HasReparseBelow=$false}, [pscustomobject]@{Name='20260701-020000-other';IsReparse=$false;ManifestKind='something-else';HasReparseBelow=$false}, [pscustomobject]@{Name='my-folder';IsReparse=$false;ManifestKind='drishti-backup';HasReparseBelow=$false})",
        '"retention=$((Get-DrishtiRetentionPlan -Folders $f -Days 30 -Keep 1 -Now $now | Sort-Object Name | ForEach-Object { $_.Name + \':\' + $_.Action }) -join \' \')"',
        // The update verdict (final review C-I5): only a broken release rolls back.
        "$v = { param($h) $r = Get-DrishtiReleaseVerdictFrom @h; $r.Verdict + ':' + ($r.Reasons -join ' / ') }",
        '"verdict-ok=$(& $v @{ VersionAnswered = $true; GatewayChecked = $true; GatewayAnswered = $true; DbLevel = \'20261021000047\'; Expected = \'20261021000047\'; PublicStatus = \'ok\' })"',
        '"verdict-env=$(& $v @{ VersionAnswered = $true; GatewayChecked = $true; GatewayAnswered = $true; DbLevel = \'20261021000047\'; Expected = \'20261021000047\'; PublicStatus = \'degraded\' })"',
        '"verdict-version=$(& $v @{ VersionAnswered = $false; BuildId = \'b9\'; GatewayChecked = $false; DbLevel = \'20261021000047\'; Expected = \'20261021000047\'; PublicStatus = \'ok\' })"',
        '"verdict-service=$(& $v @{ VersionAnswered = $true; NotRunning = @(\'DrishtiWeb\'); GatewayChecked = $true; GatewayAnswered = $false; DbLevel = \'20261021000046\'; Expected = \'20261021000047\'; PublicStatus = \'degraded\' })"',
        // The virtual account SIDs, computed from the service name before the service exists (as sc.exe showsid prints them; the
        // values were compared with sc.exe once and are kept here; the lab suite compares again on the server).
        '"sid-ti=$(Get-DrishtiServiceSid -ServiceName TrustedInstaller)"',
        '"sid-spooler=$(ConvertTo-DrishtiSid \'NT SERVICE\\Spooler\')"',
        '"sid-web=$(ConvertTo-DrishtiSid \'NT SERVICE\\DrishtiWeb\')"',
        '"sid-case=$(Get-DrishtiServiceSid -ServiceName drishtiweb)"',
      ])
    })

    it('write rights, owners and secret readers', () => {
      expect(line('synthetic'), out).toBe('2')
      expect(line('secret')).toBe('the owner is S-1-5-21-1-2-3-1001, not SYSTEM, the Administrators or TrustedInstaller (an owner may always change the rules) | S-1-5-32-545 may read a secret (rights 0x00020089)')
      expect(line('admins-owner')).toBe('0')
    })

    it('a link other than the checked app\\current, a hard link and an unreadable item refuse a lock; a plain file does not', () => {
      expect(line('tree')).toBe('C:\\D\\app\\releases\\b1\\evil: a junction or link the installation did not make (not followed) | C:\\D\\logs\\x.log: has more than one name, a hard link (not changed) | C:\\D\\locked: cannot be read')
      expect(line('tree-none')).toBe('0')
    })

    it('rebuild rules and trusted owners', () => {
      expect(line('reset')).toBe('True,True,True,False')
      expect(line('owners')).toBe('True,True,False,True')
    })

    it('app\\current is trusted only as a junction to a folder directly under app\\releases', () => {
      expect(line('link')).toBe('True,True,False,False,False,False')
    })

    it('retention: only folders the backup made; old ones beyond the newest go; a link or a folder holding one is never removed', () => {
      expect(line('retention')).toBe('20260701-020000-other:ignore 20260801-020000-trap:skip-link 20260901-020000-nightly:remove 20260902-020000-nightly:keep-link 20261022-020000-nightly:keep my-folder:ignore')
    })

    it('the update verdict: a server problem keeps the release; a release that does not answer, a stopped service or a missing migration rolls back', () => {
      expect(line('verdict-ok')).toBe('ok:')
      expect(line('verdict-env')).toBe('environment:the public health says degraded')
      expect(line('verdict-version')).toBe('release:/api/version did not answer with build b9')
      expect(line('verdict-service')).toMatch(/^release:DrishtiWeb is not running .* \/ the gateway does not answer its \/g\/health \/ the database is at 20261021000046, the release needs 20261021000047$/)
    })

    it('the virtual account SIDs from the service name (SHA-1 of the upper-case name), also for a service that does not exist yet', () => {
      expect(line('sid-ti')).toBe('S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464') // TrustedInstaller, well known
      expect(line('sid-spooler')).toBe('S-1-5-80-3951239711-1671533544-1416304335-3763227691-3930497994') // sc.exe showsid Spooler
      expect(line('sid-web')).toBe('S-1-5-80-22909492-60703657-1105579311-46060339-2887122739') // sc.exe showsid DrishtiWeb (not installed)
      expect(line('sid-case')).toBe(line('sid-web'))
    })
  })

  // P5.4 fix round 4 (re-review 3 N-4, N-5, m-b): the lock's walk and reset, the allowed link, the services a repair must stop and
  // the database outage after an update, decided on made-up data with fake providers (nothing on disk is read or changed).
  describe('round 4 decisions, with fake providers', () => {
    let out = ''
    const line = (key: string) => (new RegExp(`^${key}=(.*)$`, 'm').exec(out)?.[1] ?? '<missing>').trim()
    beforeAll(() => {
      out = psCommon(String.raw`
# N-5: the one link the installation makes, as Audit, Status and the plan see it.
"allowed=$(@(Get-DrishtiAllowedLinks -InstallRoot 'C:\Drishti\') -join ',')"
"links=$(@(Get-DrishtiLinkProblems -Links @('C:\Drishti\app\current', 'C:\DRISHTI\APP\CURRENT\', 'C:\Drishti\logs\DrishtiWeb\evil') -Allowed (Get-DrishtiAllowedLinks -InstallRoot 'C:\Drishti')) -join ' | ')"
"planlinks=$(@((Get-DrishtiAclPlan -Config @{ InstallRoot = 'C:\Drishti'; ConfigDir = 'C:\Drishti\config'; DataDir = 'C:\Drishti\data'; LogDir = 'C:\Drishti\logs'; BackupDir = 'D:\B'; Go2rtcExe = '' } -Definitions @())[0].AllowedLinks) -join ',')"
# N-4 (b): every walked item's owner, not only the top folder's.
$tree = @([pscustomobject]@{Path='C:\D\app\a';IsDirectory=$true;IsReparse=$false;IsHardLink=$false;Error=$null;Owner='S-1-5-32-544'}, [pscustomobject]@{Path='C:\D\app\a\deep\x.js';IsDirectory=$false;IsReparse=$false;IsHardLink=$false;Error=$null;Owner='S-1-5-21-1-2-3-1001'}, [pscustomobject]@{Path='C:\D\app\svc.log';IsDirectory=$false;IsReparse=$false;IsHardLink=$false;Error=$null;Owner='S-1-5-80-7'}, [pscustomobject]@{Path='C:\D\app\b';IsDirectory=$true;IsReparse=$false;IsHardLink=$false;Error=$null;Owner='S-1-5-18'})
"owners=$(@(Get-DrishtiTreeProblems -Entries $tree -TrustedOwners @('S-1-5-80-7')) -join ' | ')"
# N-4 (c): just before each change, nothing between the root and the item may have become a link. The fake file system changes under
# the reset: resetting C:\D\a swaps C:\D\b for a junction (as a service or an owner below could).
$global:fs = @{ 'C:\D' = 'Directory'; 'C:\D\a' = 'Directory'; 'C:\D\a\f.txt' = 'Archive'; 'C:\D\b' = 'Directory'; 'C:\D\b\g.txt' = 'Archive'; 'C:\D\c.txt' = 'Archive' }
$global:changed = New-Object System.Collections.Generic.List[string]
$provider = @{ GetAttributes = { param($p) if ($global:fs.ContainsKey($p)) { [IO.FileAttributes]$global:fs[$p] } else { $null } }; NeedsReset = { param($e, $owner) $e.Path -ne 'C:\D\c.txt' }; Reset = { param($e, $owner) $global:changed.Add($e.Path); if ($e.Path -eq 'C:\D\a') { $global:fs['C:\D\b'] = 'Directory, ReparsePoint' } } }
$walked = @('C:\D\a', 'C:\D\a\f.txt', 'C:\D\b', 'C:\D\b\g.txt', 'C:\D\c.txt') | ForEach-Object { [pscustomobject]@{ Path = $_; IsDirectory = -not $_.EndsWith('.txt'); IsReparse = $false; IsHardLink = $false; Error = $null; Owner = 'S-1-5-32-544' } }
$r = Invoke-DrishtiTreeReset -Entries $walked -Root 'C:\D' -OwnerSid 'S-1-5-32-544' -Provider $provider
"reset-changed=$($global:changed -join ',')"
"reset-skipped=$(@($r.Problems) -join ' | ')"
"inside=$((Test-DrishtiPathStillInside -Path 'C:\D\a\f.txt' -Root 'C:\D' -GetAttributes $provider.GetAttributes)),$((Test-DrishtiPathStillInside -Path 'C:\D\b\g.txt' -Root 'C:\D' -GetAttributes $provider.GetAttributes)),$((Test-DrishtiPathStillInside -Path 'C:\E\x' -Root 'C:\D' -GetAttributes $provider.GetAttributes)),$((Test-DrishtiPathStillInside -Path 'C:\D\gone' -Root 'C:\D' -GetAttributes $provider.GetAttributes))"
# N-4 (a): folders a service may write are locked themselves only (never walked); every other folder is walked without the planned
# folders below it (each has its own walk: nothing is walked twice).
$plan = @([pscustomobject]@{ Path = 'C:\D'; Modify = @() }, [pscustomobject]@{ Path = 'C:\D\app'; Modify = @() }, [pscustomobject]@{ Path = 'C:\D\logs'; Modify = @() }, [pscustomobject]@{ Path = 'C:\D\logs\DrishtiWeb'; Modify = @('NT SERVICE\DrishtiWeb') }, [pscustomobject]@{ Path = 'C:\D\data\caddy'; Modify = @('NT SERVICE\DrishtiProxy') })
"scope=$((Get-DrishtiLockScope -Plan $plan | ForEach-Object { $_.Path + ':' + $(if ($_.Walk) { 'walk' } else { 'self' }) + '[' + ($_.Exclude -join ';') + ']' }) -join ' ')"
# N-4 (a): RepairAcl stops the services that write their own folders first, and refuses when one cannot be stopped.
$svc = @([pscustomobject]@{ Name = 'DrishtiWeb'; Status = 'Running'; CanStop = $true }, [pscustomobject]@{ Name = 'DrishtiWorker'; Status = 'Stopped'; CanStop = $false }, [pscustomobject]@{ Name = 'DrishtiGateway'; Status = 'Running'; CanStop = $true })
$s1 = Get-DrishtiRepairServiceSteps -Writers @('DrishtiWeb', 'DrishtiWorker', 'DrishtiGateway', 'DrishtiProxy') -Services $svc
"repair=stop:$($s1.Stop -join ',') again:$($s1.StartAgain -join ',') refuse:$(@($s1.Refuse).Count)"
$s2 = Get-DrishtiRepairServiceSteps -Writers @('DrishtiWeb', 'DrishtiGateway') -Services @([pscustomobject]@{ Name = 'DrishtiWeb'; Status = 'Running'; CanStop = $true }, [pscustomobject]@{ Name = 'DrishtiGateway'; Status = 'Running'; CanStop = $false })
"repair-refuse=$($s2.Refuse -join ' | ')"
# m-b: the database level cannot be read after an update: a database outage, not a broken release.
$v = Get-DrishtiReleaseVerdictFrom -VersionAnswered $false -BuildId 'b9' -GatewayChecked $true -GatewayAnswered $true -DbLevel '' -Expected '20261021000047' -PublicStatus 'degraded'
"verdict-nodb=$($v.Verdict):$($v.Reasons -join ' / ')"
# Re-review 4 N-4r: a folder its service writes is read (never through a link) before it is locked: a junction, a hard link or an item
# of anybody but SYSTEM, the Administrators, TrustedInstaller or that service refuses the lock.
$svcSid = 'S-1-5-80-7'
$mk = { param($p, $rep, $hard, $own) [pscustomobject]@{ Path = $p; IsDirectory = $false; IsReparse = $rep; IsHardLink = $hard; Error = $null; Owner = $own } }
"svcfolder-junction=$(@(Get-DrishtiServiceFolderProblems -Entries @((& $mk 'L\evil' $true $false $null)) -ServiceSids @($svcSid)) -join ' | ')"
"svcfolder-hard=$(@(Get-DrishtiServiceFolderProblems -Entries @((& $mk 'L\x.log' $false $true $svcSid)) -ServiceSids @($svcSid)) -join ' | ')"
"svcfolder-foreign=$(@(Get-DrishtiServiceFolderProblems -Entries @((& $mk 'L\y.log' $false $false 'S-1-5-21-9')) -ServiceSids @($svcSid)) -join ' | ')"
"svcfolder-clean=$(@(Get-DrishtiServiceFolderProblems -Entries @((& $mk 'L\a.log' $false $false $svcSid), (& $mk 'L\b.log' $false $false 'S-1-5-32-544')) -ServiceSids @($svcSid)).Count)"
# Re-review 4 o-1 / N-4r: the lock steps: a folder its service writes that exists already is scanned and locked FIRST (before its
# parent's lock could pass anything down into it), with only its own service stopped around it; then the plan in order.
$plan5 = @([pscustomobject]@{ Path = 'C:\D'; Modify = @() }, [pscustomobject]@{ Path = 'C:\D\logs'; Modify = @() }, [pscustomobject]@{ Path = 'C:\D\logs\DrishtiWeb'; Modify = @('NT SERVICE\DrishtiWeb') }, [pscustomobject]@{ Path = 'C:\D\data\caddy'; Modify = @('NT SERVICE\DrishtiProxy') })
$steps5 = @(Get-DrishtiLockSteps -Plan $plan5 -Scope @(Get-DrishtiLockScope -Plan $plan5) -Writers @{ 'NT SERVICE\DrishtiWeb' = 'DrishtiWeb'; 'NT SERVICE\DrishtiProxy' = 'DrishtiProxy' } -Exists { param($p) $p -eq 'C:\D\logs\DrishtiWeb' -or $p -eq 'C:\D' -or $p -eq 'C:\D\logs' })
"locksteps=$(($steps5 | ForEach-Object { $_.Path + '(' + $(if ($_.Service) { $_.Service } else { '-' }) + ')' }) -join ' ')"
# Re-review 4 n-2: a folder made by this run carries exactly the rules it was given; one that appeared meanwhile does not.
$want = @('S-1-5-18', 'S-1-5-32-544', 'S-1-5-80-7')
"created=$((Test-DrishtiCreatedLocked -Protected $true -RuleSids @('S-1-5-18', 'S-1-5-32-544', 'S-1-5-80-7', 'S-1-5-80-7') -WantedSids $want -Owner 'S-1-5-32-544' -WantedOwner 'S-1-5-32-544')),$((Test-DrishtiCreatedLocked -Protected $false -RuleSids @() -WantedSids $want -Owner 'S-1-5-32-544' -WantedOwner 'S-1-5-32-544')),$((Test-DrishtiCreatedLocked -Protected $true -RuleSids @('S-1-5-18') -WantedSids $want -Owner 'S-1-5-21-9' -WantedOwner 'S-1-5-32-544')),$((Test-DrishtiCreatedLocked -Protected $true -RuleSids @('S-1-5-18', 'S-1-5-11') -WantedSids $want -Owner 'S-1-5-21-9' -WantedOwner ''))"
`.split('\n'))
    })

    it('N-5: the allowed link is <InstallRoot>\\app\\current, the same for the plan and the Audit; only other links are problems', () => {
      expect(line('allowed'), out).toBe('C:\\Drishti\\app\\current')
      expect(line('links')).toBe('C:\\Drishti\\logs\\DrishtiWeb\\evil: a junction or link the installation did not make')
      expect(line('planlinks')).toBe('C:\\Drishti\\app\\current')
    })

    it('N-4: an item below with a foreign owner refuses the whole lock; SYSTEM, the Administrators and an allowed service are fine', () => {
      expect(line('owners')).toBe('C:\\D\\app\\a\\deep\\x.js: belongs to S-1-5-21-1-2-3-1001, not to SYSTEM, the Administrators or TrustedInstaller (not changed)')
    })

    it('N-4: an item that became a link (or sits below one) between the walk and its reset is skipped and reported, never followed', () => {
      expect(line('reset-changed')).toBe('C:\\D\\a,C:\\D\\a\\f.txt')
      expect(line('reset-skipped')).toBe('C:\\D\\b: became a junction or link (or moved) after it was read: skipped, not followed | C:\\D\\b\\g.txt: became a junction or link (or moved) after it was read: skipped, not followed')
      expect(line('inside')).toBe('True,False,False,False')
    })

    it('N-4: a folder a service may write is locked itself only; nothing is walked twice', () => {
      expect(line('scope')).toBe('C:\\D:walk[C:\\D\\app;C:\\D\\logs;C:\\D\\data\\caddy] C:\\D\\app:walk[] C:\\D\\logs:walk[C:\\D\\logs\\DrishtiWeb] C:\\D\\logs\\DrishtiWeb:self[] C:\\D\\data\\caddy:self[]')
    })

    it('N-4: RepairAcl stops the running services that write their folders (and starts them again); one that cannot stop refuses it', () => {
      expect(line('repair')).toBe('stop:DrishtiWeb,DrishtiGateway again:DrishtiWeb,DrishtiGateway refuse:0')
      expect(line('repair-refuse')).toBe('DrishtiGateway is running and cannot be stopped: its folder would be changed while it writes there. Nothing was changed.')
    })

    it('m-b: a database that does not answer after an update is a problem of the server: nothing is rolled back', () => {
      // Re-review 4 o-4: the release-level findings are named too (they may only be the outage's effect).
      expect(line('verdict-nodb')).toBe('environment:the database does not answer (its level could not be read); the other checks depend on it: nothing was rolled back or restored / also seen, perhaps only because of the database: /api/version did not answer with build b9')
    })

    it('N-4r: a folder its service writes refuses a junction, a hard link or an item of another owner before its lock; a clean one is fine', () => {
      expect(line('svcfolder-junction')).toBe('L\\evil: a junction or link in a folder its service writes (not followed; nothing was changed)')
      expect(line('svcfolder-hard')).toBe('L\\x.log: has more than one name, a hard link (not changed)')
      expect(line('svcfolder-foreign')).toBe('L\\y.log: belongs to S-1-5-21-9, not to SYSTEM, the Administrators, TrustedInstaller or the folder\'s own service (not changed)')
      expect(line('svcfolder-clean')).toBe('0')
    })

    it('N-4r / o-1: an existing service folder is scanned and locked before its parent, with only its own service stopped', () => {
      // logs\DrishtiWeb exists: locked first (and not again); data\caddy does not exist yet: made after its parent, in plan order.
      expect(line('locksteps')).toBe('C:\\D\\logs\\DrishtiWeb(DrishtiWeb) C:\\D(-) C:\\D\\logs(-) C:\\D\\data\\caddy(DrishtiProxy)')
    })

    it('n-2: a folder this run made has exactly its rules; one that appeared meanwhile is refused', () => {
      expect(line('created')).toBe('True,False,False,False')
    })
  })

  // Re-review 3 m-c: the lock never comes back to a tool that follows junctions: no icacls, no takeown, no recursive copy or delete
  // in the deployment scripts (the retention's rmdir /s /q never follows a link and is the one recursive delete).
  it('m-c: no icacls, takeown, /T, /R or -Recurse in the deployment scripts', () => {
    for (const f of scripts()) {
      const code = readFileSync(f, 'utf8').replace(/<#[\s\S]*?#>/g, '').split(/\r?\n/).map((l) => l.replace(/(^|\s)#.*$/, '')).join('\n')
      const name = path.basename(f)
      expect(code, name).not.toMatch(/\b(icacls|takeown)(\.exe)?\b|IcaclsExe|TakeownExe/i)
      expect(code, name).not.toMatch(/(\s|['"])\/(T|R)(\s|'|"|$)/m) // re-review 4 n-1: also '/T' as an array element
      expect(code, name).not.toMatch(/-Recurse\b/i)
      expect(code, name).not.toMatch(/\/reset\b/i)
    }
    // Re-review 3 N-5: the Audit takes the allowed link from the same pure function as the plan (no hand-built path).
    const services = readFileSync(path.join(WIN, 'drishti-services.ps1'), 'utf8')
    expect(services).toMatch(/Get-DrishtiLinkProblems -Links @\(Get-DrishtiReparsePoints -Path \$p\) -Allowed \$allowed/)
    expect(services).toMatch(/\$allowed = @\(Get-DrishtiAllowedLinks -InstallRoot \$config\.InstallRoot\)/)
    expect(services).not.toMatch(/'appcurrent'|TrimEnd\(''\)/)
    // Re-review 4 n-3: the Audit's link scan covers the key folder too.
    expect(services).toMatch(/\$config\.VaultKey\.KeyBackupDir/)
    // Re-review 4 o-2: a failed restart after a repair is never an "ok" with exit 0.
    expect(services).toMatch(/THESE SERVICES ARE STOPPED/)
    // Re-review 4 m4-1: a second read-only walk after the lock (owner and link check) in the shared library.
    expect(readFileSync(path.join(WIN, 'lib', 'Drishti.Common.ps1'), 'utf8')).toMatch(/after the lock, read again/)
    // Re-review 3 m-e: Caddy's admin API is off (a restart applies a changed Caddyfile).
    const caddy = readFileSync(path.join(WIN, 'Caddyfile.example'), 'utf8').split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n')
    expect(caddy).toMatch(/^\s*admin off\s*$/m)
    expect(caddy).not.toMatch(/admin\s+(localhost|127\.|:)/)
  })

  // No service to stop is no service, not all (re-review 2 nit): a go2rtc-only configuration updates nothing else.
  it('an empty service list means no service, never all', () => {
    const only = path.join(dir, 'go2rtc-only.config.psd1')
    writeFileSync(only, readFileSync(config, 'utf8').replace("Services = @('DrishtiGo2rtc', 'DrishtiWorker', 'DrishtiGateway', 'DrishtiWeb')", "Services = @('DrishtiGo2rtc')"))
    const r = ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', only, '-BuildId', 'nit1', '-DryRun'])
    expect(r.status, r.out).toBe(0)
    expect(r.out).toMatch(/no service to stop/)
    expect(r.out).not.toMatch(/would stop DrishtiGo2rtc/)
  })

  it('install -WhatIf: the host compiled with the built-in C# compiler, four services in start order, own virtual accounts, auto-start, restart on failure, own log folders', () => {
    const r = ps('drishti-services.ps1', ['-Action', 'Install', '-ConfigPath', config, '-WhatIf'])
    expect(r.status, r.out).toBe(0)
    expect(r.out).toMatch(/csc\.exe \/nologo \/target:exe/)
    order(r.out, ['New-Service -Name DrishtiGo2rtc', 'New-Service -Name DrishtiWorker', 'New-Service -Name DrishtiGateway', 'New-Service -Name DrishtiWeb'])
    for (const s of ['DrishtiGo2rtc', 'DrishtiWorker', 'DrishtiGateway', 'DrishtiWeb']) {
      expect(r.out).toContain(`sc.exe config ${s} start= delayed-auto obj= NT SERVICE\\${s}`)
      expect(r.out).toContain(`sc.exe failure ${s} reset= 86400 actions= restart/5000/restart/10000/restart/60000`)
      expect(r.out).toContain(`sc.exe sidtype ${s} unrestricted`)
      expect(r.out).toMatch(new RegExp(`would lock \\S+\\\\logs\\\\${s}: owner unchanged \\(not elevated\\); every other entry removed.* NT SERVICE\\\\${s}:\\(OI\\)\\(CI\\)M`))
      expect(r.out).toMatch(new RegExp(`would lock \\S+\\\\config\\\\\\w+\\.env: .* NT SERVICE\\\\${s}:R`))
    }
    expect(r.out).toContain('-DependsOn DrishtiGo2rtc')
    // go2rtc never reads the releases; nothing is created or changed in a dry run.
    expect(r.out).not.toMatch(/\\app: [^\n]*DrishtiGo2rtc/)
    // Review M-4: the web account may read the free space of the data and backup disks (RA,S on the folder only), nothing in them.
    expect(r.out).toMatch(/would lock \S+\\data: .* NT SERVICE\\DrishtiWeb:\(RA,S\)/)
    expect(r.out).toMatch(/would lock \S+\\backups: .* NT SERVICE\\DrishtiWeb:\(RA,S\)/)
    expect(r.out).not.toMatch(/would lock \S+\\(data|backups): [^\n]*Drishti(Worker|Gateway|Go2rtc)/)
    expect(readdirSync(dir)).not.toContain('Drishti')
  })

  // Review C-2 / I-3: from an EMPTY root every folder is created and locked (inheritance removed, SYSTEM and Administrators by SID,
  // then the service accounts only) before anything is written into it or granted on it; nobody else gets any right.
  it('install -WhatIf from an empty root: every folder created and locked before use; no right for Users, Authenticated Users or Everyone', () => {
    const r = ps('drishti-services.ps1', ['-Action', 'Install', '-ConfigPath', config, '-WhatIf'])
    expect(r.status, r.out).toBe(0)
    const lines = r.out.split(/\r?\n/)
    const created = new Set<string>()
    const firstUse = new Map<string, number>()
    lines.forEach((l, i) => {
      const c = /would create (\S+) \(locked as it is made/.exec(l) // re-review 3 m-d: a folder is made with its own rules
      if (c) created.add(c[1])
      const u = /would (?:lock (\S+):|run: (?:robocopy \S+ ->|\S*csc\.exe .*\/out:)\s*(\S+))/.exec(l)
      const used = u && (u[1] ?? u[2])
      if (used && !firstUse.has(used)) firstUse.set(used, i)
    })
    const root = path.join(dir, 'Drishti')
    for (const p of [root, ...['bin', 'services', 'scripts', 'app', 'config'].map((x) => path.join(root, x)), path.join(dir, 'logs'), path.join(dir, 'logs', 'DrishtiWeb'), path.join(dir, 'data'), path.join(dir, 'backups'), path.join(dir, 'keys')]) {
      expect(created.has(p), `created ${p}`).toBe(true)
      const createdAt = lines.findIndex((l) => l.includes(`would create ${p} (locked as it is made`))
      const lockedAt = lines.findIndex((l) => l.includes(`would lock ${p}:`))
      expect(lockedAt, `locked ${p}`).toBeGreaterThan(createdAt)
    }
    // The first thing ever written into the root is after the root's own lock.
    const rootLock = lines.findIndex((l) => l.includes(`would lock ${root}:`))
    const firstWrite = lines.findIndex((l) => /would (write|copy)|robocopy|csc\.exe/.test(l))
    expect(rootLock).toBeGreaterThan(-1)
    expect(firstWrite).toBeGreaterThan(rootLock)
    const locks = lines.filter((x) => x.includes('would lock '))
    expect(locks.length).toBeGreaterThan(15)
    for (const l of locks) {
      expect(l).toContain('every other entry removed, nothing inherited')
      expect(l).toContain('*S-1-5-18:')
      expect(l).toContain('*S-1-5-32-544:')
      expect(l).not.toMatch(/S-1-5-11|S-1-5-32-545|S-1-1-0|Users:|Everyone/i)
    }
    expect(r.out).toMatch(/robocopy .+ -> \S+\\scripts \(the admin-only copy/)
  })


  it('Audit and Status say when the access rules are not in place (nothing installed here)', () => {
    const r = ps('drishti-services.ps1', ['-Action', 'Audit', '-ConfigPath', config])
    expect(r.status).toBe(1)
    expect(r.out).toMatch(/is missing/)
    expect(r.out).toMatch(/run -Action RepairAcl/)
    // Review 2 m4: Status without elevation does not count false problems; it says the rules were not checked.
    const s = ps('drishti-services.ps1', ['-Action', 'Status', '-ConfigPath', config])
    expect(s.status, s.out).toBe(0)
    expect(s.out).toMatch(/access rules: not checked \(run elevated/)
    expect(s.out).not.toMatch(/access rules: \d+ problem/)
  })

  const containerConfig = (name: string, extra = '') => {
    const file = path.join(dir, `${name}.config.psd1`)
    writeFileSync(file, readFileSync(config, 'utf8')
      .replace(/  Database = @\{[^\n]*\n/, "  Database = @{ Mode = 'Container'; Container = 'supabase_db_x'; User = 'postgres'; Name = 'postgres' }\n")
      .replace("  MigrationMode = 'DbUrl'", extra || "  MigrationMode = 'DbUrl'"))
    return file
  }

  // Review 2 m1: the Supabase CLI's local (seeded) stack is never updated by update.ps1, even on a test server.
  it('m1: update.ps1 refuses MigrationMode Local, even with TestServer, and says what to do instead (never switch the switch off)', () => {
    const file = containerConfig('local-test', "  MigrationMode = 'Local'; TestServer = $true")
    const r = ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', file, '-BuildId', 'm1', '-DryRun'])
    expect(r.status).not.toBe(0)
    expect(r.out).toMatch(/update\.ps1 is for production databases/)
    expect(r.out).toMatch(/npx supabase migration up --local/)
    expect(r.out).toMatch(/Do NOT switch the test fixture switch off/)
    expect(r.out).not.toMatch(/would lock|robocopy|would stop/)
  })

  // Review 2 nit: docker (and git) are never taken from PATH: a Container configuration without DockerExe is refused before anything runs.
  it('Container mode without DockerExe is refused (never docker from PATH)', () => {
    const r = ps('backup.ps1', ['-ConfigPath', containerConfig('nodocker'), '-Tag', 'x', '-DryRun'])
    expect(r.status).not.toBe(0)
    expect(r.out).toMatch(/DockerExe is not set in the configuration/)
    rmSync(path.join(dir, 'backups'), { recursive: true, force: true })
  })

  it('stopping go2rtc alone stops the gateway (which depends on it) first, and a restart starts both (review M-3)', () => {
    const r = ps('drishti-services.ps1', ['-Action', 'Restart', '-Service', 'DrishtiGo2rtc', '-ConfigPath', config, '-WhatIf'])
    expect(r.status, r.out).toBe(0)
    order(r.out, ['DrishtiGateway depends on DrishtiGo2rtc', 'would stop DrishtiGateway', 'would stop DrishtiGo2rtc', 'would start DrishtiGo2rtc', 'would start DrishtiGateway'])
  })

  // Review C-1: the services are now called in this process with their names as an array; the dry run goes through the real call
  // (the service script's own plan lines prove the binding of all three names).
  it('update -DryRun: build, back up, stop each service in order (through the real call), migrate without a password on the command line, switch, start, check', () => {
    const r = ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', config, '-BuildId', '20261023-0600-test', '-DryRun'])
    expect(r.status, r.out).toBe(0)
    order(r.out, [
      'would check that the test fixture switch of the database is off',
      'robocopy', 'npm ci', 'CK_BUILD_ID=20261023-0600-test', 'release.json', 'backup.ps1 -Tag pre-update-20261023-0600-test',
      'would stop DrishtiWeb', 'would stop DrishtiGateway', 'would stop DrishtiWorker', 'npx supabase migration up',
      'would mark the database as a production one', 'current to',
      'would start DrishtiWorker', 'would start DrishtiGateway', 'would start DrishtiWeb', 'would check the new release for up to', 'is reported, the new release kept','\\scripts', 'would keep the newest',
    ])
    expect(r.out).not.toMatch(/would stop DrishtiGo2rtc/)
    // Review I-2: the connection string has no password; it reaches the child as PGPASSWORD only.
    expect(r.out).toContain('--db-url postgresql://postgres@127.0.0.1:5432/postgres')
    expect(r.out).toMatch(/PGPASSWORD to the child only/)
    expect(r.out).not.toMatch(/postgresql:\/\/[^@\s]*:[^@\s]*@/)
    expect(r.out).not.toMatch(/Rolling back|PositionalParameterNotFound|positional parameter/i)
    expect(readdirSync(dir)).not.toContain('Drishti')
  })

  // DW-2 fix round 2 (re-review 2, RR2-N1): Windows' recovery actions may queue a restart of a refused service; for the update and roll
  // back window every service the update stops is set to start= disabled first, and its recorded start type comes back only on a
  // consistent state: the new release switched in on the migrated database, or a completed roll back. A failed roll back leaves them
  // disabled and names the commands. (Dry runs: no sc.exe is run; a service not installed here shows its recorded start type as a placeholder.)
  it('RR2-N1: stopped services are set to start= disabled for the window; the start type comes back on success and after a completed roll back only', () => {
    const ok = ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', config, '-BuildId', 'sd1', '-DryRun'])
    expect(ok.status, ok.out).toBe(0)
    order(flat(ok.out), ['would set DrishtiWeb to start= disabled for the update and roll back window', 'so no queued restart can start it', 'would stop DrishtiWeb',
      'would point ', 'would set DrishtiWeb back to start= ', '(the release and the database match: the new release is switched in on the migrated database)', 'would start DrishtiWeb'])
    const health = ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', config, '-BuildId', 'sd2', '-DryRun', '-SimulateFailure', 'Health'])
    expect(health.status, health.out).toBe(0)
    const h = flat(health.out.slice(health.out.indexOf('Rolling back')))
    order(h, ['would set DrishtiGo2rtc to start= disabled', 'would set DrishtiWeb to start= disabled', 'would stop DrishtiWeb', 'would stop DrishtiGo2rtc', 'restore.ps1 -BackupPath',
      'current to <the previous release>', 'would set DrishtiWeb back to start= ', '(the roll back is complete: the previous release, its program files and the database match again)',
      'would set DrishtiGo2rtc back to start= ', 'would start DrishtiGo2rtc', 'would start DrishtiWeb'])
    const failed = ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', config, '-BuildId', 'sd3', '-DryRun', '-SimulateFailure', 'Restore'])
    expect(failed.status, failed.out).toBe(0)
    const f = flat(failed.out.slice(failed.out.indexOf('Rolling back')))
    order(f, ['would set DrishtiGo2rtc to start= disabled', 'would stop DrishtiGo2rtc', 'THE SYSTEM IS STOPPED', 'The Drishti services STAY set to start= disabled',
      'enable them as an administrator: ', 'sc.exe config DrishtiWeb start= ', 'sc.exe config DrishtiGo2rtc start= '])
    expect(f).not.toMatch(/back to start=|would start/)
    // The start type words.
    const out = psCommon([
      '"$(ConvertTo-DrishtiScStartType -StartMode Auto -Delayed $true),$(ConvertTo-DrishtiScStartType -StartMode Auto),$(ConvertTo-DrishtiScStartType -StartMode Manual),$(ConvertTo-DrishtiScStartType -StartMode Disabled)"',
    ])
    expect(out).toMatch(/^delayed-auto,auto,demand,disabled\r?$/m)
    // The real run uses sc.exe config <name> start= disabled / start= <recorded>.
    const src = readFileSync(path.join(WIN, 'update.ps1'), 'utf8')
    expect(src).toContain("@('config', $n, 'start=', 'disabled')")
    expect(src).toContain("@('config', $n, 'start=', $t)")
  })

  // DW-2 fix round 3 (re-review 3, RR3-N1): the start types are written to a file under the install root before the first change and
  // put back exactly (a service disabled before stays disabled and is not started); a leftover file refuses the next update and is
  // reported by Audit, with any disabled Drishti service.
  it('RR3-N1: start types recorded on disk first, put back exactly, disabled ones kept and not started; leftovers refused and audited', () => {
    const ok = flat(ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', config, '-BuildId', 'st1', '-DryRun']).out)
    order(ok, ['would record the start types (DrishtiWeb = <its recorded start type: not installed here>', 'update-state\\service-start-types.json (its folder locked as it is made) before any of them is changed',
      'would set DrishtiWeb to start= disabled', 'would set DrishtiWeb back to start= <its recorded start type', 'would remove ', 'service-start-types.json (every start type is back)', 'would start DrishtiWeb'])
    const failed = flat(ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', config, '-BuildId', 'st2', '-DryRun', '-SimulateFailure', 'Restore']).out)
    expect(failed).toMatch(/the types recorded in \S+update-state\\service-start-types\.json; a service disabled before the update stays so\), then remove that file/)
    expect(failed).not.toMatch(/delayed-auto/)
    // The record: written atomically, read back exactly (disabled kept), anything else refused.
    const rec = path.join(dir, 'st-record.json')
    try {
      const r = psCommon([
        `Write-DrishtiStartTypeFile -Path ${quote(rec)} -Types ([ordered]@{ DrishtiWeb = 'delayed-auto'; DrishtiWorker = 'disabled'; DrishtiGo2rtc = 'demand' })`,
        `$t = Read-DrishtiStartTypeFile -Path ${quote(rec)}`,
        '"read=$(@($t.Keys | ForEach-Object { "$_=$($t[$_])" }) -join \',\')"',
        `try { Write-DrishtiStartTypeFile -Path ${quote(rec + '.x')} -Types @{ DrishtiWeb = 'delayed' } } catch { "bad=$($_.Exception.Message)" }`,
        `try { Write-DrishtiStartTypeFile -Path ${quote(rec + '.x')} -Types @{ Other = 'auto' } } catch { "bad=$($_.Exception.Message)" }`,
      ])
      expect(r).toMatch(/^read=DrishtiWeb=delayed-auto,DrishtiWorker=disabled,DrishtiGo2rtc=demand\r?$/m)
      expect(r).toMatch(/^bad=Not a start type for DrishtiWeb: 'delayed'\.\r?$/m)
      expect(r).toMatch(/^bad=Not a Drishti service name: 'Other'\.\r?$/m)
      expect(readdirSync(dir).filter((f) => f.startsWith('st-record.json.'))).toEqual([])
      // Audit's check: a leftover record and a disabled service are problems; a worker kept off on purpose is a warning.
      const a = psCommon([
        `$x = Get-DrishtiStartTypeProblems -Types ([ordered]@{ DrishtiWeb = 'disabled'; DrishtiWorker = 'disabled'; DrishtiGateway = 'delayed-auto'; DrishtiGo2rtc = $null }) -StartTypeFile ${quote(rec)} -WorkerExpected $false`,
        '$x.Problems | ForEach-Object { "P: $_" }', '$x.Warnings | ForEach-Object { "W: $_" }',
        `$y = Get-DrishtiStartTypeProblems -Types ([ordered]@{ DrishtiWorker = 'disabled' }) -StartTypeFile ${quote(rec + '.none')}`,
        '"y=$(@($y.Problems).Count),$(@($y.Warnings).Count)"',
      ])
      expect(a.match(/^P: /gm)?.length, a).toBe(2)
      expect(flat(a)).toMatch(/P: \S+st-record\.json is still there: an update or roll back did not finish .*'An interrupted update'/)
      expect(a).toMatch(/^P: DrishtiWeb is set to start= disabled, so it never starts/m)
      expect(a).toMatch(/^W: DrishtiWorker is set to start= disabled \(WorkerExpected = \$false: kept stopped on purpose\)/m)
      expect(a).toMatch(/^y=1,0\r?$/m)
    } finally {
      rmSync(rec, { force: true })
    }
    // A leftover record under the install root: the update refuses before anything is changed (dry run too).
    const stDir = path.join(dir, 'Drishti', 'update-state')
    const hadRoot = existsSync(path.join(dir, 'Drishti'))
    mkdirSync(stDir, { recursive: true })
    try {
      writeFileSync(path.join(stDir, 'service-start-types.json'), '{"version":1,"services":{"DrishtiWorker":"disabled"}}')
      const upd = ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', config, '-BuildId', 'st3', '-DryRun'])
      expect(upd.status).not.toBe(0)
      expect(flat(upd.out)).toMatch(/Refused before anything was changed: \S+service-start-types\.json is still there, left by an update or roll back that did not finish/)
      expect(upd.out).not.toMatch(/would stop|would set \S+ to start= disabled/)
      expect(flat(ps('drishti-services.ps1', ['-Action', 'Audit', '-ConfigPath', config]).out)).toMatch(/service-start-types\.json is still there/)
    } finally {
      if (hadRoot) rmSync(stDir, { recursive: true, force: true })
      else rmSync(path.join(dir, 'Drishti'), { recursive: true, force: true })
    }
    // A service disabled before the update is skipped when the services are started, and never re-enabled.
    const src = readFileSync(path.join(WIN, 'update.ps1'), 'utf8')
    expect(src).toContain('Invoke-DrishtiServices -Action Start -Names (Get-DrishtiStartableServices $appServices)')
    expect(src).toContain('Invoke-DrishtiServices -Action Start -Names (Get-DrishtiStartableServices $restartServices)')
    expect(src).not.toContain('Get-DrishtiStartTypeToRestore')
    expect(src.indexOf('if ($new -gt 0) { Save-DrishtiStartTypes }')).toBeLessThan(src.indexOf("@('config', $n, 'start=', 'disabled')"))
  })

  // Rehearsal bug 3 (re-review 2, R11): restore.ps1's result JSON names vaultSql, authOwnershipSql and backupLoginSql on every path; under
  // strict mode they must be set before (outside) the Runner branch, or a Container-mode restore fails while writing its result.
  it('restore result variables: set to "not run" before the Runner branch, each named in the result JSON', () => {
    const src = readFileSync(path.join(WIN, 'restore.ps1'), 'utf8')
    const branch = src.indexOf('if ($isRunner -and $ok) {')
    expect(branch).toBeGreaterThan(0)
    for (const [v, key] of [['vaultResult', 'vaultSql'], ['authOwnershipResult', 'authOwnershipSql'], ['backupLoginResult', 'backupLoginSql'], ['runnerResult', 'runner']]) {
      const init = src.indexOf(`$${v} = 'not run'`)
      expect(init, v).toBeGreaterThan(0)
      expect(init, `${v} is set before the Runner branch`).toBeLessThan(branch)
      expect(src, `${key} in the result`).toContain(`${key} = $${v}`)
    }
  })

  it('update roll back plans: everything stops (go2rtc too); a restore with a backup first; a failed restore leaves the system STOPPED', () => {
    const health = ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', config, '-BuildId', 'b2', '-DryRun', '-SimulateFailure', 'Health'])
    expect(health.status, health.out).toBe(0)
    const h = health.out.slice(health.out.indexOf('Rolling back'))
    order(h, ['would stop DrishtiWeb', 'would stop DrishtiGateway', 'would stop DrishtiWorker', 'would stop DrishtiGo2rtc', 'restore.ps1 -BackupPath', '-PreRestoreBackup',
      'current to <the previous release>', 'would start DrishtiGo2rtc', 'would start DrishtiWorker', 'would start DrishtiGateway', 'would start DrishtiWeb', 'end of the simulated roll back'])
    const start = ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', config, '-BuildId', 'b3', '-DryRun', '-SimulateFailure', 'Start'])
    order(start.out.slice(start.out.indexOf('Rolling back')), ['would stop DrishtiGo2rtc', 'restore.ps1 -BackupPath', 'current to <the previous release>'])
    // The restore itself fails: nothing is started, the system is left stopped with what to do.
    const failed = ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', config, '-BuildId', 'b5', '-DryRun', '-SimulateFailure', 'Restore'])
    expect(failed.status, failed.out).toBe(0)
    const f = failed.out.slice(failed.out.indexOf('Rolling back'))
    order(f, ['would stop DrishtiGo2rtc', 'restore.ps1 -BackupPath', 'THE SYSTEM IS STOPPED', 'every Drishti service: would be stopped (dry run)', 'update-rollback.md'])
    expect(f).not.toMatch(/Every Drishti service is stopped and stays stopped/) // re-review M-new-4: the real states, never a promise
    expect(f.slice(f.indexOf('THE SYSTEM IS STOPPED'))).not.toMatch(/would start|current to <the previous/)
    // A failed migration: no restore, no switch back; everything is started again on the old release.
    const migrate = ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', config, '-BuildId', 'b4', '-DryRun', '-SimulateFailure', 'Migrate'])
    expect(migrate.status, migrate.out).toBe(0)
    const after = migrate.out.slice(migrate.out.indexOf('Rolling back'))
    expect(after).not.toContain('restore.ps1')
    expect(after).not.toContain('current to')
    order(after, ['would stop DrishtiGo2rtc', 'would start DrishtiGo2rtc', 'would start DrishtiWeb'])
    // -SimulateFailure without a dry run is refused.
    expect(ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', config, '-SimulateFailure', 'Health']).status).not.toBe(0)
  })

  // Review M-13: the database mode and the migration mode must fit; install and update refuse a pair that does not.
  it('M-13: Direct + Local, and Container + Local outside a test server, are refused by install and update; Container + DbUrl and a test server pass', () => {
    const variant = (name: string, db: string, extra: string) => {
      const file = path.join(dir, `${name}.config.psd1`)
      writeFileSync(file, readFileSync(config, 'utf8').replace(/  Database = @\{[^\n]*\n/, `  Database = ${db}\n`).replace("  MigrationMode = 'DbUrl'", extra))
      return file
    }
    const container = "@{ Mode = 'Container'; Container = 'supabase_db_x'; User = 'postgres'; Host = '127.0.0.1'; Port = 54322; Name = 'postgres'; MigrateUser = 'postgres'; PasswordEnv = 'DRISHTI_DB_PASSWORD' }"
    const direct = "@{ Mode = 'Direct'; PgBin = 'C:\\pg\\bin'; Host = '127.0.0.1'; Port = 5432; User = 'postgres'; Name = 'postgres'; PasswordEnv = 'DRISHTI_DB_PASSWORD' }"
    const directLocal = variant('direct-local', direct, "  MigrationMode = 'Local'")
    const containerLocal = variant('container-local', container, "  MigrationMode = 'Local'")
    const testServer = variant('test-server', container, "  MigrationMode = 'Local'; TestServer = $true")
    const containerUrl = variant('container-url', container, "  MigrationMode = 'DbUrl'")
    const noMode = variant('no-mode', direct, '')
    for (const [file, msg] of [[directLocal, /Database\.Mode must be 'Container'/], [containerLocal, /for a test server only: set TestServer/], [noMode, /MigrationMode must be 'DbUrl'/]] as const) {
      for (const run of [ps('drishti-services.ps1', ['-Action', 'Install', '-ConfigPath', file, '-WhatIf']), ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', file, '-BuildId', 'm13', '-DryRun'])]) {
        expect(run.status, run.out).not.toBe(0)
        expect(run.out).toMatch(msg)
        expect(run.out).not.toMatch(/would lock|robocopy/)
      }
    }
    expect(ps('drishti-services.ps1', ['-Action', 'Install', '-ConfigPath', testServer, '-WhatIf']).status).toBe(0)
    const url = ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', containerUrl, '-BuildId', 'm13b', '-DryRun'])
    expect(url.status, url.out).toBe(0)
    expect(url.out).toContain('--db-url postgresql://postgres@127.0.0.1:54322/postgres')
  })

  // DW-1: a plain PostgreSQL server (no Supabase CLI): MigrationMode 'Runner' runs the release's scripts\db-migrate.mjs as the owner.
  // Fix round 1 (R4): the dry run READS the runner's plan (db-migrate.mjs --dry-run only reads) and fails when the real run would
  // refuse. Here it never reaches a database: without the password variable it stops before node runs; with a made-up one, the
  // runner itself stops because C:\pg\bin\psql.exe does not exist (before any connection). Nothing is built or stopped.
  it("DW-1 Runner: update -DryRun reads the runner's plan for real and fails when it would refuse; the migration step runs the release's runner; no password, no Supabase CLI", () => {
    const runner = path.join(dir, 'runner.config.psd1')
    writeFileSync(runner, readFileSync(config, 'utf8')
      .replace(/  Database = @\{[^\n]*\n/, `  Database = @{ Mode = 'Direct'; PgBin = 'C:\\pg\\bin'; Host = '10.9.9.9'; Port = 5433; User = 'ckdrishti_app'; MigrateUser = 'ckdrishti_owner'; Name = 'ckdrishti'; PasswordEnv = 'DRISHTI_DB_PASSWORD'; CaFile = '${caFile}' }\n`)
      .replace("  MigrationMode = 'DbUrl'", "  MigrationMode = 'Runner'"))
    const noPw = ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', runner, '-BuildId', 'dw1', '-RollbackDatabase', 'None', '-DryRun'], 'Remove-Item Env:DRISHTI_DB_PASSWORD -ErrorAction SilentlyContinue; ')
    expect(noPw.status).not.toBe(0)
    expect(noPw.out).toMatch(/reading the migration runner's plan from the database/)
    expect(noPw.out).toMatch(/Refused before anything was changed: Environment variable DRISHTI_DB_PASSWORD \(Database\.PasswordEnv\) is not set/)
    expect(noPw.out).toMatch(/dry run: the runner's plan could not be read or would refuse/)
    expect(noPw.out).not.toMatch(/robocopy|would stop|npm ci/)
    const refused = ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', runner, '-BuildId', 'dw1', '-RollbackDatabase', 'None', '-DryRun'], "$env:DRISHTI_DB_PASSWORD = 'not-a-real-password'; ")
    expect(refused.status).not.toBe(0)
    expect(refused.out).toMatch(/\[fail\] psql was not found: give its full path with --psql/)
    expect(refused.out).toMatch(/The migration runner refused or failed \(exit code 1\)/)
    expect(refused.out).not.toMatch(/robocopy|would stop|npm ci|not-a-real-password/)
    // The migration step (step 5) runs the NEW release's runner as the owner, the password in the child's environment only.
    const shown = psCommon([`$c = Read-DrishtiConfig -Path ${quote(runner)}`, "(Get-DrishtiRunnerCommand -Config $c -Release 'D:\\X\\app\\releases\\dw1').Shown"])
    expect(shown).toContain('node D:\\X\\app\\releases\\dw1\\scripts\\db-migrate.mjs --psql C:\\pg\\bin\\psql.exe (PGHOST=10.9.9.9 PGPORT=5433 PGUSER=ckdrishti_owner PGDATABASE=ckdrishti')
    expect(shown).toMatch(/PGPASSWORD to the child only/)
    expect(shown).not.toMatch(/npx supabase|--db-url|postgresql:\/\//)
    // Runner needs a direct connection and the PostgreSQL client's folder.
    const containerRunner = containerConfig('container-runner', "  MigrationMode = 'Runner'")
    const c = ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', containerRunner, '-BuildId', 'dw1b', '-DryRun'])
    expect(c.status).not.toBe(0)
    expect(c.out).toMatch(/Runner/)
    expect(c.out).not.toMatch(/robocopy|would stop/)
    const noPgBin = path.join(dir, 'runner-nopgbin.config.psd1')
    writeFileSync(noPgBin, readFileSync(runner, 'utf8').replace("PgBin = 'C:\\pg\\bin'; ", ''))
    const n = ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', noPgBin, '-BuildId', 'dw1c', '-RollbackDatabase', 'None', '-DryRun'])
    expect(n.status).not.toBe(0)
    expect(n.out).toMatch(/PgBin/)
    expect(n.out).not.toMatch(/robocopy|would stop/)
    // restore -DryRun on a (made-up) backup: the level is compared with this release's, and missing migrations are the runner's job.
    const bk = path.join(dir, 'bk-runner')
    mkdirSync(bk, { recursive: true })
    const dump = Buffer.from('not a real dump')
    writeFileSync(path.join(bk, 'db.dump'), dump)
    writeFileSync(path.join(bk, 'manifest.json'), JSON.stringify({ kind: 'drishti-backup', migration: '20261021000065', dump: { sha256: createHash('sha256').update(dump).digest('hex'), bytes: dump.length } }))
    // RR2-N4: a Runner restore without a superuser login is refused before anything is read or changed (check.sql is required).
    const noSu = ps('restore.ps1', ['-ConfigPath', runner, '-BackupPath', bk, '-TargetDatabase', 'drishti_restore_dw1', '-CreateDatabase', '-SourcePath', ROOT, '-DryRun'])
    expect(noSu.status).not.toBe(0)
    expect(flat(noSu.out)).toMatch(/Refused before anything was changed: a restore on a plain PostgreSQL server \(MigrationMode Runner\) needs a superuser login/)
    expect(noSu.out).not.toMatch(/would (create|compare|decrypt|restore)/)
    const rs = ps('restore.ps1', ['-ConfigPath', runner, '-BackupPath', bk, '-TargetDatabase', 'drishti_restore_dw1', '-CreateDatabase', '-SourcePath', ROOT, '-DbUser', 'postgres', '-DbPasswordEnv', 'DRISHTI_DBA_PASSWORD', '-DryRun'])
    expect(rs.status, rs.out).toBe(0)
    expect(rs.out).toMatch(/would compare the level with this release's \(\d{14}\); when it is lower: apply them with the release's runner as the database owner: node \S.*db-migrate\.mjs --psql C:\\pg\\bin\\psql\.exe \(PGHOST=10\.9\.9\.9 .*PGDATABASE=drishti_restore_dw1/)
    expect(rs.out).not.toMatch(/npx supabase/)
    // Fix round 1 (R1): the new database belongs to the migration login, and the copy is refused unless its objects do.
    expect(rs.out).toMatch(/would create the new database OWNED by ckdrishti_owner \(the migration login\) and refuse the copy unless public\.organizations belongs to ckdrishti_owner/)
    rmSync(bk, { recursive: true, force: true })
  })


  // Final review C-I12: Caddy as the DrishtiProxy service, laid out to fit the locks: its program read and run, the Caddyfile and the
  // certificates read, its own storage and log folder written, by its own account only.
  it('C-I12: install -WhatIf with CaddyExe: DrishtiProxy started last, its files under the locked folders with only its own rights', () => {
    const file = path.join(dir, 'proxy.config.psd1')
    writeFileSync(file, readFileSync(config, 'utf8')
      .replace("Services = @('DrishtiGo2rtc', 'DrishtiWorker', 'DrishtiGateway', 'DrishtiWeb')", "Services = @('DrishtiGo2rtc', 'DrishtiWorker', 'DrishtiGateway', 'DrishtiWeb', 'DrishtiProxy')")
      .replace("  MigrationMode = 'DbUrl'", `  MigrationMode = 'DbUrl'\r\n  CaddyExe = '${dir}\\Drishti\\caddy\\caddy.exe'`))
    const r = ps('drishti-services.ps1', ['-Action', 'Install', '-ConfigPath', file, '-WhatIf'])
    expect(r.status, r.out).toBe(0)
    order(r.out, ['New-Service -Name DrishtiWeb', 'New-Service -Name DrishtiProxy'])
    expect(r.out).toMatch(/would lock \S+\\Drishti\\caddy: .* NT SERVICE\\DrishtiProxy:\(OI\)\(CI\)RX/)
    expect(r.out).toMatch(/would lock \S+\\config\\certs: .* NT SERVICE\\DrishtiProxy:\(OI\)\(CI\)RX/)
    expect(r.out).toMatch(/would lock \S+\\data\\caddy: .* NT SERVICE\\DrishtiProxy:\(OI\)\(CI\)M/)
    expect(r.out).toMatch(/would lock \S+\\logs\\DrishtiProxy: .* NT SERVICE\\DrishtiProxy:\(OI\)\(CI\)M/)
    expect(r.out).toMatch(/would lock \S+\\config\\Caddyfile: .* NT SERVICE\\DrishtiProxy:R/)
    expect(r.out).toMatch(/would write \S+\\config\\proxy\.env \(no secret: Caddy's storage under \S+\\data\\caddy\)/)
    for (const l of r.out.split(/\r?\n/).filter((x) => /would lock \S+\\(data\\caddy|config\\certs|config\\Caddyfile):/.test(x))) {
      expect(l).not.toMatch(/Drishti(Web|Worker|Gateway|Go2rtc):/)
    }
    expect(ps('drishti-services.ps1', ['-Action', 'Restart', '-Service', 'DrishtiProxy', '-ConfigPath', file, '-WhatIf']).out).toMatch(/would stop DrishtiProxy/)
  })

  // Final review C-I5: a degraded Health page for a reason of the server keeps the new release (no roll back, no restore); a worker
  // stopped on purpose (WorkerExpected = $false) is neither started nor counted.
  it('C-I5: a server problem after the update is reported and nothing is rolled back; a worker kept stopped on purpose is left alone', () => {
    const env = ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', config, '-BuildId', 'ci5', '-DryRun', '-SimulateFailure', 'Environment'])
    expect(env.status, env.out).toBe(0)
    expect(env.out).toMatch(/updated to ci5, which works; but the Health page reports a problem of the server, not of the release \(simulated: the disk is nearly full\)\. Nothing was rolled back/)
    expect(env.out).not.toMatch(/Rolling back|restore\.ps1 -BackupPath/)
    // A release that does not answer still rolls back.
    expect(ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', config, '-BuildId', 'ci5b', '-DryRun', '-SimulateFailure', 'Health']).out).toMatch(/the new release does not answer\. Rolling back/)
    const noWorker = path.join(dir, 'noworker.config.psd1')
    writeFileSync(noWorker, readFileSync(config, 'utf8').replace("  MigrationMode = 'DbUrl'", "  MigrationMode = 'DbUrl'\r\n  WorkerExpected = $false"))
    const r = ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', noWorker, '-BuildId', 'ci5c', '-DryRun'])
    expect(r.status, r.out).toBe(0)
    expect(r.out).not.toMatch(/would (stop|start) DrishtiWorker/)
    expect(r.out).toMatch(/would start DrishtiWeb/)
    // Re-review 3 m-a: a roll back does not start it either.
    const back = ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', noWorker, '-BuildId', 'ci5d', '-DryRun', '-SimulateFailure', 'Health'])
    const after = back.out.slice(back.out.indexOf('Rolling back'))
    expect(after, back.out).toMatch(/would start DrishtiWeb/)
    expect(after).not.toMatch(/would start DrishtiWorker/)
  })

  const day = (n: number) => {
    const d = new Date(Date.now() - n * 86_400_000)
    const p = (x: number) => String(x).padStart(2, '0')
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-020000`
  }

  it('backup retention (-DryRun): older than the days AND beyond the newest few go; anything not made by backup.ps1 is never touched', () => {
    const backups = path.join(dir, 'backups')
    mkdirSync(backups, { recursive: true })
    const made = [1, 2, 40, 45, 50, 60].map((n) => `${day(n)}-nightly`)
    for (const m of made) {
      mkdirSync(path.join(backups, m))
      writeFileSync(path.join(backups, m, 'manifest.json'), '{"kind":"drishti-backup"}')
    }
    mkdirSync(path.join(backups, 'my-own-folder'))
    mkdirSync(path.join(backups, `${day(90)}-nomanifest`))
    mkdirSync(path.join(backups, `${day(91)}-otherkind`))
    writeFileSync(path.join(backups, `${day(91)}-otherkind`, 'manifest.json'), '{"kind":"something-else"}')
    const r = ps('backup.ps1', ['-ConfigPath', config, '-Tag', 'x', '-DryRun', '-ApplyRetention'])
    expect(r.status, r.out).toBe(0)
    const removed = [...r.out.matchAll(/would remove the old backup \S+\\(\S+) /g)].map((m) => m[1]).sort()
    // Keep at least 3 (the newest three: 1, 2 and 40 days old) and anything under 30 days; the rest is older and beyond them. A
    // manifest of another kind is never a candidate (review M-7).
    expect(removed).toEqual([made[3], made[4], made[5]].sort())
    rmSync(backups, { recursive: true, force: true })
  })


  it('the key copies may not live in or around the backup folder (review M-8)', () => {
    const bad = path.join(dir, 'bad.config.psd1')
    writeFileSync(bad, readFileSync(config, 'utf8').replace(/KeyBackupDir = '[^']+'/, `KeyBackupDir = '${path.join(dir, 'backups', 'keys')}'`))
    const r = ps('backup.ps1', ['-ConfigPath', bad, '-Tag', 'x', '-DryRun'])
    expect(r.status).not.toBe(0)
    expect(r.out).toMatch(/must not be the backup folder/)
  })

  it('restore refuses the live database and a database it would not create, before reading anything; the live plan is copy, prove, swap', () => {
    const r = ps('restore.ps1', ['-ConfigPath', config, '-BackupPath', dir, '-TargetDatabase', 'postgres', '-DryRun'])
    expect(r.status).not.toBe(0)
    expect(r.out).toMatch(/live database/)
    expect(ps('restore.ps1', ['-ConfigPath', config, '-BackupPath', dir, '-TargetDatabase', 'copy1', '-DryRun']).out).toMatch(/needs -CreateDatabase/)
    expect(ps('restore.ps1', ['-ConfigPath', config, '-BackupPath', dir, '-TargetDatabase', 'postgres', '-AllowLiveDatabase', '-DropAfterVerify', '-DryRun']).out).toMatch(/never applies to the live database/)
  })

  // ── DW-2: PostgREST and Supabase Auth as services, pinned program files, the backup login, the NAS copy ──
  const dataConfig = (name: string, extra = '') => {
    const file = path.join(dir, `${name}.config.psd1`)
    const ir = `${dir}\\Drishti`
    writeFileSync(file, readFileSync(config, 'utf8')
      .replace("Services = @('DrishtiGo2rtc', 'DrishtiWorker', 'DrishtiGateway', 'DrishtiWeb')", "Services = @('DrishtiPostgrest', 'DrishtiAuth', 'DrishtiGo2rtc', 'DrishtiWorker', 'DrishtiGateway', 'DrishtiWeb')")
      .replace(/  Database = @\{[^\n]*\n/, `  Database = @{ Mode = 'Direct'; PgBin = 'C:\\pg\\bin'; Host = '10.9.9.9'; Port = 5433; User = 'ckdrishti_backup'; PasswordEnv = 'DRISHTI_BACKUP_PASSWORD'; PassFile = '${ir}\\config\\backup.pgpass'; MigrateUser = 'ckdrishti_owner'; MigratePasswordEnv = 'DRISHTI_OWNER_PASSWORD'; Name = 'ckdrishti'; CaFile = '${caFile}' }\n`)
      .replace("  MigrationMode = 'DbUrl'", [
        "  MigrationMode = 'Runner'",
        `  PostgrestExe = '${ir}\\postgrest\\postgrest.exe'; AuthExe = '${ir}\\auth\\auth.exe'`,
        `  DataServices = @{ ApprovedDir = '${dir}\\approved'; Files = @(@{ File = 'postgrest\\pin-a.txt'; Sha256 = '${createHash('sha256').update('pinned-a').digest('hex')}' }, @{ File = 'auth\\pin-b.txt'; Sha256 = '${createHash('sha256').update('pinned-b').digest('hex')}' }) }`,
        `  Nas = @{ Path = '${dir}\\nas'; Days = 90; KeepAtLeast = 14; EncryptionKeyFile = '${ir}\\config\\backup-nas.key' }`,
        extra,
      ].join('\r\n')))
    return file
  }

  // DW-2 fix round 2 (re-review 2, RR2-N2): an existing install may keep data-service addresses without TLS settings (PostgREST and
  // Supabase Auth then use sslmode=prefer). With a remote database server, Audit and the update preflight refuse unless both addresses
  // say sslmode=verify-full with sslrootcert = Database.CaFile. Messages name the setting, never the address (it holds a password).
  it('RR2-N2: data-service addresses must use verify-full with Database.CaFile on a remote server (checker, Audit, update preflight)', () => {
    const enc = encodeURIComponent(caFile)
    const out = psCommon([
      `$ca = ${quote(caFile)}`,
      'function T($u) { $w = Get-DrishtiDbUriTlsProblem -Name "X" -Uri $u -CaFile $ca; if ($w) { $w } else { "ok" } }',
      '"none=$(T \'postgres://a:secret-pw@10.0.0.205:5432/d\')"',
      '"require=$(T \'postgres://a:secret-pw@10.0.0.205:5432/d?sslmode=require\')"',
      '"noroot=$(T \'postgres://a:secret-pw@10.0.0.205:5432/d?sslmode=verify-full\')"',
      '"other=$(T \'postgres://a:secret-pw@10.0.0.205:5432/d?sslmode=verify-full&sslrootcert=C%3A%5Cother.crt\')"',
      '"twice=$(T \'postgres://a:secret-pw@10.0.0.205:5432/d?sslmode=disable&sslmode=verify-full\')"',
      `"good=$(T 'postgres://a:secret-pw@10.0.0.205:5432/d?application_name=x&sslmode=verify-full&sslrootcert=${enc}')"`,
      '"empty=$(T \'\')"',
    ])
    expect(out).toMatch(/^none=X has no sslmode \(PostgREST and Supabase Auth then use prefer: no certificate check\)\r?$/m)
    expect(out).toMatch(/^require=X has sslmode=require, not verify-full\r?$/m)
    expect(out).toMatch(/^noroot=X has no sslrootcert/m)
    expect(out).toMatch(/^other=X has sslrootcert=C:\\other\.crt, not Database\.CaFile/m)
    expect(out).toMatch(/^twice=X sets sslmode twice\r?$/m)
    expect(out).toMatch(/^good=ok\r?$/m)
    expect(out).toMatch(/^empty=X is not set\r?$/m)
    expect(out).not.toContain('secret-pw')
    // Audit and the update preflight on a remote server (10.9.9.9): postgrest.env without TLS settings, auth.env with them.
    const cfgDir = path.join(dir, 'Drishti', 'config')
    const hadRoot = existsSync(path.join(dir, 'Drishti'))
    mkdirSync(cfgDir, { recursive: true })
    try {
      writeFileSync(path.join(cfgDir, 'postgrest.env'), 'PGRST_DB_URI=postgres://authenticator:rest-secret@10.9.9.9:5433/ckdrishti\r\n')
      writeFileSync(path.join(cfgDir, 'auth.env'), `GOTRUE_DB_DATABASE_URL=postgres://drishti_auth:auth-secret@10.9.9.9:5433/ckdrishti?sslmode=verify-full&sslrootcert=${enc}\r\n`)
      const file = dataConfig('tls-check', "  ")
      mkdirSync(path.join(dir, 'approved', 'postgrest'), { recursive: true })
      mkdirSync(path.join(dir, 'approved', 'auth'), { recursive: true })
      writeFileSync(path.join(dir, 'approved', 'postgrest', 'pin-a.txt'), 'pinned-a')
      writeFileSync(path.join(dir, 'approved', 'auth', 'pin-b.txt'), 'pinned-b')
      const probs = psCommon([`$c = Read-DrishtiConfig -Path ${quote(file)}`, '@(Get-DrishtiDataServiceTlsProblems -Config $c) | ForEach-Object { "P: $_" }'])
      expect(probs.match(/^P: /gm)?.length, probs).toBe(1)
      expect(probs).toMatch(/^P: postgrest\.env PGRST_DB_URI has no sslmode .*the connection of postgrest to 10\.9\.9\.9 would not check the server's certificate; run node scripts\\gen-secrets\.mjs --set-db-ca-file <Database\.CaFile> --config-dir /m)
      const upd = ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', file, '-BuildId', 'tls1', '-DryRun'])
      expect(upd.status).not.toBe(0)
      expect(flat(upd.out)).toMatch(/Refused before anything was changed: postgrest\.env PGRST_DB_URI has no sslmode .*\(dry run: the real run would refuse here too\)/)
      expect(upd.out).not.toMatch(/would stop|robocopy|reading the migration runner's plan|rest-secret|auth-secret/)
      const audit = ps('drishti-services.ps1', ['-Action', 'Audit', '-ConfigPath', file])
      expect(flat(audit.out)).toMatch(/postgrest\.env PGRST_DB_URI has no sslmode/)
      expect(audit.out).not.toMatch(/rest-secret|auth-secret/)
      // Both addresses with the settings: no problem; a loopback server is not checked.
      writeFileSync(path.join(cfgDir, 'postgrest.env'), `PGRST_DB_URI=postgres://authenticator:rest-secret@10.9.9.9:5433/ckdrishti?sslmode=verify-full&sslrootcert=${enc}\r\n`)
      expect(psCommon([`$c = Read-DrishtiConfig -Path ${quote(file)}`, '"n=$(@(Get-DrishtiDataServiceTlsProblems -Config $c).Count)"'])).toMatch(/^n=0\r?$/m)
      writeFileSync(path.join(cfgDir, 'postgrest.env'), 'PGRST_DB_URI=postgres://authenticator:rest-secret@127.0.0.1:5433/ckdrishti\r\n')
      expect(psCommon([`$c = Read-DrishtiConfig -Path ${quote(file)}`, '$c.Database.Host = "127.0.0.1"', '"n=$(@(Get-DrishtiDataServiceTlsProblems -Config $c).Count)"'])).toMatch(/^n=0\r?$/m)
      // Fix round 3 (re-review 3 nit): Database.Host on loopback, but an address that points at another host (in its authority, or a
      // host= parameter) is checked all the same; a Unix socket path or loopback is not.
      writeFileSync(path.join(cfgDir, 'postgrest.env'), 'PGRST_DB_URI=postgres://authenticator:rest-secret@10.9.9.9:5433/ckdrishti\r\n')
      const loop = psCommon([`$c = Read-DrishtiConfig -Path ${quote(file)}`, '$c.Database.Host = "127.0.0.1"', '@(Get-DrishtiDataServiceTlsProblems -Config $c) | ForEach-Object { "P: $_" }'])
      expect(loop.match(/^P: /gm)?.length, loop).toBe(1)
      expect(loop).toMatch(/^P: postgrest\.env PGRST_DB_URI has no sslmode .*the connection of postgrest to 10\.9\.9\.9 would not check/m)
      expect(loop).not.toContain('rest-secret')
      writeFileSync(path.join(cfgDir, 'postgrest.env'), 'PGRST_DB_URI=postgres://authenticator:rest-secret@127.0.0.1:5433/ckdrishti?host=db.example.test\r\n')
      expect(psCommon([`$c = Read-DrishtiConfig -Path ${quote(file)}`, '$c.Database.Host = "127.0.0.1"', '"n=$(@(Get-DrishtiDataServiceTlsProblems -Config $c).Count)"'])).toMatch(/^n=1\r?$/m)
      const hosts = psCommon([
        '"a=$(@(Get-DrishtiDbUriHosts -Uri \'postgres://u:p%40w@h1:1,[::1]:2/d?hostaddr=10.1.1.1\') -join \'|\')"',
        '"r1=$(Test-DrishtiDbUriRemote -Uri \'postgres://u:pw@localhost:5432/d\')"',
        '"r2=$(Test-DrishtiDbUriRemote -Uri \'postgres://u:pw@[::1]:5432/d?host=/var/run/pg\')"',
        '"r3=$(Test-DrishtiDbUriRemote -Uri \'postgres://u:pw@127.0.0.1/d?host=10.2.2.2\')"',
        '"r4=$(Test-DrishtiDbUriRemote -Uri \'\')"',
      ])
      expect(hosts).toMatch(/^a=h1\|\[::1\]\|10\.1\.1\.1\r?$/m)
      expect(hosts).toMatch(/^r1=False\r?$/m)
      expect(hosts).toMatch(/^r2=False\r?$/m)
      expect(hosts).toMatch(/^r3=True\r?$/m)
      expect(hosts).toMatch(/^r4=False\r?$/m)
    } finally {
      rmSync(path.join(dir, 'approved'), { recursive: true, force: true })
      if (hadRoot) for (const n of ['postgrest.env', 'auth.env']) rmSync(path.join(cfgDir, n), { force: true })
      else rmSync(path.join(dir, 'Drishti'), { recursive: true, force: true })
    }
  })

  it('DW-2 install -WhatIf: DrishtiPostgrest and DrishtiAuth first, own accounts and program folders, env files read by their own service only, no secret on a command line', () => {
    const file = dataConfig('data')
    // Fix round 1 (R6): without the approved copies the install refuses, after the folders are made and locked, before any service.
    const refused = ps('drishti-services.ps1', ['-Action', 'Install', '-ConfigPath', file, '-WhatIf'])
    expect(refused.status).not.toBe(0)
    expect(refused.out).toMatch(/Refused: \S+\\approved\\postgrest\\pin-a\.txt is missing/)
    expect(refused.out).not.toMatch(/New-Service/)
    mkdirSync(path.join(dir, 'approved', 'postgrest'), { recursive: true })
    mkdirSync(path.join(dir, 'approved', 'auth'), { recursive: true })
    writeFileSync(path.join(dir, 'approved', 'postgrest', 'pin-a.txt'), 'pinned-a')
    writeFileSync(path.join(dir, 'approved', 'auth', 'pin-b.txt'), 'pinned-b')
    const r = ps('drishti-services.ps1', ['-Action', 'Install', '-ConfigPath', file, '-WhatIf'])
    rmSync(path.join(dir, 'approved'), { recursive: true, force: true })
    expect(r.status, r.out).toBe(0)
    // Fix round 1 (R6): the program files are copied only into the locked program folders, then every pin is checked, before the host.
    order(r.out, [`would lock ${dir}\\Drishti\\postgrest:`, `would copy ${dir}\\approved\\postgrest\\pin-a.txt -> ${dir}\\Drishti\\postgrest\\pin-a.txt (into the locked folder; SHA-256 checked`,
      `would copy ${dir}\\approved\\auth\\pin-b.txt -> ${dir}\\Drishti\\auth\\pin-b.txt`, 'would then check DrishtiPostgrest, DrishtiAuth: every pinned file the pinned one, no other file', 'New-Service -Name DrishtiPostgrest'])
    order(r.out, ['New-Service -Name DrishtiPostgrest', 'New-Service -Name DrishtiAuth', 'New-Service -Name DrishtiGo2rtc', 'New-Service -Name DrishtiWeb'])
    for (const s of ['DrishtiPostgrest', 'DrishtiAuth']) {
      expect(r.out).toContain(`sc.exe config ${s} start= delayed-auto obj= NT SERVICE\\${s}`)
      expect(r.out).toMatch(new RegExp(`would lock \\S+\\\\logs\\\\${s}: .* NT SERVICE\\\\${s}:\\(OI\\)\\(CI\\)M`))
    }
    expect(r.out).toMatch(/would lock \S+\\Drishti\\postgrest: .* NT SERVICE\\DrishtiPostgrest:\(OI\)\(CI\)RX/)
    expect(r.out).toMatch(/would lock \S+\\Drishti\\auth: .* NT SERVICE\\DrishtiAuth:\(OI\)\(CI\)RX/)
    expect(r.out).toMatch(/would lock \S+\\config\\postgrest\.env: .* NT SERVICE\\DrishtiPostgrest:R/)
    expect(r.out).toMatch(/would lock \S+\\config\\auth\.env: .* NT SERVICE\\DrishtiAuth:R/)
    for (const l of r.out.split(/\r?\n/).filter((x) => /would lock \S+\\(Drishti\\postgrest|config\\postgrest\.env):/.test(x))) expect(l).not.toMatch(/Drishti(Auth|Web|Worker|Gateway|Go2rtc):/)
    for (const l of r.out.split(/\r?\n/).filter((x) => /would lock \S+\\(Drishti\\auth|config\\auth\.env):/.test(x))) expect(l).not.toMatch(/Drishti(Postgrest|Web|Worker|Gateway|Go2rtc):/)
    // The approved folder and the backup login's password file: the Administrators and SYSTEM only.
    expect(r.out).toMatch(/would lock \S+\\approved: /)
    expect(r.out).not.toMatch(/would lock \S+\\approved: [^\n]*NT SERVICE/)
    expect(r.out).toMatch(/would lock \S+\\config\\backup\.pgpass: /)
    expect(r.out).not.toMatch(/would lock \S+\\config\\backup\.pgpass: [^\n]*NT SERVICE/)
    // The host's .conf names the env file and the program; the secrets never reach a command line.
    const conf = psCommon([`$c = Read-DrishtiConfig -Path ${quote(file)}`, '$d = @(Get-DrishtiServiceDefinitions -Config $c)', "ConvertTo-DrishtiHostConf -Definition ($d | Where-Object Name -eq 'DrishtiAuth') -Config $c", "ConvertTo-DrishtiHostConf -Definition ($d | Where-Object Name -eq 'DrishtiPostgrest') -Config $c"])
    expect(conf).toMatch(/exe=\S+\\auth\\auth\.exe\r?\narg=serve\r?\nworkdir=\S+\\auth\r?\nenvfile=\S+\\config\\auth\.env/)
    expect(conf).toMatch(/exe=\S+\\postgrest\\postgrest\.exe\r?\nworkdir=\S+\\postgrest\r?\nenvfile=\S+\\config\\postgrest\.env/)
    expect(conf).not.toMatch(/PGRST_|GOTRUE_|password/i)
    // Stop order: the data services last; start order: first.
    const st = ps('drishti-services.ps1', ['-Action', 'Restart', '-ConfigPath', file, '-WhatIf'])
    order(st.out, ['would stop DrishtiWeb', 'would stop DrishtiAuth', 'would stop DrishtiPostgrest', 'would start DrishtiPostgrest', 'would start DrishtiAuth', 'would start DrishtiWeb'])
    expect(readdirSync(dir)).not.toContain('Drishti')
  })

  // Security fix round 3 (R2-N1): auth migrate as drishti_auth_migrator (the DBA's password for this run), then auth-ownership.sql as
  // the superuser with event triggers off; bootstrap-owner-after-auth.sql is no longer run.
  it('DW-2 AuthMigrate -WhatIf: auth.exe migrate as drishti_auth_migrator, then auth-ownership.sql as the superuser; never bootstrap-owner-after-auth.sql', () => {
    const r = ps('drishti-services.ps1', ['-Action', 'AuthMigrate', '-ConfigPath', dataConfig('authmigrate'), '-WhatIf'])
    expect(r.status, r.out).toBe(0)
    // Security re-review 3: the migration login is NOLOGIN except while auth migrate runs; switched on first, off by auth-ownership.sql.
    order(r.out, ['would switch drishti_auth_migrator on (ALTER ROLE drishti_auth_migrator LOGIN', 'for the migrate only',
      'would run: ', 'auth.exe migrate as drishti_auth_migrator (password from $env:DRISHTI_AUTH_MIGRATOR_PASSWORD', 'auth.env in its own environment only',
      'auth-ownership.sql on ckdrishti as the superuser', 'with event triggers off (-v owner=ckdrishti_owner)'])
    expect(r.out).not.toMatch(/bootstrap-owner-after-auth/)
    expect(ps('drishti-services.ps1', ['-Action', 'AuthMigrate', '-ConfigPath', config, '-WhatIf']).out).toMatch(/AuthExe is not set/)
    // The migration's environment: the migrator's address (host, port, database, TLS kept), never the index worker; auth.env's own
    // address must be the runtime login's.
    const out = psCommon([
      "$t = \"GOTRUE_DB_DATABASE_URL=postgres://drishti_auth:runtime-pw@10.0.0.205:5432/ckdrishti?sslmode=verify-full&sslrootcert=D%3A%5Cca.crt`r`nGOTRUE_JWT_SECRET=s`r`nGOTRUE_INDEX_WORKER_ENSURE_USER_SEARCH_INDEXES_EXIST=true`r`n\"",
      "$m = Get-DrishtiAuthMigrateSettings -AuthEnvText $t -User 'drishti_auth_migrator' -Password 'p@ss/w:rd'",
      '"url=$($m[\'GOTRUE_DB_DATABASE_URL\'])"',
      '"keys=$(@($m.Keys) -join \',\')"',
      "try { Get-DrishtiAuthMigrateSettings -AuthEnvText 'GOTRUE_DB_DATABASE_URL=postgres://drishti_auth_migrator:x@h:1/d' -User 'drishti_auth_migrator' -Password 'x' | Out-Null; 'other=accepted' } catch { 'other=refused' }",
    ])
    expect(out).toMatch(/^url=postgres:\/\/drishti_auth_migrator:p%40ss%2Fw%3Ard@10\.0\.0\.205:5432\/ckdrishti\?sslmode=verify-full&sslrootcert=D%3A%5Cca\.crt\r?$/m)
    expect(out).toMatch(/^keys=GOTRUE_DB_DATABASE_URL,GOTRUE_JWT_SECRET\r?$/m)
    expect(out).toMatch(/^other=refused\r?$/m)
    expect(out).not.toMatch(/runtime-pw/)
  })

  // Security fix round 4: LOGIN, migrate, NOLOGIN always (try/finally: exit code 1 and a thrown migrate too), then auth-ownership.sql
  // only after a good migrate; the two ALTERs go to the superuser configuration. Database and child calls are replaced and recorded.
  it('DW-2 AuthMigrate order: LOGIN, migrate, NOLOGIN even on failure, then auth-ownership.sql', () => {
    const out = psCommon([
      '$d = Join-Path ([IO.Path]::GetTempPath()) ("drishti-am-" + [guid]::NewGuid().ToString("N")); New-Item -ItemType Directory $d | Out-Null',
      '[IO.File]::WriteAllText((Join-Path $d "auth-stand-in.txt"), "x")',
      '[IO.File]::WriteAllText((Join-Path $d "auth.env"), "GOTRUE_DB_DATABASE_URL=postgres://drishti_auth:rt@127.0.0.1:5432/ckdrishti`r`nGOTRUE_JWT_SECRET=s`r`n")',
      '$env:DRISHTI_AUTH_MIGRATOR_PASSWORD = "m"',
      '$cfg = @{ AuthExe = (Join-Path $d "auth-stand-in.txt"); ConfigDir = $d; Database = @{ Mode = "Direct"; Host = "127.0.0.1"; Name = "ckdrishti"; MigrateUser = "ckdrishti_owner"; User = "b" } }',
      '$su = @{ Database = @{ User = "postgres" }; Superuser = $true }',
      '$script:calls = New-Object System.Collections.Generic.List[string]; $script:childMode = "ok"',
      'function Invoke-DrishtiSql { param($Config, $Database, $Sql) $script:calls.Add("sql[$($Config.Database.User)]:$Sql") }',
      'function Invoke-DrishtiQuietChild { param($FilePath, $Arguments, $WorkDir, $Environment) $script:calls.Add("migrate:$($Environment[\'GOTRUE_DB_DATABASE_URL\'] -replace \'@.*$\', \'\')"); if ($script:childMode -eq "throw") { throw "boom" }; if ($script:childMode -eq "fail") { return 1 }; return 0 }',
      'function Invoke-DrishtiSuperuserPsqlFile { param($Config, $File, $Database, $Variables) $script:calls.Add("psql[$($Config.Database.User)]:$([IO.Path]::GetFileName($File))") }',
      'function Write-DrishtiStep { param($Kind, $Message) }',
      'foreach ($m in "ok", "fail", "throw") { $script:calls.Clear(); $script:childMode = $m; try { Invoke-DrishtiAuthMigrate -Config $cfg -ScriptRoot "C:\\R" -SuperuserConfig $su; $r = "returned" } catch { $r = "threw" }; "$m=$r|$($script:calls -join \'|\')" }',
      // RR2-N2: a remote server: auth.env's address (the migrator's connection) must say verify-full with sslrootcert = CaFile.
      '$ca = Join-Path $d "db-ca.crt"; [IO.File]::WriteAllText($ca, "x"); $cfg.Database.Host = "10.0.0.205"; $cfg.Database.CaFile = $ca',
      '$script:calls.Clear(); $script:childMode = "ok"; try { Invoke-DrishtiAuthMigrate -Config $cfg -ScriptRoot "C:\\R" -SuperuserConfig $su; "plain=returned" } catch { "plain=threw|$($script:calls.Count)|$($_.Exception.Message -replace \'\\s+\', \' \')" }',
      '[IO.File]::WriteAllText((Join-Path $d "auth.env"), "GOTRUE_DB_DATABASE_URL=postgres://drishti_auth:rt@10.0.0.205:5432/ckdrishti?sslmode=verify-full&sslrootcert=$([uri]::EscapeDataString($ca))`r`nGOTRUE_JWT_SECRET=s`r`n")',
      '$script:calls.Clear(); try { Invoke-DrishtiAuthMigrate -Config $cfg -ScriptRoot "C:\\R" -SuperuserConfig $su; "tls=returned|$($script:calls -join \'|\')" } catch { "tls=threw|$($_.Exception.Message)" }',
      'Remove-Item Env:DRISHTI_AUTH_MIGRATOR_PASSWORD; Remove-Item -Recurse -Force $d',
    ])
    expect(out).toMatch(/^plain=threw\|0\|auth\.env GOTRUE_DB_DATABASE_URL has no sslmode .*the migrator's password would go over a connection that does not check the server's certificate.*--set-db-ca-file.*Nothing was run\./m)
    expect(out).toMatch(/^tls=returned\|sql\[postgres\]:ALTER ROLE drishti_auth_migrator LOGIN;\|migrate:postgres:\/\/drishti_auth_migrator:m\|/m)
    expect(out).not.toMatch(/rt@/)
    const login = 'sql[postgres]:ALTER ROLE drishti_auth_migrator LOGIN;'
    const nologin = 'sql[postgres]:ALTER ROLE drishti_auth_migrator NOLOGIN;'
    const migrate = 'migrate:postgres://drishti_auth_migrator:m'
    const lines = out.split(/\r?\n/)
    expect(lines, out).toContain(`ok=returned|${login}|${migrate}|${nologin}|psql[postgres]:auth-ownership.sql`)
    expect(lines, out).toContain(`fail=threw|${login}|${migrate}|${nologin}`)
    expect(lines, out).toContain(`throw=threw|${login}|${migrate}|${nologin}`)
  })

  // Found by the round 3 rehearsal on a real cluster: pg_catalog.substring(x FROM 'p') is a syntax error (the qualified name takes
  // the call form only), and Invoke-DrishtiSql's lines come back as ONE array (return ,...), which @(...) -join turned into
  // 'System.String[]'. Invoke-DrishtiSql is replaced here by one that returns the way the real one does.
  it('DW-2 Vault version and key path read through Invoke-DrishtiSql: function-call SQL, nested result flattened', () => {
    const out = psCommon([
      '$script:sqls = @()',
      'function Invoke-DrishtiSql { param($Config, $Database, $Sql) $script:sqls += $Sql; if ($Sql -match "obj_description") { return ,@(\'5\') } return ,@("  SELECT vault._read_key(\'C:/Drishti/key\'\'s/vault.key\')  ") }',
      '"version=$(Get-DrishtiVaultVersion -Config @{} -Database ckdrishti)"',
      '"path=$(Get-DrishtiVaultKeyPath -Config @{} -Database ckdrishti)"',
      // The version query was issued once, in the call form (the old text had " FROM 'version").
      '"call-form=$(@($script:sqls | Where-Object { $_ -match \'obj_description\' -and $_ -notmatch \' FROM .version\' }).Count)"',
    ])
    expect(out).toMatch(/^version=5\r?$/m)
    expect(out).toMatch(/^path=C:\/Drishti\/key's\/vault\.key\r?$/m)
    expect(out).toMatch(/^call-form=1\r?$/m)
  })

  it('DW-2 decisions on made-up data: the pinned-file plan, the env-file reader, the password mask', () => {
    const pin = (s: string) => createHash('sha256').update(s).digest('hex')
    const out = psCommon([
      `$h = @{ 'C:\\I\\pg\\same.dll' = '${pin('a')}'; 'C:\\A\\pg\\new.dll' = '${pin('b')}'; 'C:\\I\\pg\\new.dll' = '${pin('old')}'; 'C:\\A\\pg\\bad.dll' = '${pin('evil')}' }`,
      '$hash = { param($p) if ($h.ContainsKey($p)) { $h[$p] } else { $null } }',
      `$files = @(@{ File = 'pg\\same.dll'; Sha256 = '${pin('a')}' }, @{ File = 'pg\\new.dll'; Sha256 = '${pin('b')}' }, @{ File = 'pg\\bad.dll'; Sha256 = '${pin('b')}' }, @{ File = 'pg\\gone.dll'; Sha256 = '${pin('c')}' }, @{ File = '..\\x.dll'; Sha256 = '${pin('c')}' }, @{ File = 'pg\\short.dll'; Sha256 = 'abc' }, @{ File = 'other\\x.dll'; Sha256 = '${pin('c')}' })`,
      "$plan = @(Get-DrishtiBinaryPlan -Files $files -ApprovedDir 'C:\\A' -InstallRoot 'C:\\I' -ServiceDirs @{ DrishtiPostgrest = 'C:\\I\\pg' } -Hash $hash)",
      '$plan | ForEach-Object { "bin=$($_.File)|$($_.Action)|$($_.Service)|$($_.Reason)" }',
      '$e = ConvertFrom-DrishtiEnvText -Text "# c`r`nA=1`r`n  B = \'two\' `r`nC=`"x=y`"`r`nnot a line`r`n"',
      '"env=$($e.Keys -join \',\')|$($e[\'A\'])|$($e[\'B\'])|$($e[\'C\'])"',
      '"mask=$(Hide-DrishtiSecretText -Text \'level=error msg=failed dsn=postgres://drishti_auth:S3cr3t-Value@10.0.0.205:5432/ckdrishti password=hunter22 token: abc\')"',
      // Fix round 1 (R10): a JSON log line (Supabase Auth logs JSON) is masked too.
      `"mask2=$(Hide-DrishtiSecretText -Text '{"level":"error","db_password":"hunter22","jwt_secret": "S3cr3t","msg":"ok"}')"`,
    ])
    expect(out).toMatch(/^bin=pg\\same\.dll\|same\|DrishtiPostgrest\|$/m)
    expect(out).toMatch(/^bin=pg\\new\.dll\|copy\|DrishtiPostgrest\|$/m)
    expect(out).toMatch(/^bin=pg\\bad\.dll\|refuse\|DrishtiPostgrest\|C:\\A\\pg\\bad\.dll has SHA-256 [0-9a-f]{64}, not the pinned/m)
    expect(out).toMatch(/^bin=pg\\gone\.dll\|refuse\|DrishtiPostgrest\|C:\\A\\pg\\gone\.dll is missing \(put the checked copy there; the scripts download nothing\)/m)
    expect(out).toMatch(/^bin=\.\.\\x\.dll\|refuse\|\|'\.\.\\x\.dll' is not a plain relative path/m)
    expect(out).toMatch(/^bin=pg\\short\.dll\|refuse\|\|the pin of pg\\short\.dll is not a SHA-256/m)
    expect(out).toMatch(/^bin=other\\x\.dll\|refuse\|\|other\\x\.dll is not in the folder of a configured data service/m)
    expect(out).toMatch(/^env=A,B,C\|1\|two\|x=y$/m)
    expect(out).toMatch(/^mask=level=error msg=failed dsn=postgres:\/\/drishti_auth:\*\*\*@10\.0\.0\.205:5432\/ckdrishti password=\*\*\* token: \*\*\*$/m)
    expect(out).toMatch(/^mask2=\{"level":"error","db_password":\*\*\*,"jwt_secret": \*\*\*,"msg":"ok"\}$/m)
    expect(out).not.toMatch(/S3cr3t|hunter22/)
  })

  it('DW-2 update -DryRun: a missing or wrong approved program file is refused before anything else; the plan names each file', () => {
    const file = dataConfig('upd')
    const r = ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', file, '-BuildId', 'dw2', '-RollbackDatabase', 'None', '-DryRun'], 'Remove-Item Env:DRISHTI_OWNER_PASSWORD -ErrorAction SilentlyContinue; ')
    expect(r.status).not.toBe(0)
    expect(r.out).toMatch(/program file postgrest\\pin-a\.txt: refuse \(\S+\\approved\\postgrest\\pin-a\.txt is missing/)
    expect(r.out).toMatch(/Refused before anything was changed: /)
    expect(r.out).not.toMatch(/reading the migration runner's plan|robocopy|would stop|npm ci/)
    // With the checked copies in the approved folder (plain data files here): planned as copies; then the runner's plan is read (and
    // refused here without the owner's password variable), still before anything is built or stopped.
    mkdirSync(path.join(dir, 'approved', 'postgrest'), { recursive: true })
    mkdirSync(path.join(dir, 'approved', 'auth'), { recursive: true })
    writeFileSync(path.join(dir, 'approved', 'postgrest', 'pin-a.txt'), 'pinned-a')
    writeFileSync(path.join(dir, 'approved', 'auth', 'pin-b.txt'), 'pinned-b')
    const r2 = ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', file, '-BuildId', 'dw2', '-RollbackDatabase', 'None', '-DryRun'], 'Remove-Item Env:DRISHTI_OWNER_PASSWORD -ErrorAction SilentlyContinue; ')
    expect(r2.out).toMatch(/program file postgrest\\pin-a\.txt: copy/)
    expect(r2.out).toMatch(/program file auth\\pin-b\.txt: copy/)
    order(r2.out, ['program file auth', "reading the migration runner's plan", 'Environment variable DRISHTI_OWNER_PASSWORD'])
    expect(r2.out).not.toMatch(/robocopy|would stop|npm ci/)
    rmSync(path.join(dir, 'approved'), { recursive: true, force: true })
  })

  it('DW-2 backup -DryRun -CopyToNas: the NAS copy checked there by SHA-256, its own retention; never with the key folder; the CityKart example fits', () => {
    const file = dataConfig('nas')
    const r = ps('backup.ps1', ['-ConfigPath', file, '-Tag', 'nightly', '-CopyToNas', '-ApplyRetention', '-DryRun'])
    expect(r.status, r.out).toBe(0)
    // Fix round 1 (R1 / R8): encrypted first on this server; copied to .partial, checked there, then renamed.
    order(r.out, ['would encrypt db.dump with ', 'backup-nas.key (AES-256-CBC + HMAC-SHA256, encrypt-then-MAC)', 'the NAS never receives the plain dump',
      'into ', '.partial, check the SHA-256 of db.dump.enc there, then rename it to ', 'never counted by the retention'])
    expect(r.out).toMatch(/would copy \S+-nightly to \S+\\nas\\\d{8}-\d{6}-nightly \(robocopy, never through a link\): db\.dump\.enc and manifest\.json into \S+\\nas\\\d{8}-\d{6}-nightly\.partial/)
    // -CopyToNas without Nas.EncryptionKeyFile, or with the key among the dumps or on the NAS, is refused.
    const noKey = path.join(dir, 'nas-nokey.config.psd1')
    writeFileSync(noKey, readFileSync(file, 'utf8').replace(/; EncryptionKeyFile = '[^']*'/, ''))
    expect(ps('backup.ps1', ['-ConfigPath', noKey, '-Tag', 'x', '-CopyToNas', '-DryRun']).out).toMatch(/Nas\.EncryptionKeyFile is needed: the NAS copy is encrypted with it/)
    for (const where of [`${dir}\\nas\\k.key`, `${dir}\\backups\\k.key`]) {
      const inside = path.join(dir, 'nas-keyin.config.psd1')
      writeFileSync(inside, readFileSync(file, 'utf8').replace(/EncryptionKeyFile = '[^']*'/, `EncryptionKeyFile = '${where}'`))
      const k = ps('backup.ps1', ['-ConfigPath', inside, '-Tag', 'x', '-CopyToNas', '-DryRun'])
      expect(k.status).not.toBe(0)
      expect(k.out).toMatch(/Nas\.EncryptionKeyFile \(\S+\) must not lie in /)
    }
    // -CreateEncryptionKey: a plan only in a dry run; it refuses to replace an existing key.
    const ck0 = ps('backup.ps1', ['-ConfigPath', file, '-CreateEncryptionKey', '-DryRun'])
    expect(ck0.status, ck0.out).toBe(0)
    expect(ck0.out).toMatch(/would create \S+backup-nas\.key \(32 random bytes, locked to SYSTEM and the Administrators before the key goes in\) and print its key id/)
    expect(ck0.out).not.toMatch(/would dump|pg_dump/)
    expect(r.out).toMatch(/would apply the retention on \S+\\nas \(older than 90 days, beyond the newest 14\)/)
    // The NAS path may not be, contain or lie inside the key folder (or the local backup folder).
    const bad = path.join(dir, 'nas-bad.config.psd1')
    writeFileSync(bad, readFileSync(file, 'utf8').replace(`Path = '${dir}\\nas'`, `Path = '${dir}\\keys\\nas'`))
    const b = ps('backup.ps1', ['-ConfigPath', bad, '-Tag', 'x', '-CopyToNas', '-DryRun'])
    expect(b.status).not.toBe(0)
    expect(b.out).toMatch(/Nas\.Path \(\S+\) must not be, contain or lie inside/)
    expect(ps('backup.ps1', ['-ConfigPath', config, '-Tag', 'x', '-CopyToNas', '-DryRun']).out).toMatch(/-CopyToNas needs Nas\.Path/)
    // VaultKey.Mode 'None' with no KeyBackupDir (the CityKart app server: the key stays on the database server) is a valid configuration
    // under strict mode (the DW-2 rehearsal found a strict-mode error here).
    const none = path.join(dir, 'nas-none.config.psd1')
    writeFileSync(none, readFileSync(file, 'utf8').replace(/  VaultKey = @\{[^\n]*\n/, "  VaultKey = @{ Mode = 'None' }\n"))
    const n = ps('backup.ps1', ['-ConfigPath', none, '-Tag', 'nightly', '-CopyToNas', '-DryRun'])
    expect(n.status, n.out).toBe(0)
    expect(n.out).toMatch(/would copy \S+-nightly to \S+\\nas\\\S+ \(robocopy/)
    // The CityKart example: a plain PostgreSQL server (Direct + Runner), the six services, every program file pinned, no Docker.
    const ck = psCommon([
      `$c = Read-DrishtiConfig -Path ${quote(path.join(WIN, 'drishti.config.citykart.example.psd1'))}`,
      'Assert-DrishtiConfigConsistent -Config $c -ForUpdate',
      '"names=$((@(Get-DrishtiServiceDefinitions -Config $c) | ForEach-Object Name) -join \',\')"',
      '"files=$(@($c.DataServices.Files).Count)|$(@($c.DataServices.Files | Where-Object { $_.Sha256 -match \'^[0-9a-f]{64}$\' }).Count)"',
      '"dirs=$((Get-DrishtiDataServiceDirs -Config $c).Keys -join \',\')"',
      '"db=$($c.Database.Host)|$($c.Database.Name)|$($c.Database.User)|$($c.Database.MigrateUser)|$($c.MigrationMode)|$($c.VaultKey.Mode)|$($c.Nas.Path)"',
      '"docker=$($c.ContainsKey(\'DockerExe\'))"',
    ])
    expect(ck).toMatch(/^names=DrishtiWeb,DrishtiWorker,DrishtiGateway,DrishtiGo2rtc,DrishtiPostgrest,DrishtiAuth$/m)
    expect(ck).toMatch(/^files=8\|8$/m)
    expect(ck).toMatch(/^dirs=(DrishtiPostgrest,DrishtiAuth|DrishtiAuth,DrishtiPostgrest)$/m)
    expect(ck).toMatch(/^db=10\.0\.0\.205\|ckdrishti\|ckdrishti_backup\|ckdrishti_owner\|Runner\|None\|\\\\10\.0\.0\.25\\ckapplications_data\\CKDRISHTI_DATA$/m)
    expect(ck).toMatch(/^docker=False$/m)
    rmSync(path.join(dir, 'backups'), { recursive: true, force: true })
  })

  it('DW-2 restore -DryRun on a plain PostgreSQL server: a superuser login for this run only, then the runner and check.sql on the result', () => {
    const file = dataConfig('rs')
    const bk = path.join(dir, 'bk-dw2')
    mkdirSync(bk, { recursive: true })
    const dump = Buffer.from('not a real dump')
    writeFileSync(path.join(bk, 'db.dump'), dump)
    writeFileSync(path.join(bk, 'manifest.json'), JSON.stringify({ kind: 'drishti-backup', migration: '20261021000066', dump: { sha256: createHash('sha256').update(dump).digest('hex'), bytes: dump.length } }))
    const r = ps('restore.ps1', ['-ConfigPath', file, '-BackupPath', bk, '-TargetDatabase', 'drishti_restore_dw2', '-CreateDatabase', '-SourcePath', ROOT, '-DbUser', 'postgres', '-DbPasswordEnv', 'DRISHTI_DBA_PASSWORD', '-ApplyMigrations', '-DryRun'])
    expect(r.status, r.out).toBe(0)
    order(r.out, ['would create the new database OWNED by ckdrishti_owner', 'PUBLIC may not connect; CONNECT for authenticator, drishti_auth, ckdrishti_backup', 'would connect as postgres (password from $env:DRISHTI_DBA_PASSWORD',
      "would then run the release's migration runner on the restored copy drishti_restore_dw2, BEFORE any swap (applying the missing migrations)", 'PGUSER=ckdrishti_owner', 'password from $env:DRISHTI_OWNER_PASSWORD',
      // DW-2 security round (items 3 to 5): vault.sql, backup-login.sql, check.sql in this order, as the superuser with event triggers off.
      'on the restored copy drishti_restore_dw2, BEFORE any swap, as the superuser postgres with event triggers off (PGOPTIONS, PostgreSQL 17+)',
      'vault.sql (-v owner=ckdrishti_owner -v key_path=<the path in the installed vault._key()>)',
      // Security fix round 3 (R2-N1): Auth's objects back to drishti_auth_owner before check.sql (check 72).
      "auth-ownership.sql (-v owner=ckdrishti_owner: Supabase Auth's objects to drishti_auth_owner)",
      'backup-login.sql (-v owner=ckdrishti_owner -v backup=ckdrishti_backup; only at migration level 20261021000071 or later)',
      'check.sql (-v owner=ckdrishti_owner -v backup=ckdrishti_backup; exit code 3 = a check failed)'])
    // Fix round 1 (R2): the live path runs the runner and check.sql on the restored copy, and swaps only after both.
    const live = ps('restore.ps1', ['-ConfigPath', file, '-BackupPath', bk, '-TargetDatabase', 'ckdrishti', '-AllowLiveDatabase', '-PreRestoreBackup', '-SourcePath', ROOT, '-DbUser', 'postgres', '-DbPasswordEnv', 'DRISHTI_DBA_PASSWORD', '-DryRun'])
    expect(live.status, live.out).toBe(0)
    order(live.out, ['would back up the live database first', 'would restore into a new database ckdrishti_restored_', '(the live database ckdrishti untouched)',
      "would copy the live database's owner, rights and settings onto ckdrishti_restored_", "migration runner on the restored copy ckdrishti_restored_", 'on the restored copy ckdrishti_restored_', 'vault.sql', 'auth-ownership.sql', 'backup-login.sql', 'check.sql',
      'only when every check passed: swap ckdrishti -> ckdrishti_before_restore_', 'otherwise ckdrishti_restored_', 'is dropped and ckdrishti is not changed'])
    expect(live.out).not.toMatch(/runner on ckdrishti \(|check\.sql on ckdrishti as/)
    rmSync(bk, { recursive: true, force: true })
  })

  it('fix round 1 (R6): the pin check of a program folder on made-up data files; the host .conf carries every pin', () => {
    const pin = (s: string) => createHash('sha256').update(s).digest('hex')
    const file = dataConfig('pins').replace(/$/, '')
    writeFileSync(file, readFileSync(file, 'utf8').replace(/Files = @\([^\n]*\) \}/, `Files = @(@{ File = 'postgrest\\postgrest.exe'; Sha256 = '${pin('exe')}' }, @{ File = 'postgrest\\a.dll'; Sha256 = '${pin('dll')}' }, @{ File = 'auth\\auth.exe'; Sha256 = '${pin('auth')}' }) }`))
    const pg = path.join(dir, 'Drishti', 'postgrest')
    const au = path.join(dir, 'Drishti', 'auth')
    mkdirSync(pg, { recursive: true })
    mkdirSync(au, { recursive: true })
    try {
      writeFileSync(path.join(pg, 'postgrest.exe'), 'exe') // a plain data file here, named like the program
      writeFileSync(path.join(pg, 'a.dll'), 'planted')
      writeFileSync(path.join(pg, 'extra.dll'), 'x')
      writeFileSync(path.join(au, 'auth.exe'), 'auth')
      const out = psCommon([
        `$c = Read-DrishtiConfig -Path ${quote(file)}`,
        "@(Get-DrishtiServicePinProblems -Config $c -Name 'DrishtiPostgrest') | ForEach-Object { \"pg=$_\" }",
        "\"auth=$(@(Get-DrishtiServicePinProblems -Config $c -Name 'DrishtiAuth').Count)\"",
        '$d = @(Get-DrishtiServiceDefinitions -Config $c)',
        "ConvertTo-DrishtiHostConf -Definition ($d | Where-Object Name -eq 'DrishtiPostgrest') -Config $c",
      ])
      expect(out).toMatch(new RegExp(`^pg=\\S+\\\\postgrest\\\\a\\.dll has SHA-256 ${pin('planted')}, not the pinned ${pin('dll')}$`, 'm'))
      expect(out).toMatch(/^pg=\S+\\postgrest\\extra\.dll is in DrishtiPostgrest's program folder but not pinned/m)
      expect(out).not.toMatch(/^pg=\S+postgrest\.exe/m)
      expect(out).toMatch(/^auth=0$/m)
      expect(out).toMatch(new RegExp(`^pin=${pin('exe')} \\S+\\\\postgrest\\\\postgrest\\.exe\\r?$`, 'm'))
      expect(out).toMatch(new RegExp(`^pin=${pin('dll')} \\S+\\\\postgrest\\\\a\\.dll\\r?$`, 'm'))
      expect(out).not.toMatch(/^pin=\S+ \S+auth\.exe/m)
      // An unpinned program is a problem by itself.
      rmSync(path.join(pg, 'extra.dll'))
      writeFileSync(path.join(pg, 'a.dll'), 'dll')
      const unpinned = path.join(dir, 'pins2.config.psd1')
      writeFileSync(unpinned, readFileSync(file, 'utf8').replace(`@{ File = 'postgrest\\postgrest.exe'; Sha256 = '${pin('exe')}' }, `, ''))
      const out2 = psCommon([`$c = Read-DrishtiConfig -Path ${quote(unpinned)}`, "@(Get-DrishtiServicePinProblems -Config $c -Name 'DrishtiPostgrest') | ForEach-Object { \"pg=$_\" }"])
      expect(out2).toMatch(/^pg=\S+\\postgrest\\postgrest\.exe is not pinned in DataServices\.Files: DrishtiPostgrest runs only pinned programs$/m)
    } finally {
      rmSync(path.join(dir, 'Drishti'), { recursive: true, force: true })
    }
  })

  it('fix round 1 (R1): the backup encryption: a round trip, a wrong key, a changed file (nothing left behind), a key file that is not a key', () => {
    const work = path.join(dir, 'enc')
    mkdirSync(work, { recursive: true })
    const plain = path.join(work, 'db.dump')
    // Made-up bytes (not a dump), larger than one buffer and not a multiple of the block size.
    const bytes = Buffer.alloc(200_003)
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + 7) % 251
    writeFileSync(plain, bytes)
    const keyA = 'ab'.repeat(32)
    const keyB = 'cd'.repeat(32)
    writeFileSync(path.join(work, 'a.key'), keyA)
    writeFileSync(path.join(work, 'b.key'), keyB)
    writeFileSync(path.join(work, 'short.key'), 'abc')
    const w = (f: string) => quote(path.join(work, f))
    const out = psCommon([
      `$a = Read-DrishtiBackupKey -Path ${w('a.key')}`,
      `$b = Read-DrishtiBackupKey -Path ${w('b.key')}`,
      '"ids=$($a.Id)|$($b.Id)|$($a.Id -match \'^[0-9a-f]{16}$\')"',
      "$meta = [ordered]@{ database = 'ckdrishti'; createdAt = '2026-12-01T02:00:00.0000000Z'; tag = 'nightly'; migration = '20261021000072'; folder = '20261201-020000-nightly'; counts = [ordered]@{ 'public.cameras' = 12 }; dump = [ordered]@{ file = 'db.dump'; bytes = 200003; sha256 = 'aa' } }",
      `Protect-DrishtiBackupFile -Source ${w('db.dump')} -Destination ${w('db.dump.enc')} -Key $a -Metadata $meta`,
      `"head=$([Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes(${w('db.dump.enc')}), 0, 8))"`,
      `$m = Unprotect-DrishtiBackupFile -Source ${w('db.dump.enc')} -Destination ${w('back.dump')} -Key $a`,
      '"meta=$($m.database)|$($m.createdAt)|$($m.migration)|$($m.folder)|$($m.counts.\'public.cameras\')"',
      // RR1-N3: one byte of the metadata changed (the date) is refused like a changed dump.
      `$z = [IO.File]::ReadAllBytes(${w('db.dump.enc')}); $s = [Text.Encoding]::ASCII.GetString($z); $i = $s.IndexOf('2026-12-01'); $z[$i + 9] = [byte][char]'9'; [IO.File]::WriteAllBytes(${w('meta.enc')}, $z)`,
      `try { Unprotect-DrishtiBackupFile -Source ${w('meta.enc')} -Destination ${w('meta.dump')} -Key $a | Out-Null; 'metaChanged=accepted' } catch { "metaChanged=$($_.Exception.Message)" }`,
      // Format 1 (no authenticated metadata) is refused.
      `$v1 = [IO.File]::ReadAllBytes(${w('db.dump.enc')}); [Array]::Copy([Text.Encoding]::ASCII.GetBytes('DRBKENC1'), $v1, 8); [IO.File]::WriteAllBytes(${w('v1.enc')}, $v1)`,
      `try { Unprotect-DrishtiBackupFile -Source ${w('v1.enc')} -Destination ${w('v1.dump')} -Key $a | Out-Null; 'v1=accepted' } catch { "v1=$($_.Exception.Message)" }`,
      `try { Protect-DrishtiBackupFile -Source ${w('db.dump')} -Destination ${w('nometa.enc')} -Key $a -Metadata $null; 'nometa=accepted' } catch { 'nometa=refused' }`,
      `"same=$((Get-DrishtiFileSha256 -Path ${w('db.dump')}) -eq (Get-DrishtiFileSha256 -Path ${w('back.dump')}))"`,
      `try { Unprotect-DrishtiBackupFile -Source ${w('db.dump.enc')} -Destination ${w('wrong.dump')} -Key $b; 'wrong=accepted' } catch { "wrong=$($_.Exception.Message)" }`,
      `"wrongLeft=$(Test-Path -LiteralPath ${w('wrong.dump')})"`,
      `$x = [IO.File]::ReadAllBytes(${w('db.dump.enc')}); $x[5000] = $x[5000] -bxor 1; [IO.File]::WriteAllBytes(${w('changed.enc')}, $x)`,
      `try { Unprotect-DrishtiBackupFile -Source ${w('changed.enc')} -Destination ${w('changed.dump')} -Key $a; 'changed=accepted' } catch { "changed=$($_.Exception.Message)" }`,
      `"changedLeft=$(Test-Path -LiteralPath ${w('changed.dump')})"`,
      `$y = [IO.File]::ReadAllBytes(${w('db.dump.enc')}); [IO.File]::WriteAllBytes(${w('cut.enc')}, $y[0..($y.Length - 2)])`,
      `try { Unprotect-DrishtiBackupFile -Source ${w('cut.enc')} -Destination ${w('cut.dump')} -Key $a; 'cut=accepted' } catch { "cut=refused" }`,
      `try { Read-DrishtiBackupKey -Path ${w('short.key')} | Out-Null; 'short=accepted' } catch { "short=refused" }`,
    ])
    expect(out).toMatch(/^ids=[0-9a-f]{16}\|[0-9a-f]{16}\|True$/m)
    expect(out.match(/^ids=(\w+)\|(\w+)/m)![1]).not.toBe(out.match(/^ids=(\w+)\|(\w+)/m)![2])
    expect(out).toMatch(/^head=DRBKENC2$/m)
    expect(out).toMatch(/^same=True$/m)
    expect(out).toMatch(/^meta=ckdrishti\|2026-12-01T02:00:00\.0000000Z\|20261021000072\|20261201-020000-nightly\|12$/m)
    expect(out).toMatch(/^metaChanged=.*does not pass its integrity check \(HMAC\)/m)
    expect(existsSync(path.join(work, 'meta.dump'))).toBe(false)
    expect(out).toMatch(/^v1=.*an encrypted backup of format 1, whose backup date and database are not authenticated .*refused\. Nothing was restored\.$/m)
    expect(out).toMatch(/^nometa=refused$/m)
    expect(out).toMatch(/^wrong=.*does not pass its integrity check \(HMAC\): a wrong key, or the file was changed\. Nothing was restored\.$/m)
    expect(out).toMatch(/^wrongLeft=False$/m)
    expect(out).toMatch(/^changed=.*does not pass its integrity check/m)
    expect(out).toMatch(/^changedLeft=False$/m)
    expect(out).toMatch(/^cut=refused$/m)
    expect(out).toMatch(/^short=refused$/m)
    // The ciphertext never contains the plain bytes' first block in the clear.
    expect(readFileSync(path.join(work, 'db.dump.enc')).includes(bytes.subarray(0, 64))).toBe(false)
    expect(out).not.toContain(keyA)
    rmSync(work, { recursive: true, force: true })
  })

  it('fix round 1 (R1): restore of a NAS copy: the key id must match; the dry run plans the decryption (HMAC first) before anything else', () => {
    const file = dataConfig('rs-enc')
    const bk = path.join(dir, 'bk-enc')
    mkdirSync(bk, { recursive: true })
    writeFileSync(path.join(bk, 'db.dump.enc'), Buffer.from('DRBKENC1 not a real encrypted dump'))
    writeFileSync(path.join(dir, 'restore-a.key'), 'ab'.repeat(32))
    const id = psCommon([`(Read-DrishtiBackupKey -Path ${quote(path.join(dir, 'restore-a.key'))}).Id`]).trim()
    const manifest = (keyId: string) => JSON.stringify({ kind: 'drishti-backup', migration: '20261021000066', dump: { sha256: '0'.repeat(64), bytes: 10 }, encryption: { file: 'db.dump.enc', keyId } })
    writeFileSync(path.join(bk, 'manifest.json'), manifest(id))
    const args = ['-ConfigPath', file, '-BackupPath', bk, '-TargetDatabase', 'drishti_restore_enc', '-CreateDatabase', '-EncryptionKeyFile', path.join(dir, 'restore-a.key'), '-DbUser', 'postgres', '-DbPasswordEnv', 'DRISHTI_DBA_PASSWORD', '-DryRun']
    const r = ps('restore.ps1', args)
    expect(r.status, r.out).toBe(0)
    order(r.out, [`would decrypt db.dump.enc (key id ${id}) into `, 'checking its HMAC while decrypting and then the dump\'s SHA-256 against the manifest, before anything else', 'would create the database drishti_restore_enc'])
    writeFileSync(path.join(bk, 'manifest.json'), manifest('0123456789abcdef'))
    const wrong = ps('restore.ps1', args)
    expect(wrong.status).not.toBe(0)
    expect(flat(wrong.out)).toMatch(new RegExp(`the key file \\S+ has key id ${id}; this backup was encrypted with key id 0123456789abcdef\\. Nothing was done\\.`))
    const noKey = ps('restore.ps1', ['-ConfigPath', config, '-BackupPath', bk, '-TargetDatabase', 'drishti_restore_enc', '-CreateDatabase', '-DryRun'])
    expect(flat(noKey.out)).toMatch(/is encrypted: give the key file with -EncryptionKeyFile/)
    rmSync(bk, { recursive: true, force: true })
  })

  it('fix round 1 (R3 / R4): update roll back plans: the program files first and on their own; a failed restore or file still switches back and stays stopped; the restore login checked first', () => {
    const file = dataConfig('upd-rb', "  ")
    mkdirSync(path.join(dir, 'approved', 'postgrest'), { recursive: true })
    mkdirSync(path.join(dir, 'approved', 'auth'), { recursive: true })
    writeFileSync(path.join(dir, 'approved', 'postgrest', 'pin-a.txt'), 'pinned-a')
    writeFileSync(path.join(dir, 'approved', 'auth', 'pin-b.txt'), 'pinned-b')
    // The plain-PostgreSQL roll back needs the restore login: refused before anything (also before the runner's plan) when it is not
    // configured, or when its password variable is not set for this run.
    const noRestoreUser = ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', file, '-BuildId', 'r4', '-DryRun'])
    expect(noRestoreUser.status).not.toBe(0)
    expect(flat(noRestoreUser.out)).toMatch(/Refused before anything was changed: Database\.RestoreUser and Database\.RestorePasswordEnv are not both set in the configuration: a roll back could not restore the database/)
    expect(flat(noRestoreUser.out)).toMatch(/dry run: the real run would refuse here too/)
    const withUser = path.join(dir, 'upd-rb-user.config.psd1')
    writeFileSync(withUser, readFileSync(file, 'utf8').replace("MigratePasswordEnv = 'DRISHTI_OWNER_PASSWORD';", "MigratePasswordEnv = 'DRISHTI_OWNER_PASSWORD'; RestoreUser = 'postgres'; RestorePasswordEnv = 'DRISHTI_DBA_PASSWORD';"))
    const noVar = ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', withUser, '-BuildId', 'r4b', '-DryRun'], 'Remove-Item Env:DRISHTI_DBA_PASSWORD -ErrorAction SilentlyContinue; ')
    expect(noVar.status).not.toBe(0)
    expect(flat(noVar.out)).toMatch(/Refused before anything was changed: the variable DRISHTI_DBA_PASSWORD \(the password of the restore login postgres\) is not set in this PowerShell/)
    // With the variable set the login is tried (read only): here the client program does not exist, so it is refused too.
    const noConn = ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', withUser, '-BuildId', 'r4c', '-DryRun'], "$env:DRISHTI_DBA_PASSWORD = 'not-a-real-password'; ")
    expect(noConn.status).not.toBe(0)
    expect(flat(noConn.out)).toMatch(/Refused before anything was changed: the restore login postgres could not connect/)
    for (const x of [noRestoreUser, noVar, noConn]) {
      expect(x.out).not.toMatch(/reading the migration runner's plan|robocopy|would stop|npm ci|not-a-real-password/)
    }
    rmSync(path.join(dir, 'approved'), { recursive: true, force: true })
    // The roll back plan with the program files (Supabase-CLI configuration with pinned files: no runner, no restore login needed).
    const cli = path.join(dir, 'upd-rb-cli.config.psd1')
    writeFileSync(cli, readFileSync(config, 'utf8')
      .replace("Services = @('DrishtiGo2rtc', 'DrishtiWorker', 'DrishtiGateway', 'DrishtiWeb')", "Services = @('DrishtiPostgrest', 'DrishtiGo2rtc', 'DrishtiWorker', 'DrishtiGateway', 'DrishtiWeb')")
      .replace("  MigrationMode = 'DbUrl'", [
        "  MigrationMode = 'DbUrl'",
        `  PostgrestExe = '${dir}\\Drishti\\postgrest\\postgrest.exe'`,
        `  DataServices = @{ ApprovedDir = '${dir}\\approved'; Files = @(@{ File = 'postgrest\\pin-a.txt'; Sha256 = '${createHash('sha256').update('pinned-a').digest('hex')}' }) }`,
      ].join('\r\n')))
    mkdirSync(path.join(dir, 'approved', 'postgrest'), { recursive: true })
    writeFileSync(path.join(dir, 'approved', 'postgrest', 'pin-a.txt'), 'pinned-a')
    try {
      const ok = ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', cli, '-BuildId', 'r3', '-DryRun'])
      expect(ok.status, ok.out).toBe(0)
      order(ok.out, ['would check the backup just made again (manifest.json, the SHA-256 of db.dump) before anything is stopped', 'would stop DrishtiPostgrest',
        `would keep each program file this update replaces in ${dir}\\Drishti\\program-backup\\r3 (locked)`, 'would copy '])
      expect(ok.out).not.toMatch(/\.previous/)
      const health = ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', cli, '-BuildId', 'r3h', '-DryRun', '-SimulateFailure', 'Health'])
      const h = health.out.slice(health.out.indexOf('Rolling back'))
      order(h, ['would stop DrishtiGo2rtc', 'would put back exactly the program files and data-service settings files this update replaced, from ', 'program-backup\\r3h', 'restore.ps1 -BackupPath', '-ResultPath', 'current to <the previous release>', 'would start DrishtiWeb'])
      // The database restore fails: the program files were already put back, the junction is still switched back, nothing starts.
      const failed = ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', cli, '-BuildId', 'r3r', '-DryRun', '-SimulateFailure', 'Restore'])
      expect(failed.status, failed.out).toBe(0)
      const f = failed.out.slice(failed.out.indexOf('Rolling back'))
      order(f, ['would put back exactly the program files', 'restore.ps1 -BackupPath', 'current to <the previous release>', "THE SYSTEM IS STOPPED: simulated failure: the database restore (the database postgres was NOT changed: it is still on the NEW release's level)"])
      expect(f.slice(f.indexOf('THE SYSTEM IS STOPPED'))).not.toMatch(/would start/)
      expect(f.slice(0, f.indexOf('THE SYSTEM IS STOPPED'))).not.toMatch(/would start/)
      // A program file cannot be put back: the database is still restored and the junction switched back; nothing starts.
      const bin = ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', cli, '-BuildId', 'r3b', '-DryRun', '-SimulateFailure', 'Binaries'])
      expect(bin.status, bin.out).toBe(0)
      const b = bin.out.slice(bin.out.indexOf('Rolling back'))
      order(b, ['would put back exactly the program files', 'restore.ps1 -BackupPath', 'current to <the previous release>', 'THE SYSTEM IS STOPPED: simulated failure: a program file could not be put back'])
      expect(b).not.toMatch(/would start/)
    } finally {
      rmSync(path.join(dir, 'approved'), { recursive: true, force: true })
    }
  })

  // ── DW-2 security round and re-review 1 ─────────────────────────────────────────────────────────────────────────────────────────
  const pinOf = (s: string) => createHash('sha256').update(s).digest('hex')
  /** A Supabase-CLI configuration with a pinned PostgREST (no runner, no restore login needed for its dry runs). */
  const pinnedConfig = (name: string, content = 'pinned-a') => {
    const file = path.join(dir, `${name}.config.psd1`)
    writeFileSync(file, readFileSync(config, 'utf8')
      .replace("Services = @('DrishtiGo2rtc', 'DrishtiWorker', 'DrishtiGateway', 'DrishtiWeb')", "Services = @('DrishtiPostgrest', 'DrishtiGo2rtc', 'DrishtiWorker', 'DrishtiGateway', 'DrishtiWeb')")
      .replace("  MigrationMode = 'DbUrl'", [
        "  MigrationMode = 'DbUrl'",
        `  PostgrestExe = '${dir}\\Drishti\\postgrest\\pin-a.txt'`,
        `  DataServices = @{ ApprovedDir = '${dir}\\approved'; Files = @(@{ File = 'postgrest\\pin-a.txt'; Sha256 = '${pinOf(content)}' }) }`,
      ].join('\r\n')))
    return file
  }

  it('RR1-N1 and R11: the settings file is written at install, rewritten with a changed pin, kept and put back with the program files (real .txt files)', () => {
    const file = pinnedConfig('rr1')
    const file2 = pinnedConfig('rr1b', 'pinned-a2')
    const ir = path.join(dir, 'Drishti')
    const prog = path.join(ir, 'postgrest')
    const conf = path.join(ir, 'services', 'DrishtiPostgrest.conf')
    const keep = path.join(dir, 'rr1-keep')
    mkdirSync(path.join(ir, 'services'), { recursive: true })
    mkdirSync(prog, { recursive: true })
    mkdirSync(keep)
    const a = path.join(prog, 'pin-a.txt')
    const extra = path.join(prog, 'new.txt')
    try {
      writeFileSync(a, 'pinned-a') // a plain data file standing for the program
      const out = psCommon([
        `$c = Read-DrishtiConfig -Path ${quote(file)}`,
        `$c2 = Read-DrishtiConfig -Path ${quote(file2)}`,
        "$pinsText = { param($list) (@($list | ForEach-Object { $_.Sha256 + ' ' + $_.Path }) -join ',') }",
        '$p = @(Get-DrishtiHostConfPlan -Config $c)',
        '"before=$($p.Count)|$($p[0].Name)|$($p[0].Action)"',
        // The install writes the plan's text: the settings file then holds exactly the configuration's pins.
        `[IO.File]::WriteAllText(${quote(conf)}, $p[0].Text)`,
        '"installed=$(@(Get-DrishtiHostConfPlan -Config $c)[0].Action)"',
        '$eff = Get-DrishtiEffectivePins -Config $c -Name DrishtiPostgrest',
        `"installSame=$((& $pinsText $eff.Pins) -eq (& $pinsText (Get-DrishtiServicePins -Config $c -Name DrishtiPostgrest)))|$($eff.Source -eq ${quote(conf)})"`,
        '"problems=$(@(Get-DrishtiServicePinProblems -Config $c -Name DrishtiPostgrest -Pins $eff.Pins -PinSource $eff.Source).Count)"',
        // An update with a new approved file: the plan rewrites the settings file and names the pin that changes.
        '$q = @(Get-DrishtiHostConfPlan -Config $c2)[0]',
        "\"changed=$($q.Action)|$($q.Changes -join ';')\"",
        '$rec = New-Object System.Collections.Generic.List[object]',
        `Save-DrishtiReplacedFile -Records $rec -BackupDir ${quote(keep)} -Target ${quote(a)} -RelName 'postgrest\\pin-a.txt'`,
        `[IO.File]::WriteAllText(${quote(a)}, 'pinned-a2')`,
        `Save-DrishtiReplacedFile -Records $rec -BackupDir ${quote(keep)} -Target ${quote(extra)} -RelName 'postgrest\\new.txt'`,
        `[IO.File]::WriteAllText(${quote(extra)}, 'new')`,
        `Save-DrishtiReplacedFile -Records $rec -BackupDir ${quote(keep)} -Target ${quote(conf)} -RelName 'services\\DrishtiPostgrest.conf' -Kind settings`,
        `[IO.File]::WriteAllText(${quote(conf)}, $q.Text)`,
        `"updated=$((& $pinsText (Read-DrishtiHostConfPins -Path ${quote(conf)})) -eq (& $pinsText (Get-DrishtiServicePins -Config $c2 -Name DrishtiPostgrest)))|$(@(Get-DrishtiHostConfPlan -Config $c2)[0].Action)"`,
        `"kinds=$(@((ConvertFrom-Json (Get-Content -Raw -LiteralPath ${quote(path.join(keep, 'replaced.json'))})) | ForEach-Object { $_.Kind + ':' + $_.Existed }) -join ',')"`,
        // The roll back: the program file, the new file and the settings file, together.
        '$failed = Restore-DrishtiReplacedFiles -Records $rec.ToArray()',
        '"failed=$($failed.Count)"',
        `"rolledBack=$((& $pinsText (Read-DrishtiHostConfPins -Path ${quote(conf)})) -eq (& $pinsText (Get-DrishtiServicePins -Config $c -Name DrishtiPostgrest)))|$([IO.File]::ReadAllText(${quote(a)}))|$(Test-Path -LiteralPath ${quote(extra)})|$(@(Get-DrishtiHostConfPlan -Config $c)[0].Action)"`,
        // A kept copy that exists already is never overwritten.
        `try { Save-DrishtiReplacedFile -Records $rec -BackupDir ${quote(keep)} -Target ${quote(a)} -RelName 'postgrest\\pin-a.txt'; 'again=accepted' } catch { 'again=refused' }`,
      ])
      expect(out).toMatch(/^before=1\|DrishtiPostgrest\|missing\r?$/m)
      expect(out).toMatch(/^installed=same\r?$/m)
      expect(out).toMatch(/^installSame=True\|True\r?$/m)
      expect(out).toMatch(/^problems=0\r?$/m)
      expect(out).toMatch(new RegExp(`^changed=write\\|\\S+\\\\postgrest\\\\pin-a\\.txt: ${pinOf('pinned-a')} -> ${pinOf('pinned-a2')}\\r?$`, 'm'))
      expect(out).toMatch(/^updated=True\|same\r?$/m)
      expect(out).toMatch(/^kinds=program:True,program:False,settings:True\r?$/m)
      expect(out).toMatch(/^failed=0\r?$/m)
      expect(out).toMatch(/^rolledBack=True\|pinned-a\|False\|same\r?$/m)
      expect(out).toMatch(/^again=refused\r?$/m)
    } finally {
      rmSync(ir, { recursive: true, force: true })
      rmSync(keep, { recursive: true, force: true })
    }
  })

  it('RR1-N1 and RR1-N4: update plans the settings-file rewrite with the program files; a failed data-service health wait rolls back; Audit names a settings file and an extra file', () => {
    const file = pinnedConfig('rr1u', 'pinned-a2')
    const old = pinnedConfig('rr1u-old')
    const ir = path.join(dir, 'Drishti')
    mkdirSync(path.join(dir, 'approved', 'postgrest'), { recursive: true })
    writeFileSync(path.join(dir, 'approved', 'postgrest', 'pin-a.txt'), 'pinned-a2')
    mkdirSync(path.join(ir, 'services'), { recursive: true })
    mkdirSync(path.join(ir, 'postgrest'), { recursive: true })
    try {
      // The installed state: the old program file and its settings file (the old pin).
      writeFileSync(path.join(ir, 'postgrest', 'pin-a.txt'), 'pinned-a')
      const conf = path.join(ir, 'services', 'DrishtiPostgrest.conf')
      writeFileSync(conf, psCommon([`$c = Read-DrishtiConfig -Path ${quote(old)}`, '[Console]::Out.Write(@(Get-DrishtiHostConfPlan -Config $c)[0].Text)']).replace(/\n$/, ''))
      const r = ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', file, '-BuildId', 'rr1', '-DryRun'])
      expect(r.status, r.out).toBe(0)
      order(r.out, ['would stop DrishtiPostgrest', 'would copy ', `would rewrite ${conf} from the configuration (pins: `, `${pinOf('pinned-a')} -> ${pinOf('pinned-a2')}`,
        'keeping the previous one in', 'the roll back puts both back', 'would start', 'would wait (its own time limit, 90 s, after the version check) for DrishtiPostgrest to answer http://127.0.0.1:3220/rest/v1/ on the loopback API site'])
      const sick = ps('update.ps1', ['-SourcePath', ROOT, '-ConfigPath', file, '-BuildId', 'rr1h', '-DryRun', '-SimulateFailure', 'DataHealth'])
      expect(sick.status, sick.out).toBe(0)
      expect(sick.out).toMatch(/simulated: DrishtiAuth does not answer its health check/)
      order(sick.out.slice(sick.out.indexOf('Rolling back')), ['would put back exactly the program files and data-service settings files this update replaced', 'restore.ps1 -BackupPath', 'current to <the previous release>'])
      // Audit: the settings file holds other pins than the configuration, and the program folder holds a file that is not pinned.
      writeFileSync(path.join(ir, 'postgrest', 'planted.dll'), 'x')
      const audit = ps('drishti-services.ps1', ['-Action', 'Audit', '-ConfigPath', file])
      expect(audit.status).toBe(1)
      expect(flat(audit.out)).toMatch(/DrishtiPostgrest\.conf holds other pins than DataServices\.Files \(\S+pin-a\.txt: [0-9a-f]{64} -> [0-9a-f]{64}\): run update\.ps1/)
      expect(flat(audit.out)).toMatch(/planted\.dll is in DrishtiPostgrest's program folder but not pinned/)
      // The files are checked against the settings file the host enforces (the old pin): the old program file is no problem there.
      expect(flat(audit.out)).not.toMatch(/pin-a\.txt has SHA-256/)
      // The pure verdict: a data service that does not answer is a broken release.
      const v = psCommon(["$r = Get-DrishtiReleaseVerdictFrom -VersionAnswered $true -DbLevel '20261021000072' -Expected '20261021000072' -PublicStatus 'ok' -DataUnhealthy @('DrishtiAuth did not answer http://127.0.0.1:3220/auth/v1/health')", '"verdict=$($r.Verdict)|$($r.Reasons -join \'/\')"'])
      expect(v).toMatch(/^verdict=release\|DrishtiAuth did not answer http:\/\/127\.0\.0\.1:3220\/auth\/v1\/health\r?$/m)
    } finally {
      rmSync(ir, { recursive: true, force: true })
      rmSync(path.join(dir, 'approved'), { recursive: true, force: true })
    }
  })

  // The service host is compiled only by the install (and the lab suite): here its source is read.
  it('RR1-N1 and RR1-N4: the service host refuses for good on a pin (exit code 13 to the service manager, never Running, no retry) and refuses an unpinned file', () => {
    const cs = readFileSync(path.join(WIN, 'service-host', 'DrishtiServiceHost.cs'), 'utf8').replace(/\r\n/g, '\n')
    expect(cs).toMatch(/public sealed class PinRefusedException : Exception/)
    // RR1-N4: every entry of a pinned file's folder must be pinned.
    expect(cs).toMatch(/foreach \(string e in Directory\.GetFileSystemEntries\(d\)\)/)
    expect(cs).toMatch(/is in the program folder but not pinned/)
    // The loop: a pin refusal ends it (break) and reports; any other start error is retried.
    const loop = cs.slice(cs.indexOf('private void Loop()'), cs.indexOf('p.WaitForExit();', cs.indexOf('private void Loop()')))
    const refused = loop.slice(loop.indexOf('catch (PinRefusedException e)'), loop.indexOf('catch (Exception e)'))
    expect(refused).toMatch(/Fatal = e\.Message;/)
    expect(refused).toMatch(/break;/)
    expect(refused).not.toMatch(/continue;|WaitOne\(TimeSpan/)
    // The service start checks the pins first and fails the start with exit code 13; a later refusal stops the service with it.
    expect(cs).toMatch(/private const int RefusedExitCode = 13;/)
    const onStart = cs.slice(cs.indexOf('protected override void OnStart'), cs.indexOf('protected override void OnStop'))
    expect(onStart.indexOf('sup.CheckPinsOnce()')).toBeGreaterThan(-1)
    expect(onStart.indexOf('sup.CheckPinsOnce()')).toBeLessThan(onStart.indexOf('sup.Start()'))
    expect(onStart).toMatch(/ExitCode = RefusedExitCode;[\s\S]*throw;/)
    expect(onStart).toMatch(/sup\.OnFatal = delegate[\s\S]*ExitCode = RefusedExitCode;[\s\S]*Stop\(\)/)
    expect(cs).toMatch(/if \(sup\.Fatal != null\) \{[^}]*return 4; \}/)
  })

  it('security round: TLS (verify-full with Database.CaFile) for every client child; event triggers off for the superuser copy only; Container mode unchanged', () => {
    const out = psCommon([
      `$remote = @{ Database = @{ Mode = 'Direct'; Host = '10.9.9.9'; CaFile = ${quote(caFile)}; User = 'ckdrishti_backup'; PassFile = 'x' } }`,
      "$e = Get-DrishtiPgClientEnv -Config $remote; \"remote=$($e['PGSSLMODE'])|$($e['PGSSLROOTCERT'] -eq '" + caFile.replace(/'/g, "''") + "')|$($e.Contains('PGOPTIONS'))\"",
      "try { Get-DrishtiPgClientEnv -Config @{ Database = @{ Mode = 'Direct'; Host = '10.9.9.9' } } | Out-Null; 'noCa=accepted' } catch { \"noCa=$($_.Exception.Message)\" }",
      "try { Get-DrishtiPgClientEnv -Config @{ Database = @{ Mode = 'Direct'; Host = '10.9.9.9'; CaFile = 'C:\\nowhere\\ca.crt' } } | Out-Null; 'missingCa=accepted' } catch { 'missingCa=refused' }",
      "$l = Get-DrishtiPgClientEnv -Config @{ Database = @{ Mode = 'Direct'; Host = '127.0.0.1' } }; \"loopback=$($l.Count)\"",
      "$k = Get-DrishtiPgClientEnv -Config @{ Database = @{ Mode = 'Container'; Host = '10.9.9.9' } }; \"container=$($k.Count)\"",
      "$su = New-DrishtiSuperuserConfig -Config $remote -User 'postgres' -PasswordEnv 'DRISHTI_DBA_PASSWORD'",
      "$s = Get-DrishtiPgClientEnv -Config $su; \"super=$($s['PGOPTIONS'])|$($s['PGSSLMODE'])|$($su.Database.User)|$($su.Database.PasswordEnv)|$($su.Database.ContainsKey('PassFile'))|$($remote.Database.User)|$($remote.Database.ContainsKey('Superuser'))\"",
      "$su.Database['SuperuserOptions'] = ''; \"pg16=$((Get-DrishtiPgClientEnv -Config $su).Contains('PGOPTIONS'))\"",
      // The owner's and the runner's children: TLS only (the database block reduced to mode, host and CA file).
      "$t = Get-DrishtiTlsOnlyConfig -Config $su; \"tlsOnly=$((Get-DrishtiPgClientEnv -Config $t).Contains('PGOPTIONS'))|$((Get-DrishtiPgClientEnv -Config $t)['PGSSLMODE'])\"",
      // A superuser psql file refuses a variable that is not a plain name or path, and a configuration that is not the superuser copy.
      `try { Invoke-DrishtiSuperuserPsqlFile -Config $su -File 'x.sql' -Database 'ckdrishti' -Variables ([ordered]@{ owner = "a'; drop" }) | Out-Null; 'var=accepted' } catch { "var=$($_.Exception.Message)" }`,
      "try { Invoke-DrishtiSuperuserPsqlFile -Config $remote -File 'x.sql' -Database 'ckdrishti' | Out-Null; 'notSuper=accepted' } catch { 'notSuper=refused' }",
    ])
    expect(out).toMatch(/^remote=verify-full\|True\|False\r?$/m)
    expect(flat(out)).toMatch(/noCa=Database\.CaFile is not set: the connection to the database server 10\.9\.9\.9 must use TLS with its certificate checked \(sslmode=verify-full/)
    expect(out).toMatch(/^missingCa=refused\r?$/m)
    expect(out).toMatch(/^loopback=0\r?$/m)
    expect(out).toMatch(/^container=0\r?$/m)
    expect(out).toMatch(/^super=-c event_triggers=off\|verify-full\|postgres\|DRISHTI_DBA_PASSWORD\|False\|ckdrishti_backup\|False\r?$/m)
    expect(out).toMatch(/^pg16=False\r?$/m)
    expect(out).toMatch(/^tlsOnly=False\|verify-full\r?$/m)
    expect(out).toMatch(/^var=psql variable owner has a value that is not a plain name or path\.\r?$/m)
    expect(out).toMatch(/^notSuper=refused\r?$/m)
    // The runner's command shows the TLS settings (never a password).
    const runner = path.join(dir, 'tls-runner.config.psd1')
    writeFileSync(runner, readFileSync(config, 'utf8')
      .replace(/  Database = @\{[^\n]*\n/, `  Database = @{ Mode = 'Direct'; PgBin = 'C:\\pg\\bin'; Host = '10.9.9.9'; Port = 5433; User = 'ckdrishti_backup'; MigrateUser = 'ckdrishti_owner'; Name = 'ckdrishti'; PasswordEnv = 'DRISHTI_DB_PASSWORD'; CaFile = '${caFile}' }\n`)
      .replace("  MigrationMode = 'DbUrl'", "  MigrationMode = 'Runner'"))
    const shown = psCommon([`$c = Read-DrishtiConfig -Path ${quote(runner)}`, "(Get-DrishtiRunnerCommand -Config $c -Release 'D:\\X\\app\\releases\\t1').Shown"])
    expect(shown).toContain(`PGSSLMODE=verify-full PGSSLROOTCERT=${caFile}`)
    expect(shown).not.toMatch(/PGOPTIONS/)
  })

  it('RR1-N3: the authenticated metadata against the plain manifest: a renamed older backup is named by its true date; a changed manifest is refused', () => {
    const out = psCommon([
      "$meta = [pscustomobject]@{ database = 'ckdrishti'; createdAt = '2026-11-01T02:00:00.0000000Z'; tag = 'nightly'; migration = '20261021000066'; folder = '20261101-020000-nightly'; counts = [pscustomobject]@{ 'public.cameras' = 10 }; dump = [pscustomobject]@{ sha256 = 'aa' } }",
      "$same = [pscustomobject]@{ database = 'ckdrishti'; createdAt = '2026-11-01T02:00:00.0000000Z'; tag = 'nightly'; migration = '20261021000066'; counts = [pscustomobject]@{ 'public.cameras' = 10 }; dump = [pscustomobject]@{ sha256 = 'aa' } }",
      // An older backup copied into a folder named like a newer one, its manifest unchanged: shown with its true name.
      "$r = Compare-DrishtiBackupMetadata -Metadata $meta -Manifest $same -FolderName '20261203-020000-nightly'",
      "\"renamed=$($r.Renamed)|$(@($r.Problems).Count)\"",
      "$r2 = Compare-DrishtiBackupMetadata -Metadata $meta -Manifest $same -FolderName '20261101-020000-nightly.partial'",
      "\"own=$($r2.Renamed)|$(@($r2.Problems).Count)\"",
      // The manifest edited to look newer (date, level, counts, another dump): each difference is a refusal.
      "$forged = [pscustomobject]@{ database = 'ckdrishti'; createdAt = '2026-12-03T02:00:00.0000000Z'; tag = 'nightly'; migration = '20261021000072'; counts = [pscustomobject]@{ 'public.cameras' = 11 }; dump = [pscustomobject]@{ sha256 = 'bb' } }",
      "$r3 = Compare-DrishtiBackupMetadata -Metadata $meta -Manifest $forged -FolderName '20261203-020000-nightly'",
      "@($r3.Problems) | ForEach-Object { \"problem=$_\" }",
    ])
    expect(out).toMatch(/^renamed=True\|0\r?$/m)
    expect(out).toMatch(/^own=False\|0\r?$/m)
    expect(out).toMatch(/^problem=manifest\.json says createdAt '2026-12-03T02:00:00\.0000000Z', the authenticated backup '2026-11-01T02:00:00\.0000000Z'\r?$/m)
    expect(out).toMatch(/^problem=manifest\.json says migration '20261021000072', the authenticated backup '20261021000066'\r?$/m)
    expect(out).toMatch(/^problem=manifest\.json names another dump \(SHA-256\) than the authenticated backup\r?$/m)
    expect(out).toMatch(/^problem=manifest\.json says public\.cameras 11 rows, the authenticated backup 10\r?$/m)
    // restore.ps1 uses these: the authenticated values replace the manifest, a renamed folder is said, a mismatch refused.
    const rs = readFileSync(path.join(WIN, 'restore.ps1'), 'utf8')
    expect(rs).toMatch(/Compare-DrishtiBackupMetadata -Metadata \$authMeta/)
    expect(rs).toMatch(/\$cmp\.Problems/)
  })

  it('security round, item 1: the backup run is recorded through the API as service_role (Direct) or psql as service_role (Container); never by the backup login', () => {
    const cfgDir = path.join(dir, 'rec-config')
    mkdirSync(cfgDir, { recursive: true })
    const svc = 'eyJ.test-service-role-key.sig'
    writeFileSync(path.join(cfgDir, 'web.env'), `SUPABASE_URL=http://127.0.0.1:3220\r\nSUPABASE_SERVICE_ROLE_KEY=${svc}\r\n`)
    const sha = 'ab'.repeat(32)
    const out = psCommon([
      `$d = @{ ConfigDir = ${quote(cfgDir)}; Database = @{ Mode = 'Direct' } }`,
      `$x = Get-DrishtiBackupRecordCall -Config $d -Task 'backup' -Folder '20261204-020000-nightly' -DumpSha256 '${sha}' -DumpBytes 1234 -Migration '20261021000072'`,
      "\"api=$($x.Kind)|$($x.Url)|$($x.Headers.apikey -eq '" + svc + "')|$($x.Headers.Authorization -eq 'Bearer " + svc + "')\"",
      '"body=$($x.Body)"',
      `$t = Get-DrishtiBackupRecordCall -Config @{ ConfigDir = 'C:\\nowhere'; Database = @{ Mode = 'Container' } } -Task 'backup:test' -Folder '20261204-020000-manual' -DumpSha256 '${sha}' -DumpBytes 5 -Migration '20261021000072'`,
      '"sql=$($t.Kind)|$($t.Sql)"',
      `$n = Get-DrishtiBackupRecordCall -Config @{ ConfigDir = 'C:\\nowhere'; Database = @{ Mode = 'Direct' } } -Task 'backup' -Folder '20261204-020000-nightly' -DumpSha256 '${sha}' -DumpBytes 5 -Migration '20261021000072'`,
      '"none=$($n.Kind)|$($n.Reason)"',
      `try { Get-DrishtiBackupRecordCall -Config $d -Task 'backup' -Folder "x'; drop" -DumpSha256 '${sha}' -DumpBytes 5 -Migration '20261021000072' | Out-Null; 'bad=accepted' } catch { 'bad=refused' }`,
      `try { Get-DrishtiBackupRecordCall -Config $d -Task 'housekeeping' -Folder '20261204-020000-nightly' -DumpSha256 '${sha}' -DumpBytes 5 -Migration '20261021000072' | Out-Null; 'task=accepted' } catch { 'task=refused' }`,
    ])
    expect(out).toMatch(/^api=api\|http:\/\/127\.0\.0\.1:3220\/rest\/v1\/rpc\/backup_run_record\|True\|True\r?$/m)
    expect(out).toMatch(new RegExp(`^body=\\{"p_test":false,"p_folder":"20261204-020000-nightly","p_dump_sha256":"${sha}","p_dump_bytes":1234,"p_migration":"20261021000072"\\}\\r?$`, 'm'))
    expect(out).toMatch(new RegExp(`^sql=sql\\|SET ROLE service_role; SELECT public\\.backup_run_record\\(true, '20261204-020000-manual', '${sha}', 5, '20261021000072'\\); RESET ROLE;\\r?$`, 'm'))
    expect(out).toMatch(/^none=none\|C:\\nowhere\\web\.env is missing \(the service_role key\)\r?$/m)
    expect(out).toMatch(/^bad=refused\r?$/m)
    expect(out).toMatch(/^task=refused\r?$/m)
    // backup.ps1 no longer writes housekeeping_runs itself.
    const bk = readFileSync(path.join(WIN, 'backup.ps1'), 'utf8')
    expect(bk).not.toMatch(/INSERT INTO public\.housekeeping_runs/)
    expect(bk).toMatch(/Get-DrishtiBackupRecordCall/)
    rmSync(cfgDir, { recursive: true, force: true })
  })
})

