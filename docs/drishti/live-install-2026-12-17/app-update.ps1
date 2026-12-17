param([switch]$Dry)
$ErrorActionPreference='Continue'
$r='D:\Citykart_Applications\Citykart_Drishti_App'; $t="$r\config\relay"
try {
  $env:DRISHTI_DBA_PASSWORD=(Get-Content "$t\drishti-pg-postgres.pwd" -Raw)
  $env:DRISHTI_OWNER_PASSWORD=(Get-Content "$t\ckdrishti_owner.pwd" -Raw)
  $env:DRISHTI_AUTH_MIGRATOR_PASSWORD=(Get-Content "$t\drishti_auth_migrator.pwd" -Raw)
  $env:DRISHTI_BACKUP_PASSWORD=(Get-Content "$t\ckdrishti_backup.pwd" -Raw)
  $env:NODE_OPTIONS='--max-old-space-size=3072'
  (Get-Process -Id $PID).PriorityClass='BelowNormal'
  $a=@{ ConfigPath="$r\config\drishti.config.psd1"; SourcePath="$r\incoming\3209170" }; if($Dry){ $a.DryRun=$true }
  Start-Transcript -Path "$r\update-last.log" -Force | Out-Null
  try { & "$r\scripts\update.ps1" @a } catch { 'ERROR: ' + $_.Exception.Message; $_.ScriptStackTrace }
  Stop-Transcript | Out-Null
  "exit=$LASTEXITCODE"
} finally {
  Remove-Item Env:DRISHTI_BACKUP_PASSWORD,Env:DRISHTI_DBA_PASSWORD,Env:DRISHTI_OWNER_PASSWORD,Env:DRISHTI_AUTH_MIGRATOR_PASSWORD -ErrorAction SilentlyContinue
  if(-not $Dry){ Remove-Item $t -Recurse -Force -ErrorAction SilentlyContinue }
}
schtasks /Delete /TN DrishtiFirstUpdate /F 2>$null | Out-Null
Add-Content "$r\update-last.log" "WRAPPER-FINISHED"
