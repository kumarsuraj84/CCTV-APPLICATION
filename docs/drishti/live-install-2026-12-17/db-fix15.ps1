$ErrorActionPreference='Continue'
$bin='C:\Program Files\PostgreSQL\18\bin'
$env:PGPASSWORD=(Get-Content 'E:\DrishtiKeys\drishti-pg-postgres.pwd' -Raw)
& "$bin\psql.exe" -h 127.0.0.1 -p 5433 -U postgres -d postgres -X -q -c "ALTER SYSTEM SET log_parameter_max_length = 0" -c "SELECT pg_reload_conf()" -At
Start-Sleep 2
$env:PGOPTIONS='-c event_triggers=off'
& "$bin\psql.exe" -h 127.0.0.1 -p 5433 -U postgres -d ckdrishti -X -v owner=ckdrishti_owner -v backup=ckdrishti_backup -f C:\Windows\Temp\drishti-sql\check.sql 2>&1 | Where-Object { $_ -match 'FAIL|RESULT|checks failed' } | ForEach-Object { $_.Substring(0,[Math]::Min(200,$_.Length)) }
Remove-Item Env:PGPASSWORD
