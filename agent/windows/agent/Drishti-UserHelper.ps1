<#
.SYNOPSIS
  CityKart Drishti per-user helper (package W-1): applies the staged wallpaper / screensaver in THIS user's own session and
  reads it back. Runs with the user's own rights (no administrator rights, no password).

.DESCRIPTION
  Started by the registered task \Drishti\DrishtiUserHelper (Install-DrishtiAgent.ps1): at every sign-in of any user (future
  and new users included), at unlock and reconnect, and on demand by the SYSTEM agent for the sessions already open. It:
    1. Identifies the user by SID and the session by its id (never by an account name). It refuses to run as SYSTEM, as a
       service account or with an administrator token.
    2. Reads the local policy cache C:\ProgramData\Drishti\Agent\branding\policy.json (written by the SYSTEM agent; readable by
       Users, writable only by SYSTEM and the Administrators) and checks it (Test-DrishtiDesired).
    3. Leaves a locked or disconnected session alone (waiting_for_login; served at the next unlock or sign-in).
    4. Reads the Group Policy / MDM values that override these settings; a setting they own is never written (policy_conflict).
    5. Applies, when the rules say so (Get-DrishtiApplyDecision: default mode once per user, enforced mode with back-off and a
       hard stop), through the supported interface: SystemParametersInfo SPI_SETDESKWALLPAPER / SPI_SETSCREENSAVE* with
       SPIF_UPDATEINIFILE | SPIF_SENDCHANGE (refreshes the desktop without a reboot, a logoff or an Explorer restart), and only
       this user's own HKCU values: Control Panel\Desktop WallpaperStyle, TileWallpaper, SCRNSAVE.EXE. Nothing else is touched.
       A changed screensaver is never started: only its settings change; Windows starts it after the idle time.
    6. READS BACK in the same session (SPI_GETDESKWALLPAPER, SPI_GETSCREENSAVE*, the registry values) and writes one result file
       into C:\ProgramData\Drishti\Agent\results (each user may create files there but cannot read, change or delete anybody
       else's; the SYSTEM agent believes a file only when its owner is the SID it names).
  The Windows functions are declared at run time with System.Reflection.Emit (DefinePInvokeMethod): nothing is compiled, no
  file is written for it. UNVERIFIED until run on a Windows lab PC (tests/windows-lab/branding.lab.test.ts); in Constrained
  Language Mode (AppLocker / WDAC script rules) it stops with a logged reason and reports failed.

.NOTES
  PowerShell 5.1, plain ASCII. Started with -ExecutionPolicy RemoteSigned for this process only. No user password is asked for,
  read or stored; no other user's registry hive is opened.
#>
[CmdletBinding()]
param(
    [string]$DataRoot = (Join-Path $env:ProgramData 'Drishti\Agent')
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
. (Join-Path $PSScriptRoot 'Drishti.Agent.Common.ps1')
. (Join-Path $PSScriptRoot 'Drishti.Agent.Branding.ps1')

$bp = Get-DrishtiBrandingPaths -DataRoot $DataRoot
$SPI_GETDESKWALLPAPER = 0x0073
$SPI_SETDESKWALLPAPER = 0x0014
$SPI_GETSCREENSAVEACTIVE = 0x0010
$SPI_SETSCREENSAVEACTIVE = 0x0011
$SPI_GETSCREENSAVETIMEOUT = 0x000E
$SPI_SETSCREENSAVETIMEOUT = 0x000F
$SPI_GETSCREENSAVESECURE = 0x0076
$SPI_SETSCREENSAVESECURE = 0x0077
$SPIF_UPDATE_AND_SEND = 0x0003
$Desktop = 'HKCU:\Control Panel\Desktop'

# ---------------------------------------------------------------------------------------------------------------
# Who and where (by SID and session id only)
# ---------------------------------------------------------------------------------------------------------------
$me = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $me.User.Value
$sessionId = (Get-Process -Id $PID).SessionId
$principal = New-Object System.Security.Principal.WindowsPrincipal($me)
# Never as SYSTEM (its HKCU is nobody's desktop), never a service account, never with an administrator token.
if ($sid -eq 'S-1-5-18' -or $sid -notmatch $script:SidPattern) { exit 0 }
if (-not (Test-Path -LiteralPath $bp.Policy)) { exit 0 }
$elevated = $principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)

$stateDir = Join-Path $env:LOCALAPPDATA 'Drishti'
$statePath = Join-Path $stateDir 'branding-state.json'

function Write-DrishtiResult {
    param([string]$VersionId, [string]$State, [string]$Reason, [bool]$Drift, [int]$Attempts, $Readback)
    $kind = 'unknown'
    try {
        $sname = ''
        foreach ($l in @(& (Join-Path $env:SystemRoot 'System32\query.exe') session 2>$null)) { if ($l -match ('^\s*>?(\S+)\s+\S*\s+' + $sessionId + '\s')) { $sname = $Matches[1] } }
        if ($sname -eq 'console') { $kind = 'console' } elseif ($sname -like 'rdp-*') { $kind = 'rdp' }
    }
    catch { }
    $r = [ordered]@{
        sid = $sid; session_id = $sessionId; session_kind = $kind; version_id = $VersionId; state = $State; drift = $Drift; attempts = $Attempts
        observed_at = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ', [Globalization.CultureInfo]::InvariantCulture); readback = $Readback
    }
    if ($Reason) { $r['reason'] = $Reason.Substring(0, [Math]::Min(500, $Reason.Length)) }
    $name = $sid + '_' + $sessionId + '_' + [guid]::NewGuid().ToString('N') + '.json'
    # CreateNew: never opens an existing file (the folder lets this user create files, nothing else).
    $bytes = (New-Object System.Text.UTF8Encoding($false)).GetBytes(($r | ConvertTo-Json -Compress -Depth 4))
    $fs = New-Object System.IO.FileStream((Join-Path $bp.Results $name), [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
    try { $fs.Write($bytes, 0, $bytes.Length) } finally { $fs.Dispose() }
}

function Get-DrishtiNative {
    # SystemParametersInfoW (user32) and the shell's ILCreateFromPathW / ILGetSize / ILFree, declared in memory. Nothing compiled.
    if ($script:Native) { return $script:Native }
    $name = New-Object System.Reflection.AssemblyName('DrishtiHelperNative')
    $asm = [AppDomain]::CurrentDomain.DefineDynamicAssembly($name, [System.Reflection.Emit.AssemblyBuilderAccess]::Run)
    $mod = $asm.DefineDynamicModule('DrishtiHelperNative')
    $tb = $mod.DefineType('Drishti.HelperNative', [System.Reflection.TypeAttributes]'Public, Class, Sealed, Abstract')
    $attrs = [System.Reflection.MethodAttributes]'Public, Static, PinvokeImpl, HideBySig'
    $std = [System.Reflection.CallingConventions]::Standard
    $win = [System.Runtime.InteropServices.CallingConvention]::Winapi
    $uni = [System.Runtime.InteropServices.CharSet]::Unicode
    $defs = @(
        @('SpiString', 'user32.dll', 'SystemParametersInfoW', [bool], [Type[]]@([uint32], [uint32], [string], [uint32])),
        @('SpiBuffer', 'user32.dll', 'SystemParametersInfoW', [bool], [Type[]]@([uint32], [uint32], [System.Text.StringBuilder], [uint32])),
        @('SpiPointer', 'user32.dll', 'SystemParametersInfoW', [bool], [Type[]]@([uint32], [uint32], [IntPtr], [uint32])),
        @('ILCreateFromPath', 'shell32.dll', 'ILCreateFromPathW', [IntPtr], [Type[]]@([string])),
        @('ILGetSize', 'shell32.dll', 'ILGetSize', [uint32], [Type[]]@([IntPtr])),
        @('ILFree', 'shell32.dll', 'ILFree', [void], [Type[]]@([IntPtr]))
    )
    foreach ($d in $defs) {
        $m = $tb.DefinePInvokeMethod($d[0], $d[1], $d[2], $attrs, $std, $d[3], $d[4], $win, $uni)
        $m.SetImplementationFlags([System.Reflection.MethodImplAttributes]::PreserveSig)
    }
    $script:Native = $tb.CreateType()
    return $script:Native
}

function Get-DrishtiSpiInt {
    param([uint32]$Action)
    $n = Get-DrishtiNative
    $buf = [System.Runtime.InteropServices.Marshal]::AllocHGlobal(4)
    try {
        [System.Runtime.InteropServices.Marshal]::WriteInt32($buf, 0)
        if (-not $n::SpiPointer($Action, 0, $buf, 0)) { return $null }
        return [System.Runtime.InteropServices.Marshal]::ReadInt32($buf)
    }
    finally { [System.Runtime.InteropServices.Marshal]::FreeHGlobal($buf) }
}

function Get-DrishtiReadback {
    # What this session shows now: SPI_GETDESKWALLPAPER (when Windows answers with its transcoded copy, the registry value names
    # the source), the style values, and the screensaver as SPI and SCRNSAVE.EXE report it.
    $n = Get-DrishtiNative
    $sb = New-Object System.Text.StringBuilder(520)
    $spi = $null
    if ($n::SpiBuffer($SPI_GETDESKWALLPAPER, 520, $sb, 0)) { $spi = $sb.ToString() }
    $reg = Get-ItemProperty -LiteralPath $Desktop -ErrorAction SilentlyContinue
    $regPath = [string](Get-DrishtiProp $reg 'Wallpaper')
    $path = $spi
    if (-not $path -or $path -like '*\Themes\TranscodedWallpaper*') { $path = $regPath }
    $timeout = Get-DrishtiSpiInt $SPI_GETSCREENSAVETIMEOUT
    $active = Get-DrishtiSpiInt $SPI_GETSCREENSAVEACTIVE
    $secure = Get-DrishtiSpiInt $SPI_GETSCREENSAVESECURE
    $saverName = $null
    if ($active -eq 1) { $saverName = Get-DrishtiSaverName -ScrPath ([string](Get-DrishtiProp $reg 'SCRNSAVE.EXE')) }
    return [ordered]@{
        # Fix round 1 (review I-4): only <sha256>.<ext> or 'other' leaves this session (no profile folder, no personal file name).
        wallpaper_path = (ConvertTo-DrishtiSafePath $path)
        style = (ConvertFrom-DrishtiStyleValues -WallpaperStyle ([string](Get-DrishtiProp $reg 'WallpaperStyle')) -TileWallpaper ([string](Get-DrishtiProp $reg 'TileWallpaper')))
        saver = $saverName
        timeout_sec = $timeout
        secure = ($secure -eq 1)
        active = ($active -eq 1)
    }
}

function Get-DrishtiPresentPolicyValues {
    # The Group Policy / MDM values that exist now (read only; HKLM is readable by every user).
    $present = @()
    foreach ($k in @($script:PolicyValuesWallpaper + $script:PolicyValuesScreensaver)) {
        $hive = $k.Substring(0, 4)
        $rest = $k.Substring(5)
        $key = $hive + ':\' + (Split-Path $rest -Parent)
        $value = Split-Path $rest -Leaf
        $item = Get-ItemProperty -LiteralPath $key -ErrorAction SilentlyContinue
        if ($null -ne $item -and (Test-DrishtiProp $item $value)) { $present += $k }
    }
    return , $present
}

function Set-DrishtiPhotosFolder {
    # The Photos screensaver shows the folder its EncryptedPIDL names (a shell item id list protected with this user's DPAPI key).
    # UNVERIFIED: the value format is Windows' own and is not documented; a lab run must confirm it (docs: "Screensaver").
    param([string]$Folder)
    $n = Get-DrishtiNative
    $pidl = $n::ILCreateFromPath($Folder)
    if ($pidl -eq [IntPtr]::Zero) { throw 'the slideshow folder could not be resolved' }
    try {
        $size = $n::ILGetSize($pidl)
        $bytes = New-Object byte[] $size
        [System.Runtime.InteropServices.Marshal]::Copy($pidl, $bytes, 0, $size)
    }
    finally { $n::ILFree($pidl) }
    Add-Type -AssemblyName System.Security
    $blob = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
    $key = 'HKCU:\Software\Microsoft\Windows Photo Viewer\Slideshow\Screensaver'
    if (-not (Test-Path -LiteralPath $key)) { New-Item -Path $key -Force | Out-Null }
    Set-ItemProperty -LiteralPath $key -Name 'EncryptedPIDL' -Value ([Convert]::ToBase64String($blob))
}

function Invoke-DrishtiApply {
    # Writes only the settings this version sets, only in this user's HKCU, through SystemParametersInfo with update + broadcast.
    param($Policy)
    $n = Get-DrishtiNative
    $w = Get-DrishtiProp $Policy 'wallpaper'
    if ($null -ne $w) {
        $file = Join-Path $bp.Assets (Get-DrishtiStagedName -Sha256 ([string]$w.sha256) -Format ([string]$w.format))
        if (-not (Test-Path -LiteralPath $file)) { throw 'the staged image is missing' }
        $v = ConvertTo-DrishtiStyleValues -Style ([string]$w.style)
        Set-ItemProperty -LiteralPath $Desktop -Name 'WallpaperStyle' -Value $v.WallpaperStyle
        Set-ItemProperty -LiteralPath $Desktop -Name 'TileWallpaper' -Value $v.TileWallpaper
        if (-not $n::SpiString($SPI_SETDESKWALLPAPER, 0, $file, $SPIF_UPDATE_AND_SEND)) { throw 'Windows refused the wallpaper (SystemParametersInfo)' }
    }
    $s = Get-DrishtiProp $Policy 'screensaver'
    if ($null -ne $s) {
        $scr = Join-Path $env:SystemRoot ('System32\' + $script:BrandingSavers[[string]$s.saver])
        if (-not (Test-Path -LiteralPath $scr -PathType Leaf)) { throw ('the screensaver ' + [string]$s.saver + ' is not installed on this computer') }
        if ([string]$s.saver -eq 'photos') { Set-DrishtiPhotosFolder -Folder ([string]$s.slideshow_folder) }
        # Only the settings: Windows starts the screensaver after the idle time. Nothing here starts it.
        Set-ItemProperty -LiteralPath $Desktop -Name 'SCRNSAVE.EXE' -Value $scr
        $secure = 0
        if ([bool]$s.secure) { $secure = 1 }
        if (-not $n::SpiPointer($SPI_SETSCREENSAVETIMEOUT, [uint32]$s.timeout_sec, [IntPtr]::Zero, $SPIF_UPDATE_AND_SEND)) { throw 'Windows refused the screensaver idle time' }
        if (-not $n::SpiPointer($SPI_SETSCREENSAVESECURE, [uint32]$secure, [IntPtr]::Zero, $SPIF_UPDATE_AND_SEND)) { throw 'Windows refused the screensaver resume setting' }
        if (-not $n::SpiPointer($SPI_SETSCREENSAVEACTIVE, 1, [IntPtr]::Zero, $SPIF_UPDATE_AND_SEND)) { throw 'Windows refused to enable the screensaver' }
    }
}

# ---------------------------------------------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------------------------------------------
$policy = $null
$versionId = ''
try {
    $policy = [System.IO.File]::ReadAllText($bp.Policy) | ConvertFrom-Json
    $problem = Test-DrishtiDesired $policy
    if ($problem) { exit 0 }
    $versionId = [string]$policy.version_id
    if ($elevated) {
        # A full administrator token (User Account Control off for this account): the helper never runs with administrator rights.
        Write-DrishtiResult -VersionId $versionId -State 'failed' -Reason 'This account signs in with a full administrator token (User Account Control is off): the helper does not run with administrator rights.' -Drift $false -Attempts 0 -Readback $null
        exit 0
    }
    # This user's own memory of the version: consecutive tries that did not verify, when the last one was, the applies of the last 24 h.
    $memory = @{ version_id = ''; verified_once = $false; attempts = 0; last_attempt_sec = -1; applies = @() }
    if (Test-Path -LiteralPath $statePath) {
        try {
            $m = [System.IO.File]::ReadAllText($statePath) | ConvertFrom-Json
            if ([string](Get-DrishtiProp $m 'version_id') -eq $versionId) {
                $memory = @{ version_id = $versionId; verified_once = [bool](Get-DrishtiProp $m 'verified_once'); attempts = [int](Get-DrishtiProp $m 'attempts')
                             last_attempt_sec = [double](Get-DrishtiProp $m 'last_attempt_sec'); applies = @(Get-DrishtiProp $m 'applies' | Where-Object { $null -ne $_ } | ForEach-Object { [double]$_ }) }
            }
        }
        catch { }
    }
    $nowSec = [double]([DateTimeOffset]::UtcNow.ToUnixTimeSeconds())
    $memory.applies = @($memory.applies | Where-Object { ($nowSec - $_) -lt 86400 })
    $logonUi = @(Get-Process -Name 'LogonUI' -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $sessionId }).Count -gt 0
    $state = 'Active'
    foreach ($s in (ConvertFrom-DrishtiQueryUser -Lines @(& (Join-Path $env:SystemRoot 'System32\query.exe') user 2>$null))) {
        if ([int]$s.SessionId -eq $sessionId) { $state = $s.State }
    }
    $conflicts = Get-DrishtiPolicyConflicts -Present (Get-DrishtiPresentPolicyValues) -Wallpaper ($null -ne (Get-DrishtiProp $policy 'wallpaper')) -Screensaver ($null -ne (Get-DrishtiProp $policy 'screensaver'))
    $before = Get-DrishtiReadback
    $decision = Get-DrishtiApplyDecision -Mode ([string]$policy.mode) -SameVersion ($memory.version_id -eq $versionId) -VerifiedOnce $memory.verified_once `
        -Attempts $memory.attempts -RecentApplies (@($memory.applies).Count) -LastAttemptSec $memory.last_attempt_sec -NowSec $nowSec -MaxAttempts ([int]$policy.enforce.max_attempts) `
        -BackoffSec ([int]$policy.enforce.backoff_sec) -Conflict (@($conflicts).Count -gt 0) -Locked (Test-DrishtiSessionLocked -LogonUiInSession $logonUi -SessionState $state) `
        -Matches ($null -eq (Test-DrishtiReadback -Desired $policy -Readback $before))
    $result = @{ State = ''; Reason = $null; Drift = $false; Readback = $before }
    if (-not (Test-Path -LiteralPath $stateDir)) { New-Item -ItemType Directory -Path $stateDir -Force | Out-Null }
    switch ($decision) {
        'wait' { $result.State = 'waiting_for_login'; $result.Reason = 'The session is locked or disconnected: applied at the next unlock or sign-in.' }
        'conflict' { $result.State = 'policy_conflict'; $result.Reason = ('Owned by Group Policy / MDM: ' + (@($conflicts) -join ', ')) }
        # Fix round 1 (review I-2): a verified read-back resets the consecutive count.
        'verified' { $memory.version_id = $versionId; $memory.verified_once = $true; $memory.attempts = 0; $memory.last_attempt_sec = -1; $result.State = 'configuration_verified' }
        # Fix round 1 (review I-1): drift is reported with the CURRENT read-back and is not "verified".
        'drift' { $result.State = 'applied_awaiting_verification'; $result.Drift = $true; $result.Reason = 'Changed by the user since it was verified; default mode does not re-apply it.' }
        'backoff' { $result.State = 'applied_awaiting_verification'; $result.Reason = 'Waiting before the next try (back-off).' }
        'stopped' { $result.State = 'policy_conflict'; $result.Reason = ('Something else keeps changing this setting: stopped after ' + [Math]::Max([int]$memory.attempts, @($memory.applies).Count) + ' tries.') }
        'gave_up' { $result.State = 'failed'; $result.Reason = ('The setting could not be verified after ' + $memory.attempts + ' tries.') }
        'apply' {
            $memory.version_id = $versionId
            $memory.attempts = [int]$memory.attempts + 1
            $memory.last_attempt_sec = $nowSec
            $memory.applies = @($memory.applies) + @($nowSec)
            # Fix round 1 (review M-11): the try is remembered BEFORE the write, so a write that always throws still reaches the hard stop.
            Write-DrishtiFileAtomic -Path $statePath -Text ($memory | ConvertTo-Json -Compress -Depth 4)
            Invoke-DrishtiApply -Policy $policy
            # Read back in the same session; only a match is "verified".
            $after = Get-DrishtiReadback
            $result.Readback = $after
            $why = Test-DrishtiReadback -Desired $policy -Readback $after
            if ($null -eq $why) { $memory.verified_once = $true; $memory.attempts = 0; $memory.last_attempt_sec = -1; $result.State = 'configuration_verified' }
            else { $result.State = 'applied_awaiting_verification'; $result.Reason = $why }
        }
    }
    Write-DrishtiFileAtomic -Path $statePath -Text ($memory | ConvertTo-Json -Compress -Depth 4)
    Write-DrishtiResult -VersionId $versionId -State $result.State -Reason $result.Reason -Drift $result.Drift -Attempts ([int]$memory.attempts) -Readback $result.Readback
}catch {
    $why = $_.Exception.Message
    if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { $why = 'PowerShell runs in Constrained Language Mode here (AppLocker / WDAC): the helper cannot call Windows.' }
    try { Write-DrishtiResult -VersionId $versionId -State 'failed' -Reason ('The helper could not apply it: ' + $why) -Drift $false -Attempts 0 -Readback $null } catch { }
    exit 1
}
exit 0
