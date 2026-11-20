<#
.SYNOPSIS
  Installs and enrols the CityKart Drishti Windows agent on THIS computer (package E-1).

.DESCRIPTION
  Run once, from an elevated PowerShell (Run as administrator), in the folder that holds the agent files. Files copied from a
  download carry the internet mark, which RemoteSigned refuses: first run  Get-ChildItem *.ps1 | Unblock-File  in that folder.
    powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\Install-DrishtiAgent.ps1 -ServerUrl "https://drishti.example" -EnrolmentToken "dke1_..."
  The Endpoints page shows this exact command with a new single-use token. What it does:
    1. Checks the arguments: an HTTPS server address (plain http only for a development server with -AllowInsecureDevHttp)
       and a well-formed token. Refuses to run twice (uninstall first).
    2. Creates C:\Program Files\Drishti\Agent (the scripts; SYSTEM and Administrators may change them, Users may read) and
       C:\ProgramData\Drishti\Agent (configuration, credential, journal, outbox, logs; SYSTEM and Administrators ONLY),
       each locked before anything is written into it.
    3. Enrols with the server once (the token is used up) and saves the device credential encrypted with DPAPI (machine
       scope) in credential.bin, readable by SYSTEM and Administrators only. The token and the secret are never printed
       or logged.
    4. Registers the scheduled task \Drishti\DrishtiAgent that runs Drishti-Agent.ps1 as SYSTEM at start-up, and again every
       5 minutes if it is not running (restart after a crash), with -ExecutionPolicy RemoteSigned for that process only.

  Why a scheduled task as SYSTEM and not the service host of deploy\windows\service-host: that host must be compiled with
  csc.exe on every PC at install time (an unsigned program built on 1,000 office PCs, which endpoint antivirus flags), and it
  stops its program with Ctrl+C, which a PowerShell loop does not need. The Task Scheduler is built in, runs the task as
  SYSTEM at boot without a password, restarts it (RestartCount, plus the 5-minute repetition with "do not start a second
  instance"), and is removed with one command. Nothing is compiled, downloaded or installed besides the four script files.

  -WhatIf shows every step and changes nothing (it also works from a non-elevated prompt; the real run needs elevation).

.PARAMETER ServerUrl
  The Drishti address, https://...

.PARAMETER EnrolmentToken
  The single-use token from the Endpoints page (dke1_...). Valid for at most 7 days.

.PARAMETER EnrolmentTokenFile
  Instead of -EnrolmentToken: a file that holds the token (keeps it out of the PowerShell history and the process audit).

.PARAMETER LocationCode
  Optional: the location code you expect; enrolment is refused if the token is for another location.

.PARAMETER AllowInsecureDevHttp
  Development only: allow a plain http:// address of a server on this computer (localhost) or a .test name. Refused for any
  other host, and dropped at once if the server answers that it is production.

.NOTES
  Production signing: sign the four .ps1 files with the organisation's Authenticode code-signing certificate
  (Set-AuthenticodeSignature with a timestamp server) and change the task argument to -ExecutionPolicy AllSigned.
  Only RemoteSigned for this process, never a policy that switches script checks off; no dynamic code. No user password is asked for, read or stored.
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [Parameter(Mandatory = $true)][string]$ServerUrl,
    [string]$EnrolmentToken,
    [string]$EnrolmentTokenFile,
    [string]$LocationCode,
    [switch]$AllowInsecureDevHttp,
    [string]$InstallDir = (Join-Path $env:ProgramFiles 'Drishti\Agent'),
    [string]$DataRoot = (Join-Path $env:ProgramData 'Drishti\Agent')
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
. (Join-Path $PSScriptRoot 'Drishti.Agent.Common.ps1')

$TaskPath = '\Drishti\'
$TaskName = 'DrishtiAgent'
$Files = @('Drishti-Agent.ps1', 'Drishti.Agent.Common.ps1', 'Collect-DrishtiInventory.ps1', 'Uninstall-DrishtiAgent.ps1')
$Orphaned = ' The token is used up and the server lists this computer: revoke it on the Endpoints page, run Uninstall-DrishtiAgent.ps1, and install again with a new token.'

function Stop-DrishtiInstall {
    param([string]$Message)
    [Console]::Error.WriteLine('Not installed: ' + $Message)
    exit 1
}

$dryRun = [bool]$WhatIfPreference
if (-not (Test-DrishtiIsAdministrator)) {
    if (-not $dryRun) { Stop-DrishtiInstall 'run this from an elevated PowerShell (Run as administrator).' }
    Write-Warning 'Not elevated: this is a dry run only; the real installation needs an elevated PowerShell.'
}
$urlProblem = Test-DrishtiServerUrl -Url $ServerUrl -AllowInsecureDevHttp:$AllowInsecureDevHttp
if ($urlProblem) { Stop-DrishtiInstall $urlProblem }
# Review M-6: the token may come from a file instead of the command line (which can end up in the PowerShell history and in the
# process-creation audit). It is single use and valid for at most 7 days either way.
if ($EnrolmentTokenFile) {
    if ($EnrolmentToken) { Stop-DrishtiInstall 'give the token or the token file, not both.' }
    if (-not (Test-Path -LiteralPath $EnrolmentTokenFile -PathType Leaf)) { Stop-DrishtiInstall 'the token file does not exist.' }
    $EnrolmentToken = ([System.IO.File]::ReadAllText($EnrolmentTokenFile)).Trim()
}
if (-not $EnrolmentToken) { Stop-DrishtiInstall 'give the enrolment token (-EnrolmentToken or -EnrolmentTokenFile).' }
if ($EnrolmentToken -notmatch '^dke1_[A-Za-z0-9_-]{43}$') { Stop-DrishtiInstall 'the enrolment token is not in the expected form (dke1_ and 43 characters). Copy it again from the Endpoints page.' }
if ($LocationCode -and $LocationCode -notmatch '^[A-Za-z0-9_-]{1,50}$') { Stop-DrishtiInstall 'the location code is not valid.' }
if (-not $InstallDir.TrimEnd('\').EndsWith('Drishti\Agent') -or -not $DataRoot.TrimEnd('\').EndsWith('Drishti\Agent')) {
    Stop-DrishtiInstall 'the install and data folders must end in Drishti\Agent.'
}

# The source files: this folder, the collector also from ..\collector (the repository layout).
$sources = @{}
foreach ($f in $Files) {
    $candidates = @((Join-Path $PSScriptRoot $f), (Join-Path (Join-Path (Split-Path $PSScriptRoot -Parent) 'collector') $f))
    $found = $candidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    if (-not $found) { Stop-DrishtiInstall ('the file ' + $f + ' is missing next to this script.') }
    $sources[$f] = $found
}

$existing = Get-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existing -or (Test-Path -LiteralPath (Join-Path $DataRoot 'credential.bin')) -or (Test-Path -LiteralPath (Join-Path $DataRoot 'config.json'))) {
    Stop-DrishtiInstall 'the Drishti agent is (or was partly) installed on this computer. Run Uninstall-DrishtiAgent.ps1 first (and revoke the old entry on the Endpoints page).'
}

$paths = Get-DrishtiAgentPaths -DataRoot $DataRoot
$dataParent = Split-Path $DataRoot -Parent
$installParent = Split-Path $InstallDir -Parent

# Fix round 1 (review I-2): every folder of the agent that already exists must be ours (owned by SYSTEM or the Administrators, writable
# by nobody else, no junction or link). A standard user may create folders in C:\ProgramData: such a folder is refused, never reused.
$problems = @()
foreach ($d in @($dataParent, $DataRoot, $paths.Outbox, $paths.Work, $paths.Logs, $paths.Dead, $installParent, $InstallDir)) {
    $p = Get-DrishtiFolderProblem -Path $d
    if ($p) { $problems += $p }
}
if ($problems.Count -gt 0) {
    Stop-DrishtiInstall ('a folder of the agent already exists and is not safe to use: ' + ($problems -join '; ') + '. Remove it as an administrator (check who made it), then run this again.')
}

# 1. Folders, each locked before anything goes in: the Drishti parents too (owner Administrators; SYSTEM and Administrators only, the
#    program folders readable by Users).
New-DrishtiPrivateFolder -Path $dataParent
New-DrishtiPrivateFolder -Path $DataRoot
foreach ($d in @($paths.Outbox, $paths.Work, $paths.Logs)) { New-DrishtiPrivateFolder -Path $d }
New-DrishtiPrivateFolder -Path $installParent -UsersRead
New-DrishtiPrivateFolder -Path $InstallDir -UsersRead

# 2. The scripts.
foreach ($f in $Files) {
    $target = Join-Path $InstallDir $f
    if ($PSCmdlet.ShouldProcess($target, 'Copy ' + $f)) {
        Copy-Item -LiteralPath $sources[$f] -Destination $target -Force
        Set-DrishtiPrivateAcl -Path $target -UsersRead -Confirm:$false
    }
}

# 3. Enrolment (the token is used up here, once).
$computer = $env:COMPUTERNAME
$os = $null
try { $os = (Get-CimInstance -ClassName Win32_OperatingSystem).Caption } catch { $os = $null }
$ff = 'unknown'
try {
    $chassis = @((Get-CimInstance -ClassName Win32_SystemEnclosure).ChassisTypes)
    if ($chassis | Where-Object { @(8, 9, 10, 11, 12, 14, 18, 21, 30, 31, 32) -contains $_ }) { $ff = 'laptop' }
    elseif ($chassis | Where-Object { @(3, 4, 5, 6, 7, 13, 15, 16, 35, 36) -contains $_ }) { $ff = 'desktop' }
    elseif ($chassis | Where-Object { @(17, 23, 28) -contains $_ }) { $ff = 'server' }
}
catch { $ff = 'unknown' }
$enrol = [ordered]@{ protocol = 1; token = $EnrolmentToken; computer_name = $computer; agent_version = $script:DrishtiAgentVersion; os_caption = $os; form_factor = $ff }
if ($LocationCode) { $enrol['location_code'] = $LocationCode }

if ($PSCmdlet.ShouldProcess($ServerUrl, 'Enrol this computer (uses up the token)')) {
    $r = Invoke-DrishtiPost -BaseUrl $ServerUrl -Path '/api/agent/enrol' -Json ($enrol | ConvertTo-Json -Compress)
    $EnrolmentToken = $null
    $enrol = $null
    if ($r.Status -ne 200) {
        $why = switch ($r.Status) {
            0 { 'the server did not answer (address, network or its HTTPS certificate)' }
            403 { 'the server refused the token (used, revoked, expired, or for another location): make a new one on the Endpoints page' }
            429 { 'too many tries from this network: wait a few minutes' }
            default { 'the server answered ' + $r.Status }
        }
        Stop-DrishtiInstall $why
    }
    # Review M-7: from here on the token is used up; any failure says so and what to do.
    try {
        $a = $r.Body | ConvertFrom-Json
        Assert-DrishtiTransport -Url $ServerUrl -Environment ([string]$a.environment)
        Save-DrishtiCredential -Path $paths.Credential -EndpointId ([string]$a.endpoint_id) -Secret ([string]$a.secret) -Generation ([int]$a.credential_generation)
        $a = $null
        $cfg = [ordered]@{ server_url = $ServerUrl.TrimEnd('/'); allow_insecure_dev_http = [bool]$AllowInsecureDevHttp; environment = 'development' }
        if ($r.Body -match '"environment":"production"') { $cfg['environment'] = 'production' }
        Write-DrishtiFileAtomic -Path $paths.Config -Text ($cfg | ConvertTo-Json -Compress)
        Set-DrishtiPrivateAcl -Path $paths.Config -Confirm:$false
    }
    catch { Stop-DrishtiInstall ($_.Exception.Message + $Orphaned) }
    $r = $null
}

# 4. The scheduled task (SYSTEM, at start-up, and every 5 minutes if it is not running).
$ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$arg = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File "' + (Join-Path $InstallDir 'Drishti-Agent.ps1') + '"'
if ($PSCmdlet.ShouldProcess($TaskPath + $TaskName, 'Register the scheduled task (SYSTEM, at start-up, restart on failure)')) {
    try {
        $action = New-ScheduledTaskAction -Execute $ps -Argument $arg -WorkingDirectory $InstallDir
        $boot = New-ScheduledTaskTrigger -AtStartup
        $again = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(1)) -RepetitionInterval (New-TimeSpan -Minutes 5)
        $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
        $principal = New-ScheduledTaskPrincipal -UserId 'S-1-5-18' -LogonType ServiceAccount -RunLevel Highest
        Register-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName -Action $action -Trigger @($boot, $again) -Settings $settings -Principal $principal -Description 'CityKart Drishti agent: read-only check-in with the Drishti server.' | Out-Null
        Start-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName
    }
    catch { Stop-DrishtiInstall ('the scheduled task could not be registered (' + $_.Exception.Message + ').' + $Orphaned) }
}

if ($dryRun) { Write-Output 'Dry run finished: nothing was changed.' }
else { Write-Output ('Installed and enrolled. The agent checks in within a minute; see the Endpoints page. Logs: ' + $paths.Log) }
