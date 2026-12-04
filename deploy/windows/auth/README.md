# Supabase Auth for Windows: the build recipe (DW-2)

DRAFT. Supabase publishes Auth (GoTrue) for Linux only. Drishti's sign-in service on CityKart's app server (the Windows service
DrishtiAuth, `deploy/windows/drishti-services.ps1`) runs a Windows build of the same source with one small patch. The build was
proved on the developer PC on 2026-11-26 (`docs/drishti/winpg-proof.md` sections 2 and 5): sign-in, two-step codes and the
integration suite ran against it. Nothing here has run on a CityKart server.

## Inputs (pinned)

| What | Value |
| --- | --- |
| Source | Supabase Auth **v2.197.0**, the GitHub source archive `https://github.com/supabase/auth/archive/refs/tags/v2.197.0.zip` (file name `v2.197.0.zip`, top folder `auth-2.197.0`) |
| Source zip | 1029262 bytes, SHA-256 `359a3235b3280e8c8c175559450a07b72249504edc55b266ab9be1776470526b` (Supabase publishes no hash for the archive: this is the hash of the copy the proof used) |
| Go | **go1.27.4** windows/amd64, `go1.27.4.windows-amd64.zip`: 79077744 bytes, SHA-256 `178ab98950ac69ab25069307dc6ade79f3816e414cce95b4da166a115cde1e7e` (check it against https://go.dev/dl/) |
| Patch | `auth-v2.197.0-windows-reuseport.patch` (this folder; LF line ends, `.gitattributes`) |
| Go modules | as pinned by the source's `go.sum`; fetched from `https://proxy.golang.org` (or an existing module cache) and proved by `go mod verify` |

## The patch

Upstream `cmd/serve_cmd.go` opens its listener with `SO_REUSEPORT` through `golang.org/x/sys/unix`, which does not exist on Windows
(`undefined: unix.SetsockoptInt`, `unix.SO_REUSEPORT`). The patch changes three lines of that file (the `unix` import and its blank
line go; the `SetsockoptInt` call becomes `serr = setReusePort(fd)`) and adds two small files: `cmd/reuseport_unix.go`
(`//go:build !windows`: the upstream call, unchanged) and `cmd/reuseport_windows.go` (`//go:build windows`: returns nil, so the
listener is opened without the option). One Auth process per port runs on the server, so `SO_REUSEPORT` has no use there. Nothing else
in Auth changes.

Check it before building: `git apply --check auth-v2.197.0-windows-reuseport.patch` in the unpacked `auth-2.197.0` folder.

## The build

`build-auth.ps1` (this folder) does these steps on a build computer, never on the servers and never in the default tests:

```powershell
# in the unpacked and patched auth-2.197.0 folder; GOROOT = the unpacked Go 1.27.4; GOPATH, GOMODCACHE, GOCACHE, GOTMPDIR in a work folder
$env:GOTOOLCHAIN = 'local'; $env:CGO_ENABLED = '0'; $env:GOOS = 'windows'; $env:GOARCH = 'amd64'
$env:GOPROXY = 'https://proxy.golang.org'; $env:GOFLAGS = '-mod=readonly'; $env:GOTELEMETRY = 'off'
go vet ./cmd/
go build -trimpath -ldflags "-X github.com/supabase/auth/internal/utilities.Version=2.197.0-win-proof" -o auth.exe .
go mod verify          # must print: all modules verified
.\auth.exe version     # 2.197.0-win-proof
```

```powershell
.\build-auth.ps1 -SourceZip D:\approved\v2.197.0.zip -GoRoot D:\tools\go -GitExe 'C:\Program Files\Git\cmd\git.exe' -WorkDir D:\build\auth-1 `
  -ExpectedSha256 0d935fc253bba954b72a015ddffb0b7f623996ace9e1221a8f678916498f5d2d
```

## The output

The proof's build: `auth.exe`, 53875712 bytes, SHA-256 `0d935fc253bba954b72a015ddffb0b7f623996ace9e1221a8f678916498f5d2d`,
`auth.exe version` = `2.197.0-win-proof`.

**Reproducible: not proven.** The build uses `-trimpath`, no cgo, a fixed toolchain (`GOTOOLCHAIN=local`), modules fixed by
`go.sum` and a fixed version string, so the same inputs should give the same bytes; but the proof's unpacked source and zips were
removed before DW-2, and DW-2 downloads nothing, so the build was not repeated to compare. Changing anything (the version string,
the patch text including its comments, the Go version) changes the hash. So:

- whoever builds for CityKart runs `build-auth.ps1` with `-ExpectedSha256` as above: the same hash proves the build reproduces the
  proof's; a different one is not an error by itself, but that build must then be the one that is tested and approved;
- the approved hash goes into `DataServices.Files` of the configuration (`deploy/windows/drishti.config.citykart.example.psd1`,
  `auth\auth.exe`), and update.ps1 refuses any other file.

## Where it runs

`auth.exe serve` as the Windows service DrishtiAuth (loopback, port 3222), its settings in `auth.env` (made by
`node scripts/gen-secrets.mjs --production --data-services`); `auth.exe migrate` (Auth's own tables in the `auth` schema; the
migrations are built into the program) through `drishti-services.ps1 -Action AuthMigrate`, which then runs
`deploy/windows/postgres/bootstrap-owner-after-auth.sql` as the database owner. The DBA steps that come first (the `drishti_auth`
login, the `auth` schema): `deploy/windows/postgres/README.md`. The whole order: `docs/drishti/runbooks/install-citykart.md`.
