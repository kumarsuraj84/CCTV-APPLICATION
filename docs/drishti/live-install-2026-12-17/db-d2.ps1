$ErrorActionPreference = 'Continue'
$bin='C:\Program Files\PostgreSQL\18\bin'; $keys='E:\DrishtiKeys'; $sql='C:\Windows\Temp\drishti-sql'
$env:PGPASSWORD = (Get-Content "$keys\ckdrishti_owner.pwd" -Raw)
& "$bin\psql.exe" -h 127.0.0.1 -p 5433 -U ckdrishti_owner -d ckdrishti -v ON_ERROR_STOP=1 -q -f "$sql\bootstrap-owner.sql" 2>&1 | Where-Object { $_ -notmatch 'NOTICE' } | Select-Object -Last 8
"exit=$LASTEXITCODE"
Remove-Item Env:PGPASSWORD
$env:PGPASSWORD = (Get-Content "$keys\drishti-pg-postgres.pwd" -Raw)
& "$bin\psql.exe" -h 127.0.0.1 -p 5433 -U postgres -d postgres -At -c "select rolname||' login='||rolcanlogin||' bypassrls='||rolbypassrls from pg_roles where rolname !~ '^pg_' order by 1"
Remove-Item Env:PGPASSWORD
