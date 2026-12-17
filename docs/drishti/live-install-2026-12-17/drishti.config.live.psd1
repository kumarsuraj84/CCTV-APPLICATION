# CityKart Drishti: the configuration for CityKart's servers (DW-2). DRAFT: nothing here has been run on a CityKart server yet.
# Copy to D:\Citykart_Applications\Citykart_Drishti_App\config\drishti.config.psd1 on the app server (10.0.1.98) and fill the <...>.
# A PowerShell data file: values only, no code, NO secret (passwords come from the variables named below, or the locked password
# file; each service's secrets are in its own env file under ConfigDir). Runbook: docs/drishti/runbooks/install-citykart.md.
@{
  InstallRoot = 'D:\Citykart_Applications\Citykart_Drishti_App'
  ConfigDir   = 'D:\Citykart_Applications\Citykart_Drishti_App\config'
  DataDir     = 'D:\Citykart_Applications\Citykart_Drishti_App\data'
  LogDir      = 'D:\Citykart_Applications\Citykart_Drishti_App\logs'
  LogMaxBytes = 10485760
  LogKeep     = 10
  # The local backups (the NAS copy is Nas.Path below). On the app server's own disk, Administrators only.
  BackupDir   = 'D:\Citykart_Applications\Citykart_Drishti_App\backups'

  NodeExe     = 'C:\Program Files\nodejs\node.exe'
  Go2rtcExe   = 'D:\Citykart_Applications\Citykart_Drishti_App\go2rtc\go2rtc.exe'
  GitExe      = 'C:\Program Files\Git\cmd\git.exe'
  # No DockerExe: there is no Docker on CityKart's servers.

  # The data API (PostgREST) and the sign-in service (Supabase Auth, Windows build) run here, beside the four Drishti services.
  # The existing Caddy of the app server (80/443, other applications) is NOT a Drishti service here: Drishti adds one import file to
  # it (deploy\windows\caddy\drishti.caddy; install-citykart.md). So no CaddyExe and no DrishtiProxy.
  Services     = @('DrishtiPostgrest', 'DrishtiAuth', 'DrishtiGo2rtc', 'DrishtiWorker', 'DrishtiGateway', 'DrishtiWeb')
  PostgrestExe = 'D:\Citykart_Applications\Citykart_Drishti_App\postgrest\postgrest.exe'
  AuthExe      = 'D:\Citykart_Applications\Citykart_Drishti_App\auth\auth.exe'
  # update.ps1 copies these files from ApprovedDir into InstallRoot (same relative path), each checked against its pin before and
  # after the copy; a missing or different file is refused before anything changes. The scripts download nothing: an administrator
  # puts the checked copies into ApprovedDir by hand (install-citykart.md step A4).
  DataServices = @{
    ApprovedDir = 'D:\Citykart_Applications\Citykart_Drishti_App\approved'
    Files = @(
      # PostgREST v16.4 for Windows (postgrest-v16.4-windows-x86-64.zip, SHA-256
      # 29a5b56e5a09b7168bb552ef14aa7ade40bf0a81dd0687cffa86610187b89d78, 15073226 bytes): the program inside it.
      @{ File = 'postgrest\postgrest.exe'; Sha256 = 'c4155000dfb0befb59215b65d61a621bbaea1515f36a6e758fc504c7ca0dcbee' }
      # libpq and the five DLLs it needs, from the bin folder of the EDB PostgreSQL 18.6 Windows x64 install on the database server (the same files the
      # PostgreSQL 18 client tools in PgBin use). A different PostgreSQL build has other hashes: pin those instead.
      @{ File = 'postgrest\libpq.dll'; Sha256 = '98d8e12f814ef539ded440195681c0163079dc5871d7fb278de051c2e2d4cba0' }
      @{ File = 'postgrest\libssl-3-x64.dll'; Sha256 = '0ac3d836a2fa84dee83bd06a4abfaf8ab7ded689420edc76febc185500e2d6e1' }
      @{ File = 'postgrest\libcrypto-3-x64.dll'; Sha256 = '54c0a88da398559c3daec198d7af8f020ff6fbeead38dbacd97d21ae920c3a00' }
      @{ File = 'postgrest\libintl-9.dll'; Sha256 = '1125ac8dc0c4f5c3ed4712e0d8ad29474099fcb55bb0e563a352ce9d03ef1d78' }
      @{ File = 'postgrest\libiconv-2.dll'; Sha256 = '6095b3fad19fff040aeae05865c28fdeb455526fca109c3216f6ca737af60249' }
      @{ File = 'postgrest\libwinpthread-1.dll'; Sha256 = 'ffe2d56375bb4e8bdee9037df6befc5016ddd8871d0d85027314dd5792f8fdc9' }
      # Supabase Auth v2.197.0, built for Windows by deploy\windows\auth\README.md. This is the PROOF build's hash
      # (docs/drishti/winpg-proof.md); a CityKart build is pinned with the hash of the build that was checked and approved.
      @{ File = 'auth\auth.exe'; Sha256 = '0d935fc253bba954b72a015ddffb0b7f623996ace9e1221a8f678916498f5d2d' }
    )
  }

  HealthUrl        = 'http://127.0.0.1:3230/api/health'
  VersionUrl       = 'http://127.0.0.1:3230/api/version'
  GatewayHealthUrl = 'http://127.0.0.1:3412/g/health'
  HealthTimeoutSec = 180
  KeepReleases     = 3

  # Drishti's own PostgreSQL 16+ instance on the database server (run by the DBA): deploy/windows/postgres/README.md.
  Database = @{
    Mode        = 'Direct'
    PgBin       = 'D:\Citykart_Applications\Citykart_Drishti_App\pgbin'
    Host        = '10.0.0.205'
    Port        = 5433
    Name        = 'ckdrishti'
    # DW-2 security round: TLS to the database server, its certificate and name (10.0.0.205) checked against this CA file
    # (sslmode=verify-full). The DBA gives the CA certificate (PEM; public, no key); gen-secrets --db-ca-file puts the same path into
    # postgrest.env and auth.env. drishti-services.ps1 -Action RepairAcl lets the data services read it.
    CaFile      = 'D:\Citykart_Applications\Citykart_Drishti_App\config\db-ca.crt'
    # The client tools' login (backup.ps1, the update's checks): the backup login of deploy/windows/postgres/backup-login.sql.
    User        = 'ckdrishti_backup'
    PasswordEnv = 'DRISHTI_BACKUP_PASSWORD'
    # The scheduled backup's password (no person sets a variable there): a libpq password file, Administrators and SYSTEM only.
    PassFile    = 'D:\Citykart_Applications\Citykart_Drishti_App\config\backup.pgpass'
    # The migrations' login: the database owner (the runner refuses any other); its password in its own variable.
    MigrateUser        = 'ckdrishti_owner'
    MigratePasswordEnv = 'DRISHTI_OWNER_PASSWORD'
    # A restore is a superuser task (the DBA's login, its password in the DBA's own session only). Every superuser call of the
    # scripts runs with PGOPTIONS='-c event_triggers=off' (never the owner's or the services' logins).
    RestoreUser        = 'postgres'
    RestorePasswordEnv = 'DRISHTI_DBA_PASSWORD'
  }
  MigrationMode = 'Runner'

  # The Vault root key file lives on the database server (vault.sql; readable by the PostgreSQL service only). It cannot be reached from
  # here: the DBA backs it up there, encrypted, never into a dump folder or onto the dump share (deployment-citykart.md section 6).
  VaultKey = @{ Mode = 'None' }

  Retention = @{ Days = 14; KeepAtLeast = 7 }
  # The NAS copy of each nightly backup (dumps and manifests only). The scheduled task's account must be able to write the share.
  # Fix round 1 (R1): encrypted before it leaves this server, with EncryptionKeyFile (backup.ps1 -CreateEncryptionKey; its offline copy
  # goes with the Vault key's offline copy, never with the dumps or on the NAS).
  Nas = @{ Path = '\\10.0.0.25\ckapplications_data\CKDRISHTI_DATA'; Days = 90; KeepAtLeast = 14; EncryptionKeyFile = 'D:\Citykart_Applications\Citykart_Drishti_App\config\backup-nas.key' }
}
