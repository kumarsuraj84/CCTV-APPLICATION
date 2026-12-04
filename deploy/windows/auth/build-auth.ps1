<#
.SYNOPSIS
  CityKart Drishti: build Supabase Auth v2.197.0 for Windows (auth.exe) from the checked source zip, with the Windows patch (DW-2).

.DESCRIPTION
  Run on a BUILD computer by an administrator, with the owner's approval, never on the servers and never by the default tests (the
  owner's antivirus; tests/unit/auth-recipe.test.ts only reads this folder). It downloads nothing itself except Go modules: `go build`
  fetches the modules named in the source's go.sum from GoProxy (or uses an existing module cache), and `go mod verify` proves them
  against go.sum. The recipe and the expected hashes: README.md in this folder.
    1. Checks the source zip (v2.197.0.zip) and the Go toolchain (go1.27.4 windows/amd64).
    2. Unpacks the source into a NEW folder under -WorkDir, applies auth-v2.197.0-windows-reuseport.patch (git apply --check first).
    3. go vet ./cmd/, go build -trimpath (CGO off, GOTOOLCHAIN local, the version string -Version), go mod verify.
    4. Prints the SHA-256 of auth.exe and compares it with -ExpectedSha256 when given (exit code 1 when it differs).

.EXAMPLE
  .\build-auth.ps1 -SourceZip D:\approved\v2.197.0.zip -GoRoot D:\tools\go -GitExe 'C:\Program Files\Git\cmd\git.exe' -WorkDir D:\build\auth
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$SourceZip,
  [Parameter(Mandatory = $true)][string]$GoRoot,
  [Parameter(Mandatory = $true)][string]$GitExe,
  [Parameter(Mandatory = $true)][string]$WorkDir,
  [ValidatePattern('^[A-Za-z0-9._-]{1,64}$')][string]$Version = '2.197.0-win-proof',
  [string]$GoProxy = 'https://proxy.golang.org',
  [ValidatePattern('^([0-9a-f]{64})?$')][string]$ExpectedSha256 = ''
)

$ErrorActionPreference = 'Stop'
$SourceSha256 = '359a3235b3280e8c8c175559450a07b72249504edc55b266ab9be1776470526b'
$GoVersion = 'go1.27.4 windows/amd64'
$patch = Join-Path $PSScriptRoot 'auth-v2.197.0-windows-reuseport.patch'

$got = (Get-FileHash -LiteralPath $SourceZip -Algorithm SHA256).Hash.ToLowerInvariant()
if ($got -ne $SourceSha256) { throw "$SourceZip has SHA-256 $got, not $SourceSha256 (Supabase Auth v2.197.0 source, README.md)." }
$go = Join-Path $GoRoot 'bin\go.exe'
if (-not (Test-Path -LiteralPath $go)) { throw "$go is missing (unpack go1.27.4.windows-amd64.zip, README.md)." }
$gv = (& $go version)
if ($gv -notmatch [regex]::Escape($GoVersion)) { throw "The Go toolchain is '$gv', not $GoVersion." }

$root = [IO.Path]::GetFullPath($WorkDir)
$src = Join-Path $root 'src'
if (Test-Path -LiteralPath $src) { throw "$src exists already: use a new -WorkDir (the build always starts from the checked zip)." }
New-Item -ItemType Directory -Path $src -Force | Out-Null
Expand-Archive -LiteralPath $SourceZip -DestinationPath $src
$dir = Join-Path $src 'auth-2.197.0'
if (-not (Test-Path -LiteralPath (Join-Path $dir 'go.mod'))) { throw "$dir\go.mod is missing: the zip is not the v2.197.0 source archive." }

& $GitExe -C $dir apply --check $patch
if ($LASTEXITCODE -ne 0) { throw 'The patch does not apply to this source.' }
& $GitExe -C $dir apply $patch
if ($LASTEXITCODE -ne 0) { throw 'git apply failed.' }

# Everything the toolchain writes stays under -WorkDir (no user profile, no global settings).
foreach ($d in @('gopath', 'modcache', 'cache', 'tmp')) { New-Item -ItemType Directory -Path (Join-Path $root $d) -Force | Out-Null }
$env:GOROOT = $GoRoot
$env:GOPATH = Join-Path $root 'gopath'
$env:GOMODCACHE = Join-Path $root 'modcache'
$env:GOCACHE = Join-Path $root 'cache'
$env:GOTMPDIR = Join-Path $root 'tmp'
$env:GOTOOLCHAIN = 'local'
$env:CGO_ENABLED = '0'
$env:GOOS = 'windows'
$env:GOARCH = 'amd64'
$env:GOPROXY = $GoProxy
$env:GOFLAGS = '-mod=readonly'
$env:GOTELEMETRY = 'off'

$out = Join-Path $root 'auth.exe'
Push-Location -LiteralPath $dir
try {
  & $go vet ./cmd/
  if ($LASTEXITCODE -ne 0) { throw 'go vet ./cmd/ failed.' }
  & $go build -trimpath -ldflags "-X github.com/supabase/auth/internal/utilities.Version=$Version" -o $out .
  if ($LASTEXITCODE -ne 0) { throw 'go build failed.' }
  $verify = (& $go mod verify) -join ' '
  if ($LASTEXITCODE -ne 0 -or $verify -notmatch 'all modules verified') { throw "go mod verify: $verify" }
} finally { Pop-Location }

$sha = (Get-FileHash -LiteralPath $out -Algorithm SHA256).Hash.ToLowerInvariant()
Write-Host "auth.exe: $out"
Write-Host "  bytes   $((Get-Item -LiteralPath $out).Length)"
Write-Host "  sha256  $sha"
Write-Host "  version $((& $out version) -join ' ')"
if ($ExpectedSha256 -and $sha -ne $ExpectedSha256) {
  Write-Host "  NOT the expected $ExpectedSha256 (README.md: the build is not proven reproducible; pin the hash of the build you checked)."
  exit 1
}
