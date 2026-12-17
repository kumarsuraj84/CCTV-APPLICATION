$ErrorActionPreference = 'Stop'
$bin   = 'C:\Program Files\PostgreSQL\18\bin'
$data  = 'D:\POSTGRESQL_DRISHTI_DB'
$keys  = 'E:\DrishtiKeys'
$svc   = 'postgresql-drishti-18'
$port  = 5433
$stage = 'C:\Windows\Temp\drishti-tls-stage'
# ---- pre-checks (nothing changed yet)
if (Test-Path $data) { throw "$data already exists" }
if (Get-Service $svc -ErrorAction SilentlyContinue) { throw "service $svc already exists" }
if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) { throw "port $port is in use" }
foreach ($f in 'pg-server.crt','pg-server.key') { if (-not (Test-Path "$stage\$f")) { throw "missing $stage\$f" } }
# ---- keys folder: Administrators and SYSTEM only; NETWORK SERVICE may read the tls folder and the vault key file
New-Item -ItemType Directory -Path $keys -Force | Out-Null
icacls $keys /inheritance:r /grant:r 'BUILTIN\Administrators:(OI)(CI)F' 'NT AUTHORITY\SYSTEM:(OI)(CI)F' | Out-Null
New-Item -ItemType Directory -Path "$keys\tls" -Force | Out-Null
Copy-Item "$stage\pg-server.crt" "$keys\tls\server.crt"; Copy-Item "$stage\pg-server.key" "$keys\tls\server.key"
icacls "$keys\tls" /grant:r 'NT AUTHORITY\NETWORK SERVICE:(OI)(CI)R' | Out-Null
Remove-Item $stage -Recurse -Force
# ---- superuser password: random, written to a locked file, never printed
$rng = [Security.Cryptography.RandomNumberGenerator]::Create()
function New-Secret([int]$n) { $b = New-Object byte[] $n; $rng.GetBytes($b); ([Convert]::ToBase64String($b) -replace '[+/=]','x').Substring(0,$n) }
$pwFile = "$keys\drishti-pg-postgres.pwd"
Set-Content -Path $pwFile -Value (New-Secret 40) -NoNewline -Encoding ascii
# initdb runs with a restricted token (no Administrators group): the account itself must be able to read the file
icacls $pwFile /grant:r "$(whoami):R" | Out-Null
# ---- Vault root key (64 hex characters), readable by the PostgreSQL service account
$kb = New-Object byte[] 32; $rng.GetBytes($kb)
Set-Content -Path "$keys\vault.key" -Value (($kb | ForEach-Object { $_.ToString('x2') }) -join '') -NoNewline -Encoding ascii
icacls "$keys\vault.key" /grant:r 'NT AUTHORITY\NETWORK SERVICE:R' | Out-Null
# ---- initdb
New-Item -ItemType Directory -Path $data | Out-Null
# initdb runs with a restricted token: the account itself needs full control (incl. changing permissions) of the new folder
icacls $data /grant "$(whoami):(OI)(CI)F" | Out-Null
& "$bin\initdb.exe" -D $data -U postgres --pwfile=$pwFile --auth-local=scram-sha-256 --auth-host=scram-sha-256 -E UTF8 --locale-provider=builtin --builtin-locale=C.UTF-8 --locale=C | Out-Null
if ($LASTEXITCODE -ne 0) { throw "initdb failed ($LASTEXITCODE)" }
# ---- configuration
$conf = @"

# --- CityKart Drishti's own instance (set by the install, 2026-12-17)
port = $port
listen_addresses = '10.0.0.205,127.0.0.1'
max_connections = 100
ssl = on
ssl_cert_file = 'E:/DrishtiKeys/tls/server.crt'
ssl_key_file = 'E:/DrishtiKeys/tls/server.key'
ssl_min_protocol_version = 'TLSv1.2'
password_encryption = 'scram-sha-256'
shared_buffers = 1GB
effective_cache_size = 4GB
work_mem = 8MB
maintenance_work_mem = 256MB
logging_collector = on
log_directory = 'log'
log_filename = 'postgresql-%Y-%m-%d.log'
log_rotation_age = 1d
log_min_error_statement = error
log_timezone = 'Asia/Kolkata'
timezone = 'Asia/Kolkata'
"@
Add-Content -Path "$data\postgresql.conf" -Value $conf -Encoding ascii
$hba = @"
# TYPE  DATABASE        USER                 ADDRESS         METHOD
local   all             all                                  scram-sha-256
host    all             all                  127.0.0.1/32    scram-sha-256
host    all             all                  ::1/128         scram-sha-256
# the app server only, with TLS (install-citykart.md D0)
hostssl ckdrishti       ckdrishti_owner,authenticator,drishti_auth,drishti_auth_migrator,ckdrishti_backup  10.0.1.98/32  scram-sha-256
hostssl all             postgres             10.0.1.98/32    scram-sha-256
"@
Set-Content -Path "$data\pg_hba.conf" -Value $hba -Encoding ascii
# ---- data folder: the service account (same as the shared instance)
icacls $data /grant 'NT AUTHORITY\NETWORK SERVICE:(OI)(CI)F' | Out-Null
# ---- service and firewall (5433 from the app server only)
& "$bin\pg_ctl.exe" register -N $svc -D $data -S auto -U 'NT AUTHORITY\NetworkService' | Out-Null
if ($LASTEXITCODE -ne 0) { throw "pg_ctl register failed" }
New-NetFirewallRule -DisplayName 'Drishti PostgreSQL 5433 from the app server' -Direction Inbound -Protocol TCP -LocalPort $port -RemoteAddress 10.0.1.98 -Action Allow -Profile Any | Out-Null
Start-Service $svc
Start-Sleep 5
(Get-Service $svc).Status
(Get-NetTCPConnection -LocalPort $port -State Listen | Select-Object -First 1 | ForEach-Object { 'listening ' + $_.LocalAddress + ':' + $_.LocalPort })
& "$bin\pg_isready.exe" -h 127.0.0.1 -p $port
