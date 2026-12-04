<#
.SYNOPSIS
  CityKart Drishti: restore a backup made by backup.ps1 into a database, then prove it (P5.4).

.DESCRIPTION
  1. Checks the backup: manifest.json present, the dump's SHA-256 as recorded.
  2. Restores db.dump with pg_restore --exit-on-error into a NEW database (created from template0, from a maintenance connection to
     template1), then proves it there:
       - the row counts of the key tables equal the manifest's (taken in the dump's own snapshot);
       - the migration level equals the backup's, and is compared with the release's (-ExpectedMigration or -SourcePath);
       - the Vault: every secret decrypts, and the canary secret decrypts to its known text, so the root key of THIS server is the
         one the secrets were written with; the SHA-256 of the server's root key is compared with the manifest's.
  3. -CreateDatabase: that new database is the result (a rehearsal; -DropAfterVerify drops it afterwards).
     -AllowLiveDatabase (the real restore, review I-1): every Drishti service must be stopped; the live database is backed up first
     (-PreRestoreBackup, which update.ps1 always asks for); the restored copy is proven BEFORE anything live changes; then the two are
     swapped by renaming (the live one becomes <name>_before_restore_<time> and is kept, the copy takes the live name, with the live
     database's owner, privileges and per-database settings). An in-place `pg_restore --clean` is not used: on a Supabase database it
     fails (partitioned realtime tables), so the copy-and-swap is the only path, and a failure at any step leaves the live database as
     it was. Tested on disposable databases only (tests/integration/backup-restore.test.ts); never against the owner's live database.
  DW-2 (MigrationMode Runner, a plain PostgreSQL server such as CityKart's 10.0.0.205): run by the DBA or with a superuser login
  (-DbUser, -DbPasswordEnv, or Database.RestoreUser / RestorePasswordEnv); after the proof (and the swap) the release's runner (its
  plan, or -ApplyMigrations with -SourcePath) and postgres\check.sql run on the result; a check that fails makes the restore fail.
  -ResultPath writes the proof as JSON (counts, levels, verdicts; no secret, no row value). -DryRun / -WhatIf: plan only.
  Exit code 0 when every check passed, 1 otherwise (and for the live path: the live database unchanged unless the swap was reported).

.EXAMPLE
  .\restore.ps1 -BackupPath D:\DrishtiBackups\20261023-020000-nightly -TargetDatabase drishti_restore_test -CreateDatabase -DropAfterVerify
  .\restore.ps1 -BackupPath D:\DrishtiBackups\20261023-020000-nightly -TargetDatabase postgres -AllowLiveDatabase -PreRestoreBackup
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [Parameter(Mandatory = $true)][string]$BackupPath,
  [Parameter(Mandatory = $true)][string]$TargetDatabase,
  [string]$ConfigPath = 'C:\Drishti\config\drishti.config.psd1',
  [switch]$CreateDatabase,
  [switch]$AllowLiveDatabase,
  [switch]$PreRestoreBackup,
  [switch]$DropAfterVerify,
  [switch]$SkipServiceCheck,
  [switch]$UnderUpdateLock,
  [string]$ExpectedMigration,
  [string]$SourcePath,
  [string]$ResultPath,
  # DW-2 (a plain PostgreSQL server, Direct mode): a restore is a superuser task (deploy/windows/postgres/README.md). -DbUser and
  # -DbPasswordEnv name the login for THIS run (the password read from that variable, handed to each client program as PGPASSWORD in
  # its own environment only); without them Database.RestoreUser / Database.RestorePasswordEnv, else Database.User / PasswordEnv.
  [ValidatePattern('^[a-z_][a-z0-9_]{0,62}$')][string]$DbUser,
  [ValidatePattern('^[A-Za-z_][A-Za-z0-9_]{0,62}$')][string]$DbPasswordEnv,
  # DW-2, MigrationMode Runner: after the proof (and the swap), the release's runner applies the missing migrations as the owner
  # (MigrateUser; its password from Database.MigratePasswordEnv). Without it the runner only shows its plan.
  [switch]$ApplyMigrations,
  [switch]$SkipCheckSql,
  # Tests only, on a disposable database named drishti_restore*: makes the swap fail after one of its steps (re-review M-new-3).
  [ValidateSet('', 'AfterClose', 'AfterFirstRename')][string]$SimulateSwapFailure = '',
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib\Drishti.Common.ps1')
$dry = [bool]($DryRun -or $WhatIfPreference)
$started = Get-Date
$script:restoreFailed = $false

$config = Read-DrishtiConfig -Path $ConfigPath
# The configuration's own login (the backup login on a plain PostgreSQL server): it keeps CONNECT on a database this run creates.
$configUser = if ($config.Database.ContainsKey('User')) { [string]$config.Database.User } else { '' }
# DW-2: the login of this run (a copy of the configuration's database block: the file is never changed).
$restoreUser = if ($DbUser) { $DbUser } elseif ($config.Database.ContainsKey('RestoreUser') -and $config.Database.RestoreUser) { [string]$config.Database.RestoreUser } else { $null }
$restorePwEnv = if ($DbPasswordEnv) { $DbPasswordEnv } elseif ($config.Database.ContainsKey('RestorePasswordEnv') -and $config.Database.RestorePasswordEnv) { [string]$config.Database.RestorePasswordEnv } else { $null }
if ($restoreUser -or $restorePwEnv) {
  if ($config.Database.Mode -ne 'Direct') { throw '-DbUser / -DbPasswordEnv (Database.RestoreUser / RestorePasswordEnv) are for Database.Mode Direct.' }
  $copy = @{}
  foreach ($k in @($config.Database.Keys)) { $copy[$k] = $config.Database[$k] }
  if ($restoreUser) { $copy['User'] = $restoreUser }
  if ($restorePwEnv) { $copy['PasswordEnv'] = $restorePwEnv; $copy.Remove('PassFile') }
  $config['Database'] = $copy
}
$db = $config.Database
$migrationMode = if ($config.ContainsKey('MigrationMode')) { [string]$config.MigrationMode } else { '' }
$isRunner = $migrationMode -eq 'Runner'
$checkSql = Join-Path $PSScriptRoot 'postgres\check.sql'
Test-DrishtiDbName -Name $TargetDatabase
$live = if ($db.ContainsKey('Name')) { [string]$db.Name } else { 'postgres' }
# Creating, dropping and renaming databases run from a connection to template1: never from a database that is being created or renamed.
$maint = 'template1'
$isLive = $TargetDatabase -eq $live
if ($isLive -and -not $AllowLiveDatabase) { throw "'$TargetDatabase' is the live database: add -AllowLiveDatabase (after stopping every Drishti service) or restore into a new database with -CreateDatabase." }
if (-not $isLive -and -not $CreateDatabase) { throw 'Restoring into a database other than the live one needs -CreateDatabase (a new, empty database made by this run).' }
if ($isLive -and $CreateDatabase) { throw '-CreateDatabase cannot be used with the live database.' }
if ($isLive -and $DropAfterVerify) { throw '-DropAfterVerify never applies to the live database.' }
if ($SimulateSwapFailure -and $TargetDatabase -notmatch '^drishti_restore') { throw '-SimulateSwapFailure is for the disposable test databases (drishti_restore...) only.' }

$manifestPath = Join-Path $BackupPath 'manifest.json'
$dump = Join-Path $BackupPath 'db.dump'
if (-not (Test-Path -LiteralPath $manifestPath) -or -not (Test-Path -LiteralPath $dump)) { throw "$BackupPath is not a Drishti backup (manifest.json and db.dump are needed)." }
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
if ($manifest.kind -ne 'drishti-backup') { throw 'manifest.json is not a Drishti backup manifest.' }
$sha = Get-DrishtiFileSha256 -Path $dump
if ($sha -ne $manifest.dump.sha256) { throw 'The dump does not match its manifest (SHA-256 differs): the file is damaged or was changed.' }
Write-DrishtiStep -Kind ok -Message "backup $((Split-Path -Leaf $BackupPath)): dump intact ($([math]::Round($manifest.dump.bytes / 1MB, 1)) MB, migration $($manifest.migration))"
if (-not $ExpectedMigration -and $SourcePath) { $ExpectedMigration = Get-DrishtiExpectedMigration -SourcePath $SourcePath }
# DW-1: what applies a release's missing migrations depends on the server: the Supabase CLI, or on a plain PostgreSQL server the release's
# runner (MigrationMode 'Runner'). A restore never applies them itself (update.ps1 does, or the operator after a restore by hand).
function Get-DrishtiPendingAdvice {
  $mode = if ($config.ContainsKey('MigrationMode')) { [string]$config.MigrationMode } else { '' }
  $rel = if ($SourcePath) { $SourcePath } else { '<the release folder>' }
  if ($mode -eq 'Runner') { return "apply them with the release's runner as the database owner: $((Get-DrishtiRunnerCommand -Config $config -Release $rel -Database $TargetDatabase).Shown)" }
  return 'run npx supabase migration up for this database next'
}
# DW-1 fix round 1 (R1): with the runner, the restored objects must belong to the migration login (the runner and public.db_owner_role()
# take the owner from public.organizations). A new database is therefore created OWNED by that login (pg_restore then keeps the objects'
# owners from the dump), and the proof below refuses a copy whose objects belong to someone else.
$runnerOwner = if ($isRunner) { if ($db.ContainsKey('MigrateUser') -and $db.MigrateUser) { [string]$db.MigrateUser } else { [string]$db.User } } else { $null }
if ($runnerOwner -and $runnerOwner -notmatch '^[a-z_][a-z0-9_]*$') { throw "Database.MigrateUser '$runnerOwner' is not a plain lower-case role name." }
$suffix = (Get-Date).ToString('yyyyMMddHHmmss')
$work = if ($isLive) { "$($TargetDatabase.Substring(0, [Math]::Min(30, $TargetDatabase.Length)))_restored_$suffix" } else { $TargetDatabase }
$kept = "$($TargetDatabase.Substring(0, [Math]::Min(30, $TargetDatabase.Length)))_before_restore_$suffix"

if ($dry) {
  if ($runnerOwner) {
    Write-DrishtiStep -Kind plan -Message "would create the new database OWNED by $runnerOwner (the migration login) and refuse the copy unless public.organizations belongs to $runnerOwner (the runner's owner)"
    $connectPlan = @('authenticator', 'drishti_auth') + @($configUser | Where-Object { $_ -match '^[a-z_][a-z0-9_]*$' -and $_ -ne $runnerOwner })
    Write-DrishtiStep -Kind plan -Message "would set the new database's rights (not in a dump): PUBLIC may not connect; CONNECT for $($connectPlan -join ', ') (those that exist)"
  }
  if ($CreateDatabase) { Write-DrishtiStep -Kind plan -Message "would create the database $TargetDatabase (from template0) and pg_restore --exit-on-error the dump into it" }
  else {
    if ($PreRestoreBackup) { Write-DrishtiStep -Kind plan -Message "would back up the live database first (backup.ps1 -Database $TargetDatabase -Tag before-restore)" }
    Write-DrishtiStep -Kind plan -Message "would restore into a new database $work and prove it there, then swap: $TargetDatabase -> $kept (kept), $work -> $TargetDatabase (services stopped)"
  }
  Write-DrishtiStep -Kind plan -Message 'would compare the row counts, the migration level and the Vault (every secret, the canary, the root key hash)'
  if ($ExpectedMigration) { Write-DrishtiStep -Kind plan -Message "would compare the level with this release's ($ExpectedMigration); when it is lower: $(Get-DrishtiPendingAdvice)" }
  if ($db.Mode -eq 'Direct') { Write-DrishtiStep -Kind plan -Message "would connect as $($db.User) (password from `$env:$($db.PasswordEnv), passed as PGPASSWORD to each client program only)" }
  if ($isRunner) {
    $final = if ($isLive) { $TargetDatabase } else { $work }
    $rel = if ($SourcePath) { $SourcePath } else { '<the release: -SourcePath>' }
    $rc = Get-DrishtiRunnerCommand -Config $config -Release $rel -Database $final -Plan:(-not $ApplyMigrations)
    Write-DrishtiStep -Kind plan -Message "would then run the release's migration runner on $final$(if ($ApplyMigrations) { ' (applying the missing migrations)' } else { ' (its plan only; -ApplyMigrations applies)' }): $($rc.Shown)"
    if (-not $SkipCheckSql) { Write-DrishtiStep -Kind plan -Message "would then run $checkSql on $final as $($db.User) (-v owner=$runnerOwner; exit code 3 = a check failed)" }
  }
  if ($DropAfterVerify) { Write-DrishtiStep -Kind plan -Message "would drop $TargetDatabase afterwards" }
  return
}

Assert-DrishtiSafeToRun -Config $config -ConfigPath $ConfigPath -ScriptRoot $PSScriptRoot
$lock = $null
if ($isLive -and -not $UnderUpdateLock) { $lock = Enter-DrishtiLock -Config $config -What "restore of $TargetDatabase" }
if ($isLive -and -not $SkipServiceCheck) {
  $running = @(Get-Service -Name 'Drishti*' -ErrorAction SilentlyContinue | Where-Object { $_.Status -ne 'Stopped' })
  if ($running.Count -gt 0) { throw "Stop the Drishti services first ($($running.Name -join ', ')): drishti-services.ps1 -Action Stop. Nothing was changed." }
}

$created = $false
$swapped = $false
# Re-review M-new-3: each step of the swap is recorded, so a failure says exactly where the databases are, and the restored copy is
# never dropped once the live database has been renamed.
$closed = $false
$renamedOld = $false
$swapState = $null
try {
  if ($isLive -and $PreRestoreBackup) {
    Write-DrishtiStep -Message "backing up the live database $TargetDatabase before the restore"
    & $script:PowerShellExe -NoProfile -NonInteractive -File (Join-Path $PSScriptRoot 'backup.ps1') -ConfigPath $ConfigPath -Database $TargetDatabase -Tag 'before-restore'
    if ($LASTEXITCODE -ne 0) { throw 'The backup before the restore failed: nothing was restored, the live database is unchanged.' }
  }
  $exists = Invoke-DrishtiSql -Config $config -Database $maint -Sql "SELECT count(*) FROM pg_database WHERE datname = '$work';"
  if ([int]$exists[0] -ne 0) { throw "The database $work exists already: choose a new name (nothing was changed)." }
  if ($PSCmdlet.ShouldProcess($work, 'create database')) {
    $ownerClause = if ($runnerOwner) { " OWNER `"$runnerOwner`"" } else { '' }
    Invoke-DrishtiSql -Config $config -Database $maint -Sql "CREATE DATABASE $work TEMPLATE template0$ownerClause;" | Out-Null
    $created = $true
    Write-DrishtiStep -Message "created the database $work"
    if ($runnerOwner) {
      # DW-2 (a plain PostgreSQL server): database-level rights are not in a dump. As bootstrap.sql / bootstrap-owner.sql /
      # backup-login.sql set them on the live database: PUBLIC may not connect or make temporary tables; the API logins and the
      # configuration's own login (the backup login) may connect (only the roles that exist). check.sql checks this after the restore.
      $connect = @('authenticator', 'drishti_auth') + @($configUser | Where-Object { $_ -match '^[a-z_][a-z0-9_]*$' -and $_ -ne $runnerOwner })
      $list = ($connect | ForEach-Object { "'$_'" }) -join ', '
      $sql = ('REVOKE CONNECT, TEMPORARY ON DATABASE {0} FROM PUBLIC; DO $do$ DECLARE r name; BEGIN FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ({1}) LOOP EXECUTE pg_catalog.format(''GRANT CONNECT ON DATABASE %I TO %I'', ''{0}'', r); END LOOP; END $do$;' -f $work, $list)
      Invoke-DrishtiSql -Config $config -Database $maint -Sql $sql | Out-Null
      Write-DrishtiStep -Message "database rights of ${work}: PUBLIC may not connect; CONNECT for $($connect -join ', ') (those that exist)"
    }
  }
  if ($db.Mode -eq 'Container') {
    $inside = "/tmp/drishti-restore-$suffix.dump"
    $docker = Get-DrishtiTool -Config $config -Name docker
    & $docker cp $dump "$($db.Container):$inside"
    if ($LASTEXITCODE -ne 0) { throw 'docker cp of the dump into the database container failed.' }
    try { Invoke-DrishtiPgTool -Config $config -Tool pg_restore -Arguments "-d $work --exit-on-error $inside" | Out-Null }
    finally { & $docker exec $db.Container rm -f $inside | Out-Null }
  } else {
    Invoke-DrishtiPgTool -Config $config -Tool pg_restore -Arguments "-d $work --exit-on-error `"$dump`"" | Out-Null
  }
  Write-DrishtiStep -Kind ok -Message "restored into $work"

  # ── The proof (in the restored copy, before anything live changes) ──
  $s = Open-DrishtiPsql -Config $config -Database $work
  try {
    $restored = ConvertFrom-DrishtiCounts -Lines $s.Query((Get-DrishtiCountSql))
    $level = ($s.Query("SELECT coalesce(max(version), '') FROM supabase_migrations.schema_migrations;"))[0]
    $vaultRow = ($s.Query('SELECT count(*), count(*) FILTER (WHERE decrypted_secret IS NOT NULL) FROM vault.decrypted_secrets;'))[0].Split('|')
    $canary = ($s.Query("SELECT coalesce(bool_or(decrypted_secret = '$($script:DrishtiVaultCanary)'), false) FROM vault.decrypted_secrets WHERE name = 'drishti_vault_canary';"))[0]
    $objectOwner = ($s.Query("SELECT coalesce(pg_catalog.pg_get_userbyid(c.relowner), '') FROM pg_catalog.pg_class c WHERE c.oid = pg_catalog.to_regclass('public.organizations') UNION ALL SELECT '' LIMIT 1;"))[0]
  } finally { $s.Close() }
  $ownerOk = (-not $runnerOwner) -or ($objectOwner -eq $runnerOwner)

  $countRows = [ordered]@{}
  $allEqual = $true
  foreach ($p in $manifest.counts.PSObject.Properties) {
    $got = if ($restored.Contains($p.Name)) { $restored[$p.Name] } else { $null }
    $eq = ($null -ne $got) -and ([int64]$p.Value -eq [int64]$got)
    if (-not $eq) { $allEqual = $false }
    $countRows[$p.Name] = [ordered]@{ backup = [int64]$p.Value; restored = $got; equal = $eq }
  }
  $serverKey = $null
  try { $serverKey = Get-DrishtiVaultKeyHash -Config $config } catch { $serverKey = $null }
  $keyMatches = if ($manifest.vaultKey.sha256 -and $serverKey) { $manifest.vaultKey.sha256 -eq $serverKey } else { $null }
  $ok = $allEqual -and ($level -eq $manifest.migration) -and ([int64]$vaultRow[0] -eq [int64]$vaultRow[1]) -and ($canary -eq 't') -and ($keyMatches -ne $false) -and $ownerOk

  # ── The live path: swap only a proven copy ──
  if ($isLive -and $ok -and $PSCmdlet.ShouldProcess($TargetDatabase, "replace with the restored copy (the current one is kept as $kept)")) {
    $owner = (Invoke-DrishtiSql -Config $config -Database $maint -Sql "SELECT pg_catalog.pg_get_userbyid(datdba) FROM pg_database WHERE datname = '$TargetDatabase';")[0]
    $grants = Invoke-DrishtiSql -Config $config -Database $maint -Sql @"
SELECT pg_catalog.format('GRANT %s ON DATABASE %I TO %s;', pg_catalog.string_agg(DISTINCT a.privilege_type, ', '), '$work', CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.quote_ident(pg_catalog.pg_get_userbyid(a.grantee)) END)
FROM pg_database d CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(d.datacl, pg_catalog.acldefault('d', d.datdba))) a
WHERE d.datname = '$TargetDatabase' AND a.grantee <> d.datdba GROUP BY a.grantee;
SELECT CASE WHEN s.setrole = 0 THEN pg_catalog.format('ALTER DATABASE %I SET %s TO %L;', '$work', pg_catalog.split_part(c, '=', 1), pg_catalog.substr(c, pg_catalog.strpos(c, '=') + 1))
            ELSE pg_catalog.format('ALTER ROLE %I IN DATABASE %I SET %s TO %L;', pg_catalog.pg_get_userbyid(s.setrole), '$work', pg_catalog.split_part(c, '=', 1), pg_catalog.substr(c, pg_catalog.strpos(c, '=') + 1)) END
FROM pg_db_role_setting s JOIN pg_database d ON d.oid = s.setdatabase CROSS JOIN LATERAL pg_catalog.unnest(s.setconfig) c
WHERE d.datname = '$TargetDatabase';
"@
    $sql = @("ALTER DATABASE $work OWNER TO `"$owner`";") + @($grants | Where-Object { $_ })
    Invoke-DrishtiSql -Config $config -Database $maint -Sql ($sql -join "`n") | Out-Null
    Invoke-DrishtiSql -Config $config -Database $maint -Sql "ALTER DATABASE $TargetDatabase ALLOW_CONNECTIONS false;" | Out-Null
    $closed = $true
    if ($SimulateSwapFailure -eq 'AfterClose') { throw 'simulated failure after closing the live database' }
    # Every session ended, then waited for (a backend can take a moment to exit; the rename needs none left).
    $left = 1
    for ($i = 0; $i -lt 20 -and $left -gt 0; $i++) {
      $left = [int](Invoke-DrishtiSql -Config $config -Database $maint -Sql "SELECT count(*) FROM (SELECT pg_catalog.pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '$TargetDatabase' AND pid <> pg_backend_pid()) x;")[0]
      if ($left -gt 0) { Start-Sleep -Milliseconds 500 }
    }
    Invoke-DrishtiSql -Config $config -Database $maint -Sql "ALTER DATABASE $TargetDatabase RENAME TO $kept;" | Out-Null
    $renamedOld = $true
    if ($SimulateSwapFailure -eq 'AfterFirstRename') { throw 'simulated failure after renaming the live database' }
    Invoke-DrishtiSql -Config $config -Database $maint -Sql "ALTER DATABASE $work RENAME TO $TargetDatabase;" | Out-Null
    $swapped = $true
    Invoke-DrishtiSql -Config $config -Database $maint -Sql "ALTER DATABASE $kept ALLOW_CONNECTIONS true;" | Out-Null
    Write-DrishtiStep -Kind ok -Message "the restored copy is now $TargetDatabase; the database as it was is kept as $kept (drop it once everything works)"
  }

  $result = [ordered]@{
    backup = (Split-Path -Leaf $BackupPath); target = $TargetDatabase; live = $isLive; swapped = $swapped; keptAs = $(if ($swapped) { $kept } else { $null }); swapState = $swapState
    preRestoreBackup = [bool]($isLive -and $PreRestoreBackup); dumpSha256Ok = $true
    counts = $countRows; allCountsEqual = $allEqual
    migration = [ordered]@{ backup = $manifest.migration; restored = $level; expected = $ExpectedMigration; equalToBackup = ($level -eq $manifest.migration); pending = [bool]($ExpectedMigration -and $level -lt $ExpectedMigration) }
    vault = [ordered]@{ secrets = [int64]$vaultRow[0]; decryptable = [int64]$vaultRow[1]; allDecrypt = ([int64]$vaultRow[0] -eq [int64]$vaultRow[1]); canaryOk = ($canary -eq 't') }
    vaultKeyMatchesBackup = $keyMatches
    durationSec = [math]::Round(((Get-Date) - $started).TotalSeconds, 1)
  }
  $result['passed'] = $ok -and (-not $isLive -or $swapped)
  if ($ResultPath) { $result | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $ResultPath -Encoding UTF8 }
  $diff = @($countRows.Keys | Where-Object { -not $countRows[$_].equal })
  Write-DrishtiStep -Kind $(if ($allEqual) { 'ok' } else { 'fail' }) -Message "row counts: $(if ($allEqual) { "all $($countRows.Count) tables equal" } else { "differ: $($diff -join ', ')" })"
  Write-DrishtiStep -Kind $(if ($result.migration.equalToBackup) { 'ok' } else { 'fail' }) -Message "migration level: $level (backup $($manifest.migration)$(if ($ExpectedMigration) { ", this release needs $ExpectedMigration" }))"
  if ($result.migration.pending) { Write-DrishtiStep -Kind warn -Message "migrations of this release are not applied yet: $(Get-DrishtiPendingAdvice)" }
  if ($runnerOwner) { Write-DrishtiStep -Kind $(if ($ownerOk) { 'ok' } else { 'fail' }) -Message "owner of the restored objects (public.organizations): $(if ($objectOwner) { $objectOwner } else { 'none (no public.organizations)' })$(if ($ownerOk) { ', the migration login' } else { ", NOT the migration login ${runnerOwner}: the runner would refuse this database (restore a dump made from this server, or have the DBA change the owners)" })" }
  Write-DrishtiStep -Kind $(if ($result.vault.allDecrypt -and $result.vault.canaryOk) { 'ok' } else { 'fail' }) -Message "Vault: $($result.vault.decryptable) of $($result.vault.secrets) secrets decrypt; canary $(if ($result.vault.canaryOk) { 'ok' } else { 'NOT ok: the root key of this server is not the backup''s' })"
  Write-DrishtiStep -Kind $(if ($keyMatches -ne $false) { 'ok' } else { 'fail' }) -Message "Vault root key of this server: $(if ($null -eq $keyMatches) { 'not compared (not reachable from here)' } elseif ($keyMatches) { 'the one recorded in the backup' } else { 'NOT the one recorded in the backup' })"
  # DW-2: on a plain PostgreSQL server the restore ends with the part-1 runner (its plan, or -ApplyMigrations) and check.sql, on the
  # database that is now the result (the live name after the swap, or the new database of a rehearsal).
  if ($isRunner -and $result['passed']) {
    $final = if ($isLive) { $TargetDatabase } else { $work }
    if ($SourcePath) {
      try { Invoke-DrishtiRunner -Config $config -Release $SourcePath -Database $final -Plan:(-not $ApplyMigrations) }
      catch { $result['passed'] = $false; Write-DrishtiStep -Kind fail -Message "the migration runner on ${final}: $($_.Exception.Message)" }
    } else { Write-DrishtiStep -Kind warn -Message "no -SourcePath: the migration runner was not run on $final ($(Get-DrishtiPendingAdvice))" }
    if (-not $SkipCheckSql) {
      $psi = New-DrishtiPgStartInfo -Config $config -Tool psql -Arguments "-X -q -d $final -v owner=$runnerOwner -f `"$checkSql`""
      $psi.RedirectStandardOutput = $true
      $psi.RedirectStandardError = $true
      $p = [System.Diagnostics.Process]::Start($psi)
      $o = $p.StandardOutput.ReadToEndAsync()
      $e = $p.StandardError.ReadToEndAsync()
      $p.WaitForExit()
      # check.sql prints one line per check and no secret.
      foreach ($l in (($o.Result + $e.Result) -split "`r?`n")) { if ($l.Trim()) { Write-Host "  $(Hide-DrishtiSecretText -Text $l)" } }
      $result['checkSql'] = $p.ExitCode
      if ($p.ExitCode -ne 0) { $result['passed'] = $false; Write-DrishtiStep -Kind fail -Message "check.sql on $final did not pass (exit code $($p.ExitCode))$(if ($swapped) { "; the database as it was is kept as $kept" })" }
      else { Write-DrishtiStep -Kind ok -Message "check.sql on ${final}: every check passed" }
    }
    if ($ResultPath) { $result | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $ResultPath -Encoding UTF8 }
  }
  if (-not $result['passed']) {
    $script:restoreFailed = $true
    if ($isLive) { Write-DrishtiStep -Kind fail -Message "the restored copy did not pass its checks: the live database $TargetDatabase was NOT changed" }
  }
} catch {
  $script:restoreFailed = $true
  Write-DrishtiStep -Kind fail -Message "restore failed: $($_.Exception.Message)"
  if ($isLive) {
    if ($swapped) {
      $swapState = 'swapped'
      Write-DrishtiStep -Kind fail -Message "the restored copy is in place as $TargetDatabase; the old one is kept as $kept (it may still refuse connections: ALTER DATABASE $kept ALLOW_CONNECTIONS true)"
    } elseif ($renamedOld) {
      # The live name is free: there is no live database. Put the old one back under its name.
      try {
        Invoke-DrishtiSql -Config $config -Database $maint -Sql "ALTER DATABASE $kept RENAME TO $TargetDatabase; ALTER DATABASE $TargetDatabase ALLOW_CONNECTIONS true;" | Out-Null
        $swapState = 'put back'
        Write-DrishtiStep -Kind fail -Message "STOPPED half way through the swap: the old database was put back as $TargetDatabase and accepts connections again (as it was before the restore). The restored copy is kept as $work (not dropped); drop it once you have looked."
      } catch {
        $swapState = 'no live database'
        Write-DrishtiStep -Kind fail -Message "STOPPED half way through the swap: THERE IS NO DATABASE NAMED $TargetDatabase NOW. The old one is $kept, the proven restored copy is $work. As the database owner, from template1: ALTER DATABASE $kept RENAME TO $TargetDatabase; ALTER DATABASE $TargetDatabase ALLOW_CONNECTIONS true; (or the restored copy instead). Nothing is dropped."
      }
    } elseif ($closed) {
      try {
        Invoke-DrishtiSql -Config $config -Database $maint -Sql "ALTER DATABASE $TargetDatabase ALLOW_CONNECTIONS true;" | Out-Null
        $swapState = 'reopened'
        Write-DrishtiStep -Kind fail -Message "STOPPED before anything was renamed: $TargetDatabase was closed to new connections for the swap and is open again; its data was not changed."
      } catch {
        $swapState = 'closed'
        Write-DrishtiStep -Kind fail -Message "STOPPED before anything was renamed: $TargetDatabase still REFUSES CONNECTIONS (its data was not changed). As the database owner: ALTER DATABASE $TargetDatabase ALLOW_CONNECTIONS true;"
      }
    } else {
      $swapState = 'not started'
      Write-DrishtiStep -Kind fail -Message "the live database $TargetDatabase was NOT changed (the swap had not started)"
    }
    if ($ResultPath) { [ordered]@{ target = $TargetDatabase; live = $true; swapped = $swapped; swapState = $swapState; keptAs = $(if ($renamedOld -and $swapState -ne 'put back') { $kept } else { $null }); restoredCopy = $work; passed = $false } | ConvertTo-Json | Set-Content -LiteralPath $ResultPath -Encoding UTF8 }
  }
} finally {
  if ($created -and -not $swapped -and -not $renamedOld -and ($DropAfterVerify -or $isLive)) {
    # A rehearsal's database when asked; on the live path the unused copy (the live database itself is never dropped here).
    Invoke-DrishtiSql -Config $config -Database $maint -Sql "DROP DATABASE IF EXISTS $work WITH (FORCE);" | Out-Null
    Write-DrishtiStep -Message "dropped $work"
  }
  if ($lock) { $lock.Dispose() }
}
if ($script:restoreFailed) { exit 1 }
