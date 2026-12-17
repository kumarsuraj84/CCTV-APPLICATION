$ErrorActionPreference='Continue'
$bin='C:\Program Files\PostgreSQL\18\bin'; $keys='E:\DrishtiKeys'; $in='C:\Windows\Temp\drishti-in'
$env:PGPASSWORD=(Get-Content "$keys\drishti-pg-postgres.pwd" -Raw); $env:PGOPTIONS='-c event_triggers=off'
foreach($r in 'authenticator','drishti_auth'){ $p=(Get-Content "$in\$r.pwd.tmp" -Raw); if([string]::IsNullOrEmpty($p)){ throw "empty password for $r" }; "ALTER ROLE $r PASSWORD '$p';" | & "$bin\psql.exe" -h 127.0.0.1 -p 5433 -U postgres -d postgres -q -v ON_ERROR_STOP=1; "$r exit=$LASTEXITCODE" }
Remove-Item Env:PGPASSWORD; Remove-Item $in -Recurse -Force; 'temp removed'
