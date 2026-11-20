// W-1 Windows lab (opt-in, DRISHTI_WINDOWS_LAB=1 npm run test:windows-lab): wallpaper and screensaver on a REAL Windows PC. NOT part of
// the default run (the owner's antivirus rule) and NOT yet run on a lab PC: every result here is UNVERIFIED until the lab run is recorded
// in docs/drishti/wallpaper-screensaver.md ("Lab validation"). It changes access lists of scratch folders it makes itself. The helper
// part changes the wallpaper of the account that runs it, so it runs only with DRISHTI_WINDOWS_LAB_HELPER=1 as well, on a lab account
// (never an administrator's own desktop). The multi-user runs (several accounts, console + remote, locked, new user, GPO) need people at
// the lab PC: they are the manual procedure in the same document, listed below as todo items so the suite says what is still unproven.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { png } from '../helpers/images'
import { assertLab, quote, ROOT, scratch } from './lab'

assertLab()

const DIR = path.join(ROOT, 'agent', 'windows', 'agent')
const POWERSHELL = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const run = (lines: string[]) => {
  const input = [`. ${quote(path.join(DIR, 'Drishti.Agent.Common.ps1'))}`, `. ${quote(path.join(DIR, 'Drishti.Agent.Branding.ps1'))}`, ...lines].join('\r\n')
  const r = spawnSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', '-'], { input, encoding: 'utf8', timeout: 180_000 })
  return `${r.stdout}\n${r.stderr}`
}

const dir = scratch('branding')
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('Windows lab: branding folders (W-1, UNVERIFIED until run on a lab PC)', () => {
  it('the results folder: Users may create files only (no list, no read, no delete); CREATOR OWNER owns each file; the check accepts exactly that', () => {
    const p = path.join(dir, 'Drishti', 'Agent', 'results')
    const out = run([
      `New-Item -ItemType Directory -Path ${quote(path.dirname(p))} -Force | Out-Null`,
      `New-DrishtiPrivateFolder -Path ${quote(p)} -UsersCreate -Confirm:$false`,
      `$a = Get-Acl -LiteralPath ${quote(p)}; 'protected=' + $a.AreAccessRulesProtected`,
      `foreach ($r in $a.Access) { 'rule=' + $r.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value + ':' + $r.FileSystemRights + ':' + $r.InheritanceFlags + ':' + $r.PropagationFlags }`,
      `'with=' + (Get-DrishtiFolderProblem -Path ${quote(p)} -AllowUsersCreate)`,
      `'without=' + (Get-DrishtiFolderProblem -Path ${quote(p)})`,
    ])
    expect(out).toMatch(/protected=True/)
    expect(out).toMatch(/rule=S-1-5-32-545:.*CreateFiles.*:None:None/)
    expect(out).toMatch(/rule=S-1-3-0:FullControl:ObjectInherit:InheritOnly/)
    expect(out).toMatch(/with=\s*$/m)
    expect(out).toMatch(/without=.*can be changed by another account/)
  })

  it('the staged images and policy cache: Users read, nobody but SYSTEM and Administrators writes', () => {
    const p = path.join(dir, 'Drishti', 'Agent', 'assets')
    const out = run([
      `New-DrishtiPrivateFolder -Path ${quote(p)} -UsersRead -Confirm:$false`,
      `foreach ($r in (Get-Acl -LiteralPath ${quote(p)}).Access) { 'rule=' + $r.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value + ':' + $r.FileSystemRights }`,
      `'problem=' + (Get-DrishtiFolderProblem -Path ${quote(p)})`,
    ])
    expect(out).toMatch(/rule=S-1-5-32-545:ReadAndExecute/)
    expect(out).toMatch(/problem=\s*$/m)
  })

  it('N-1: a junction that appears before the folder is made is refused (never re-ACLed through), and no file is written through it', () => {
    const target = path.join(dir, 'victim')
    const link = path.join(dir, 'Drishti2', 'Agent')
    const out = run([
      `New-Item -ItemType Directory -Path ${quote(target)} -Force | Out-Null`,
      `New-Item -ItemType Directory -Path ${quote(path.dirname(link))} -Force | Out-Null`,
      `New-Item -ItemType Junction -Path ${quote(link)} -Target ${quote(target)} | Out-Null`,
      `try { New-DrishtiPrivateFolder -Path ${quote(link)} -Confirm:$false; 'made' } catch { 'refused=' + $_.Exception.Message }`,
      `'victim-protected=' + (Get-Acl -LiteralPath ${quote(target)}).AreAccessRulesProtected`,
    ])
    expect(out).toMatch(/refused=.*junction or link/)
    expect(out).toMatch(/victim-protected=False/)
  })
})

describe.skipIf(process.env.DRISHTI_WINDOWS_LAB_HELPER !== '1')('Windows lab: the per-user helper in THIS account\'s own session (changes this account\'s wallpaper)', () => {
  it('applies a staged picture through SystemParametersInfo, reads it back in the session, and writes a result the service believes', () => {
    const root = path.join(dir, 'helper', 'Drishti', 'Agent')
    const assets = path.join(root, 'assets')
    mkdirSync(assets, { recursive: true })
    mkdirSync(path.join(root, 'branding'), { recursive: true })
    mkdirSync(path.join(root, 'results'), { recursive: true })
    const picture = png(1280, 720, { seed: 11 })
    const sha = createHash('sha256').update(picture).digest('hex')
    writeFileSync(path.join(assets, `${sha}.png`), picture)
    writeFileSync(path.join(root, 'branding', 'policy.json'), JSON.stringify({
      version_id: '0b9f3d1e-0000-4000-8000-0000000000aa', mode: 'default', enforce: { max_attempts: 5, backoff_sec: 300 },
      wallpaper: { sha256: sha, format: 'png', size_bytes: picture.length, style: 'fill', path: path.join(assets, `${sha}.png`) }, screensaver: null,
    }))
    const r = spawnSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', path.join(DIR, 'Drishti-UserHelper.ps1'), '-DataRoot', root], { encoding: 'utf8', timeout: 120_000 })
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0)
    const out = run([
      `$x = Read-DrishtiBrandingResults -Paths (Get-DrishtiBrandingPaths -DataRoot ${quote(root)}) -LogPath ${quote(path.join(dir, 'h.log'))}`,
      `foreach ($k in $x.Keys) { 'state=' + $x[$k].state; 'path=' + $x[$k].readback.wallpaper_path }`,
    ])
    expect(out).toMatch(/state=configuration_verified/)
    expect(out).toContain(`${sha}.png`)
  })
})

describe('Windows lab: multi-user runs (manual procedure, docs/drishti/wallpaper-screensaver.md "Lab validation")', () => {
  it.todo('install on a lab PC with two local test accounts and one domain/Entra account; no password is typed for Drishti at any step')
  it.todo('console session + a second account by RDP, both signed in: both verified within the target, no logoff, no Explorer restart, work undisturbed')
  it.todo('a locked console session: reported waiting_for_login; verified within a minute of the unlock')
  it.todo('a disconnected RDP session: waiting_for_login; verified at reconnect')
  it.todo('a brand-new local account signs in for the first time after the policy: verified at its first sign-in')
  it.todo('a GPO "Desktop Wallpaper" on the lab PC: policy_conflict, the GPO picture stays, no fight in the logs')
  it.todo('enforced mode against a user who changes the wallpaper: re-applied with back-off, stops after 5 tries with policy_conflict')
  it.todo('screensaver (blank, then Photos slideshow of the branded folder): starts only after the idle time, asks for sign-in on resume when set; the Photos EncryptedPIDL route proven or replaced')
  it.todo('uninstall: both tasks gone, assets/branding/results gone, the users keep their current wallpaper')
  it.todo('Constrained Language Mode (AppLocker/WDAC) on the lab PC: the helper reports failed with the reason, nothing else breaks')
})
