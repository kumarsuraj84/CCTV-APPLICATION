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
  (-DbUser, -DbPasswordEnv, or Database.RestoreUser / RestorePasswordEnv). DW-2 fix R2: after the proof, the release's runner (its
  plan, or -ApplyMigrations with -SourcePath) and postgres\check.sql run on the RESTORED COPY, BEFORE the swap (with the live database's
  owner, rights and settings already copied onto it, as it will be after the swap); the swap happens only when both pass, so a check
  that fails leaves the live database exactly as it was.
  DW-2 fix R1: a NAS copy holds db.dump.enc (encrypted by backup.ps1 -CopyToNas). It is decrypted FIRST, before anything else is done,
  with the key file -EncryptionKeyFile (else Nas.EncryptionKeyFile), into a locked folder under BackupDir; its HMAC is checked while
  decrypting (a wrong key or a changed file stops the restore with nothing done), then the dump's SHA-256 against the manifest. The
  decrypted dump is deleted when the restore ends.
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
  # DW-2 fix R1: the key file of an encrypted backup (a NAS copy); without it Nas.EncryptionKeyFile of the configuration.
  [string]$EncryptionKeyFile,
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
  # Fix round 1 (R4): only this in-memory COPY loses PassFile (so the restore login's password comes from its variable, not from the
  # backup login's password file); the password file itself, and the configuration file, are never changed or deleted by this script.
  # DW-2 security round (SEC-4): the copy is marked as the superuser's, so EVERY client child of this restore (psql, pg_restore, the
  # proof, vault.sql, backup-login.sql, check.sql) runs with event triggers off; the runner (the owner) never does.
  $suUser = if ($restoreUser) { $restoreUser } else { [string]$config.Database.User }
  $suEnv = if ($restorePwEnv) { $restorePwEnv } else { [string]$config.Database.PasswordEnv }
  $config = New-DrishtiSuperuserConfig -Config $config -User $suUser -PasswordEnv $suEnv
}
$isSuperuserRun = [bool]($config.Database.ContainsKey('Superuser') -and $config.Database.Superuser)
$db = $config.Database
$migrationMode = if ($config.ContainsKey('MigrationMode')) { [string]$config.MigrationMode } else { '' }
$isRunner = $migrationMode -eq 'Runner'
# DW-2 fix round 2 (re-review 2, RR2-N4): on a plain PostgreSQL server (Direct mode, MigrationMode Runner) check.sql, vault.sql,
# auth-ownership.sql and backup-login.sql must run on the restored copy, and they are superuser steps: without a superuser login the
# restore is refused before anything is read, decrypted, created or changed (also in a dry run). Container mode is unchanged.
if ($db.Mode -eq 'Direct' -and $isRunner -and -not $isSuperuserRun) {
  throw "Refused before anything was changed: a restore on a plain PostgreSQL server (MigrationMode Runner) needs a superuser login (Database.RestoreUser and RestorePasswordEnv, or -DbUser / -DbPasswordEnv): check.sql, vault.sql, auth-ownership.sql and backup-login.sql must run on the restored copy before it is used (backup-restore.md)."
}
$checkSql = Join-Path $PSScriptRoot 'postgres\check.sql'
$vaultSql = Join-Path $PSScriptRoot 'postgres\vault.sql'
$backupLoginSql = Join-Path $PSScriptRoot 'postgres\backup-login.sql'
$authOwnershipSql = Join-Path $PSScriptRoot 'postgres\auth-ownership.sql'
# The backup login (the configuration's own login on a plain PostgreSQL server): backup-login.sql and check.sql -v backup=.
$backupLogin = if ($configUser -match '^[a-z_][a-z0-9_]*$') { $configUser } else { 'ckdrishti_backup' }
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

$suffix = (Get-Date).ToString('yyyyMMddHHmmss')
$manifestPath = Join-Path $BackupPath 'manifest.json'
$dump = Join-Path $BackupPath 'db.dump'
$encDump = Join-Path $BackupPath 'db.dump.enc'
$encrypted = (-not (Test-Path -LiteralPath $dump)) -and (Test-Path -LiteralPath $encDump)
if (-not (Test-Path -LiteralPath $manifestPath) -or -not ((Test-Path -LiteralPath $dump) -or $encrypted)) { throw "$BackupPath is not a Drishti backup (manifest.json and db.dump, or db.dump.enc for a NAS copy, are needed)." }
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
if ($manifest.kind -ne 'drishti-backup') { throw 'manifest.json is not a Drishti backup manifest.' }
# DW-2 fix R1: an encrypted backup (a NAS copy) is decrypted and its HMAC checked before anything else is done.
$decDir = $null
$backupKey = $null
if ($encrypted) {
  $enc = if ($manifest.PSObject.Properties.Name -contains 'encryption') { $manifest.encryption } else { $null }
  if (-not $enc -or -not $enc.keyId) { throw "$BackupPath holds db.dump.enc but its manifest has no encryption block: it was not made by backup.ps1 -CopyToNas. Nothing was done." }
  $keyPath = if ($EncryptionKeyFile) { $EncryptionKeyFile } elseif ($config.ContainsKey('Nas') -and $config.Nas -is [hashtable] -and $config.Nas.ContainsKey('EncryptionKeyFile') -and $config.Nas.EncryptionKeyFile) { [string]$config.Nas.EncryptionKeyFile } else { $null }
  if (-not $keyPath) { throw "$BackupPath is encrypted: give the key file with -EncryptionKeyFile (the offline copy kept with the Vault key's), or set Nas.EncryptionKeyFile. Nothing was done." }
  $backupKey = Read-DrishtiBackupKey -Path $keyPath
  if ($backupKey.Id -ne [string]$enc.keyId) { throw "the key file $keyPath has key id $($backupKey.Id); this backup was encrypted with key id $($enc.keyId). Nothing was done." }
  if (-not $config.ContainsKey('BackupDir') -or -not $config.BackupDir) { throw 'BackupDir is needed: the encrypted backup is decrypted into a locked folder there.' }
  $decDir = Join-Path ([string]$config.BackupDir) ".restore-$suffix"
  if ($dry) {
    Write-DrishtiStep -Kind plan -Message "would decrypt db.dump.enc (key id $($backupKey.Id)) into $decDir\db.dump (a locked folder; deleted when the restore ends), checking its HMAC while decrypting and then the dump's SHA-256 against the manifest, before anything else"
  } else {
    Assert-DrishtiSafeToRun -Config $config -ConfigPath $ConfigPath -ScriptRoot $PSScriptRoot
    try {
      Set-DrishtiAcl -Path $decDir
      $plain = Join-Path $decDir 'db.dump'
      $authMeta = Unprotect-DrishtiBackupFile -Source $encDump -Destination $plain -Key $backupKey
      $dump = $plain
      Write-DrishtiStep -Kind ok -Message "decrypted the backup (key id $($backupKey.Id)); its HMAC is correct"
      # Re-review RR1-N3: the backup's own (authenticated) name, date, database and level are shown and used; manifest.json must agree.
      $cmp = Compare-DrishtiBackupMetadata -Metadata $authMeta -Manifest $manifest -FolderName (Split-Path -Leaf $BackupPath)
      if ($cmp.Problems.Count -gt 0) { throw "Refused: manifest.json beside the encrypted backup does not match the backup itself ($($cmp.Problems -join '; ')). The authenticated backup is $($authMeta.folder) of database $($authMeta.database), made $($authMeta.createdAt), level $($authMeta.migration). Nothing was restored." }
      Write-DrishtiStep -Kind ok -Message "authenticated: backup $($authMeta.folder) of database $($authMeta.database), made $($authMeta.createdAt), migration level $($authMeta.migration)"
      if ($cmp.Renamed) { Write-DrishtiStep -Kind warn -Message "this folder is named $(Split-Path -Leaf $BackupPath), but the backup in it is $($authMeta.folder), made $($authMeta.createdAt): it is restored as what it is (its true date), not as the folder's name says" }
      # From here on the counts, the level and the dump's SHA-256 come from the authenticated metadata.
      $manifest = [pscustomobject]@{ kind = 'drishti-backup'; database = $authMeta.database; createdAt = $authMeta.createdAt; tag = $authMeta.tag; migration = $authMeta.migration; counts = $authMeta.counts; dump = $authMeta.dump; vaultKey = [pscustomobject]@{ sha256 = $authMeta.vaultKeySha256 }; folder = $authMeta.folder }
    } catch {
      if (Test-Path -LiteralPath $decDir) { & $script:CmdExe /d /c "rmdir /s /q `"$decDir`"" | Out-Null }
      throw
    }
  }
}
# Any error that is not caught below still removes the decrypted dump (the error then stops the script as before).
trap { if ((Test-Path variable:decDir) -and $decDir -and (Test-Path -LiteralPath $decDir)) { & $script:CmdExe /d /c "rmdir /s /q `"$decDir`"" | Out-Null }; break }
function Remove-DrishtiDecrypted {
  if ($decDir -and (Test-Path -LiteralPath $decDir)) {
    & $script:CmdExe /d /c "rmdir /s /q `"$decDir`"" | Out-Null
    if (Test-Path -LiteralPath $decDir) { Write-DrishtiStep -Kind warn -Message "the decrypted dump in $decDir could not be removed: delete that folder by hand" }
    else { Write-DrishtiStep -Message 'removed the decrypted dump' }
  }
}
# RR1-N3: the backup's own name (the authenticated one for a NAS copy, set above), else the folder's.
$backupName = if ($manifest.PSObject.Properties.Name -contains 'folder' -and $manifest.folder) { [string]$manifest.folder } else { Split-Path -Leaf $BackupPath }
if (-not ($dry -and $encrypted)) {
  $sha = Get-DrishtiFileSha256 -Path $dump
  if ($sha -ne $manifest.dump.sha256) { Remove-DrishtiDecrypted; throw 'The dump does not match its manifest (SHA-256 differs): the file is damaged or was changed. Nothing was restored.' }
  Write-DrishtiStep -Kind ok -Message "backup $($backupName): dump intact ($([math]::Round($manifest.dump.bytes / 1MB, 1)) MB, migration $($manifest.migration))"
}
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
$work = if ($isLive) { "$($TargetDatabase.Substring(0, [Math]::Min(30, $TargetDatabase.Length)))_restored_$suffix" } else { $TargetDatabase }
$kept = "$($TargetDatabase.Substring(0, [Math]::Min(30, $TargetDatabase.Length)))_before_restore_$suffix"

if ($dry) {
  if ($runnerOwner) {
    Write-DrishtiStep -Kind plan -Message "would create the new database OWNED by $runnerOwner (the migration login) and refuse the copy unless public.organizations belongs to $runnerOwner (the runner's owner)"
    $connectPlan = @('authenticator', 'drishti_auth') + @($configUser | Where-Object { $_ -match '^[a-z_][a-z0-9_]*$' -and $_ -ne $runnerOwner })
    Write-DrishtiStep -Kind plan -Message "would set the new database's rights (not in a dump): PUBLIC may not connect; CONNECT for $($connectPlan -join ', ') (those that exist)"
  }
  if ($db.Mode -eq 'Direct') { Write-DrishtiStep -Kind plan -Message "would connect as $($db.User) (password from `$env:$($db.PasswordEnv), passed as PGPASSWORD to each client program only)" }
  if ($CreateDatabase) { Write-DrishtiStep -Kind plan -Message "would create the database $TargetDatabase (from template0) and pg_restore --exit-on-error the dump into it" }
  else {
    if ($PreRestoreBackup) { Write-DrishtiStep -Kind plan -Message "would back up the live database first (backup.ps1 -Database $TargetDatabase -Tag before-restore)" }
    Write-DrishtiStep -Kind plan -Message "would restore into a new database $work and prove it there (the live database $TargetDatabase untouched)"
  }
  Write-DrishtiStep -Kind plan -Message 'would compare the row counts, the migration level and the Vault (every secret, the canary, the root key hash)'
  if ($ExpectedMigration) { Write-DrishtiStep -Kind plan -Message "would compare the level with this release's ($ExpectedMigration); when it is lower: $(Get-DrishtiPendingAdvice)" }
  if ($isLive) { Write-DrishtiStep -Kind plan -Message "would copy the live database's owner, rights and settings onto $work (as it will be after the swap)" }
  if ($isRunner) {
    $rel = if ($SourcePath) { $SourcePath } else { '<the release (-SourcePath)>' }
    $rc = Get-DrishtiRunnerCommand -Config $config -Release $rel -Database $work -Plan:(-not $ApplyMigrations)
    Write-DrishtiStep -Kind plan -Message "would then run the release's migration runner on the restored copy $work, BEFORE any swap$(if ($ApplyMigrations) { ' (applying the missing migrations)' } else { ' (its plan only; -ApplyMigrations applies)' }): $($rc.Shown)"
    if ($isSuperuserRun) {
      Write-DrishtiStep -Kind plan -Message "would then run, on the restored copy $work, BEFORE any swap, as the superuser $($db.User) with event triggers off (PGOPTIONS, PostgreSQL 17+): $vaultSql (-v owner=$runnerOwner -v key_path=<the path in the installed vault._key()>), then $authOwnershipSql (-v owner=${runnerOwner}: Supabase Auth's objects to drishti_auth_owner), then $backupLoginSql (-v owner=$runnerOwner -v backup=$backupLogin; only at migration level $($script:DrishtiBackupLoginLevel) or later)$(if (-not $SkipCheckSql) { ", then $checkSql (-v owner=$runnerOwner -v backup=$backupLogin; exit code 3 = a check failed)" })"
    }
  }
  if ($isLive) { Write-DrishtiStep -Kind plan -Message "only when every check passed: swap $TargetDatabase -> $kept (kept), $work -> $TargetDatabase (services stopped); otherwise $work is dropped and $TargetDatabase is not changed" }
  if ($DropAfterVerify) { Write-DrishtiStep -Kind plan -Message "would drop $TargetDatabase afterwards" }
  return
}

if (-not $encrypted) { Assert-DrishtiSafeToRun -Config $config -ConfigPath $ConfigPath -ScriptRoot $PSScriptRoot }
# DW-2 security round (SEC-4): whether the server knows event_triggers (PostgreSQL 17+); the first connection already has it off.
if ($isSuperuserRun) { Resolve-DrishtiSuperuserOptions -Config $config }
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
  $proofOk = $allEqual -and ($level -eq $manifest.migration) -and ([int64]$vaultRow[0] -eq [int64]$vaultRow[1]) -and ($canary -eq 't') -and ($keyMatches -ne $false) -and $ownerOk
  $ok = $proofOk

  # Fix round 1 (R2): the live database's owner, rights and per-database settings are copied onto the restored copy BEFORE the checks,
  # so check.sql sees the database exactly as it will be after the swap (nothing live changes here).
  if ($isLive -and $ok -and $PSCmdlet.ShouldProcess($work, "copy the owner, rights and settings of $TargetDatabase")) {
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
  }

  # Fix round 1 (R2): on a plain PostgreSQL server the release's runner (its plan, or -ApplyMigrations) and check.sql run on the
  # RESTORED COPY before any swap; the swap happens only when both pass.
  $runnerResult = 'not run'
  $checkResult = $null
  # Set here, outside the Runner branch: the result JSON names them on every path (strict mode; Container mode never runs them).
  $vaultResult = 'not run'
  $backupLoginResult = 'not run'
  $authOwnershipResult = 'not run'
  if ($isRunner -and $ok) {
    if ($SourcePath) {
      try { Invoke-DrishtiRunner -Config $config -Release $SourcePath -Database $work -Plan:(-not $ApplyMigrations); $runnerResult = 'passed' }
      catch { $ok = $false; $runnerResult = 'failed'; Write-DrishtiStep -Kind fail -Message "the migration runner on the restored copy ${work}: $($_.Exception.Message)" }
    } else { Write-DrishtiStep -Kind warn -Message "no -SourcePath: the migration runner was not run on $work ($(Get-DrishtiPendingAdvice))" }
    # DW-2 security round (items 4 and 5): after a restore, in this order on the restored copy (before any swap), as the superuser with
    # event triggers off: vault.sql (the Vault functions of THIS release's version, the key path of the installed vault._key()), then
    # auth-ownership.sql (security fix round 3: Supabase Auth's objects to drishti_auth_owner), then backup-login.sql (only at
    # migration level 0071 or later: it refuses below), then check.sql with -v owner and -v backup.
    # (The three results were set to 'not run' before this branch.) RR2-N4: a Runner restore without a superuser login is refused at the start, so this always runs as the superuser.
    if ($ok -and $isSuperuserRun) {
      $keyPath = if ($db.ContainsKey('VaultKeyPath') -and $db.VaultKeyPath) { [string]$db.VaultKeyPath } else { $null }
      if (-not $keyPath) { try { $keyPath = Get-DrishtiVaultKeyPath -Config $config -Database $live } catch { $keyPath = $null } }
      if (-not $keyPath) { try { $keyPath = Get-DrishtiVaultKeyPath -Config $config -Database $work } catch { $keyPath = $null } }
      if (-not $keyPath) {
        $ok = $false; $vaultResult = 'failed'
        Write-DrishtiStep -Kind fail -Message "the Vault root key's path could not be read from vault._key() of ${live} or ${work}: set Database.VaultKeyPath (the path the DBA gave bootstrap.sql)"
      } else {
        try {
          Write-DrishtiStep -Message "run: psql -f $vaultSql on $work as $($db.User) (event triggers off; -v owner=$runnerOwner -v key_path=$keyPath)"
          Invoke-DrishtiSuperuserPsqlFile -Config $config -File $vaultSql -Database $work -Variables ([ordered]@{ owner = $runnerOwner; key_path = $keyPath }) | Out-Null
          $vaultResult = "version $(Get-DrishtiVaultVersion -Config $config -Database $work)"
          Write-DrishtiStep -Kind ok -Message "vault.sql on the restored copy ${work}: the Vault is $vaultResult"
        } catch { $ok = $false; $vaultResult = 'failed'; Write-DrishtiStep -Kind fail -Message "vault.sql on the restored copy ${work}: $($_.Exception.Message)" }
      }
      # Security fix round 3 (R2-N1): a dump restored by this login leaves Supabase Auth's objects to it (check 72): auth-ownership.sql
      # gives them back to drishti_auth_owner and DML-only rights to drishti_auth, before backup-login.sql and check.sql.
      if ($ok) {
        try {
          Write-DrishtiStep -Message "run: psql -f $authOwnershipSql on $work as $($db.User) (event triggers off; -v owner=$runnerOwner)"
          Invoke-DrishtiSuperuserPsqlFile -Config $config -File $authOwnershipSql -Database $work -Variables ([ordered]@{ owner = $runnerOwner }) | Out-Null
          $authOwnershipResult = 'passed'
          Write-DrishtiStep -Kind ok -Message "auth-ownership.sql on the restored copy ${work}: Supabase Auth's objects belong to drishti_auth_owner"
        } catch { $ok = $false; $authOwnershipResult = 'failed'; Write-DrishtiStep -Kind fail -Message "auth-ownership.sql on the restored copy ${work}: $($_.Exception.Message)" }
      }
      if ($ok) {
        $workLevel = (Invoke-DrishtiSql -Config $config -Database $work -Sql "SELECT coalesce(max(version), '') FROM supabase_migrations.schema_migrations;")[0]
        if ([string]$workLevel -ge $script:DrishtiBackupLoginLevel) {
          try {
            Write-DrishtiStep -Message "run: psql -f $backupLoginSql on $work as $($db.User) (event triggers off; -v owner=$runnerOwner -v backup=$backupLogin)"
            Invoke-DrishtiSuperuserPsqlFile -Config $config -File $backupLoginSql -Database $work -Variables ([ordered]@{ owner = $runnerOwner; backup = $backupLogin }) | Out-Null
            $backupLoginResult = 'passed'
            Write-DrishtiStep -Kind ok -Message "backup-login.sql on the restored copy ${work}: the backup login $backupLogin reads through drishti_backup_reader"
          } catch { $ok = $false; $backupLoginResult = 'failed'; Write-DrishtiStep -Kind fail -Message "backup-login.sql on the restored copy ${work}: $($_.Exception.Message)" }
        } else {
          $backupLoginResult = "skipped (level $workLevel, below $($script:DrishtiBackupLoginLevel))"
          Write-DrishtiStep -Kind warn -Message "backup-login.sql was not run on ${work}: its migration level $workLevel is below $($script:DrishtiBackupLoginLevel) (it refuses there). Apply the migrations (-ApplyMigrations with -SourcePath), then the DBA runs it (postgres/README.md step 5b)"
        }
      }
      if ($ok -and -not $SkipCheckSql) {
        Write-DrishtiStep -Message "run: psql -f $checkSql on $work as $($db.User) (event triggers off; -v owner=$runnerOwner -v backup=$backupLogin)"
        # check.sql prints one line per check and no secret.
        $checkResult = Invoke-DrishtiSuperuserPsqlFile -Config $config -File $checkSql -Database $work -Variables ([ordered]@{ owner = $runnerOwner; backup = $backupLogin }) -NoThrow
        if ($checkResult -ne 0) { $ok = $false; Write-DrishtiStep -Kind fail -Message "check.sql on the restored copy $work did not pass (exit code $checkResult)" }
        else { Write-DrishtiStep -Kind ok -Message "check.sql on the restored copy ${work}: every check passed" }
      }
    }
  }

  # ── The live path: swap only a proven and checked copy ──
  if ($isLive -and $ok -and $PSCmdlet.ShouldProcess($TargetDatabase, "replace with the restored copy (the current one is kept as $kept)")) {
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
    backup = $backupName; backupFolder = (Split-Path -Leaf $BackupPath); backupCreatedAt = [string]$manifest.createdAt; authenticated = [bool]$encrypted; target = $TargetDatabase; live = $isLive; swapped = $swapped; keptAs = $(if ($swapped) { $kept } else { $null }); swapState = $swapState
    preRestoreBackup = [bool]($isLive -and $PreRestoreBackup); dumpSha256Ok = $true; encrypted = $encrypted
    checksBeforeSwap = $true; proofPassed = $proofOk; runner = $runnerResult; vaultSql = $vaultResult; authOwnershipSql = $authOwnershipResult; backupLoginSql = $backupLoginResult; checkSql = $checkResult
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
  if (-not $result['passed']) {
    $script:restoreFailed = $true
    if ($isLive) { Write-DrishtiStep -Kind fail -Message "the restored copy did not pass its checks$(if ($isRunner) { ' (the proof, the runner and check.sql all run before any swap)' }): the live database $TargetDatabase was NOT changed; the restored copy $work is dropped" }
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
  Remove-DrishtiDecrypted
}
if ($script:restoreFailed) { exit 1 }
