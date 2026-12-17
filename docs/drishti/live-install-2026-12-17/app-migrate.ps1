param([switch]$Dry)
$ErrorActionPreference='Continue'
$r='D:\Citykart_Applications\Citykart_Drishti_App'; $t="$r\config\relay"
try {
  $env:PGHOST='10.0.0.205'; $env:PGPORT='5433'; $env:PGUSER='ckdrishti_owner'; $env:PGDATABASE='ckdrishti'
  $env:PGSSLMODE='verify-full'; $env:PGSSLROOTCERT="$r\config\db-ca.crt"
  $env:PGPASSWORD=(Get-Content "$t\ckdrishti_owner.pwd" -Raw)
  Set-Location "$r\incoming\3209170"
  $a=@('scripts\db-migrate.mjs','--psql',"$r\pgbin\psql.exe"); if($Dry){ $a+='--dry-run' }
  & 'C:\Program Files\nodejs\node.exe' @a 2>&1 | Select-Object -Last 20
  "exit=$LASTEXITCODE"
} finally {
  Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
  if(-not $Dry){ } 
}
