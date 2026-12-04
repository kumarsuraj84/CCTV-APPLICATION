# CityKart Drishti: configuration of the Windows deployment scripts (P5.4). Copy to C:\Drishti\config\drishti.config.psd1 and adjust.
# A PowerShell data file: values only, no code. It holds NO secret: the database password is read from the environment variable named
# in Database.PasswordEnv (Direct mode) and each service's secrets are in its own env file under ConfigDir (made by
# `node scripts/gen-secrets.mjs --production --out-dir C:\Drishti\config`). Runbook: docs/drishti/runbooks/windows-services.md.
@{
  # Where releases, the service host and the per-service host files live (app\releases\<build>, app\current, bin, services).
  InstallRoot = 'C:\Drishti'
  # web.env, worker.env, gateway.env, go2rtc.env, go2rtc.yaml: each readable by its own service account and the Administrators only.
  ConfigDir   = 'C:\Drishti\config'
  DataDir     = 'C:\Drishti\data'
  # One folder per service (DrishtiWeb, DrishtiWorker, DrishtiGateway, DrishtiGo2rtc); each log rolls at LogMaxBytes, LogKeep kept.
  LogDir      = 'C:\Drishti\logs'
  LogMaxBytes = 10485760
  LogKeep     = 10
  BackupDir   = 'D:\DrishtiBackups'

  # Node.js 20 or later (the same major version the release was built with).
  NodeExe     = 'C:\Program Files\nodejs\node.exe'
  # go2rtc for Windows (amd64), the pinned version (1.9.9), downloaded with the owner's approval; its hash checked. Copy it into
  # this folder only AFTER drishti-services.ps1 -Action Install has made and locked it (review N-1: never into a folder made before).
  Go2rtcExe   = 'C:\Drishti\go2rtc\go2rtc.exe'
  # Review M-new-6: the programs that are not part of Windows, by full path (the nightly SYSTEM task never looks them up on PATH).
  # npm and npx are taken from NodeExe's folder.
  DockerExe   = 'C:\Program Files\Docker\Docker\resources\bin\docker.exe'
  GitExe      = 'C:\Program Files\Git\cmd\git.exe'

  # Which services this computer runs (all four on a single server).
  Services    = @('DrishtiGo2rtc', 'DrishtiWorker', 'DrishtiGateway', 'DrishtiWeb')

  # DW-2: a PLAIN PostgreSQL server (no Supabase stack: MigrationMode 'Runner' below) also needs the data API and the sign-in service
  # on this computer, as services DrishtiPostgrest and DrishtiAuth (add them to Services). Their settings and secrets are in
  # postgrest.env and auth.env (node scripts/gen-secrets.mjs --production --data-services). The programs are copied in by update.ps1
  # from ApprovedDir (where an administrator put the checked copies; the scripts download nothing), each file pinned by SHA-256.
  # Full example: drishti.config.citykart.example.psd1; build of auth.exe: deploy\windows\auth\README.md.
  # PostgrestExe = 'C:\Drishti\postgrest\postgrest.exe'
  # AuthExe      = 'C:\Drishti\auth\auth.exe'
  # DataServices = @{
  #   ApprovedDir = 'C:\Drishti\approved'
  #   Files = @(
  #     @{ File = 'postgrest\postgrest.exe'; Sha256 = 'c4155000dfb0befb59215b65d61a621bbaea1515f36a6e758fc504c7ca0dcbee' }
  #     @{ File = 'postgrest\libpq.dll'; Sha256 = '66859f7f4b0eeb5ce50b7df8aaabb0b92c2073f584f49f15a3101f5fba167113' }
  #     # ... the five other DLLs and auth.exe: see drishti.config.citykart.example.psd1
  #   )
  # }
  # Optional: a named account per service instead of the default virtual account "NT SERVICE\<name>" (for example a gMSA in the domain:
  # 'CITYKART\svc-drishti-web$'). Leave out to use the virtual accounts (recommended: nothing to create, no password).
  # Accounts  = @{ DrishtiWeb = 'CITYKART\svc-drishti-web$' }

  HealthUrl        = 'http://127.0.0.1:3212/api/health'
  VersionUrl       = 'http://127.0.0.1:3212/api/version'
  GatewayHealthUrl = 'http://127.0.0.1:3412/g/health'
  HealthTimeoutSec = 180
  # Releases kept under app\releases after a good update (the current one and the ones before it, for a quick roll back).
  KeepReleases     = 3

  # The database server (review M-13: the pair with MigrationMode below is checked by install and update, which refuse one that
  # does not fit).
  #   Container: a self-hosted Supabase stack in Docker on this computer: client tools run inside the database container as a
  #              superuser (supabase_admin), and the Vault root key is read from the container. Production: with MigrationMode 'DbUrl'.
  #   Direct:    a PostgreSQL server reached over the network with the client tools of PgBin; the password comes from the environment
  #              variable named in PasswordEnv (set it in the session that runs the script; never write it here).
  Database = @{
    Mode      = 'Container'
    # Container mode: the database container and the superuser its client tools run as (no password: docker exec inside the container).
    Container = 'supabase_db_drishti'
    User      = 'supabase_admin'
    Name      = 'postgres'
    # Direct mode (all client tools) AND MigrationMode 'DbUrl' (in either mode): where the server listens and which account applies the
    # migrations. The password is NEVER here: it is read from the environment variable named in PasswordEnv and handed to each client
    # program as PGPASSWORD in its own environment only (never on a command line, review I-2).
    PgBin       = 'C:\Program Files\PostgreSQL\17\bin'
    Host        = '127.0.0.1'
    Port        = 5432
    MigrateUser = 'postgres'
    PasswordEnv = 'DRISHTI_DB_PASSWORD'
    # DW-2 (Direct mode), all optional:
    #   MigratePasswordEnv  the variable with MigrateUser's password when User (the client tools' login, e.g. a backup login) is
    #                       another login; without it PasswordEnv is used for both.
    #   PassFile            a libpq password file (host:port:db:user:password) in the locked ConfigDir, for the scheduled backup
    #                       (no person sets a variable there); used when the PasswordEnv variable is not set.
    #   RestoreUser / RestorePasswordEnv  the superuser login restore.ps1 uses (a restore is a superuser task on plain PostgreSQL).
    #                       restore.ps1 and update.ps1's checks run it with PGOPTIONS='-c event_triggers=off' (PostgreSQL 17+).
    #   CaFile              DW-2 security round: the CA file (PEM) that signed the database server's certificate. Every client tool
    #                       then connects with sslmode=verify-full (TLS, the server's certificate and name checked); the data services'
    #                       addresses get it from gen-secrets --db-ca-file. Needed when Host is not this machine (the scripts refuse
    #                       a remote Direct server without it); not used in Container mode.
    #   VaultKeyPath        the path of the Vault root key file on the database server (as given to bootstrap.sql); restore.ps1 reads
    #                       it from vault._key() when this is not set.
  }
  # Migrations (review M-13). The pairs:
  #   Container + 'DbUrl'   production, a self-hosted Supabase in Docker here (this example).
  #   Direct    + 'DbUrl'   production, PostgreSQL elsewhere.
  #   Direct    + 'Runner'  production, a PLAIN PostgreSQL server without the Supabase stack (DW-1; CityKart: Drishti's own instance
  #                         on 10.0.0.205, database ckdrishti, deploy/windows/postgres/README.md): the release's
  #                         scripts\db-migrate.mjs applies the migrations as MigrateUser (the database owner, e.g. ckdrishti_owner) with
  #                         PgBin's psql.exe; it refuses a gap, a file out of order or a changed file before anything changes.
  #   Container + 'Local'   the Supabase CLI's own local stack ("supabase start"), which is SEEDED for tests (supabase/seed.sql turns
  #                         the test fixture switch on): a TEST server only, and only with TestServer = $true below.
  #   Direct    + 'Local'   refused.
  # 'DbUrl': npx supabase migration up --db-url postgresql://<MigrateUser>@<Host>:<Port>/<Name>, the password from PasswordEnv as
  # PGPASSWORD of that one program. Set $env:DRISHTI_DB_PASSWORD in the session first.
  MigrationMode = 'DbUrl'
  # TestServer = $true   # only on a test server running the CLI's local stack (MigrationMode 'Local')

  # The Vault root key (supabase_vault: every NVR password is encrypted with keys derived from it; a dump holds the ciphertext only).
  #   ContainerFile: copy it from the database container (Path inside the container).
  #   File:          copy it from this computer (self-hosted Postgres with the key file on disk).
  #   None:          not reachable from here (a hosted project: the platform keeps it; restore only into the same project).
  VaultKey = @{
    Mode = 'ContainerFile'
    Path = '/etc/postgresql-custom/pgsodium_root.key'
    # Where the copy goes: NOT the backup folder of the dumps, nor inside it (refused; review M-8); created Administrators-only before
    # anything is copied. A second disk of the server is a first step only: the off-server copy must be ENCRYPTED (the key and the
    # dumps both: the dumps hold the GoTrue two-step secrets and refresh tokens too) and kept apart from the dumps.
    KeyBackupDir = 'E:\DrishtiKeys'
  }

  # Backups: every night (scheduled task, runbook backup-restore.md) and before every update. Kept RetentionDays, never fewer than
  # KeepAtLeast (the newest ones), whatever their age.
  Retention = @{ Days = 30; KeepAtLeast = 7 }
  # DW-2: backup.ps1 -CopyToNas copies each new backup (dump and manifest only) to this share and checks it there; -ApplyRetention
  # applies Days / KeepAtLeast there too. The account of the scheduled task must be able to write it (backup-restore.md).
  # Fix round 1 (R1): the NAS copy is ENCRYPTED with EncryptionKeyFile (made once with backup.ps1 -CreateEncryptionKey, in the locked
  # ConfigDir; its offline copy kept with the Vault key's, never with the dumps or on the NAS); restore.ps1 decrypts it.
  # Nas = @{ Path = '\\nas\share\DRISHTI_DATA'; Days = 90; KeepAtLeast = 14; EncryptionKeyFile = 'C:\Drishti\config\backup-nas.key' }
}
