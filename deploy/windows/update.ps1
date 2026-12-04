<#
.SYNOPSIS
  CityKart Drishti: one-command update of a Windows installation, with a roll back on failure (P5.4).

.DESCRIPTION
  1. Preflight   administrator, one update at a time (a lock file), the configuration and scripts not changeable by others,
                 Node.js, the new source (a checkout or an unpacked release), free disk space.
  2. Build       copy the source to <InstallRoot>\app\releases\<build id>, npm ci, build with CK_BUILD_ID = <build id> (the open pages see
                 the new id at /api/version and show "A new version is available: refresh"), copy public\ and .next\static\ next to
                 the standalone server, write release.json (build id, migration level it needs).
  3. Back up     backup.ps1 -Tag pre-update-<build id> (database dump + manifest; the Vault root key is checked by hash).
  4. Stop        DrishtiWeb, DrishtiGateway, DrishtiWorker (in this order; go2rtc keeps running unless -RestartGo2rtc); DW-2: with
                 MigrationMode Runner also DrishtiPostgrest (it reads the schema when it starts), and a data service whose pinned
                 program files change (DataServices.Files, checked in the preflight: an approved copy that is missing or not the
                 pinned SHA-256 is refused before anything changes). Those files are copied in; a new auth.exe runs its own migrations
                 (as drishti_auth_migrator, then auth-ownership.sql as the restore login: Invoke-DrishtiAuthMigrate). Fix round 1 (R3): the files each copy replaces are kept first in
                 <InstallRoot>\program-backup\<build id>\ (locked), with a record (replaced.json) of exactly the files this run replaced
                 and their SHA-256; a roll back puts exactly those back (each checked) and removes a file that did not exist before.
                 Those folders are removed with their releases (KeepReleases).
  5. Migrate     npx supabase migration up (forward migrations of the new release only; the password only in the child's environment);
                 with MigrationMode 'Runner' (a plain PostgreSQL server, DW-1): the release's scripts\db-migrate.mjs as the database
                 owner, which refuses a gap, a file out of order or a changed file. Its plan is read from the database in the
                 preflight (step 1), before anything is built, stopped or changed, also in a -DryRun (it only reads): a dry run fails
                 when the real run would refuse (and needs the password variable to read it).
  6. Switch      <InstallRoot>\app\current -> the new release (a directory junction; the old target is remembered).
  7. Start       DrishtiWorker, DrishtiGateway, DrishtiWeb.
  8. Check       /api/version = the new build id and /api/health = ok, within HealthTimeoutSec.
  9. Scripts     the new release's deploy\windows is copied to <InstallRoot>\scripts (the admin-only copy the nightly backup runs).
  On a failure in steps 4-8 (review I-1): EVERY Drishti service is stopped (go2rtc too); when the database level changed and
  -RollbackDatabase is Restore (the default), restore.ps1 backs the live database up again, restores the step 3 backup into a new
  database, proves it, and only then swaps it in (the old one is kept); then current is switched back and the old release started
  and checked. Fix round 1 (R3): the program files are put back FIRST and on their own, so they are put back even when the database
  restore fails; the junction is switched back too. If the restore (or any step of the roll back) fails, NOTHING is started: the
  system is left STOPPED with a plain message saying exactly what changed (read from restore.ps1's result) and never the old release
  on the new schema. -RollbackDatabase None leaves the database as it is and says loudly that the old release runs on the new level.
  Fix round 1 (R4): with MigrationMode Runner and -RollbackDatabase Restore, the preflight refuses unless the roll back could run: the
  restore login (Database.RestoreUser, its password in the variable Database.RestorePasswordEnv) is configured, its variable is set
  for this whole run, and it connects as a superuser (read only; also in a dry run). After the backup step the backup is checked again
  (manifest, the dump's SHA-256) before anything is stopped. Remove the variable when the update has ended (install-citykart.md).
  Steps 1-3 failing change nothing that runs. Services are called in this process (review C-1), with their names as an array.
  -DryRun / -WhatIf: the whole plan, nothing changed (the service script's own plan included). -SimulateFailure
  Migrate|Start|Health|Restore|Binaries (with -DryRun): the roll back's plan (Restore: the database restore fails; Binaries: a program
  file cannot be put back; in both the roll back still does every other step and then leaves the system stopped).

.EXAMPLE
  .\update.ps1 -SourcePath C:\Drishti\incoming\drishti-1.0.1 -DryRun
  .\update.ps1 -SourcePath C:\Drishti\incoming\drishti-1.0.1
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [Parameter(Mandatory = $true)][string]$SourcePath,
  [string]$ConfigPath = 'C:\Drishti\config\drishti.config.psd1',
  [ValidatePattern('^[A-Za-z0-9._-]{1,64}$')][string]$BuildId,
  [ValidateSet('Restore', 'None')][string]$RollbackDatabase = 'Restore',
  [switch]$RestartGo2rtc,
  [switch]$SkipBuild,
  [ValidateSet('', 'Migrate', 'Start', 'Health', 'Restore', 'Binaries', 'Environment', 'DataHealth')][string]$SimulateFailure = '',
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib\Drishti.Common.ps1')
$dry = [bool]($DryRun -or $WhatIfPreference)
if ($SimulateFailure -and -not $dry) { throw '-SimulateFailure is for a dry run only.' }

$config = Read-DrishtiConfig -Path $ConfigPath
Assert-DrishtiConfigConsistent -Config $config -ForUpdate # review M-13 (and 2 m1): the modes fit, and never the CLI's seeded test stack
$services = Join-Path $PSScriptRoot 'drishti-services.ps1'
$backup = Join-Path $PSScriptRoot 'backup.ps1'
$restore = Join-Path $PSScriptRoot 'restore.ps1'
$appRoot = Join-Path $config.InstallRoot 'app'
$releases = Join-Path $appRoot 'releases'
$current = Join-Path $appRoot 'current'
$timeout = if ($config.ContainsKey('HealthTimeoutSec')) { [int]$config.HealthTimeoutSec } else { 180 }
# Re-review 2 nit: the data services' health wait has its own time limit, counted from the end of the version wait.
$dataTimeout = if ($config.ContainsKey('DataHealthTimeoutSec')) { [int]$config.DataHealthTimeoutSec } else { 90 }
$appServices = @('DrishtiWeb', 'DrishtiGateway', 'DrishtiWorker')
# Final review C-I5: a worker kept stopped on purpose (a pilot without monitoring): WorkerExpected = $false in the configuration (and
# DRISHTI_WORKER_EXPECTED=false in web.env for the Health page). The update then neither starts it nor counts it.
$workerExpected = -not ($config.ContainsKey('WorkerExpected') -and $config.WorkerExpected -eq $false)
if (-not $workerExpected) { $appServices = @($appServices | Where-Object { $_ -ne 'DrishtiWorker' }) }
if ($RestartGo2rtc) { $appServices += 'DrishtiGo2rtc' }
# DW-2: on a plain PostgreSQL server (MigrationMode Runner) PostgREST is stopped for the migrations and started after them (it reads the
# schema when it starts: plain PostgreSQL has no Supabase event trigger to tell it); Supabase Auth is stopped only when its pinned
# program changes (below).
if ([string]$config.MigrationMode -eq 'Runner') { $appServices = @('DrishtiPostgrest') + $appServices }
$appServices = @($appServices | Where-Object { @($config.Services) -contains $_ })
$everyService = @($config.Services)
# Re-review 3 m-a: a roll back starts every service again, but never a worker kept stopped on purpose.
$restartServices = @($everyService | Where-Object { $workerExpected -or $_ -ne 'DrishtiWorker' })
$dbName = if ($config.Database.ContainsKey('Name')) { [string]$config.Database.Name } else { 'postgres' }

# ── 1. Preflight ──────────────────────────────────────────────────────────────
if (-not (Test-Path -LiteralPath $SourcePath)) { throw "The new source $SourcePath does not exist." }
$SourcePath = (Resolve-Path -LiteralPath $SourcePath).Path
if (-not (Test-Path -LiteralPath (Join-Path $SourcePath 'package.json'))) { throw "$SourcePath is not a Drishti source (no package.json)." }
if (-not $dry -and -not (Test-DrishtiAdministrator)) { throw 'Run this from an elevated PowerShell (Administrator), or add -DryRun to see the plan.' }
$lock = $null
if (-not $dry) {
  Assert-DrishtiSafeToRun -Config $config -ConfigPath $ConfigPath -ScriptRoot $PSScriptRoot
  $lock = Enter-DrishtiLock -Config $config -What 'update' # review M-1: one update or live restore at a time
}
if (-not $BuildId) {
  $sha = ''
  $git = Get-DrishtiTool -Config $config -Name git # refuses when GitExe is not configured (never git from PATH)
  try { $sha = (& $git -C $SourcePath rev-parse --short=7 HEAD 2>$null) } catch { $sha = '' }
  if (-not $sha) { $sha = 'nogit' }
  $BuildId = "$((Get-Date).ToString('yyyyMMdd-HHmm'))-$sha"
}
$expected = Get-DrishtiExpectedMigration -SourcePath $SourcePath
$release = Join-Path $releases $BuildId
$previous = $null
# Review 2 N-3: the current release is trusted only when app\current is the junction this script makes, to a release folder.
$previous = Get-DrishtiCurrentRelease -InstallRoot $config.InstallRoot
$drive = (Get-Item -LiteralPath $config.InstallRoot -ErrorAction SilentlyContinue)
Write-DrishtiStep -Message "update to build $BuildId (needs migration $expected) from $SourcePath$(if ($dry) { ' (dry run: nothing is changed)' })"
Write-DrishtiStep -Message "current release: $(if ($previous) { $previous } else { 'none (first installation)' })"
# Fix round 2 (re-review N-2): a database seeded for tests (supabase/seed.sql turns the test fixture switch on) is never updated as a
# production one: the test helpers would run on it.
if ($dry) { Write-DrishtiStep -Kind plan -Message 'would check that the test fixture switch of the database is off (a database seeded for tests is refused)' }
else {
  $fx = Get-DrishtiFixtureSwitch -Config $config -Database $dbName
  if ($fx.On) {
    if ($lock) { $lock.Dispose() }
    throw "Refused: the test fixture switch of database $dbName is on: it was seeded for tests (supabase/seed.sql), which a production database must never be. Nothing was changed. As the database owner: UPDATE public.test_fixture_switch SET honoured = false; then find out how the seed was applied (docs/drishti/runbooks/update-rollback.md section 1)."
  }
}
# DW-2: the pinned program files of the data services (DataServices.Files: postgrest.exe and its DLLs, auth.exe), copied in from the
# approved folder (the scripts download nothing). A file whose approved copy is missing or not the pinned one is refused HERE, before
# anything is built, stopped or changed.
$binPlan = @(Get-DrishtiConfiguredBinaryPlan -Config $config)
$binRefused = @($binPlan | Where-Object { $_.Action -eq 'refuse' })
foreach ($b in $binPlan) { Write-DrishtiStep -Kind $(if ($b.Action -eq 'refuse') { 'fail' } else { 'plan' }) -Message "program file $($b.File): $($b.Action)$(if ($b.Reason) { " ($($b.Reason))" })" }
if ($binRefused.Count -gt 0) {
  if ($lock) { $lock.Dispose() }
  throw "Refused before anything was changed: $(@($binRefused | ForEach-Object { $_.Reason }) -join '; ')"
}
$binCopies = @($binPlan | Where-Object { $_.Action -eq 'copy' })
$authChanged = @($binCopies | Where-Object { $_.Service -eq 'DrishtiAuth' -and $_.Target -ieq [string]$config.AuthExe }).Count -gt 0
foreach ($svc in @($binCopies | ForEach-Object { $_.Service } | Select-Object -Unique)) { if ($appServices -notcontains $svc) { $appServices = @($svc) + $appServices } }
# Re-review RR1-N1: a data service whose settings file this update rewrites is stopped, restarted and health-checked with it.
foreach ($svc in @(Get-DrishtiHostConfPlan -Config $config | Where-Object { $_.Action -eq 'write' } | ForEach-Object { $_.Name })) { if ($appServices -notcontains $svc) { $appServices = @($svc) + $appServices } }
# DW-2 fix round 2 (RR2-N2): a database server that is not on loopback is reached by PostgREST and Supabase Auth (and the migrator)
# only with TLS and its certificate checked: their addresses in postgrest.env and auth.env must say so. Read only, also in a dry run.
# Fix round 3 (re-review 3 nit): also an address in those files that points at another host while Database.Host is loopback.
$tlsProblems = @(Get-DrishtiDataServiceTlsProblems -Config $config)
if ($tlsProblems.Count -gt 0) {
  if ($lock) { $lock.Dispose() }
  throw "Refused before anything was changed: $($tlsProblems -join '; ').$(if ($dry) { ' (dry run: the real run would refuse here too)' })"
}
if (Test-DrishtiDataServiceTlsNeeded -Config $config) { Write-DrishtiStep -Kind ok -Message "the data services' database addresses use TLS with sslmode=verify-full and Database.CaFile" }
# DW-2 fix round 3 (re-review 3, RR3-N1): a start type record still there is an update or roll back that did not finish; its services
# may still be set to disabled, and only that record says what they were before. Refused until it is dealt with (also in a dry run).
$startTypeFile = Get-DrishtiStartTypeFile -Config $config
if (Test-Path -LiteralPath $startTypeFile) {
  if ($lock) { $lock.Dispose() }
  throw "Refused before anything was changed: $startTypeFile is still there, left by an update or roll back that did not finish (it records the start types the services had before it). Follow update-rollback.md section 3, 'An interrupted update': put those start types back once the release and the database match, remove the file, then run update.ps1 again.$(if ($dry) { ' (dry run: the real run would refuse here too)' })"
}
# Fix round 1 (R4): a roll back on a plain PostgreSQL server restores the database as a superuser (restore.ps1 with Database.RestoreUser
# and RestorePasswordEnv). Refused HERE, before anything is built or changed, when that roll back could not run.
$rconfig = $null # the restore login's configuration (a superuser), when the preflight below made it
if ([string]$config.MigrationMode -eq 'Runner' -and $RollbackDatabase -eq 'Restore') {
  $rdb = $config.Database
  $rUser = if ($rdb.ContainsKey('RestoreUser') -and $rdb.RestoreUser) { [string]$rdb.RestoreUser } else { $null }
  $rEnv = if ($rdb.ContainsKey('RestorePasswordEnv') -and $rdb.RestorePasswordEnv) { [string]$rdb.RestorePasswordEnv } else { $null }
  $why = $null
  if (-not $rUser -or -not $rEnv) { $why = 'Database.RestoreUser and Database.RestorePasswordEnv are not both set in the configuration: a roll back could not restore the database (a superuser task on a plain PostgreSQL server)' }
  elseif (-not [Environment]::GetEnvironmentVariable($rEnv)) { $why = "the variable $rEnv (the password of the restore login $rUser) is not set in this PowerShell: a roll back could not restore the database. Set it for the whole update (install-citykart.md), or use -RollbackDatabase None knowingly" }
  else {
    # DW-2 security round (SEC-4): a superuser connection, so event triggers off (PostgreSQL 17+) from the first connection on, and TLS.
    try {
      $rconfig = New-DrishtiSuperuserConfig -Config $config -User $rUser -PasswordEnv $rEnv -Probe
      $super = (Invoke-DrishtiSql -Config $rconfig -Database 'template1' -Sql 'SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user;')[0]
      if ($super -ne 't') { $why = "the restore login $rUser is not a superuser: a roll back could not restore the database" }
    } catch { $why = "the restore login $rUser could not connect ($($_.Exception.Message)): a roll back could not restore the database" }
  }
  if ($why) {
    if ($lock) { $lock.Dispose() }
    throw "Refused before anything was changed: $why.$(if ($dry) { ' (dry run: the real run would refuse here too)' })"
  }
  Write-DrishtiStep -Kind ok -Message "the roll back could restore the database: the restore login $rUser connects as a superuser (its password from `$env:$rEnv; remove that variable when the update has ended)"
}
# Security fix round 3 (R2-N1): a new auth.exe runs Supabase Auth's migrations as drishti_auth_migrator (the DBA's password, for this
# run only), then auth-ownership.sql as a superuser. Both are needed before anything is stopped.
if ($authChanged -and [string]$config.MigrationMode -eq 'Runner') {
  $mdb = $config.Database
  $mEnv = if ($mdb.ContainsKey('AuthMigratorPasswordEnv') -and $mdb.AuthMigratorPasswordEnv) { [string]$mdb.AuthMigratorPasswordEnv } else { 'DRISHTI_AUTH_MIGRATOR_PASSWORD' }
  $mWhy = $null
  if (-not [Environment]::GetEnvironmentVariable($mEnv)) { $mWhy = "auth.exe changes, so Supabase Auth's migrations run as drishti_auth_migrator: set `$env:$mEnv (the DBA's password of that login) for this update" }
  elseif (-not $rconfig) { $mWhy = 'auth.exe changes, so auth-ownership.sql runs as a superuser after its migrations: the restore login is needed (Database.RestoreUser / RestorePasswordEnv; not with -RollbackDatabase None)' }
  if ($mWhy) {
    if ($lock) { $lock.Dispose() }
    throw "Refused before anything was changed: $mWhy.$(if ($dry) { ' (dry run: the real run would refuse here too)' })"
  }
}
# DW-1: with the runner, its plan first (it reads the database only): a gap, a file out of order or a changed file is refused here,
# before anything is built, backed up or stopped. Fix round 1 (R4): read for real in a dry run too (db-migrate.mjs --dry-run changes
# nothing), so a dry run fails exactly when the real run would refuse.
if ([string]$config.MigrationMode -eq 'Runner') {
  try {
    if ($dry) { Write-DrishtiStep -Message "reading the migration runner's plan from the database (read only, also in a dry run)" }
    Invoke-DrishtiRunner -Config $config -Release $SourcePath -Plan
  }
  catch {
    if ($lock) { $lock.Dispose() }
    throw "Refused before anything was changed: $($_.Exception.Message)$(if ($dry) { ' (dry run: the runner''s plan could not be read or would refuse, so the real run would refuse here too)' })"
  }
  # DW-2 security round (security re-review 1, R1-N1): this release needs Vault version 5 (every Vault function with search_path =
  # pg_catalog, pg_temp). vault.sql is a superuser step of the DBA, never of an update: an install made before it is refused here,
  # read only (the comment on schema vault), also in a dry run.
  $vaultVersion = $null
  try { $vaultVersion = Get-DrishtiVaultVersion -Config $config -Database $dbName } catch { $vaultVersion = $null }
  if ($null -eq $vaultVersion -or $vaultVersion -lt $script:DrishtiVaultVersionNeeded) {
    if ($lock) { $lock.Dispose() }
    $seen = if ($null -eq $vaultVersion) { 'could not be read' } else { "is version $vaultVersion" }
    throw "Refused before anything was changed: the Vault of $dbName $seen; this release needs version $($script:DrishtiVaultVersionNeeded). The DBA runs vault.sql once as a superuser with event triggers off (install-citykart.md, 'Existing installs: the DBA's steps once'; postgres/README.md), then run update.ps1 again.$(if ($dry) { ' (dry run: the real run would refuse here too)' })"
  }
  Write-DrishtiStep -Kind ok -Message "the Vault of $dbName is version $vaultVersion (this release needs $($script:DrishtiVaultVersionNeeded))"
}
if (-not $dry -and $drive) {
  $free = (Get-PSDrive -Name $drive.PSDrive.Name).Free
  if ($free -lt 5GB) { throw "Less than 5 GB free on $($drive.PSDrive.Name): (a build and a backup need room)." }
}

# Review C-1: in this process, the names as a real array (powershell.exe -File cannot bind several values to one parameter).
function Invoke-DrishtiServices([string]$Action, [string[]]$Names) {
  # An empty list would bind as "no -Service" in the services script, which means every service (re-review nit).
  if (@($Names).Count -eq 0) { Write-DrishtiStep -Message "no service to $($Action.ToLowerInvariant())"; return }
  & $services -Action $Action -ConfigPath $ConfigPath -Service $Names -DryRun:$dry
}

<#
  DW-2 fix round 2 (re-review 2, RR2-N1): the service host stops a refused program with exit code 13, and Windows' recovery actions
  (drishti-services.ps1 Install: restart after 5 s, 10 s, 60 s) then queue a restart. Inside the update and roll back window such a
  restart could start a program while its files are being put back or the database is restored or swapped. So every Drishti service
  this script stops is first set to start= disabled (a disabled service cannot be started, a queued restart included), its start type
  recorded; the recorded type is put back only when the release and the database match again: the new release switched in on the
  migrated database (just before its services start), or a completed roll back (just before the old release starts). After a roll back
  that could not be completed they STAY disabled, and the message says how to enable them again.
  Fix round 3 (re-review 3, RR3-N1): the start types are written to $startTypeFile (a folder locked as it is made) BEFORE the first
  sc.exe config, so an update killed or a PC rebooted in the window leaves the record on disk; exactly those types are put back, and a
  service that was disabled before the update (the worker kept off on purpose, say) stays disabled and is not started. The file is
  removed only when every start type is back.
#>
$script:startTypes = [ordered]@{}
$script:startsDisabled = $false
$script:startTypeDirLocked = $false
function Show-DrishtiStartType([AllowNull()][string]$Type) { if ($Type) { return $Type } else { return '<its recorded start type: not installed here>' } }
function Save-DrishtiStartTypes {
  if ($dry) { Write-DrishtiStep -Kind plan -Message "would record the start types ($(@($script:startTypes.Keys | ForEach-Object { "$_ = $(Show-DrishtiStartType $script:startTypes[$_])" }) -join ', ')) in $startTypeFile (its folder locked as it is made) before any of them is changed"; return }
  if (-not $script:startTypeDirLocked) { Set-DrishtiAcl -Path (Split-Path -Parent $startTypeFile); $script:startTypeDirLocked = $true }
  Write-DrishtiStartTypeFile -Path $startTypeFile -Types $script:startTypes
  Write-DrishtiStep -Kind ok -Message "recorded the start types ($(@($script:startTypes.Keys | ForEach-Object { "$_ = $($script:startTypes[$_])" }) -join ', ')) in $startTypeFile"
}
function Disable-DrishtiServiceStarts([string[]]$Names) {
  $new = 0
  foreach ($n in @($Names)) {
    if ($script:startTypes.Contains($n)) { continue }
    $t = $null
    try { $t = Get-DrishtiServiceStartType -Name $n } catch { $t = $null }
    if (-not $t -and -not $dry) { continue } # not installed here
    $script:startTypes[$n] = $t
    $new++
  }
  if ($new -gt 0) { Save-DrishtiStartTypes } # the record is on disk before the first change
  foreach ($n in @($Names | Where-Object { $script:startTypes.Contains($_) })) {
    $t = $script:startTypes[$n]
    if ($t -eq 'disabled') { Write-DrishtiStep -Kind warn -Message "$n was set to disabled before this update (by an administrator): it stays disabled, and this update neither enables nor starts it"; continue }
    if ($dry) { Write-DrishtiStep -Kind plan -Message "would set $n to start= disabled for the update and roll back window (its start type now: $(Show-DrishtiStartType $t)), so no queued restart can start it"; continue }
    Invoke-DrishtiCommand -FilePath $script:ScExe -ArgumentList @('config', $n, 'start=', 'disabled') -Display "sc.exe config $n start= disabled (was $t; for the update and roll back window)"
  }
  $script:startsDisabled = $true
}
function Restore-DrishtiServiceStarts([string]$Why) {
  foreach ($n in @($script:startTypes.Keys)) {
    $t = $script:startTypes[$n]
    if ($t -eq 'disabled') { Write-DrishtiStep -Message "$n stays disabled (so it was before the update)"; continue }
    if ($dry) { Write-DrishtiStep -Kind plan -Message "would set $n back to start= $(Show-DrishtiStartType $t) ($Why)"; continue }
    Invoke-DrishtiCommand -FilePath $script:ScExe -ArgumentList @('config', $n, 'start=', $t) -Display "sc.exe config $n start= $t ($Why)"
  }
  if ($dry) { Write-DrishtiStep -Kind plan -Message "would remove $startTypeFile (every start type is back)" }
  elseif (Test-Path -LiteralPath $startTypeFile) { Remove-Item -LiteralPath $startTypeFile -Force }
  $script:startsDisabled = $false
}
# RR3-N1: a service that was disabled before the update is never started by it.
function Get-DrishtiStartableServices([string[]]$Names) {
  return ,[string[]]@($Names | Where-Object { -not ($script:startTypes.Contains($_) -and $script:startTypes[$_] -eq 'disabled') })
}
function Get-DrishtiStartTypeAdvice {
  $cmds = @($script:startTypes.Keys | Where-Object { $script:startTypes[$_] -ne 'disabled' } | ForEach-Object { "sc.exe config $_ start= $(Show-DrishtiStartType $script:startTypes[$_])" })
  return "$($cmds -join '; ') (the types recorded in $startTypeFile; a service disabled before the update stays so), then remove that file"
}

function Set-DrishtiCurrent([string]$Target) {
  if ($dry) { Write-DrishtiStep -Kind plan -Message "would point $current to $Target"; return }
  if (Test-Path -LiteralPath $current) { (Get-Item -LiteralPath $current).Delete() } # removes the junction only, never its target
  New-Item -ItemType Junction -Path $current -Target $Target | Out-Null
  Write-DrishtiStep -Kind ok -Message "current -> $Target"
}

function Get-DrishtiDbLevel {
  if ($dry) { return '(read at run time)' }
  return (Invoke-DrishtiSql -Config $config -Database $dbName -Sql "SELECT coalesce(max(version), '') FROM supabase_migrations.schema_migrations;")[0]
}

<# Review I-2: the connection string carries no password; PGPASSWORD is set for the child only, and removed again. #>
function Get-DrishtiMigrationCommand {
  $mode = [string]$config.MigrationMode # checked by Assert-DrishtiConfigConsistent
  $db = $config.Database
  $user = if ($db.ContainsKey('MigrateUser') -and $db.MigrateUser) { [string]$db.MigrateUser } else { [string]$db.User }
  $url = "postgresql://$([uri]::EscapeDataString($user))@$($db.Host):$($db.Port)/$($db.Name)"
  return @{ Args = @('supabase', 'migration', 'up', '--workdir', $release, '--db-url', $url); Password = [string]$db.PasswordEnv; Shown = "npx supabase migration up --workdir $release --db-url $url (password from `$env:$($db.PasswordEnv), passed as PGPASSWORD to the child only)" }
}

<#
  DW-2, fix round 1 (R3): copies the planned program files in, then checks each copy against its pin. Run while the data services are
  stopped. Before a file is replaced, the installed one is kept in <InstallRoot>\program-backup\<build id>\ (locked; never in the
  program folders, whose content the pins check) and recorded, with its SHA-256, in $script:binReplaced and replaced.json there; a
  target that did not exist is recorded too. Restore-DrishtiBinaries puts back exactly what this run replaced.
#>
$progBackup = Join-Path (Join-Path $config.InstallRoot 'program-backup') $BuildId
$script:binReplaced = New-Object System.Collections.Generic.List[object]
function Initialize-DrishtiProgramBackup {
  if ($script:progBackupMade) { return }
  if (Test-Path -LiteralPath $progBackup) { throw "$progBackup exists already: it was not made by this update. Nothing was copied." }
  Set-DrishtiAcl -Path $progBackup
  $script:progBackupMade = $true
}
$script:progBackupMade = $false
function Copy-DrishtiBinaries {
  if ($binCopies.Count -eq 0) { return }
  if ($dry) {
    Write-DrishtiStep -Kind plan -Message "would keep each program file this update replaces in $progBackup (locked), recorded with its SHA-256 in replaced.json"
    foreach ($b in $binCopies) { Write-DrishtiStep -Kind plan -Message "would copy $($b.Source) -> $($b.Target) (SHA-256 checked: $($b.Pin))" }
    return
  }
  Initialize-DrishtiProgramBackup
  foreach ($b in $binCopies) {
    # Recorded BEFORE the new file is copied in: a copy that fails half way is put back too.
    Save-DrishtiReplacedFile -Records $script:binReplaced -BackupDir $progBackup -Target ([string]$b.Target) -RelName ([string]$b.File) -Kind 'program'
    Copy-Item -LiteralPath $b.Source -Destination $b.Target -Force
    $got = Get-DrishtiFileSha256 -Path $b.Target
    if ($got -ne $b.Pin) { throw "$($b.Target) has SHA-256 $got after the copy, not the pinned $($b.Pin)." }
    Write-DrishtiStep -Kind ok -Message "$($b.File) is the pinned $($b.Pin) (what it replaced is kept in $progBackup)"
  }
}
<#
  Re-review RR1-N1 (Choice A): the data services' settings files (<InstallRoot>\services\<name>.conf, whose pin= lines the service host
  enforces) are rewritten from this configuration in the same stopped window as the program files, right after them. The previous
  settings file is kept and recorded with the previous program files, so the roll back puts both back together; the services start only
  after both are consistent (drishti-services.ps1 -Action Start checks the files against the settings file, as the host does).
#>
function Update-DrishtiHostConfs {
  $confPlan = @(Get-DrishtiHostConfPlan -Config $config | Where-Object { $_.Action -eq 'write' })
  foreach ($c in $confPlan) {
    $what = if ($c.Changes.Count -gt 0) { "pins: $($c.Changes -join '; ')" } else { 'no pin changes' }
    if ($dry) { Write-DrishtiStep -Kind plan -Message "would rewrite $($c.Path) from the configuration ($what), keeping the previous one in $progBackup with the program files (the roll back puts both back)"; continue }
    Initialize-DrishtiProgramBackup
    Save-DrishtiReplacedFile -Records $script:binReplaced -BackupDir $progBackup -Target $c.Path -RelName "services\$($c.Name).conf" -Kind 'settings'
    [IO.File]::WriteAllText($c.Path, $c.Text, (New-Object System.Text.UTF8Encoding($false)))
    $now = @(Read-DrishtiHostConfPins -Path $c.Path | ForEach-Object { "$($_.Sha256) $($_.Path)" }) -join "`n"
    $want = @(Get-DrishtiServicePins -Config $config -Name $c.Name | ForEach-Object { "$($_.Sha256) $($_.Path)" }) -join "`n"
    if ($now -ne $want) { throw "$($c.Path) does not hold the configuration's pins after it was written." }
    Write-DrishtiStep -Kind ok -Message "$($c.Path) rewritten from the configuration ($what)"
  }
}
<# Fix round 1 (R3), RR1-N1: puts back exactly the files this run replaced (program files and settings files, each checked against its
   recorded SHA-256) and removes the ones that did not exist before; every file is tried, then one error lists what could not be put back. #>
function Restore-DrishtiBinaries {
  if ($dry) {
    if ($binCopies.Count -gt 0 -or @(Get-DrishtiHostConfPlan -Config $config | Where-Object { $_.Action -eq 'write' }).Count -gt 0) {
      Write-DrishtiStep -Kind plan -Message "would put back exactly the program files and data-service settings files this update replaced, from $progBackup (each checked against the SHA-256 recorded in replaced.json; a file that did not exist before is removed), before anything else of the roll back"
    }
    return
  }
  $failed = @(Restore-DrishtiReplacedFiles -Records $script:binReplaced.ToArray())
  if ($failed.Count -gt 0) { throw "program or settings files NOT put back: $($failed -join '; ') (the kept copies are in $progBackup)" }
}
<# Fix round 1 (R2): what restore.ps1 changed, read from its -ResultPath, in one sentence. #>
function Get-DrishtiRestoreOutcome([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return "restore.ps1 wrote no result: its lines above say what was and was not changed" }
  $r = Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json
  $state = if ($r.PSObject.Properties.Name -contains 'swapState') { [string]$r.swapState } else { '' }
  switch ($state) {
    'swapped' { return "the database $dbName WAS replaced by the restored backup; the database as it was is kept as $($r.keptAs)" }
    'put back' { return "the database $dbName is as it was (on the NEW release's level): the swap stopped half way and was put back; the restored copy is kept as $($r.restoredCopy)" }
    'no live database' { return "THERE IS NO DATABASE NAMED $dbName NOW: the old one is $($r.keptAs), the restored copy $($r.restoredCopy) (update-rollback.md section 3)" }
    'closed' { return "the database $dbName was not changed (on the NEW release's level) but REFUSES CONNECTIONS: ALTER DATABASE $dbName ALLOW_CONNECTIONS true;" }
    default {
      if ($r.PSObject.Properties.Name -contains 'swapped' -and $r.swapped) { return "the database $dbName WAS replaced by the restored backup; the database as it was is kept as $($r.keptAs)" }
      return "the database $dbName was NOT changed: it is still on the NEW release's level (the restored copy did not pass its checks, or the restore stopped before the swap)"
    }
  }
}

function Invoke-DrishtiMigrations {
  # DW-1: a plain PostgreSQL server: the release's own runner (Drishti.Common.ps1, Invoke-DrishtiRunner).
  if ([string]$config.MigrationMode -eq 'Runner') { Invoke-DrishtiRunner -Config $config -Release $release -DryRun:$dry; return }
  $m = Get-DrishtiMigrationCommand
  if ($dry) { Write-DrishtiStep -Kind plan -Message "would run: $($m.Shown)"; return }
  $had = Test-Path Env:PGPASSWORD
  if ($m.Password) {
    $pw = [Environment]::GetEnvironmentVariable($m.Password)
    if (-not $pw) { throw "Environment variable $($m.Password) (Database.PasswordEnv) is not set." }
    $env:PGPASSWORD = $pw
  }
  try { Invoke-DrishtiCommand -FilePath (Get-DrishtiTool -Config $config -Name npx) -ArgumentList $m.Args -Display $m.Shown }
  finally { if ($m.Password -and -not $had) { Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue } }
}

<#
  DW-2 security round (item 4): on a plain PostgreSQL server, after the migrations, postgres\backup-login.sql runs as the restore login
  (a superuser; event triggers off; -v owner, -v backup) when the database is at level 0071 or later (it refuses below): the backup
  login then reads through drishti_backup_reader only (security review 1, SEC-2). Safe to repeat, and needed after an update that adds
  a table (its default privileges cover the owner's later tables, not another schema). An existing install gets it with its first
  update to this release. A failure is reported (the DBA runs it: install-citykart.md) and does not roll the release back.
#>
function Invoke-DrishtiBackupLoginGrants {
  if ([string]$config.MigrationMode -ne 'Runner') { return }
  $sqlFile = Join-Path $PSScriptRoot 'postgres\backup-login.sql'
  $owner = if ($config.Database.ContainsKey('MigrateUser') -and $config.Database.MigrateUser) { [string]$config.Database.MigrateUser } else { [string]$config.Database.User }
  $backup = [string]$config.Database.User
  $by = "psql -f $sqlFile -d $dbName -v owner=$owner -v backup=$backup as the superuser with `$env:PGOPTIONS='-c event_triggers=off'"
  if ($dry) {
    if ($rconfig) { Write-DrishtiStep -Kind plan -Message "would run $by (as $($rconfig.Database.User); only when the database is at level $($script:DrishtiBackupLoginLevel) or later)" }
    else { Write-DrishtiStep -Kind plan -Message "would NOT run backup-login.sql (no restore login in this run): the DBA runs $by" }
    return
  }
  $level = [string](Get-DrishtiDbLevel)
  if ($level -lt $script:DrishtiBackupLoginLevel) { Write-DrishtiStep -Kind warn -Message "backup-login.sql not run: the database is at $level, below $($script:DrishtiBackupLoginLevel)"; return }
  if (-not $rconfig) { Write-DrishtiStep -Kind warn -Message "backup-login.sql was not run (no restore login in this run: -RollbackDatabase None): the DBA runs $by (install-citykart.md)"; return }
  try {
    Write-DrishtiStep -Message "run: $by"
    Invoke-DrishtiSuperuserPsqlFile -Config $rconfig -File $sqlFile -Database $dbName -Variables ([ordered]@{ owner = $owner; backup = $backup }) | Out-Null
    Write-DrishtiStep -Kind ok -Message "backup-login.sql: the backup login $backup reads through drishti_backup_reader only"
  } catch { Write-DrishtiStep -Kind warn -Message "backup-login.sql failed ($($_.Exception.Message)): the release is kept; the DBA looks at its lines and runs $by (install-citykart.md)" }
}

<# Fix round 2 (re-review N-2): from now on the switch cannot be turned on in this database (migration 0046; seed.sql fails there). #>
function Set-DrishtiProductionMark {
  if ($dry) { Write-DrishtiStep -Kind plan -Message 'would mark the database as a production one (test_fixture_switch.production = true: the test fixture switch can never be turned on there)'; return }
  $fx = Get-DrishtiFixtureSwitch -Config $config -Database $dbName
  if (-not $fx.CanMark) { Write-DrishtiStep -Kind warn -Message 'the database has no production mark yet (migration 20261021000046 not applied)'; return }
  if (-not $fx.Production) {
    $markSql = 'UPDATE public.test_fixture_switch SET production = true WHERE NOT production;'
    # DW-2: on a plain PostgreSQL server Database.User is the read-only backup login: the owner writes the mark.
    if ([string]$config.MigrationMode -eq 'Runner') { Invoke-DrishtiOwnerPsqlFile -Config $config -Command $markSql -Database $dbName }
    else { Invoke-DrishtiSql -Config $config -Database $dbName -Sql $markSql | Out-Null }
    Write-DrishtiStep -Kind ok -Message 'the database is marked as a production one (the test fixture switch stays off for good)'
  }
}

# ── 2. Build ──────────────────────────────────────────────────────────────────
if (-not $SkipBuild) {
  if (-not $dry -and (Test-Path -LiteralPath $release)) { throw "$release exists already: choose another -BuildId." }
  # The release inherits the locked app folder's rules (robocopy does not copy security): administrators write, the services read.
  Invoke-DrishtiCommand -FilePath $script:RobocopyExe -ArgumentList @($SourcePath, $release, '/MIR', '/XD', '.git', 'node_modules', '.next', '.superpowers', '/XF', '.env', '.env.local', '.env.*.local', '/XJ', '/NFL', '/NDL', '/NJH', '/NJS') -DryRun:$dry -Display "robocopy $SourcePath -> $release (without .git, node_modules, .next, .env files; never through a junction)" -AllowExitCodes @(0, 1, 2, 3)
  # The public settings are built into the pages (HSTS, the gateway address, the Supabase address): the build reads the NEXT_PUBLIC_*
  # lines of web.env (only those; nothing is printed).
  $webEnv = Join-Path $config.ConfigDir 'web.env'
  $public = @{}
  if (Test-Path -LiteralPath $webEnv) {
    foreach ($l in Get-Content -LiteralPath $webEnv) { if ($l -match '^\s*(NEXT_PUBLIC_[A-Z0-9_]+)\s*=(.*)$') { $public[$Matches[1]] = $Matches[2].Trim().Trim('"') } }
  } elseif (-not $dry) { throw "$webEnv is missing: the build needs its NEXT_PUBLIC_* settings." }
  if ($dry) {
    Write-DrishtiStep -Kind plan -Message "would run: npm ci (in $release)"
    Write-DrishtiStep -Kind plan -Message "would build with CK_BUILD_ID=$BuildId and the $($public.Count) NEXT_PUBLIC_* settings of web.env (npm run build in $release)"
  } else {
    Push-Location -LiteralPath $release
    try {
      Invoke-DrishtiCommand -FilePath (Get-DrishtiTool -Config $config -Name npm) -ArgumentList @('ci', '--no-audit', '--no-fund')
      $env:CK_BUILD_ID = $BuildId
      foreach ($k in $public.Keys) { Set-Item -Path "Env:$k" -Value $public[$k] }
      Invoke-DrishtiCommand -FilePath (Get-DrishtiTool -Config $config -Name npm) -ArgumentList @('run', 'build')
    } finally {
      Remove-Item Env:CK_BUILD_ID -ErrorAction SilentlyContinue
      foreach ($k in $public.Keys) { Remove-Item -Path "Env:$k" -ErrorAction SilentlyContinue }
      Pop-Location
    }
    $standalone = Join-Path $release '.next\standalone'
    # Never through a junction (re-review 3 nit): robocopy /XJ, not a recursive Copy-Item.
    foreach ($sub in @('public', '.next\static')) {
      Invoke-DrishtiCommand -FilePath $script:RobocopyExe -ArgumentList @((Join-Path $release $sub), (Join-Path $standalone $sub), '/E', '/XJ', '/NFL', '/NDL', '/NJH', '/NJS', '/NP') -Display "robocopy $sub -> the standalone server" -AllowExitCodes @(0, 1, 2, 3)
    }
    $info = [ordered]@{ buildId = $BuildId; migration = $expected; source = $SourcePath; builtAt = (Get-Date).ToUniversalTime().ToString('o') } | ConvertTo-Json
    foreach ($p in @($release, $standalone)) { Set-Content -LiteralPath (Join-Path $p 'release.json') -Value $info -Encoding UTF8 }
  }
  if ($dry) { Write-DrishtiStep -Kind plan -Message 'would copy public\ and .next\static\ next to the standalone server and write release.json (build id, migration level)' }
}

# ── 3. Back up ────────────────────────────────────────────────────────────────
$backupResult = Join-Path $env:TEMP "drishti-backup-$BuildId.json"
$tag = 'pre-update-' + ($BuildId.ToLowerInvariant() -replace '[^a-z0-9-]', '-')
if ($tag.Length -gt 40) { $tag = $tag.Substring(0, 40) }
if ($dry) { Write-DrishtiStep -Kind plan -Message "would run: backup.ps1 -Tag $tag (database dump in one snapshot, manifest, Vault root key hash)" }
else {
  & $script:PowerShellExe -NoProfile -NonInteractive -File $backup -ConfigPath $ConfigPath -Tag $tag -ResultPath $backupResult
  if ($LASTEXITCODE -ne 0) { if ($lock) { $lock.Dispose() }; throw 'The backup failed: nothing was stopped or changed.' }
}
$backupFolder = if ($dry) { '<the backup just made>' } else { (Get-Content -LiteralPath $backupResult -Raw | ConvertFrom-Json).folder }
# Fix round 1 (R4): the roll back restores this backup: it is checked again before anything is stopped.
if ($dry) { Write-DrishtiStep -Kind plan -Message 'would check the backup just made again (manifest.json, the SHA-256 of db.dump) before anything is stopped' }
else {
  $bm = Join-Path $backupFolder 'manifest.json'
  $bd = Join-Path $backupFolder 'db.dump'
  $bad = if (-not (Test-Path -LiteralPath $bm) -or -not (Test-Path -LiteralPath $bd)) { 'manifest.json or db.dump is missing' }
         elseif ((Get-DrishtiFileSha256 -Path $bd) -ne (Get-Content -LiteralPath $bm -Raw | ConvertFrom-Json).dump.sha256) { 'the dump does not match its manifest' }
         else { $null }
  if ($bad) { if ($lock) { $lock.Dispose() }; throw "The backup $backupFolder cannot be used for a roll back ($bad): nothing was stopped or changed." }
  Write-DrishtiStep -Kind ok -Message "the backup $backupFolder is intact (a roll back can restore it)"
}
$levelBefore = Get-DrishtiDbLevel

function Write-DrishtiStopped([string]$Why) {
  Write-DrishtiStep -Kind fail -Message "THE SYSTEM IS STOPPED: $Why"
  # Re-review M-new-4: the services' real states, not what the stop was meant to do (a stop can time out).
  if ($dry) { Write-DrishtiStep -Kind fail -Message 'every Drishti service: would be stopped (dry run)' }
  else {
    $states = @($everyService | ForEach-Object { $s = Get-Service -Name $_ -ErrorAction SilentlyContinue; "$_ $(if ($s) { $s.Status } else { 'not installed' })" })
    $running = @($everyService | Where-Object { $s = Get-Service -Name $_ -ErrorAction SilentlyContinue; $s -and $s.Status -ne 'Stopped' })
    Write-DrishtiStep -Kind fail -Message "services now: $($states -join ', ')"
    if ($running.Count -gt 0) { Write-DrishtiStep -Kind fail -Message "NOT stopped: $($running -join ', '). Stop them by hand (services.msc, or Stop-Service -Force) before anything else." }
  }
  Write-DrishtiStep -Kind fail -Message "Nothing is started again. The pre-update backup is $backupFolder; the database as it was before any restore attempt is kept (restore.ps1 never drops it)."
  Write-DrishtiStep -Kind fail -Message 'Next: docs/drishti/runbooks/update-rollback.md section 3 (by hand). Do not start the old release on the new database level.'
}

# ── 4-8. Stop, migrate, switch, start, check; roll back on failure ─────────────
$migrated = $false
$switched = $false
$exitCode = 0
$environmentProblem = $false

<#
  Final review C-I5: is the new release itself broken? Release problems (roll back): /api/version does not answer with the new build id
  within HealthTimeoutSec; one of the started services is not running (a start-up self-check refused it: see its log); the gateway does
  not answer its /g/health; the database is not at the level the release needs. Anything else that makes /api/health "degraded" is a
  problem of the server (disk, worker, Vault, clocks, backup) and does not roll back.
#>
function Get-DrishtiReleaseVerdict {
  $versionUrl = if ($config.ContainsKey('VersionUrl')) { $config.VersionUrl } else { 'http://127.0.0.1:3212/api/version' }
  $healthUrl = if ($config.ContainsKey('HealthUrl')) { $config.HealthUrl } else { 'http://127.0.0.1:3212/api/health' }
  $gatewayUrl = if ($config.ContainsKey('GatewayHealthUrl')) { $config.GatewayHealthUrl } else { 'http://127.0.0.1:3412/g/health' }
  $dataChecks = @(Get-DrishtiDataServiceHealthChecks -Config $config -Names (Get-DrishtiStartableServices $appServices))
  if ($dry) {
    Write-DrishtiStep -Kind plan -Message "would check the new release for up to $timeout s: $versionUrl = $BuildId, $($appServices -join ', ') running, $gatewayUrl answering, the database at $expected; a release failure rolls back"
    foreach ($c in $dataChecks) { Write-DrishtiStep -Kind plan -Message "would wait (its own time limit, $dataTimeout s, after the version check) for $($c.Name) to answer $($c.Url) on the loopback API site; no answer is a release failure (rolled back)" }
    if ($SimulateFailure -eq 'DataHealth') { return @{ Verdict = 'release'; Reasons = @('simulated: DrishtiAuth does not answer its health check') } }
    Write-DrishtiStep -Kind plan -Message "would then read ${healthUrl}: 'degraded' for another reason (disk, worker, Vault, clocks, backup) is reported, the new release kept, nothing rolled back"
    if ($SimulateFailure -eq 'Environment') { return @{ Verdict = 'environment'; Reasons = @('simulated: the disk is nearly full') } }
    return @{ Verdict = 'ok'; Reasons = @() }
  }
  # The facts (read only), then the pure decision (Get-DrishtiReleaseVerdictFrom, unit-tested).
  $deadline = (Get-Date).AddSeconds($timeout)
  $answered = $false
  while ((Get-Date) -lt $deadline -and -not $answered) {
    try { $answered = ((Invoke-RestMethod -Uri $versionUrl -TimeoutSec 5 -UseBasicParsing).build -eq $BuildId) } catch { $answered = $false }
    if (-not $answered) { Start-Sleep -Seconds 5 }
  }
  # Re-review RR1-N1: each data service must ANSWER (a host that refuses its program must never pass as "Running").
  $dataUnhealthy = @()
  $dataDeadline = (Get-Date).AddSeconds($dataTimeout)
  foreach ($c in $dataChecks) {
    $okData = $false
    do {
      try { $r = Invoke-WebRequest -Uri $c.Url -Headers $c.Headers -TimeoutSec 5 -UseBasicParsing; $okData = ($r.StatusCode -ge 200 -and $r.StatusCode -lt 300) } catch { $okData = $false }
      if (-not $okData) { Start-Sleep -Seconds 3 }
    } while (-not $okData -and (Get-Date) -lt $dataDeadline)
    if (-not $okData) { $dataUnhealthy += "$($c.Name) does not answer $($c.Url) (its program files, settings file or log in $(Join-Path $config.LogDir $c.Name))" }
  }
  $notRunning = @((Get-DrishtiStartableServices $appServices) | Where-Object { $s = Get-Service -Name $_ -ErrorAction SilentlyContinue; -not $s -or $s.Status -ne 'Running' })
  $gatewayChecked = (Get-DrishtiStartableServices $appServices) -contains 'DrishtiGateway'
  $gatewayAnswered = $false
  if ($gatewayChecked) { try { Invoke-RestMethod -Uri $gatewayUrl -TimeoutSec 5 -UseBasicParsing | Out-Null; $gatewayAnswered = $true } catch { $gatewayAnswered = $false } }
  # Re-review 3 m-b: the level is read up to three times; a database that still does not answer is a problem of the server.
  $level = $null
  for ($try = 1; $try -le 3 -and -not $level; $try++) {
    try { $level = [string](Get-DrishtiDbLevel) } catch { $level = $null }
    if (-not $level -and $try -lt 3) { Start-Sleep -Seconds 10 }
  }
  $status = $null
  try { $status = (Invoke-RestMethod -Uri $healthUrl -TimeoutSec 5 -UseBasicParsing).status } catch { $status = $null }
  return Get-DrishtiReleaseVerdictFrom -VersionAnswered $answered -NotRunning $notRunning -GatewayChecked $gatewayChecked -GatewayAnswered $gatewayAnswered -DbLevel $level -Expected $expected -PublicStatus $status -VersionUrl $versionUrl -BuildId $BuildId -LogDir $config.LogDir -DataUnhealthy $dataUnhealthy
}
try {
  Disable-DrishtiServiceStarts $appServices
  Invoke-DrishtiServices -Action Stop -Names $appServices
  if ($SimulateFailure -eq 'Migrate') { throw 'simulated failure: the migrations' }
  Copy-DrishtiBinaries
  Update-DrishtiHostConfs
  # A new Supabase Auth brings its own migrations (forward only: a roll back puts the old program back on the newer auth schema,
  # which Auth versions tolerate within a minor series; a downgrade across one is restored from the step 3 backup).
  if ($authChanged -or ($dry -and @($binCopies | Where-Object { $_.Service -eq 'DrishtiAuth' }).Count -gt 0)) { Invoke-DrishtiAuthMigrate -Config $config -ScriptRoot $PSScriptRoot -DryRun:$dry -SuperuserConfig $rconfig }
  Invoke-DrishtiMigrations
  $migrated = $dry -or ((Get-DrishtiDbLevel) -ne $levelBefore)
  Invoke-DrishtiBackupLoginGrants
  Set-DrishtiProductionMark
  Set-DrishtiCurrent -Target $release
  $switched = $true
  if ($SimulateFailure -eq 'Start' -or $SimulateFailure -eq 'Restore' -or $SimulateFailure -eq 'Binaries') { throw 'simulated failure: a service did not start' }
  Restore-DrishtiServiceStarts 'the release and the database match: the new release is switched in on the migrated database'
  Invoke-DrishtiServices -Action Start -Names (Get-DrishtiStartableServices $appServices)
  if ($SimulateFailure -eq 'Health') { throw 'simulated failure: the new release does not answer' }
  # Final review C-I5: only a failure that shows the NEW RELEASE is broken rolls back (and may restore the database). A degraded Health
  # page for a reason of the server (disk, a worker stopped on purpose or in standby, the Vault canary, the clocks, a missed backup) is
  # reported and the new release is kept: restoring the database would not cure it and would lose the data written since step 3.
  $verdict = Get-DrishtiReleaseVerdict
  if ($verdict.Verdict -eq 'release') { throw "The new release is not working: $($verdict.Reasons -join '; ')" }
  if ($verdict.Verdict -eq 'environment' -and $verdict.ContainsKey('Database') -and $verdict.Database) {
    # Re-review 3 m-b: stop here and report; a restore would need the very database that does not answer.
    $environmentProblem = $true
    Write-DrishtiStep -Kind fail -Message "the update to $BuildId is in place, but the database does not answer, so the release could not be checked ($($verdict.Reasons -join '; ')). The new release stays switched in with its services started. Nothing was rolled back or restored. Bring the database back (docs/drishti/runbooks/incidents.md), then look at /admin/health; if the release then fails, roll back by hand (docs/drishti/runbooks/update-rollback.md section 3)."
  } elseif ($verdict.Verdict -eq 'environment') {
    $environmentProblem = $true
    Write-DrishtiStep -Kind warn -Message "updated to $BuildId, which works; but the Health page reports a problem of the server, not of the release ($($verdict.Reasons -join '; ')). Nothing was rolled back. Look at /admin/health and docs/drishti/runbooks/incidents.md."
  } else { Write-DrishtiStep -Kind ok -Message "updated to $BuildId" }
  # The admin-only copy of the scripts the nightly backup runs comes from the release that now runs.
  Invoke-DrishtiCommand -FilePath $script:RobocopyExe -ArgumentList @((Join-Path $release 'deploy\windows'), (Join-Path $config.InstallRoot 'scripts'), '/MIR', '/XJ', '/NFL', '/NDL', '/NJH', '/NJS', '/NP') -DryRun:$dry -Display "robocopy $release\deploy\windows -> $(Join-Path $config.InstallRoot 'scripts')" -AllowExitCodes @(0, 1, 2, 3)
  # Keep the newest releases (KeepReleases), never the one running or the one before it.
  $keep = if ($config.ContainsKey('KeepReleases')) { [int]$config.KeepReleases } else { 3 }
  if ($dry) { Write-DrishtiStep -Kind plan -Message "would keep the newest $keep releases under $releases and remove older ones" }
  else {
    $old = @(Get-ChildItem -LiteralPath $releases -Directory | Where-Object { -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) } | Sort-Object CreationTime -Descending | Select-Object -Skip $keep | Where-Object { $_.FullName -ne $release -and $_.FullName -ne $previous })
    foreach ($o in $old) { if ($PSCmdlet.ShouldProcess($o.FullName, 'remove old release')) { & $script:CmdExe /d /c "rmdir /s /q `"$($o.FullName)`"" | Out-Host } }
    # Fix round 1 (R3): the kept program files go with their release (never this run's).
    $pbRoot = Join-Path $config.InstallRoot 'program-backup'
    if (Test-Path -LiteralPath $pbRoot) {
      foreach ($pb in @(Get-ChildItem -LiteralPath $pbRoot -Directory | Where-Object { -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -and $_.Name -ne $BuildId -and -not (Test-Path -LiteralPath (Join-Path $releases $_.Name)) })) {
        if ($PSCmdlet.ShouldProcess($pb.FullName, 'remove the kept program files of a removed release')) { & $script:CmdExe /d /c "rmdir /s /q `"$($pb.FullName)`"" | Out-Host }
      }
    }
  }
} catch {
  Write-DrishtiStep -Kind fail -Message "update failed: $($_.Exception.Message). Rolling back."
  $exitCode = 1
  # Fix round 1 (R2 / R3): every step of the roll back is tried on its own; what could not be done is collected, and then nothing is
  # started (the system is left stopped with exactly what changed). The program files come first, so they are put back even when the
  # database restore fails.
  $rollbackProblems = @()
  $done = @()
  # RR2-N1: first every service to start= disabled (a restart Windows queued after a refused start can then not run), then stop them.
  try { Disable-DrishtiServiceStarts $everyService }
  catch { $rollbackProblems += "not every service could be set to start= disabled ($($_.Exception.Message))" }
  try { Invoke-DrishtiServices -Action Stop -Names $everyService } # Review I-1: everything stops, go2rtc included (restore.ps1 refuses while any runs)
  catch { $rollbackProblems += "not every service could be stopped ($($_.Exception.Message))" }
  # A migration run that failed half way may still have applied its first files: compare the level with the one before.
  if (-not $migrated -and -not $dry) { try { $migrated = (Get-DrishtiDbLevel) -ne $levelBefore } catch { $migrated = $true } }
  # 1. The program files.
  try {
    if ($SimulateFailure -eq 'Binaries') { Restore-DrishtiBinaries; throw 'simulated failure: a program file could not be put back' }
    Restore-DrishtiBinaries
    if ($script:binReplaced.Count -gt 0) { $done += 'the program files and data-service settings files this update replaced are back' }
  } catch { $rollbackProblems += $_.Exception.Message }
  # 2. The database (only after the program files, and only when there are no problems that make a restore unsafe: services running).
  if ($migrated -and $RollbackDatabase -eq 'Restore') {
    $restoreResult = Join-Path $env:TEMP "drishti-restore-$BuildId.json"
    try {
      if ($rollbackProblems | Where-Object { $_ -like 'not every service*' }) { throw 'the database was not restored: not every service is stopped' }
      if ($dry) {
        Write-DrishtiStep -Kind plan -Message "would run: restore.ps1 -BackupPath $backupFolder -TargetDatabase $dbName -AllowLiveDatabase -PreRestoreBackup -ResultPath $restoreResult (a backup of the database as it is now first; the restored copy proven$(if ([string]$config.MigrationMode -eq 'Runner') { ', the runner and check.sql run on it' }), and only then swapped in; the current one kept)"
        if ($SimulateFailure -eq 'Restore') { throw "simulated failure: the database restore (the database $dbName was NOT changed: it is still on the NEW release's level)" }
      } else {
        if (Test-Path -LiteralPath $restoreResult) { Remove-Item -LiteralPath $restoreResult -Force }
        & $script:PowerShellExe -NoProfile -NonInteractive -File $restore -ConfigPath $ConfigPath -BackupPath $backupFolder -TargetDatabase $dbName -AllowLiveDatabase -PreRestoreBackup -UnderUpdateLock -ResultPath $restoreResult -SourcePath $(if ($previous) { $previous } else { $SourcePath })
        $restoreExit = $LASTEXITCODE
        $outcome = Get-DrishtiRestoreOutcome -Path $restoreResult
        if ($restoreExit -ne 0) { throw "the database restore failed (restore.ps1 exit code $restoreExit): $outcome" }
        $done += $outcome
      }
    } catch { $rollbackProblems += $_.Exception.Message }
  } elseif ($migrated) {
    Write-DrishtiStep -Kind warn -Message 'WARNING: migrations were applied and -RollbackDatabase None: the OLD release is started on the NEW database level (only safe when the new migrations are additive; check the Health page "Database version")'
  }
  # 3. The junction (also after a failed restore: the program files and the release then match again; nothing is started).
  if ($switched) {
    try {
      if ($previous) { Set-DrishtiCurrent -Target $previous; $done += "current points to the previous release $previous again" }
      elseif ($dry) { Set-DrishtiCurrent -Target '<the previous release>' }
      else { throw 'there is no earlier release to go back to (the first installation: update-rollback.md section 3, "the first release")' }
    } catch { $rollbackProblems += $_.Exception.Message }
  } elseif (-not $previous -and -not $dry) { $rollbackProblems += 'there is no earlier release to start (the first installation: update-rollback.md section 3, "the first release")' }
  # 4. Start the old release only when everything above was put back.
  if ($rollbackProblems.Count -eq 0) {
    try {
      Restore-DrishtiServiceStarts 'the roll back is complete: the previous release, its program files and the database match again'
      Invoke-DrishtiServices -Action Start -Names (Get-DrishtiStartableServices $restartServices)
      $oldId = if ($dry) { '<the previous build>' } else { (Get-Content -LiteralPath (Join-Path $previous 'release.json') -Raw -ErrorAction SilentlyContinue | ConvertFrom-Json).buildId }
      if (Wait-DrishtiHealthy -Config $config -BuildId $oldId -TimeoutSec $timeout -DryRun:$dry) { Write-DrishtiStep -Kind ok -Message "rolled back to $oldId" }
      else { Write-DrishtiStep -Kind fail -Message "the old release $oldId started but is not healthy: see the Health page and docs/drishti/runbooks/incidents.md" }
    } catch { $rollbackProblems += $_.Exception.Message }
  }
  if ($rollbackProblems.Count -gt 0) {
    try { Invoke-DrishtiServices -Action Stop -Names $everyService } catch { }
    foreach ($d in $done) { Write-DrishtiStep -Kind ok -Message "roll back: $d" }
    Write-DrishtiStopped -Why ($rollbackProblems -join '; ')
    if ($script:startsDisabled -and $script:startTypes.Count -gt 0) {
      Write-DrishtiStep -Kind fail -Message "The Drishti services STAY set to start= disabled, so that nothing (a reboot, a queued restart) starts them on this state. Only when update-rollback.md section 3 is done and the release and the database match again, enable them as an administrator: $(Get-DrishtiStartTypeAdvice); then start them (drishti-services.ps1 -Action Start)."
    }
    $exitCode = 2
  }
  if ($dry -and $SimulateFailure) { Write-DrishtiStep -Kind plan -Message 'end of the simulated roll back'; $exitCode = 0 }
} finally {
  if ($lock) { $lock.Dispose() }
}
# The update worked; the server needs a look (exit code 3, never a roll back).
if ($environmentProblem -and $exitCode -eq 0 -and -not $dry) { $exitCode = 3 }
exit $exitCode
