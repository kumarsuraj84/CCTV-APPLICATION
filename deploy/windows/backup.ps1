<#
.SYNOPSIS
  CityKart Drishti: back up the database, record what is in it, keep the Vault root key apart, apply the retention policy (P5.4).

.DESCRIPTION
  One folder per backup under BackupDir: <yyyyMMdd-HHmmss>-<tag>\
    db.dump        pg_dump custom format (-Fc) of the whole database (public, auth, vault, storage, supabase_migrations ...).
    manifest.json  when, what, the migration level, the row counts of the key tables, the dump's SHA-256 and size, and the SHA-256 of the
                   Vault root key it needs; no secret, no value of a row.
  The row counts are taken in the SAME snapshot as the dump (pg_export_snapshot, then pg_dump --snapshot), so a restore must reproduce
  them exactly even while the services are running.

  The Vault root key (supabase_vault / pgsodium root key) is NOT in the dump: every NVR password in vault.secrets is encrypted with keys
  derived from it, and a dump restored on a server with another root key cannot decrypt them. -IncludeVaultKey copies it into
  VaultKey.KeyBackupDir (a different place from the dumps, Administrators only); without it the manifest still records its SHA-256, so
  restore.ps1 can tell whether the server it restores on has the right key. docs/drishti/runbooks/backup-restore.md.

  Review C-2 / I-6 / M-8: BackupDir and KeyBackupDir are created locked (SYSTEM and Administrators only) before anything is written;
  the key folder must not be the backup folder or lie inside it (or the other way round); the script refuses to run from a
  configuration or an installed scripts folder that others may change. Retention never follows a junction or symbolic link: it only
  removes folders named like a backup whose manifest says kind drishti-backup and that contain no reparse point, with rmdir (which
  removes a link, never its target), and only when the backup folder itself cannot be changed by others.

  DW-2 (Direct mode, a plain PostgreSQL server such as CityKart's 10.0.0.205): pg_dump runs from this server with PgBin's client
  tools as Database.User, a backup login (deploy/windows/postgres/backup-login.sql: pg_read_all_data, BYPASSRLS, it writes nothing;
  the run is recorded through the API as service_role, Get-DrishtiBackupRecordCall), over TLS with verify-full when Database.CaFile
  is set (a remote server needs it); its password from the variable named by Database.PasswordEnv or, for the scheduled task, from
  Database.PassFile (a libpq password file in the locked configuration folder). The Vault root key lives on the database server
  (VaultKey.Mode 'None' here): the DBA backs it up there, encrypted, never into a dump folder. -CopyToNas copies the new backup to
  Nas.Path and checks it there; -ApplyRetention then applies Nas.Days / Nas.KeepAtLeast on the NAS too.
  DW-2 fix R1 / R8: the NAS never receives a plain dump (it holds the sign-in system's two-step secrets and refresh tokens; review M-8).
  The dump is encrypted first, in a locked staging folder on this server (AES-256-CBC + HMAC-SHA256, encrypt-then-MAC, streamed; the
  key file Nas.EncryptionKeyFile, made once with -CreateEncryptionKey); db.dump.enc and manifest.json go to <name>.partial on the NAS,
  the SHA-256 of db.dump.enc is checked there, and only then is the folder renamed to its backup name. A failed copy is removed (or, if
  that fails too, left named .partial, which the retention never counts as a backup). restore.ps1 decrypts and checks the MAC first.

  -DryRun / -WhatIf: says what would be done, writes and deletes nothing. -RetentionOnly: no dump, only the retention.

.EXAMPLE
  .\backup.ps1 -ConfigPath C:\Drishti\config\drishti.config.psd1 -Tag nightly -ApplyRetention
  .\backup.ps1 -Tag before-change -IncludeVaultKey
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [string]$ConfigPath = 'C:\Drishti\config\drishti.config.psd1',
  [ValidatePattern('^[a-z0-9-]{1,40}$')][string]$Tag = 'manual',
  [string]$OutDir,
  [string]$Database,
  [switch]$IncludeVaultKey,
  [switch]$IncludeConfig,
  [switch]$ApplyRetention,
  [switch]$RetentionOnly,
  # DW-2: also copy the new backup to Nas.Path (checked there by SHA-256) and, with -ApplyRetention, apply Nas.Days / Nas.KeepAtLeast
  # there. The nightly task (backup-restore.md) passes it; update.ps1's pre-update backup does not (an update never waits on the NAS).
  [switch]$CopyToNas,
  # DW-2 fix R1: makes the backup encryption key (Nas.EncryptionKeyFile, 32 random bytes as 64 hexadecimal characters) when it does
  # not exist yet, locked to SYSTEM and the Administrators before the key goes in; prints its key id, never the key. Nothing else runs.
  [switch]$CreateEncryptionKey,
  # Final review C-I11: how a good backup of the live database is recorded for the Health page ('backup:test' for a test run).
  [ValidateSet('backup', 'backup:test')][string]$RecordAs = 'backup',
  [string]$ResultPath,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib\Drishti.Common.ps1')
$dry = [bool]($DryRun -or $WhatIfPreference)

$config = Read-DrishtiConfig -Path $ConfigPath
$db = $config.Database
$dbName = if ($Database) { $Database } elseif ($db.ContainsKey('Name')) { [string]$db.Name } else { 'postgres' }
Test-DrishtiDbName -Name $dbName
$root = if ($OutDir) { $OutDir } else { $config.BackupDir }
$stamp = (Get-Date).ToString('yyyyMMdd-HHmmss')
$folder = Join-Path $root "$stamp-$Tag"
$dump = Join-Path $folder 'db.dump'
$keyDir = if ($config.ContainsKey('VaultKey') -and $config.VaultKey -is [hashtable] -and $config.VaultKey.ContainsKey('KeyBackupDir') -and $config.VaultKey.KeyBackupDir) { [string]$config.VaultKey.KeyBackupDir } else { $null }

# Review M-8: the key copies (and the configuration copy) never live with the dumps.
if ($keyDir) {
  $a = [IO.Path]::GetFullPath($root).TrimEnd('\') + '\'
  $b = [IO.Path]::GetFullPath($keyDir).TrimEnd('\') + '\'
  if ($a.StartsWith($b, [StringComparison]::OrdinalIgnoreCase) -or $b.StartsWith($a, [StringComparison]::OrdinalIgnoreCase)) {
    throw "VaultKey.KeyBackupDir ($keyDir) must not be the backup folder ($root), or inside it, or contain it: whoever has both has every NVR password."
  }
}
# DW-2: the NAS copy holds dumps only: never the key folder (nor inside it, nor around it), never the local backup folder itself.
$nasRoot = $null
if ($CopyToNas) {
  if (-not ($config.ContainsKey('Nas') -and $config.Nas -and $config.Nas.Path)) { throw '-CopyToNas needs Nas.Path in the configuration (the share for the dumps, e.g. \\10.0.0.25\ckapplications_data\CKDRISHTI_DATA).' }
  $nasRoot = [string]$config.Nas.Path
  # Pure path arithmetic (nothing is opened on the NAS here).
  $n = [IO.Path]::GetFullPath($nasRoot).TrimEnd('\') + '\'
  foreach ($other in @($keyDir, $root) | Where-Object { $_ }) {
    $o = [IO.Path]::GetFullPath($other).TrimEnd('\') + '\'
    if ($n.StartsWith($o, [StringComparison]::OrdinalIgnoreCase) -or $o.StartsWith($n, [StringComparison]::OrdinalIgnoreCase)) { throw "Nas.Path ($nasRoot) must not be, contain or lie inside $other (the key folder never goes with the dumps; the NAS copy is a second place)." }
  }
}
# DW-2 fix R1: the NAS copy is encrypted with the key file Nas.EncryptionKeyFile; it never lies on the NAS or among the dumps.
$nasKeyFile = if ($config.ContainsKey('Nas') -and $config.Nas -is [hashtable] -and $config.Nas.ContainsKey('EncryptionKeyFile') -and $config.Nas.EncryptionKeyFile) { [string]$config.Nas.EncryptionKeyFile } else { $null }
if ($CopyToNas -or $CreateEncryptionKey) {
  if (-not $nasKeyFile) { throw 'Nas.EncryptionKeyFile is needed: the NAS copy is encrypted with it (backup.ps1 -CreateEncryptionKey makes the key; install-citykart.md step A11).' }
  $kf = [IO.Path]::GetFullPath($nasKeyFile)
  $nasConfigured = if ($config.ContainsKey('Nas') -and $config.Nas -is [hashtable] -and $config.Nas.ContainsKey('Path') -and $config.Nas.Path) { [string]$config.Nas.Path } else { $null }
  foreach ($other in @($nasConfigured, $root) | Where-Object { $_ }) {
    $o = [IO.Path]::GetFullPath($other).TrimEnd('\') + '\'
    if ($kf.StartsWith($o, [StringComparison]::OrdinalIgnoreCase)) { throw "Nas.EncryptionKeyFile ($nasKeyFile) must not lie in ${other}: whoever has a dump and its key has every two-step secret." }
  }
}
if ($CreateEncryptionKey) {
  if (Test-Path -LiteralPath $nasKeyFile) { throw "$nasKeyFile exists already: nothing was changed (a new key would make the NAS copies made with it unreadable)." }
  if ($dry) { Write-DrishtiStep -Kind plan -Message "would create $nasKeyFile (32 random bytes, locked to SYSTEM and the Administrators before the key goes in) and print its key id"; return }
  $fs = New-Object IO.FileStream($nasKeyFile, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
  $fs.Dispose()
  Set-DrishtiAcl -Path $nasKeyFile -IsFile
  [IO.File]::WriteAllText($nasKeyFile, (New-DrishtiBackupKeyText))
  Write-DrishtiStep -Kind ok -Message "created the backup encryption key $nasKeyFile (key id $((Read-DrishtiBackupKey -Path $nasKeyFile).Id)). Copy it NOW to the offline medium that holds the Vault key's copy (never next to the dumps, never on the NAS): without it no NAS copy can be restored."
  return
}
$nasKey = $null
if ($CopyToNas -and -not $dry -and -not $RetentionOnly) {
  $keyProblems = @(Test-DrishtiPathAcl -Path $nasKeyFile -Secret -TrustOperator)
  if ($keyProblems.Count -gt 0) { throw "Refused: others may change or read the backup encryption key ($($keyProblems -join '; ')). Nothing was written. Run drishti-services.ps1 -Action RepairAcl." }
  $nasKey = Read-DrishtiBackupKey -Path $nasKeyFile
}
if (-not $dry) { Assert-DrishtiSafeToRun -Config $config -ConfigPath $ConfigPath -ScriptRoot $PSScriptRoot }
# The web app may read the free space of the backup disk (review M-4), nothing in it.
$webReader = @(Get-DrishtiServiceAccount -Config $config -Name 'DrishtiWeb')
# Created locked, before anything is written (review C-2, I-6).
if (-not (Test-Path -LiteralPath $root)) { Set-DrishtiAcl -Path $root -ListAccounts $webReader -DryRun:$dry }
elseif (-not $dry) {
  # Fix round 2 (re-review M-new-8): the backup itself refuses a folder others may change, as the retention does.
  $rootProblems = @(Test-DrishtiPathAcl -Path $root -ReadAccounts $webReader -Secret -TrustOperator)
  if ($rootProblems.Count -gt 0) { throw "Backup refused: others may change or read the backup folder ($($rootProblems -join '; ')). Run drishti-services.ps1 -Action RepairAcl." }
}

# Checked before any work, in a dry run too: docker by its configured full path (review 2 nit), and an existing key folder (review 2
# m3: not a link; nobody else may read or write it) before the Vault root key or the services' secrets could go into it.
if (-not $RetentionOnly -and $db.Mode -eq 'Container') { $null = Get-DrishtiTool -Config $config -Name docker }
if (-not $RetentionOnly -and ($IncludeVaultKey -or $IncludeConfig)) {
  if (-not $keyDir) { throw 'VaultKey.KeyBackupDir is needed for the key and configuration copies (they hold secrets: never the dump folder).' }
  if (Test-Path -LiteralPath $keyDir) {
    if ((Get-Item -LiteralPath $keyDir -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Refused: the key folder $keyDir is a junction or link. Nothing was copied." }
    $keyProblems = @(Test-DrishtiPathAcl -Path $keyDir -Secret -TrustOperator)
    if ($keyProblems.Count -gt 0) { throw "Refused: others may change or read the key folder ($($keyProblems -join '; ')). Nothing was copied. Run drishti-services.ps1 -Action RepairAcl." }
  }
}

if (-not $RetentionOnly) {
  Write-DrishtiStep -Message "backup of database '$dbName' to $folder$(if ($dry) { ' (dry run: nothing is written)' })"
  if ($dry) {
    Write-DrishtiStep -Kind plan -Message "would open one REPEATABLE READ snapshot, count $($script:DrishtiCountTables.Count) tables in it and pg_dump -Fc --snapshot=<it>"
    Write-DrishtiStep -Kind plan -Message "would write $dump and $(Join-Path $folder 'manifest.json') (SHA-256 of the dump and of the Vault root key)"
    if ($IncludeVaultKey) { Write-DrishtiStep -Kind plan -Message "would copy the Vault root key ($($config.VaultKey.Mode)) to $keyDir\vault-root-$stamp.key (the folder locked first: Administrators only)" }
    if ($IncludeConfig) { Write-DrishtiStep -Kind plan -Message "would copy the configuration ($($config.ConfigDir): env files, go2rtc.yaml, drishti.config.psd1) to $keyDir\config-$stamp (Administrators only; it holds the services' secrets)" }
  } else {
    # The folder name is predictable: one that exists already was not made by this run (re-review M-new-8).
    if (Test-Path -LiteralPath $folder) { throw "$folder exists already: it was not made by this backup. Look at it; nothing was written." }
    Set-DrishtiAcl -Path $folder
    $session = Open-DrishtiPsql -Config $config -Database $dbName
    try {
      $snapshot = ($session.Query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SELECT pg_export_snapshot();'))[0]
      if ($snapshot -notmatch '^[0-9A-F-]+$') { throw 'The database did not give a snapshot.' }
      $counts = ConvertFrom-DrishtiCounts -Lines $session.Query((Get-DrishtiCountSql))
      $migration = ($session.Query("SELECT coalesce(max(version), '') FROM supabase_migrations.schema_migrations;"))[0]
      $version = ($session.Query('SHOW server_version;'))[0]
      if ($db.Mode -eq 'Container') {
        $inside = "/tmp/drishti-backup-$stamp.dump"
        $docker = Get-DrishtiTool -Config $config -Name docker
        Invoke-DrishtiPgTool -Config $config -Tool pg_dump -Arguments "-d $dbName -Fc --snapshot=$snapshot -f $inside" | Out-Null
        try {
          & $docker cp "$($db.Container):$inside" $dump
          if ($LASTEXITCODE -ne 0) { throw 'docker cp of the dump failed.' }
        } finally { & $docker exec $db.Container rm -f $inside | Out-Null }
      } else {
        Invoke-DrishtiPgTool -Config $config -Tool pg_dump -Arguments "-d $dbName -Fc --snapshot=$snapshot -f `"$dump`"" | Out-Null
      }
      $session.Query('COMMIT;') | Out-Null
    } finally { $session.Close() }

    $keyHash = Get-DrishtiVaultKeyHash -Config $config
    $keyCopy = $null
    # The key folder: checked before the dump (above); made locked here when it is missing.
    if (($IncludeVaultKey -or $IncludeConfig) -and -not (Test-Path -LiteralPath $keyDir)) { Set-DrishtiAcl -Path $keyDir }
    if ($IncludeVaultKey) {
      $vk = $config.VaultKey
      if ($vk.Mode -eq 'None') { throw 'VaultKey.Mode is None: the root key cannot be copied from here (hosted project: the platform keeps it).' }
      $keyCopy = Join-Path $keyDir "vault-root-$stamp.key"
      # Re-review 3 m-d: never into a file that exists already (somebody may have planted it under the predictable name).
      if (Test-Path -LiteralPath $keyCopy) { throw "Refused: $keyCopy exists already; this backup did not make it. Look at it. The Vault root key was not copied." }
      if ($vk.Mode -eq 'ContainerFile') {
        & (Get-DrishtiTool -Config $config -Name docker) cp "$($db.Container):$($vk.Path)" $keyCopy
        if ($LASTEXITCODE -ne 0) { throw 'docker cp of the Vault root key failed.' }
      } else {
        # Created new (it fails if the name appeared meanwhile), never opened over an existing file.
        $src = [IO.File]::OpenRead($vk.Path)
        try {
          $dst = New-Object IO.FileStream($keyCopy, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
          try { $src.CopyTo($dst) } finally { $dst.Dispose() }
        } finally { $src.Dispose() }
      }
      Set-DrishtiAcl -Path $keyCopy -IsFile
      if ((Get-DrishtiFileSha256 -Path $keyCopy) -ne $keyHash) { throw 'The copy of the Vault root key does not match the key in use.' }
    }
    # The configuration (the services' env files hold their secrets): kept with the key copies, never with the dumps.
    $configCopy = $null
    if ($IncludeConfig) {
      $configCopy = Join-Path $keyDir "config-$stamp"
      if (Test-Path -LiteralPath $configCopy) { throw "Refused: $configCopy exists already; this backup did not make it. Look at it. The configuration was not copied." }
      Set-DrishtiAcl -Path $configCopy
      # Never through a junction or link in the configuration folder (re-review 3 nit): robocopy /XJ; the copies take the locked
      # folder's rules (robocopy does not copy security by default).
      Invoke-DrishtiCommand -FilePath $script:RobocopyExe -ArgumentList @($config.ConfigDir, $configCopy, '/E', '/XJ', '/NFL', '/NDL', '/NJH', '/NJS', '/NP') -Display "robocopy $($config.ConfigDir) -> $configCopy" -AllowExitCodes @(0, 1, 2, 3)
    }
    $manifest = [ordered]@{
      kind = 'drishti-backup'; version = 1; createdAt = (Get-Date).ToUniversalTime().ToString('o'); tag = $Tag; database = $dbName; serverVersion = $version
      migration = $migration; counts = $counts; dump = [ordered]@{ file = 'db.dump'; bytes = (Get-Item -LiteralPath $dump).Length; sha256 = (Get-DrishtiFileSha256 -Path $dump) }
      vaultKey = [ordered]@{ sha256 = $keyHash; copied = [bool]$keyCopy; copiedTo = $keyCopy; mode = $(if ($config.ContainsKey('VaultKey') -and $config.VaultKey) { $config.VaultKey.Mode } else { 'None' }) }
      config = [ordered]@{ copied = [bool]$configCopy; copiedTo = $configCopy }
    }
    $manifest | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $folder 'manifest.json') -Encoding UTF8
    Write-DrishtiStep -Kind ok -Message "backup written: $folder ($([math]::Round($manifest.dump.bytes / 1MB, 1)) MB, migration $migration, $($counts['public.cameras']) cameras, $($counts['vault.secrets']) Vault secrets)"
    if ($ResultPath) { @{ folder = $folder; manifest = $manifest } | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $ResultPath -Encoding UTF8 }
    # Final review C-I11: the Health page's "Last backup" (housekeeping_runs), for the live database only. DW-2 security round, item
    # 1: the backup login writes nothing (backup-login.sql), so the run is recorded through the app's own audited path:
    # public.backup_run_record as service_role (migration 20261021000072; audit row 'backup_recorded'): the API with web.env's
    # service_role key in Direct mode, psql as service_role on the Supabase stack. A failure only warns: the backup itself is good.
    $liveName = if ($db.ContainsKey('Name')) { [string]$db.Name } else { 'postgres' }
    if ($dbName -eq $liveName) {
      try {
        $call = Get-DrishtiBackupRecordCall -Config $config -Task $RecordAs -Folder (Split-Path -Leaf $folder) -DumpSha256 $manifest.dump.sha256 -DumpBytes $manifest.dump.bytes -Migration $migration
        if ($call.Kind -eq 'api') {
          $r = Invoke-RestMethod -Method Post -Uri $call.Url -Headers $call.Headers -ContentType 'application/json' -Body $call.Body -TimeoutSec 30 -UseBasicParsing
          Write-DrishtiStep -Kind ok -Message "recorded for the Health page as '$r' (through the API, audited as backup_recorded)"
        } elseif ($call.Kind -eq 'sql') {
          Invoke-DrishtiSql -Config $config -Database $dbName -Sql $call.Sql | Out-Null
          Write-DrishtiStep -Kind ok -Message "recorded for the Health page as '$RecordAs' (as service_role, audited as backup_recorded)"
        } else {
          Write-DrishtiStep -Kind warn -Message "the backup is good, but it could not be recorded for the Health page: $($call.Reason)"
        }
      } catch { Write-DrishtiStep -Kind warn -Message "the backup is good, but it could not be recorded for the Health page (is the API up, migration 20261021000072 applied?): $(Hide-DrishtiSecretText -Text $_.Exception.Message)" }
    }
  }
}

<#
  Keep: every backup younger than Days, and always the newest Keep whatever their age. Only folders this script made are ever
  considered: a plain folder (not a junction or link) named <yyyyMMdd-HHmmss>-<tag> whose manifest.json says kind drishti-backup; one
  that contains a reparse point anywhere is refused, never entered. -Nas (DW-2): the NAS copy, whose access rules the NAS team keeps
  (they are not checked here as the local folder's are).
#>
function Invoke-DrishtiBackupRetention {
  param([Parameter(Mandatory)][string]$Root, [int]$Days, [int]$Keep, [switch]$Nas)
  if (-not (Test-Path -LiteralPath $Root)) { return }
  if (-not $Nas) {
    $rootProblems = @(Test-DrishtiPathAcl -Path $Root -ReadAccounts $webReader -Secret -TrustOperator)
    if ($rootProblems.Count -gt 0) { throw "Retention refused: others may change or read the backup folder ($($rootProblems -join '; ')). Run drishti-services.ps1 -Action RepairAcl." }
  }
  # Read only: one record per folder of the backup folder (never entering a link), then the pure decision (Get-DrishtiRetentionPlan).
  $folders = @()
  foreach ($e in [IO.Directory]::GetDirectories($Root)) {
    $name = [IO.Path]::GetFileName($e)
    $isReparse = [bool]([IO.File]::GetAttributes($e) -band [IO.FileAttributes]::ReparsePoint)
    $kind = $null
    $below = $false
    if (-not $isReparse -and $name -match '^\d{8}-\d{6}-[a-z0-9-]+$') {
      $m = Join-Path $e 'manifest.json'
      if ([IO.File]::Exists($m) -and -not ([IO.File]::GetAttributes($m) -band [IO.FileAttributes]::ReparsePoint)) {
        try { $kind = (Get-Content -LiteralPath $m -Raw | ConvertFrom-Json).kind } catch { $kind = $null }
      }
      if ($kind -eq 'drishti-backup') { $below = Test-DrishtiHasReparsePoint -Path $e }
    }
    $folders += [pscustomobject]@{ Name = $name; IsReparse = $isReparse; ManifestKind = $kind; HasReparseBelow = $below }
  }
  $where = if ($Nas) { 'on the NAS' } else { '' }
  foreach ($d in (Get-DrishtiRetentionPlan -Folders $folders -Days $Days -Keep $Keep -Now (Get-Date))) {
    $path = Join-Path $Root $d.Name
    if ($d.Action -eq 'skip-link') { Write-DrishtiStep -Kind warn -Message "skipped $($d.Name) ${where}: a junction or link, not a backup"; continue }
    if ($d.Action -eq 'keep-link') { Write-DrishtiStep -Kind warn -Message "kept ${path}: it contains a junction or link (not made by this script; look at it by hand)"; continue }
    if ($d.Action -ne 'remove') { continue }
    if ($dry) { Write-DrishtiStep -Kind plan -Message "would remove the old backup $path (older than $Days days, beyond the newest $Keep)"; continue }
    if ($PSCmdlet.ShouldProcess($path, 'remove old backup')) {
      & $script:CmdExe /d /c "rmdir /s /q `"$path`"" | Out-Host
      if (Test-Path -LiteralPath $path) { Write-DrishtiStep -Kind warn -Message "could not remove $path" } else { Write-DrishtiStep -Message "removed the old backup $($d.Name) $where" }
    }
  }
}

# DW-2: the copy to the NAS (Nas.Path, e.g. \\10.0.0.25\ckapplications_data\CKDRISHTI_DATA): never the Vault root key or the
# configuration (they stay in KeyBackupDir). Fix R1: the dump ENCRYPTED (db.dump.enc) with manifest.json, never the plain dump. Fix R8:
# copied to <name>.partial, its SHA-256 checked ON the NAS, then renamed to the backup name: only a checked copy carries one, so the
# NAS retention (which counts backup names only) never keeps a broken copy instead of a good one.
# The account running this (the scheduled task's named account) must be able to write the share; nothing here stores its password.
if ($CopyToNas -and -not $RetentionOnly) {
  $nasTarget = Join-Path $nasRoot (Split-Path -Leaf $folder)
  $nasPartial = "$nasTarget.partial"
  $stage = Join-Path $root ".nas-$(Split-Path -Leaf $folder)"
  if ($dry) {
    Write-DrishtiStep -Kind plan -Message "would encrypt db.dump with $nasKeyFile (AES-256-CBC + HMAC-SHA256, encrypt-then-MAC) into $stage\db.dump.enc (a locked folder on this server); the NAS never receives the plain dump"
    Write-DrishtiStep -Kind plan -Message "would copy $folder to $nasTarget (robocopy, never through a link): db.dump.enc and manifest.json into $nasPartial, check the SHA-256 of db.dump.enc there, then rename it to $(Split-Path -Leaf $nasTarget); a failed copy is removed (or left as .partial, never counted by the retention)"
  } else {
    foreach ($t in @($nasTarget, $nasPartial, $stage)) { if (Test-Path -LiteralPath $t) { throw "$t exists already: it was not made by this backup. The local backup $folder is good; nothing was copied." } }
    try {
      Set-DrishtiAcl -Path $stage
      $enc = Join-Path $stage 'db.dump.enc'
      # Re-review RR1-N3: what a restore must be able to trust (the database, the date, the level, the folder's own name, the dump and
      # its row counts) is authenticated with the dump, inside db.dump.enc; manifest.json beside it is only a readable copy.
      $meta = [ordered]@{
        database = $manifest.database; createdAt = $manifest.createdAt; tag = $manifest.tag; migration = $manifest.migration
        folder = (Split-Path -Leaf $folder); serverVersion = $manifest.serverVersion; counts = $manifest.counts
        dump = [ordered]@{ file = 'db.dump'; bytes = $manifest.dump.bytes; sha256 = $manifest.dump.sha256 }; vaultKeySha256 = $manifest.vaultKey.sha256
      }
      Protect-DrishtiBackupFile -Source $dump -Destination $enc -Key $nasKey -Metadata $meta
      $encSha = Get-DrishtiFileSha256 -Path $enc
      $nasManifest = [ordered]@{}
      foreach ($k in $manifest.Keys) { $nasManifest[$k] = $manifest[$k] }
      $nasManifest['encryption'] = [ordered]@{ scheme = 'AES-256-CBC + HMAC-SHA256 (encrypt-then-MAC), DRBKENC2 (metadata authenticated)'; file = 'db.dump.enc'; bytes = (Get-Item -LiteralPath $enc).Length; sha256 = $encSha; keyId = $nasKey.Id }
      $nasManifest | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $stage 'manifest.json') -Encoding UTF8
      Write-DrishtiStep -Message "encrypted the dump for the NAS (key id $($nasKey.Id))"
      Invoke-DrishtiCommand -FilePath $script:RobocopyExe -ArgumentList @($stage, $nasPartial, '/E', '/XJ', '/COPY:DT', '/R:2', '/W:10', '/NFL', '/NDL', '/NJH', '/NJS', '/NP') -Display "robocopy $stage -> $nasPartial" -AllowExitCodes @(0, 1, 2, 3)
      if (Test-Path -LiteralPath (Join-Path $nasPartial 'db.dump')) { throw 'a plain db.dump reached the NAS' }
      $nasSha = Get-DrishtiFileSha256 -Path (Join-Path $nasPartial 'db.dump.enc')
      if ($nasSha -ne $encSha) { throw "the encrypted dump on the NAS has SHA-256 $nasSha, not $encSha" }
      if (-not (Test-Path -LiteralPath (Join-Path $nasPartial 'manifest.json'))) { throw 'manifest.json did not reach the NAS' }
      Rename-Item -LiteralPath $nasPartial -NewName (Split-Path -Leaf $nasTarget)
      Write-DrishtiStep -Kind ok -Message "copied to the NAS: $nasTarget (encrypted; the SHA-256 of db.dump.enc checked there)"
    } catch {
      $why = $_.Exception.Message
      if (Test-Path -LiteralPath $nasPartial) {
        & $script:CmdExe /d /c "rmdir /s /q `"$nasPartial`"" | Out-Null
        if (Test-Path -LiteralPath $nasPartial) { Write-DrishtiStep -Kind warn -Message "the failed copy $nasPartial could not be removed: it stays named .partial, which the retention never counts as a backup; remove it by hand" }
        else { Write-DrishtiStep -Message "removed the failed copy $nasPartial from the NAS" }
      }
      throw "The copy to the NAS failed: $why. The local backup $folder is good."
    } finally {
      if (Test-Path -LiteralPath $stage) { & $script:CmdExe /d /c "rmdir /s /q `"$stage`"" | Out-Null }
    }
  }
}

if ($ApplyRetention -or $RetentionOnly) {
  $days = 30; $keep = 7
  if ($config.ContainsKey('Retention')) { $days = [int]$config.Retention.Days; $keep = [int]$config.Retention.KeepAtLeast }
  Invoke-DrishtiBackupRetention -Root $root -Days $days -Keep $keep
  if ($CopyToNas) {
    $nasDays = if ($config.Nas.ContainsKey('Days')) { [int]$config.Nas.Days } else { $days }
    $nasKeep = if ($config.Nas.ContainsKey('KeepAtLeast')) { [int]$config.Nas.KeepAtLeast } else { $keep }
    if ($dry) { Write-DrishtiStep -Kind plan -Message "would apply the retention on $nasRoot (older than $nasDays days, beyond the newest $nasKeep)" }
    else { Invoke-DrishtiBackupRetention -Root $nasRoot -Days $nasDays -Keep $nasKeep -Nas }
  }
}
