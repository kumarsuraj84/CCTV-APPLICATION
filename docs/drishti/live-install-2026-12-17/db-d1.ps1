$ErrorActionPreference = 'Continue'
$bin='C:\Program Files\PostgreSQL\18\bin'; $keys='E:\DrishtiKeys'; $sql='C:\Windows\Temp\drishti-sql'
$rng=[Security.Cryptography.RandomNumberGenerator]::Create()
function New-Secret([int]$n){ $b=New-Object byte[] $n; $rng.GetBytes($b); ([Convert]::ToBase64String($b) -replace '[+/=]','x').Substring(0,$n) }
# role passwords: generated into Administrators-only files, never printed
foreach($r in 'ckdrishti_owner','drishti_auth_migrator','ckdrishti_backup'){ $f="$keys\$r.pwd"; if(-not(Test-Path $f)){ Set-Content $f (New-Secret 40) -NoNewline -Encoding ascii } }
$env:PGPASSWORD = (Get-Content "$keys\drishti-pg-postgres.pwd" -Raw)
$env:PGOPTIONS  = '-c event_triggers=off'
$psql = "$bin\psql.exe"; $c = @('-h','127.0.0.1','-p','5433','-U','postgres','-v','ON_ERROR_STOP=1')
& $psql @c -d postgres -v owner=ckdrishti_owner -v db=ckdrishti -v backup=ckdrishti_backup -v key_path='E:/DrishtiKeys/vault.key' -f "$sql\bootstrap.sql"
if($LASTEXITCODE -ne 0){ throw "bootstrap.sql failed ($LASTEXITCODE)" }
# passwords from the files, through stdin (not on a command line)
foreach($r in 'ckdrishti_owner','drishti_auth_migrator'){ $p = Get-Content "$keys\$r.pwd" -Raw; "ALTER ROLE $r PASSWORD '$p';" | & $psql @c -d postgres -q }
Remove-Item Env:PGPASSWORD
'D1 done'
