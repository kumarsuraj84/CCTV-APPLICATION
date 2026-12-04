<#
.SYNOPSIS
  CityKart Drishti: install, uninstall, start, stop, restart, show, audit or repair the Windows services (P5.4: four, five with the DrishtiProxy service; DW-2: plus DrishtiPostgrest and DrishtiAuth on a plain PostgreSQL server).

.DESCRIPTION
  DrishtiGo2rtc (go2rtc on 127.0.0.1:1984), DrishtiWorker (monitoring), DrishtiGateway (video, 127.0.0.1:3412) and DrishtiWeb (the
  Next.js standalone server, 127.0.0.1:3212), each:
    - run by the Drishti service host (service-host\DrishtiServiceHost.cs, compiled here with the .NET Framework's own csc.exe: no
      download, no global install) registered with New-Service / sc.exe;
    - under its own virtual service account "NT SERVICE\<name>" (no password, nothing to create; or a named account from the
      configuration), with read access to the release and its own env file only, and write access to its own log folder only;
    - started automatically (delayed auto-start), restarted on failure (the host restarts the program; the Service Control Manager
      restarts the host: 5 s, 10 s, 60 s), its output in <LogDir>\<name>\<name>.log rolled by size.
  Review C-2: before anything is written, Install creates and LOCKS the installation's folders (InstallRoot, bin, services, scripts,
  app, ConfigDir, DataDir, LogDir and each log folder, BackupDir, the key folder, go2rtc's folder): inherited entries removed, SYSTEM
  and Administrators only, then exactly the service accounts' reads and their own log folder's modify. The scripts are copied to
  <InstallRoot>\scripts (the copy the scheduled backup runs). Fix rounds 2-5: each lock takes ownership for the
  Administrators and rebuilds the folder's own list from nothing; below it, every item gets the Administrators as owner and no entry of
  its own, EXCEPT inside the folders a service writes (its log folder, data\caddy): those are read and checked (a junction, a hard
  link or an item of anybody but the Administrators, SYSTEM, TrustedInstaller or that service refuses) but nothing in them is
  changed, so entries the service itself gave its own files there remain. A folder that existed already with another owner is refused. -Action Audit
  (run it elevated) lists every foreign owner, every entry that lets anybody else write, and on the secret paths every entry that lets
  anybody else read; -Action RepairAcl applies the locks again; -Action Status shows the services, the health and the audit's verdict.
  Why not NSSM: it is a separate download and global install, and it keeps the environment (the secrets) in the registry; the host
  reads the service's ACL-protected env file instead (docs/drishti/runbooks/windows-services.md).
  DW-2: DrishtiPostgrest (PostgREST, the data API) and DrishtiAuth (Supabase Auth, the Windows build of deploy/windows/auth) when
  the configuration sets PostgrestExe / AuthExe and lists them in Services: same host, own virtual account, own locked program folder,
  settings and secrets in postgrest.env / auth.env (gen-secrets.mjs --data-services). -Action AuthMigrate runs Auth's own migrations.
  DW-2 fix R6: their program files (DataServices.Files) are copied from DataServices.ApprovedDir ONLY into the program folders this
  script has made and locked, and checked against their pins after the copy; -Action Start refuses a data service whose folder holds
  a file that is not the pinned one (or any other file), the service host checks the pins before every start of the program, and
  -Action Audit reports any difference.
  -WhatIf / -DryRun: says what would be done, changes nothing (no administrator rights needed).

.EXAMPLE
  .\drishti-services.ps1 -Action Install -ConfigPath C:\Drishti\config\drishti.config.psd1 -WhatIf
  .\drishti-services.ps1 -Action Start
  .\drishti-services.ps1 -Action Status
  .\drishti-services.ps1 -Action Audit
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [Parameter(Mandatory = $true)][ValidateSet('Install', 'Uninstall', 'Start', 'Stop', 'Restart', 'Status', 'Audit', 'RepairAcl', 'AuthMigrate')][string]$Action,
  [string]$ConfigPath = 'C:\Drishti\config\drishti.config.psd1',
  [ValidateSet('DrishtiPostgrest', 'DrishtiAuth', 'DrishtiGo2rtc', 'DrishtiWorker', 'DrishtiGateway', 'DrishtiWeb', 'DrishtiProxy')][string[]]$Service,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib\Drishti.Common.ps1')
$dry = [bool]($DryRun -or $WhatIfPreference)

$config = Read-DrishtiConfig -Path $ConfigPath
$allDefs = Get-DrishtiServiceDefinitions -Config $config
$defs = $allDefs
if ($Service) { $defs = @($allDefs | Where-Object { $Service -contains $_.Name }) }
if ($defs.Count -eq 0) { throw 'No service selected (see Services in the configuration).' }

# Review M-3: stopping go2rtc alone fails while the gateway (which depends on it) runs: the gateway is stopped first, and started again.
if (($Action -eq 'Stop' -or $Action -eq 'Restart') -and ($defs.Name -contains 'DrishtiGo2rtc') -and -not ($defs.Name -contains 'DrishtiGateway')) {
  $gw = @($allDefs | Where-Object { $_.Name -eq 'DrishtiGateway' })
  if ($gw.Count -gt 0) {
    Write-DrishtiStep -Message 'DrishtiGateway depends on DrishtiGo2rtc: it is stopped (and started again) with it'
    $defs = @($defs) + $gw
  }
}
$byName = @{}
foreach ($d in $defs) { $byName[$d.Name] = $d }
$inStartOrder = @($script:DrishtiStartOrder | Where-Object { $byName.ContainsKey($_) } | ForEach-Object { $byName[$_] })
$inStopOrder = @($script:DrishtiStopOrder | Where-Object { $byName.ContainsKey($_) } | ForEach-Object { $byName[$_] })

# DW-2 fix R10: AuthMigrate reads the locked auth.env: it needs an elevated PowerShell as well.
if (-not $dry -and @('Status', 'Audit') -notcontains $Action -and -not (Test-DrishtiAdministrator)) { throw 'Run this from an elevated PowerShell (Administrator), or add -WhatIf to see what it would do.' }

$bin = Join-Path $config.InstallRoot 'bin'
$hostExe = Join-Path $bin 'DrishtiServiceHost.exe'
$servicesDir = Join-Path $config.InstallRoot 'services'
$scriptsCopy = Join-Path $config.InstallRoot 'scripts'
$hostSource = Join-Path $PSScriptRoot 'service-host\DrishtiServiceHost.cs'
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'

function Set-DrishtiFolderLocks {
  # Every folder created and locked BEFORE anything is written into it (review C-2, I-3).
  # Re-review 3 N-4 and re-review 4 N-4r / o-1: a folder its service may write is read without following any link and locked itself
  # only (refused on a junction, a hard link or an item of another owner); one that exists already is locked FIRST, so the locks above
  # it never pass anything down into it. Only its own service is stopped, only for that folder's read and lock, and started again at
  # once (Get-DrishtiLockSteps, Get-DrishtiRepairServiceSteps). Every other folder is walked without the planned folders below it.
  $plan = @(Get-DrishtiAclPlan -Config $config -Definitions $allDefs)
  $writers = @{}
  foreach ($d in $allDefs) { $writers[(Get-DrishtiServiceAccount -Config $config -Name $d.Name)] = $d.Name }
  $steps = @(Get-DrishtiLockSteps -Plan $plan -Scope @(Get-DrishtiLockScope -Plan $plan) -Writers $writers -Exists { param($p) Test-Path -LiteralPath $p })
  foreach ($st in $steps) {
    $p = $st.Entry
    $stopped = $null
    if ($st.Service -and (Test-Path -LiteralPath $p.Path)) {
      $svc = Get-Service -Name $st.Service -ErrorAction SilentlyContinue
      $state = if ($svc) { @([pscustomobject]@{ Name = $st.Service; Status = [string]$svc.Status; CanStop = [bool]$svc.CanStop }) } else { @() }
      $one = Get-DrishtiRepairServiceSteps -Writers @($st.Service) -Services $state
      if (@($one.Refuse).Count -gt 0) { throw "Refused: $($one.Refuse -join ' ')" }
      if (@($one.Stop).Count -gt 0) {
        if ($dry) { Write-DrishtiStep -Kind plan -Message "would stop $($st.Service) for the read and lock of $($p.Path) only, and start it again at once" }
        else {
          try { Stop-Service -Name $st.Service; (Get-Service -Name $st.Service).WaitForStatus('Stopped', [TimeSpan]::FromSeconds(60)) }
          catch { throw "Refused: $($st.Service) did not stop ($($_.Exception.Message)); $($p.Path) was not changed." }
          if (@($one.StartAgain) -contains $st.Service) { $stopped = $st.Service; $script:DrishtiStoppedByRepair += $st.Service }
        }
      }
    }
    try {
      Set-DrishtiAcl -Path $p.Path -ReadAccounts $p.Read -ModifyAccounts $p.Modify -ListAccounts $p.List -AllowedLinks $p.AllowedLinks -InstallRoot $config.InstallRoot -Exclude $st.Exclude -NoWalk:(-not $st.Walk) -DryRun:$dry
    } finally {
      if ($stopped) {
        try {
          Start-Service -Name $stopped
          (Get-Service -Name $stopped).WaitForStatus('Running', [TimeSpan]::FromSeconds(60))
          $script:DrishtiStoppedByRepair = @($script:DrishtiStoppedByRepair | Where-Object { $_ -ne $stopped })
          Write-DrishtiStep -Kind ok -Message "$stopped started again"
        } catch { Write-DrishtiStep -Kind fail -Message "$stopped did not start again: $($_.Exception.Message)" }
      }
    }
  }
}


function Set-DrishtiFileLocks {
  foreach ($d in $allDefs) {
    $account = Get-DrishtiServiceAccount -Config $config -Name $d.Name
    foreach ($f in @($d.EnvFile, (Join-Path $servicesDir "$($d.Name).conf"))) {
      if ($dry -or (Test-Path -LiteralPath $f)) { Set-DrishtiAcl -Path $f -ReadAccounts @($account) -IsFile -DryRun:$dry }
    }
    if ($d.Name -eq 'DrishtiGo2rtc') {
      $yaml = Join-Path $config.ConfigDir 'go2rtc.yaml'
      if ($dry -or (Test-Path -LiteralPath $yaml)) { Set-DrishtiAcl -Path $yaml -ReadAccounts @($account) -IsFile -DryRun:$dry }
    }
    if ($d.Name -eq 'DrishtiProxy') {
      $caddyfile = Join-Path $config.ConfigDir 'Caddyfile'
      if ($dry -or (Test-Path -LiteralPath $caddyfile)) { Set-DrishtiAcl -Path $caddyfile -ReadAccounts @($account) -IsFile -DryRun:$dry }
    }
  }
  if ($dry -or (Test-Path -LiteralPath $ConfigPath)) { Set-DrishtiAcl -Path $ConfigPath -IsFile -DryRun:$dry }
  # DW-2 security round (SEC-3): the database server's CA certificate (not a secret): PostgREST and Auth read it for verify-full.
  $caFile = if ($config.Database.ContainsKey('CaFile') -and $config.Database.CaFile) { [string]$config.Database.CaFile } else { $null }
  if ($caFile -and ($dry -or (Test-Path -LiteralPath $caFile))) {
    $readers = @($allDefs | Where-Object { $script:DrishtiDataServices -contains $_.Name } | ForEach-Object { Get-DrishtiServiceAccount -Config $config -Name $_.Name })
    Set-DrishtiAcl -Path $caFile -ReadAccounts $readers -IsFile -DryRun:$dry
  }
  # DW-2: the backup login's password file (Database.PassFile, for the scheduled backup): the Administrators and SYSTEM only.
  $pf = if ($config.Database.ContainsKey('PassFile') -and $config.Database.PassFile) { [string]$config.Database.PassFile } else { $null }
  if ($pf -and ($dry -or (Test-Path -LiteralPath $pf))) { Set-DrishtiAcl -Path $pf -IsFile -DryRun:$dry }
}

function Copy-DrishtiScripts {
  # The scheduled backup and the operator run THIS admin-only copy, never a release or a checkout that others may change (review C-2).
  if ([IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\') -ieq [IO.Path]::GetFullPath($scriptsCopy).TrimEnd('\')) { return }
  Invoke-DrishtiCommand -FilePath $script:RobocopyExe -ArgumentList @($PSScriptRoot, $scriptsCopy, '/MIR', '/XJ', '/NFL', '/NDL', '/NJH', '/NJS', '/NP') -DryRun:$dry -Display "robocopy $PSScriptRoot -> $scriptsCopy (the admin-only copy of the scripts)" -AllowExitCodes @(0, 1, 2, 3)
}

function Install-DrishtiHost {
  $stale = $dry -or -not (Test-Path -LiteralPath $hostExe) -or ((Get-Item -LiteralPath $hostSource).LastWriteTimeUtc -gt (Get-Item -LiteralPath $hostExe).LastWriteTimeUtc)
  if (-not $stale) { Write-DrishtiStep -Message "service host is up to date: $hostExe"; return }
  if (-not $dry -and -not (Test-Path -LiteralPath $csc)) { throw "The .NET Framework 4 C# compiler is missing: $csc" }
  Invoke-DrishtiCommand -FilePath $csc -ArgumentList @('/nologo', '/target:exe', '/optimize+', "/out:$hostExe", '/reference:System.ServiceProcess.dll', $hostSource) -DryRun:$dry
}

function Install-DrishtiService {
  param($d)
  $account = Get-DrishtiServiceAccount -Config $config -Name $d.Name
  $conf = Join-Path $servicesDir "$($d.Name).conf"
  $logs = Join-Path $config.LogDir $d.Name
  if (Get-Service -Name $d.Name -ErrorAction SilentlyContinue) { Write-DrishtiStep -Kind warn -Message "$($d.Name) is installed already: uninstall it first to change it (-Action RepairAcl renews its access rules)"; return }
  if (-not $dry -and $d.Name -ne 'DrishtiProxy' -and -not (Test-Path -LiteralPath $d.EnvFile)) {
    $more = if ($script:DrishtiDataServices -contains $d.Name) { ' --data-services' } else { '' }
    throw "$($d.EnvFile) is missing: make it with node scripts/gen-secrets.mjs --production$more --out-dir $($config.ConfigDir)"
  }
  if ($dry) { Write-DrishtiStep -Kind plan -Message "would write $conf (no secret: it names $($d.EnvFile))" }
  else { Set-Content -LiteralPath $conf -Value (ConvertTo-DrishtiHostConf -Definition $d -Config $config) -Encoding UTF8 -NoNewline }
  if ($d.Name -eq 'DrishtiProxy') {
    # Caddy keeps its storage (the certificates it manages, its locks) under DataDir\caddy, never under the user profile.
    $caddyfile = Join-Path $config.ConfigDir 'Caddyfile'
    if (-not $dry -and -not (Test-Path -LiteralPath $caddyfile)) { throw "$caddyfile is missing: copy deploy\windows\Caddyfile.example there and fill the host name and the certificate paths (C:\Drishti\config\certs)." }
    $data = Join-Path $config.DataDir 'caddy'
    $proxyEnv = "XDG_DATA_HOME=$(Join-Path $data 'data')`r`nXDG_CONFIG_HOME=$(Join-Path $data 'config')`r`n"
    if ($dry) { Write-DrishtiStep -Kind plan -Message "would write $($d.EnvFile) (no secret: Caddy's storage under $data) if missing" }
    elseif (-not (Test-Path -LiteralPath $d.EnvFile)) { Set-Content -LiteralPath $d.EnvFile -Value $proxyEnv -Encoding ASCII -NoNewline }
  }
  if ($d.Name -eq 'DrishtiGo2rtc') {
    $yaml = Join-Path $config.ConfigDir 'go2rtc.yaml'
    if ($dry) { Write-DrishtiStep -Kind plan -Message "would copy go2rtc.windows.yaml to $yaml (if missing)" }
    elseif (-not (Test-Path -LiteralPath $yaml)) { Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'go2rtc.windows.yaml') -Destination $yaml }
  }
  # New-Service takes the command line as one string (PowerShell 5.1 would mangle the inner quotes on the way to sc.exe create).
  $binPath = "`"$hostExe`" `"$conf`""
  $depends = @($d.DependsOn | Where-Object { $byName.ContainsKey($_) })
  if ($dry) { Write-DrishtiStep -Kind plan -Message "would run: New-Service -Name $($d.Name) -BinaryPathName '$binPath' -DisplayName '$($d.Display)' -StartupType Automatic$(if ($depends.Count) { " -DependsOn $($depends -join ',')" })" }
  elseif ($PSCmdlet.ShouldProcess($d.Name, 'create the service')) {
    $ns = @{ Name = $d.Name; BinaryPathName = $binPath; DisplayName = $d.Display; StartupType = 'Automatic'; Description = "CityKart Drishti: $($d.Display). Log: $logs" }
    if ($depends.Count) { $ns['DependsOn'] = $depends }
    New-Service @ns | Out-Null
    Write-DrishtiStep -Kind ok -Message "created $($d.Name)"
  }
  # Delayed automatic start (after the network and Docker), under the service's own account (a virtual account has no password).
  Invoke-DrishtiCommand -FilePath $script:ScExe -ArgumentList @('config', $d.Name, 'start=', 'delayed-auto', 'obj=', $account) -DryRun:$dry
  # A virtual account needs the service's own SID; then the restart rules of the Service Control Manager for the host itself.
  Invoke-DrishtiCommand -FilePath $script:ScExe -ArgumentList @('sidtype', $d.Name, 'unrestricted') -DryRun:$dry
  Invoke-DrishtiCommand -FilePath $script:ScExe -ArgumentList @('failure', $d.Name, 'reset=', '86400', 'actions=', 'restart/5000/restart/10000/restart/60000') -DryRun:$dry
  Invoke-DrishtiCommand -FilePath $script:ScExe -ArgumentList @('failureflag', $d.Name, '1') -DryRun:$dry
}

<#
  Review C-2 and N-1: every owner that is not SYSTEM, the Administrators or TrustedInstaller; every entry that lets anybody but them and
  the path's own service account write; and on the secret paths (the configuration folder and file, the env files, go2rtc.yaml, the
  data, backup and key folders) every entry that lets anybody else even read. The person running this is never trusted here (review
  M-new-2): run it elevated; a path whose rules cannot be read is reported as such.
#>
function Get-DrishtiAuditProblems {
  $problems = @()
  foreach ($p in (Get-DrishtiAclPlan -Config $config -Definitions $allDefs)) {
    $problems += @(Test-DrishtiPathAcl -Path $p.Path -AllowedAccounts $p.Modify -ReadAccounts (@($p.Read) + @($p.List)) -Secret:$p.Secret)
  }
  $problems += @(Test-DrishtiPathAcl -Path $hostExe)
  $problems += @(Test-DrishtiPathAcl -Path $ConfigPath -Secret)
  if ($config.Database.ContainsKey('PassFile') -and $config.Database.PassFile) { $problems += @(Test-DrishtiPathAcl -Path ([string]$config.Database.PassFile) -Secret) }
  $go = @($allDefs | Where-Object { $_.Name -eq 'DrishtiGo2rtc' })
  if ($go.Count -gt 0) { $problems += @(Test-DrishtiPathAcl -Path (Join-Path $config.ConfigDir 'go2rtc.yaml') -ReadAccounts @(Get-DrishtiServiceAccount -Config $config -Name 'DrishtiGo2rtc') -Secret) }
  # DW-2 fix R6: the data services' program folders hold their pinned files and nothing else.
  # Re-review RR1-N1 and RR1-N4: against the settings file the host enforces (an extra file in the folder included), and the settings
  # file against the configuration's approval (a difference means an update or an install has not written it: the host still enforces
  # the old pins).
  foreach ($n in @($allDefs | Where-Object { $script:DrishtiDataServices -contains $_.Name } | ForEach-Object { $_.Name })) {
    $eff = Get-DrishtiEffectivePins -Config $config -Name $n
    $problems += @(Get-DrishtiServicePinProblems -Config $config -Name $n -Pins $eff.Pins -PinSource $eff.Source)
  }
  foreach ($c in @(Get-DrishtiHostConfPlan -Config $config | Where-Object { $_.Action -eq 'write' -and $_.Changes.Count -gt 0 })) {
    $problems += "$($c.Path) holds other pins than DataServices.Files ($($c.Changes -join '; ')): run update.ps1 (it copies the approved files and rewrites the settings file together)"
  }
  $caFile = if ($config.Database.ContainsKey('CaFile') -and $config.Database.CaFile) { [string]$config.Database.CaFile } else { $null }
  if ($caFile) { $problems += @(Test-DrishtiPathAcl -Path $caFile -ReadAccounts @($allDefs | Where-Object { $script:DrishtiDataServices -contains $_.Name } | ForEach-Object { Get-DrishtiServiceAccount -Config $config -Name $_.Name })) }
  foreach ($d in $allDefs) {
    $account = Get-DrishtiServiceAccount -Config $config -Name $d.Name
    $problems += @(Test-DrishtiPathAcl -Path $d.EnvFile -ReadAccounts @($account) -Secret)
    $problems += @(Test-DrishtiPathAcl -Path (Join-Path $servicesDir "$($d.Name).conf"))
  }
  # Review 2 N-3 and re-review 3 N-5: no link anywhere in the installation but the checked app\current junction (never followed). The
  # allowed path and the comparison are the pure Get-DrishtiAllowedLinks / Get-DrishtiLinkProblems, the same as the plan's.
  $allowed = @()
  try { if (Get-DrishtiCurrentRelease -InstallRoot $config.InstallRoot) { $allowed = @(Get-DrishtiAllowedLinks -InstallRoot $config.InstallRoot) } } catch { $problems += $_.Exception.Message }
  $keyDir = if ($config.ContainsKey('VaultKey') -and $config.VaultKey -is [hashtable] -and $config.VaultKey.ContainsKey('KeyBackupDir') -and $config.VaultKey.KeyBackupDir) { [string]$config.VaultKey.KeyBackupDir } else { $null }
  foreach ($p in @($config.InstallRoot, $config.LogDir, $config.DataDir, $config.BackupDir, $keyDir) | Where-Object { $_ } | Select-Object -Unique) {
    if (-not (Test-Path -LiteralPath $p)) { continue }
    try { $problems += @(Get-DrishtiLinkProblems -Links @(Get-DrishtiReparsePoints -Path $p) -Allowed $allowed) }
    catch { $problems += "$($p): its contents cannot be read from here (run elevated)" }
  }
  return $problems
}

<#
  DW-2 fix R6: the data services' program files, AFTER Set-DrishtiFolderLocks has made and locked their folders: each file that is not
  the pinned one yet is copied from DataServices.ApprovedDir (refused when the approved copy is missing or not the pinned one), then
  every program folder is checked: each pinned file is the pinned one and nothing else is there. Any problem stops the install.
#>
function Install-DrishtiProgramFiles {
  $names = @($inStartOrder | Where-Object { $script:DrishtiDataServices -contains $_.Name } | ForEach-Object { $_.Name })
  if ($names.Count -eq 0) { return }
  $plan = @(Get-DrishtiConfiguredBinaryPlan -Config $config)
  $refused = @($plan | Where-Object { $_.Action -eq 'refuse' })
  if ($refused.Count -gt 0) { throw "Refused: $(@($refused | ForEach-Object { $_.Reason }) -join '; '). The program folders are made and locked; put the checked copies into DataServices.ApprovedDir, then run -Action Install again." }
  foreach ($b in $plan) {
    if ($b.Action -ne 'copy') { Write-DrishtiStep -Message "program file $($b.File): the pinned one is in place"; continue }
    if ($dry) { Write-DrishtiStep -Kind plan -Message "would copy $($b.Source) -> $($b.Target) (into the locked folder; SHA-256 checked: $($b.Pin))"; continue }
    Copy-Item -LiteralPath $b.Source -Destination $b.Target -Force
    $got = Get-DrishtiFileSha256 -Path $b.Target
    if ($got -ne $b.Pin) { throw "$($b.Target) has SHA-256 $got after the copy, not the pinned $($b.Pin)." }
    Write-DrishtiStep -Kind ok -Message "$($b.File) copied in: the pinned $($b.Pin)"
  }
  if ($dry) { Write-DrishtiStep -Kind plan -Message "would then check $($names -join ', '): every pinned file the pinned one, no other file in their program folders"; return }
  $problems = @($names | ForEach-Object { Get-DrishtiServicePinProblems -Config $config -Name $_ })
  if ($problems.Count -gt 0) { throw "Refused: $($problems -join '; ')" }
  Write-DrishtiStep -Kind ok -Message "program files of $($names -join ', '): every one the pinned one"
}

function Stop-DrishtiServices {
  foreach ($d in $inStopOrder) {
    $s = Get-Service -Name $d.Name -ErrorAction SilentlyContinue
    if ($dry) { Write-DrishtiStep -Kind plan -Message "would stop $($d.Name) (waits up to $($d.StopTimeoutSec + 15) s)"; continue }
    if (-not $s) { Write-DrishtiStep -Kind warn -Message "$($d.Name) is not installed"; continue }
    if ($s.Status -ne 'Stopped' -and $PSCmdlet.ShouldProcess($d.Name, 'stop')) {
      Stop-Service -Name $d.Name
      $s.WaitForStatus('Stopped', [TimeSpan]::FromSeconds($d.StopTimeoutSec + 15))
      Write-DrishtiStep -Kind ok -Message "$($d.Name) stopped"
    }
  }
}

function Start-DrishtiServices {
  foreach ($d in $inStartOrder) {
    if ($dry) { Write-DrishtiStep -Kind plan -Message "would start $($d.Name)"; continue }
    $s = Get-Service -Name $d.Name -ErrorAction SilentlyContinue
    if (-not $s) { throw "$($d.Name) is not installed" }
    # DW-2 fix R6: a data service starts only on its pinned program files (the host checks them again at every start of the program).
    if ($script:DrishtiDataServices -contains $d.Name -and $s.Status -ne 'Running') {
      # Re-review RR1-N1: against the pins its host enforces (the settings file), the one source of truth at run time.
      $eff = Get-DrishtiEffectivePins -Config $config -Name $d.Name
      $pinProblems = @(Get-DrishtiServicePinProblems -Config $config -Name $d.Name -Pins $eff.Pins -PinSource $eff.Source)
      if ($pinProblems.Count -gt 0) { throw "Refused to start $($d.Name): $($pinProblems -join '; ')" }
    }
    if ($s.Status -ne 'Running' -and $PSCmdlet.ShouldProcess($d.Name, 'start')) {
      Start-Service -Name $d.Name
      $s.WaitForStatus('Running', [TimeSpan]::FromSeconds(30))
      Write-DrishtiStep -Kind ok -Message "$($d.Name) running"
    }
  }
}

# Re-review 4 o-2: the services a folder lock stopped and that did not start again. A finally (also on Ctrl+C) names them, and the run
# ends with exit code 1; a process killed outright cannot say it: -Action Status shows them stopped (windows-services.md section 5).
$script:DrishtiStoppedByRepair = @()
try {
switch ($Action) {
  'Install' {
    Assert-DrishtiConfigConsistent -Config $config # review M-13
    Write-DrishtiStep -Message "install $($inStartOrder.Name -join ', ')$(if ($dry) { ' (dry run: nothing is changed)' })"
    Set-DrishtiFolderLocks
    Install-DrishtiProgramFiles
    Copy-DrishtiScripts
    Install-DrishtiHost
    foreach ($d in $inStartOrder) { Install-DrishtiService -d $d }
    Set-DrishtiFileLocks
    Write-DrishtiStep -Kind ok -Message 'installed; check with -Action Audit, then start them with -Action Start (go2rtc, worker, gateway, web app)'
  }
  'RepairAcl' {
    Set-DrishtiFolderLocks
    Set-DrishtiFileLocks
    if (-not $dry) {
      foreach ($n in @($inStartOrder | Where-Object { $script:DrishtiDataServices -contains $_.Name } | ForEach-Object { $_.Name })) {
        $eff = Get-DrishtiEffectivePins -Config $config -Name $n
        foreach ($p in @(Get-DrishtiServicePinProblems -Config $config -Name $n -Pins $eff.Pins -PinSource $eff.Source)) { Write-DrishtiStep -Kind fail -Message $p }
      }
      # RR1-N1: RepairAcl never rewrites a settings file (its pins change only together with the program files: update.ps1).
      foreach ($c in @(Get-DrishtiHostConfPlan -Config $config | Where-Object { $_.Action -eq 'write' -and $_.Changes.Count -gt 0 })) { Write-DrishtiStep -Kind fail -Message "$($c.Path) holds other pins than DataServices.Files ($($c.Changes -join '; ')): run update.ps1" }
    }
    Write-DrishtiStep -Kind ok -Message 'access rules applied again; -Action Audit checks them'
  }
  'Audit' {
    $problems = @(Get-DrishtiAuditProblems)
    # DW-2 fix round 2 (RR2-N2): the data services' database addresses use TLS with the certificate checked (a remote server).
    $problems += @(Get-DrishtiDataServiceTlsProblems -Config $config)
    # DW-2 fix round 3 (RR3-N1): a Drishti service set to start= disabled, and a start type record left by an update that did not finish.
    $types = [ordered]@{}
    foreach ($n in @($config.Services)) { $t = $null; try { $t = Get-DrishtiServiceStartType -Name $n } catch { $t = $null }; $types[$n] = $t }
    $workerOn = -not ($config.ContainsKey('WorkerExpected') -and $config.WorkerExpected -eq $false)
    $st = Get-DrishtiStartTypeProblems -Types $types -StartTypeFile (Get-DrishtiStartTypeFile -Config $config) -WorkerExpected $workerOn
    foreach ($w in @($st.Warnings)) { Write-DrishtiStep -Kind warn -Message $w }
    $problems += @($st.Problems)
    if ($problems.Count -eq 0) { Write-DrishtiStep -Kind ok -Message 'access rules: ok (owners SYSTEM or the Administrators; only they and each service on its own log folder may write; secrets readable only by their own service)' }
    else {
      foreach ($p in $problems) { Write-DrishtiStep -Kind fail -Message $p }
      Write-DrishtiStep -Kind fail -Message "$($problems.Count) problem(s): run -Action RepairAcl as an administrator (and run -Action Audit itself elevated)"
      exit 1
    }
  }
  'Uninstall' {
    Stop-DrishtiServices
    foreach ($d in $inStopOrder) {
      if ($dry -or (Get-Service -Name $d.Name -ErrorAction SilentlyContinue)) {
        if ($PSCmdlet.ShouldProcess($d.Name, 'delete the service (logs, config and releases are kept)')) { Invoke-DrishtiCommand -FilePath $script:ScExe -ArgumentList @('delete', $d.Name) -DryRun:$dry }
        elseif ($dry) { Write-DrishtiStep -Kind plan -Message "would run: sc.exe delete $($d.Name)" }
      }
    }
  }
  'AuthMigrate' {
    # DW-2, security fix round 3 (R2-N1): Supabase Auth's own migrations as drishti_auth_migrator ($env:DRISHTI_AUTH_MIGRATOR_PASSWORD,
    # the DBA's, for this run only; the other settings of auth.env in that child only), then postgres/auth-ownership.sql as the
    # superuser (Database.RestoreUser, event triggers off). Run once at install, before -Action Start, and by update.ps1 when the
    # pinned auth.exe changes.
    if (-not ($config.ContainsKey('AuthExe') -and $config.AuthExe)) { throw 'AuthExe is not set in the configuration: this computer runs no sign-in service.' }
    Invoke-DrishtiAuthMigrate -Config $config -ScriptRoot $PSScriptRoot -DryRun:$dry
  }
  'Start' { Start-DrishtiServices }
  'Stop' { Stop-DrishtiServices }
  'Restart' { Stop-DrishtiServices; Start-DrishtiServices }
  'Status' {
    foreach ($d in $inStartOrder) {
      $s = Get-Service -Name $d.Name -ErrorAction SilentlyContinue
      $state = if ($s) { [string]$s.Status } else { 'not installed' }
      $log = Join-Path (Join-Path $config.LogDir $d.Name) "$($d.Name).log"
      Write-Output ('{0,-16} {1,-14} log: {2}' -f $d.Name, $state, $log)
    }
    if ($config.ContainsKey('HealthUrl')) {
      try { Write-Output "health: $((Invoke-RestMethod -Uri $config.HealthUrl -TimeoutSec 5 -UseBasicParsing).status)" } catch { Write-Output 'health: not answering' }
    }
    # Review 2 m4: without elevation the locked folders cannot even be read: say so instead of counting false problems.
    if (-not (Test-DrishtiAdministrator)) { Write-Output 'access rules: not checked (run elevated to check them, or -Action Audit from an elevated PowerShell)' }
    else {
      $problems = @(Get-DrishtiAuditProblems)
      Write-Output $(if ($problems.Count -eq 0) { 'access rules: ok' } else { "access rules: $($problems.Count) problem(s), see -Action Audit" })
    }
  }
}
} finally {
  if (@($script:DrishtiStoppedByRepair).Count -gt 0) {
    Write-DrishtiStep -Kind fail -Message "THESE SERVICES ARE STOPPED: $($script:DrishtiStoppedByRepair -join ', '). Start them by hand: .\drishti-services.ps1 -Action Start, then -Action Status."
    exit 1
  }
}
