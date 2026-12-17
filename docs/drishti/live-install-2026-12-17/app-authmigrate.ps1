$ErrorActionPreference='Continue'
$r='D:\Citykart_Applications\Citykart_Drishti_App'; $t="$r\config\relay"
try {
  $env:DRISHTI_AUTH_MIGRATOR_PASSWORD=(Get-Content "$t\drishti_auth_migrator.pwd" -Raw)
  $env:DRISHTI_DBA_PASSWORD=(Get-Content "$t\drishti-pg-postgres.pwd" -Raw)
  & "$r\scripts\drishti-services.ps1" -ConfigPath "$r\config\drishti.config.psd1" -Action AuthMigrate 2>&1 | Select-Object -Last 25
  "exit=$LASTEXITCODE"
} finally {
  Remove-Item Env:DRISHTI_AUTH_MIGRATOR_PASSWORD,Env:DRISHTI_DBA_PASSWORD -ErrorAction SilentlyContinue
  Remove-Item $t -Recurse -Force -ErrorAction SilentlyContinue
  'relay folder removed: ' + (-not (Test-Path $t))
}
