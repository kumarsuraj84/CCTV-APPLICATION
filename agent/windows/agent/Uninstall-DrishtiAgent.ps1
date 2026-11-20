<#
.SYNOPSIS
  Removes the CityKart Drishti Windows agent from THIS computer (package E-1).

.DESCRIPTION
  From an elevated PowerShell (Run as administrator):
    powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\Uninstall-DrishtiAgent.ps1
  Stops and removes the scheduled tasks \Drishti\DrishtiAgent and \Drishti\DrishtiUserHelper (W-1: the per-user logon
  registration), then deletes C:\Program Files\Drishti\Agent and C:\ProgramData\Drishti\Agent with everything in them: the
  configuration, the encrypted credential file, the journal, the outbox, the logs, and the staged wallpaper / screensaver
  images, the policy cache and the results. The users' current wallpaper and screensaver settings are left as they are (Drishti
  never reverts what a user sees; each user's small %LOCALAPPDATA%\Drishti\branding-state.json stays in their own profile: no
  other user's profile is opened). The computer stays listed on the Endpoints page (history is kept): revoke it there so its
  credential is refused even if a copy of it exists somewhere.
  -WhatIf shows every step and changes nothing.

.NOTES
  Only RemoteSigned for this process, never a policy that switches script checks off. Only folders whose path ends in Drishti\Agent are ever removed.
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [string]$InstallDir = (Join-Path $env:ProgramFiles 'Drishti\Agent'),
    [string]$DataRoot = (Join-Path $env:ProgramData 'Drishti\Agent')
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Drishti.Agent.Common.ps1')

$TaskPath = '\Drishti\'
$TaskName = 'DrishtiAgent'
$dryRun = [bool]$WhatIfPreference

if (-not (Test-DrishtiIsAdministrator)) {
    if (-not $dryRun) {
        [Console]::Error.WriteLine('Not removed: run this from an elevated PowerShell (Run as administrator).')
        exit 1
    }
    Write-Warning 'Not elevated: this is a dry run only; the real removal needs an elevated PowerShell.'
}
foreach ($p in @($InstallDir, $DataRoot)) {
    if (-not $p.TrimEnd('\').EndsWith('Drishti\Agent')) {
        [Console]::Error.WriteLine('Not removed: only folders that end in Drishti\Agent are removed.')
        exit 1
    }
}

foreach ($name in @($TaskName, 'DrishtiUserHelper')) {
    $task = Get-ScheduledTask -TaskPath $TaskPath -TaskName $name -ErrorAction SilentlyContinue
    if ($task) {
        if ($PSCmdlet.ShouldProcess($TaskPath + $name, 'Stop and remove the scheduled task')) {
            Stop-ScheduledTask -TaskPath $TaskPath -TaskName $name -ErrorAction SilentlyContinue
            Unregister-ScheduledTask -TaskPath $TaskPath -TaskName $name -Confirm:$false
        }
    }
}

# Review M-7: the Task Scheduler folder \Drishti\ goes too when nothing else is in it.
if ($PSCmdlet.ShouldProcess($TaskPath, 'Delete the empty Task Scheduler folder')) {
    try {
        $svc = New-Object -ComObject 'Schedule.Service'
        $svc.Connect()
        $folder = $svc.GetFolder($TaskPath.TrimEnd('\'))
        if ($folder.GetTasks(1).Count -eq 0 -and $folder.GetFolders(0).Count -eq 0) { $svc.GetFolder('\').DeleteFolder('Drishti', 0) }
    }
    catch { }
}

# The agent process may still be finishing its current wait: give it a moment after the task stopped it.
if (-not $dryRun) { Start-Sleep -Seconds 2 }

foreach ($p in @($DataRoot, $InstallDir)) {
    if (Test-Path -LiteralPath $p) {
        if ($PSCmdlet.ShouldProcess($p, 'Delete the folder and everything in it (credential, journal, outbox, logs, scripts)')) {
            Remove-Item -LiteralPath $p -Recurse -Force
        }
    }
}
# The empty parent folders (Drishti), only when nothing else is in them.
foreach ($p in @($DataRoot, $InstallDir)) {
    $parent = Split-Path $p -Parent
    if ((Test-Path -LiteralPath $parent) -and -not (Get-ChildItem -LiteralPath $parent -Force | Select-Object -First 1)) {
        if ($PSCmdlet.ShouldProcess($parent, 'Delete the empty folder')) { Remove-Item -LiteralPath $parent -Force }
    }
}

if ($dryRun) { Write-Output 'Dry run finished: nothing was changed.' }
else { Write-Output 'The Drishti agent is removed from this computer. Revoke it on the Endpoints page.' }
