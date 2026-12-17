$ErrorActionPreference='Continue'
$bin='C:\Program Files\PostgreSQL\18\bin'; $keys='E:\DrishtiKeys'; $sql='C:\Windows\Temp\drishti-sql'
$env:PGPASSWORD=(Get-Content "$keys\drishti-pg-postgres.pwd" -Raw); $env:PGOPTIONS='-c event_triggers=off'
$c=@('-h','127.0.0.1','-p','5433','-U','postgres','-d','ckdrishti','-X','-v','ON_ERROR_STOP=1')
# D5 done
& "$bin\psql.exe" @c -v owner=ckdrishti_owner -v backup=ckdrishti_backup -f "$sql\check.sql" 2>&1 | Where-Object { $_ -notmatch 'NOTICE' } | Where-Object { $_ -match 'FAIL|warn|WARN' } | Select-Object -First 12
"D6 exit=$LASTEXITCODE"
Remove-Item Env:PGPASSWORD
