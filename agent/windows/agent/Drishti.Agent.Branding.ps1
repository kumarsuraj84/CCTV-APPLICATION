<#
.SYNOPSIS
  CityKart Drishti Windows agent: wallpaper and screensaver functions (package W-1). Dot-sourced by Drishti-Agent.ps1 (SYSTEM)
  and Drishti-UserHelper.ps1 (each user, no administrator rights). Defines functions only; running it does nothing else.

.DESCRIPTION
  Design: docs/drishti/wallpaper-screensaver.md. Rules that hold here:
    - The SYSTEM side (Invoke-DrishtiStageBranding, Read-DrishtiBrandingResults, Get-DrishtiSessionFacts,
      Start-DrishtiUserHelpers) never writes any registry value and never touches another user's hive: it downloads the
      images of the PC's own desired version, verifies each SHA-256, stages them under C:\ProgramData\Drishti\Agent\assets
      (readable by Users, writable only by SYSTEM and the Administrators), writes branding\policy.json (same rights), and
      starts the per-user helper through the registered task. Every user setting is written by the helper, in the user's
      own session, under that user's own HKCU only.
    - Accounts are known by SID and session id only. Nothing here reads, asks for or handles a user name or a password.
    - The pure functions (no I/O) are the same rules as lib/branding/apply.ts and lib/branding/protocol.ts on the server;
      tests/unit/branding-ps.test.ts runs them against the same cases.
  PowerShell 5.1, plain ASCII.
#>

$script:BrandingStyles = @{ fill = @('10', '0'); fit = @('6', '0'); stretch = @('2', '0'); tile = @('0', '1'); centre = @('0', '0'); span = @('22', '0') }
$script:BrandingSavers = @{ blank = 'scrnsave.scr'; bubbles = 'Bubbles.scr'; mystify = 'Mystify.scr'; ribbons = 'Ribbons.scr'; photos = 'PhotoScreensaver.scr' }
$script:BrandingFormats = @('png', 'jpg', 'bmp')
$script:MaxAssetBytes = 10485760
$script:SidPattern = '^S-1-(5-21|12-1)(-[0-9]{1,10}){3,8}$'
$script:HelperTaskPath = '\Drishti\'
$script:HelperTaskName = 'DrishtiUserHelper'

# The registry values by which a Group Policy or MDM owns a setting (lib/branding/apply.ts POLICY_VALUES, the same list).
$script:PolicyValuesWallpaper = @(
    'HKCU\Software\Microsoft\Windows\CurrentVersion\Policies\System\Wallpaper',
    'HKCU\Software\Microsoft\Windows\CurrentVersion\Policies\System\WallpaperStyle',
    'HKLM\Software\Microsoft\Windows\CurrentVersion\Policies\System\Wallpaper',
    'HKCU\Software\Microsoft\Windows\CurrentVersion\Policies\ActiveDesktop\NoChangingWallPaper',
    'HKLM\Software\Microsoft\Windows\CurrentVersion\Policies\ActiveDesktop\NoChangingWallPaper',
    'HKLM\Software\Microsoft\Windows\CurrentVersion\PersonalizationCSP\DesktopImagePath',
    'HKLM\Software\Microsoft\Windows\CurrentVersion\PersonalizationCSP\DesktopImageUrl'
)
$script:PolicyValuesScreensaver = @(
    'HKCU\Software\Policies\Microsoft\Windows\Control Panel\Desktop\ScreenSaveActive',
    'HKCU\Software\Policies\Microsoft\Windows\Control Panel\Desktop\ScreenSaveTimeOut',
    'HKCU\Software\Policies\Microsoft\Windows\Control Panel\Desktop\ScreenSaverIsSecure',
    'HKCU\Software\Policies\Microsoft\Windows\Control Panel\Desktop\SCRNSAVE.EXE',
    'HKLM\Software\Policies\Microsoft\Windows\Control Panel\Desktop\ScreenSaveActive',
    'HKLM\Software\Policies\Microsoft\Windows\Control Panel\Desktop\ScreenSaveTimeOut',
    'HKLM\Software\Policies\Microsoft\Windows\Control Panel\Desktop\ScreenSaverIsSecure',
    'HKLM\Software\Policies\Microsoft\Windows\Control Panel\Desktop\SCRNSAVE.EXE'
)

function Get-DrishtiBrandingPaths {
    param([string]$DataRoot = (Join-Path $env:ProgramData 'Drishti\Agent'))
    return @{
        Assets    = (Join-Path $DataRoot 'assets')
        Slideshow = (Join-Path $DataRoot 'assets\slideshow')
        Branding  = (Join-Path $DataRoot 'branding')
        Policy    = (Join-Path $DataRoot 'branding\policy.json')
        Results   = (Join-Path $DataRoot 'results')
        State     = (Join-Path $DataRoot 'work\branding-state.json')
    }
}

# ---------------------------------------------------------------------------------------------------------------
# Pure functions (no I/O)
# ---------------------------------------------------------------------------------------------------------------
function Test-DrishtiProp {
    # Whether an object (from ConvertFrom-Json) or a hashtable has this member (StrictMode refuses a missing property).
    param($Object, [string]$Name)
    if ($null -eq $Object) { return $false }
    if ($Object -is [System.Collections.IDictionary]) { return $Object.Contains($Name) }
    return ($null -ne $Object.PSObject.Properties[$Name])
}

function Get-DrishtiProp {
    param($Object, [string]$Name)
    if (-not (Test-DrishtiProp $Object $Name)) { return $null }
    if ($Object -is [System.Collections.IDictionary]) { return $Object[$Name] }
    return $Object.$Name
}

function Test-DrishtiAssetRef {
    param($Asset)
    $sha = [string](Get-DrishtiProp $Asset 'sha256')
    $fmt = [string](Get-DrishtiProp $Asset 'format')
    $size = 0
    [void][int64]::TryParse([string](Get-DrishtiProp $Asset 'size_bytes'), [ref]$size)
    if ($sha -notmatch '^[0-9a-f]{64}$') { return 'an image hash is not valid' }
    if ($script:BrandingFormats -notcontains $fmt) { return 'an image format is not png, jpg or bmp' }
    if ($size -lt 1 -or $size -gt $script:MaxAssetBytes) { return 'an image size is not valid' }
    return $null
}

function Test-DrishtiDesired {
    # The desired state as the server sent it (or as policy.json holds it): $null when it may be used, else the reason. Never
    # trusted blindly: every hash becomes a file name, so only 64 hex characters and a known extension are accepted.
    param($Desired)
    if ($null -eq $Desired) { return $null }
    $g = [guid]::Empty
    if (-not [guid]::TryParse([string](Get-DrishtiProp $Desired 'version_id'), [ref]$g)) { return 'no version id' }
    if (@('default', 'enforced') -notcontains [string](Get-DrishtiProp $Desired 'mode')) { return 'mode' }
    $w = Get-DrishtiProp $Desired 'wallpaper'
    $s = Get-DrishtiProp $Desired 'screensaver'
    if ($null -eq $w -and $null -eq $s) { return 'nothing to set' }
    if ($null -ne $w) {
        $p = Test-DrishtiAssetRef $w
        if ($p) { return $p }
        if (-not $script:BrandingStyles.ContainsKey([string](Get-DrishtiProp $w 'style'))) { return 'display style' }
    }
    if ($null -ne $s) {
        if (-not $script:BrandingSavers.ContainsKey([string](Get-DrishtiProp $s 'saver'))) { return 'a screensaver that is not on the allow-list' }
        $t = 0
        if (-not [int]::TryParse([string](Get-DrishtiProp $s 'timeout_sec'), [ref]$t) -or $t -lt 60 -or $t -gt 7200) { return 'screensaver idle time' }
        if (@('True', 'False') -notcontains [string](Get-DrishtiProp $s 'secure')) { return 'screensaver resume setting' }
        $show = @(Get-DrishtiProp $s 'slideshow' | Where-Object { $null -ne $_ })
        if ($show.Count -gt 10) { return 'too many slideshow images' }
        foreach ($a in $show) { $p = Test-DrishtiAssetRef $a; if ($p) { return $p } }
        if (([string]$s.saver -eq 'photos') -and $show.Count -lt 1) { return 'the slideshow has no image' }
    }
    $e = Get-DrishtiProp $Desired 'enforce'
    $max = 0
    $back = 0
    if (-not [int]::TryParse([string](Get-DrishtiProp $e 'max_attempts'), [ref]$max) -or $max -lt 1 -or $max -gt 20) { return 'enforce limits' }
    if (-not [int]::TryParse([string](Get-DrishtiProp $e 'backoff_sec'), [ref]$back) -or $back -lt 30 -or $back -gt 86400) { return 'enforce limits' }
    return $null
}

function Get-DrishtiNeededAssets {
    # The images a desired state needs: the wallpaper first, then the slideshow, each hash once.
    param($Desired)
    $out = New-Object System.Collections.ArrayList
    if ($null -eq $Desired) { return , @() }
    $list = @()
    $w = Get-DrishtiProp $Desired 'wallpaper'
    if ($null -ne $w) { $list += , $w }
    $s = Get-DrishtiProp $Desired 'screensaver'
    if ($null -ne $s) { foreach ($a in @(Get-DrishtiProp $s 'slideshow' | Where-Object { $null -ne $_ })) { $list += , $a } }
    $seen = @{}
    foreach ($a in $list) {
        $sha = [string](Get-DrishtiProp $a 'sha256')
        if ($seen.ContainsKey($sha)) { continue }
        $seen[$sha] = $true
        [void]$out.Add(@{ Sha256 = $sha; Format = [string](Get-DrishtiProp $a 'format'); Size = [int64](Get-DrishtiProp $a 'size_bytes') })
    }
    return , ($out.ToArray())
}

function Get-DrishtiStagedName {
    param([string]$Sha256, [string]$Format)
    if ($Sha256 -notmatch '^[0-9a-f]{64}$' -or $script:BrandingFormats -notcontains $Format) { throw 'not a valid staged image name' }
    return ($Sha256 + '.' + $Format)
}

function ConvertTo-DrishtiStyleValues {
    # HKCU\Control Panel\Desktop: WallpaperStyle and TileWallpaper per style (lib/branding/protocol.ts STYLE_REGISTRY).
    param([string]$Style)
    if (-not $script:BrandingStyles.ContainsKey($Style)) { throw 'unknown style' }
    $v = $script:BrandingStyles[$Style]
    return @{ WallpaperStyle = $v[0]; TileWallpaper = $v[1] }
}

function ConvertFrom-DrishtiStyleValues {
    param([string]$WallpaperStyle, [string]$TileWallpaper)
    foreach ($k in @('fill', 'fit', 'stretch', 'tile', 'centre', 'span')) {
        $v = $script:BrandingStyles[$k]
        if ($v[0] -eq ([string]$WallpaperStyle).Trim() -and $v[1] -eq ([string]$TileWallpaper).Trim()) { return $k }
    }
    return $null
}

function Get-DrishtiSaverName {
    # The allow-listed screensaver a SCRNSAVE.EXE value names, only when it is in System32 of this Windows; else $null.
    param([string]$ScrPath, [string]$SystemRoot = $env:SystemRoot)
    if (-not $ScrPath) { return $null }
    $dir = [System.IO.Path]::GetDirectoryName($ScrPath)
    $file = [System.IO.Path]::GetFileName($ScrPath)
    if (-not $dir -or -not $file) { return $null }
    $d = $dir.TrimEnd('\')
    if ($d -ne (Join-Path $SystemRoot 'System32').TrimEnd('\') -and $d -ne (Join-Path $SystemRoot 'SysWOW64').TrimEnd('\')) { return $null }
    foreach ($k in $script:BrandingSavers.Keys) {
        if ($script:BrandingSavers[$k] -ieq $file) { return $k }
    }
    return $null
}

function Get-DrishtiPolicyConflicts {
    # Which of the version's settings an existing Group Policy / MDM value owns (only the settings the version sets).
    param([string[]]$Present, [bool]$Wallpaper, [bool]$Screensaver)
    $has = @{}
    foreach ($p in @($Present)) { if ($p) { $has[$p.ToLowerInvariant()] = $true } }
    $out = @()
    if ($Wallpaper) { foreach ($k in $script:PolicyValuesWallpaper) { if ($has.ContainsKey($k.ToLowerInvariant())) { $out += $k } } }
    if ($Screensaver) { foreach ($k in $script:PolicyValuesScreensaver) { if ($has.ContainsKey($k.ToLowerInvariant())) { $out += $k } } }
    return , $out
}

function Get-DrishtiApplyDecision {
    # lib/branding/apply.ts applyDecision, the same rules: wait, conflict, apply, verified, drift, backoff, stopped, gave_up.
    # Fix round 1 (review I-2): -Attempts counts CONSECUTIVE tries that did not verify (a verified read-back resets it); -RecentApplies
    # counts the applies of this version in the last 24 hours (a setting reset again and again is a conflict too).
    param([string]$Mode, [bool]$SameVersion, [bool]$VerifiedOnce, [int]$Attempts, [int]$RecentApplies = 0, [double]$LastAttemptSec = -1, [double]$NowSec,
          [int]$MaxAttempts, [int]$BackoffSec, [bool]$Conflict, [bool]$Locked, [bool]$Matches)
    if ($Locked) { return 'wait' }
    if ($Conflict) { return 'conflict' }
    if (-not $SameVersion) { return 'apply' }
    if ($Matches) { return 'verified' }
    if ($Mode -eq 'default' -and $VerifiedOnce) { return 'drift' }
    if ($Attempts -ge $MaxAttempts -or $RecentApplies -ge $MaxAttempts) { if ($Mode -eq 'enforced') { return 'stopped' } else { return 'gave_up' } }
    $wait = [double]$BackoffSec * [Math]::Pow(2, [Math]::Max(0, $Attempts - 1))
    if ($LastAttemptSec -ge 0 -and ($NowSec - $LastAttemptSec) -lt $wait) { return 'backoff' }
    return 'apply'
}

function Test-DrishtiReadback {
    # lib/branding/protocol.ts readbackProblem: $null when the read-back proves the version, else the reason.
    param($Desired, $Readback)
    if ($null -eq $Readback) { return 'No read-back from the session.' }
    $w = Get-DrishtiProp $Desired 'wallpaper'
    if ($null -ne $w) {
        $path = ([string](Get-DrishtiProp $Readback 'wallpaper_path')).ToLowerInvariant()
        $m = [regex]::Match($path, '([0-9a-f]{64})\.(png|jpg|bmp)$')
        if (-not $m.Success -or $m.Groups[1].Value -ne [string]$w.sha256) { return "The wallpaper read back in the session is not the policy's image." }
        if ([string](Get-DrishtiProp $Readback 'style') -ne [string]$w.style) { return "The display style read back in the session is not the policy's." }
    }
    $s = Get-DrishtiProp $Desired 'screensaver'
    if ($null -ne $s) {
        $ok = ([string](Get-DrishtiProp $Readback 'saver') -eq [string]$s.saver) -and ([string](Get-DrishtiProp $Readback 'timeout_sec') -eq [string]$s.timeout_sec) -and
              ([string](Get-DrishtiProp $Readback 'secure') -eq [string]$s.secure) -and ([string](Get-DrishtiProp $Readback 'active') -eq 'True')
        if (-not $ok) { return "The screensaver settings read back in the session are not the policy's." }
    }
    return $null
}

function ConvertTo-DrishtiSafePath {
    # Fix round 1 (review I-4): the only form of a wallpaper path that leaves this PC: the staged file name <sha256>.<ext>, else 'other'.
    # A profile folder (usually the account name) or a personal file name never does. $null stays $null.
    param($Path)
    if ($null -eq $Path) { return $null }
    $m = [regex]::Match(([string]$Path).ToLowerInvariant(), '([0-9a-f]{64}\.(png|jpg|bmp))$')
    if ($m.Success) { return $m.Groups[1].Value }
    return 'other'
}

function ConvertTo-DrishtiSessionItem {
    # Pure (fix round 1, review C-1): one session of the report, rebuilt from known keys only and checked against the server's schema
    # (lib/branding/protocol.ts sessionReport); $null when it cannot be (it is then left out and forgotten, never re-sent). A result file
    # is written by the user, so nothing in it is trusted as it is. Review I-5: an account that is not signed in now and whose last result
    # is older than -AgeOutSec is reported as waiting_for_login (without its old read-back).
    param($Item, [string]$Sid, [double]$NowSec, [bool]$Present = $true, [int]$AgeOutSec = 43200)
    if ($Sid -notmatch $script:SidPattern) { return $null }
    $states = @('staged', 'applied_awaiting_verification', 'configuration_verified', 'waiting_for_login', 'policy_conflict', 'failed')
    $state = [string](Get-DrishtiProp $Item 'state')
    if ($states -notcontains $state) { return $null }
    $obs = [string](Get-DrishtiProp $Item 'observed_at')
    $t = [DateTime]::MinValue
    $styles = [System.Globalization.DateTimeStyles]'AdjustToUniversal, AssumeUniversal'
    if ($obs -notmatch '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$' -or -not [DateTime]::TryParseExact($obs, 'yyyy-MM-ddTHH:mm:ssZ', [Globalization.CultureInfo]::InvariantCulture, $styles, [ref]$t)) { return $null }
    $obsSec = [double]([DateTimeOffset]::new($t, [TimeSpan]::Zero).ToUnixTimeSeconds())
    if ($obsSec -gt $NowSec + 300) { return $null }
    $sessionId = $null
    $raw = Get-DrishtiProp $Item 'session_id'
    if ($null -ne $raw) {
        $n = 0
        if (-not [int]::TryParse([string]$raw, [ref]$n) -or $n -lt 0 -or $n -gt 65535) { return $null }
        $sessionId = $n
    }
    $kind = [string](Get-DrishtiProp $Item 'session_kind')
    if (@('console', 'rdp') -notcontains $kind) { $kind = 'unknown' }
    $now = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ', [Globalization.CultureInfo]::InvariantCulture)
    if (-not $Present -and ($NowSec - $obsSec) -gt $AgeOutSec) {
        return [ordered]@{ sid = $Sid; session_id = $sessionId; session_kind = $kind; state = 'waiting_for_login'; observed_at = $now; reason = 'Signed out; applied at the next sign-in.' }
    }
    $attempts = 0
    [void][int]::TryParse([string](Get-DrishtiProp $Item 'attempts'), [ref]$attempts)
    if ($attempts -lt 0 -or $attempts -gt 1000) { $attempts = 0 }
    $out = [ordered]@{ sid = $Sid; session_id = $sessionId; session_kind = $kind; state = $state; drift = ([string](Get-DrishtiProp $Item 'drift') -eq 'True'); attempts = $attempts; observed_at = $obs }
    $why = [string](Get-DrishtiProp $Item 'reason')
    if ($why) { $out['reason'] = $why.Substring(0, [Math]::Min(500, $why.Length)) }
    $rb = Get-DrishtiProp $Item 'readback'
    if ($null -ne $rb) {
        $style = [string](Get-DrishtiProp $rb 'style'); if (-not $script:BrandingStyles.ContainsKey($style)) { $style = $null }
        $saver = [string](Get-DrishtiProp $rb 'saver'); if (-not $script:BrandingSavers.ContainsKey($saver)) { $saver = $null }
        $timeout = $null; $x = 0; if ([int]::TryParse([string](Get-DrishtiProp $rb 'timeout_sec'), [ref]$x) -and $x -ge 0 -and $x -le 86400) { $timeout = $x }
        $bool = { param($v) $s = [string]$v; if ($s -eq 'True') { $true } elseif ($s -eq 'False') { $false } else { $null } }
        $out['readback'] = [ordered]@{ wallpaper_path = (ConvertTo-DrishtiSafePath (Get-DrishtiProp $rb 'wallpaper_path')); style = $style; saver = $saver
            timeout_sec = $timeout; secure = (& $bool (Get-DrishtiProp $rb 'secure')); active = (& $bool (Get-DrishtiProp $rb 'active')) }
    }
    return $out
}

function Get-DrishtiReportBytes {
    # Fix round 1 (review M-8): the size a report adds to the check-in body (the document is fitted to what is left).
    param($Report)
    if ($null -eq $Report) { return 0 }
    return [System.Text.Encoding]::UTF8.GetByteCount(($Report | ConvertTo-Json -Compress -Depth 8)) + 40
}

function Test-DrishtiSessionLocked {
    # A session is left alone (waiting_for_login) when the lock screen runs in it, or when it is not the active, connected one.
    param([bool]$LogonUiInSession, [string]$SessionState = 'Active')
    return ($LogonUiInSession -or ($SessionState -and $SessionState -ne 'Active'))
}

function ConvertFrom-DrishtiQueryUser {
    # The output of query.exe user (quser) as session facts: session id, Active or Disc, console or remote. The user name column is
    # dropped here on purpose: accounts are identified by SID (Get-DrishtiSessionFacts), never by name.
    param([string[]]$Lines)
    $out = New-Object System.Collections.ArrayList
    foreach ($line in @($Lines | Select-Object -Skip 1)) {
        if (-not $line) { continue }
        $m = [regex]::Match($line, '^\s*>?\S+\s+(?<name>(console|rdp-\S+)\s+)?(?<id>\d+)\s+(?<state>Active|Disc)\b')
        if (-not $m.Success) { continue }
        $kind = 'unknown'
        if ($m.Groups['name'].Success) { if ($m.Groups['name'].Value.Trim() -eq 'console') { $kind = 'console' } else { $kind = 'rdp' } }
        [void]$out.Add(@{ SessionId = [int]$m.Groups['id'].Value; State = $m.Groups['state'].Value; Kind = $kind })
    }
    return , ($out.ToArray())
}

function Test-DrishtiResultFacts {
    # A result file in results\ is believed only when its name, its owner (who created it) and the SID inside all agree, it is no
    # link and it is small. A user can create files there but cannot read, change or delete anybody else's.
    param([string]$FileName, [string]$OwnerSid, [string]$ContentSid, [bool]$IsReparse, [int64]$Size)
    if ($IsReparse) { return 'is a link' }
    if ($Size -le 0 -or $Size -gt 16384) { return 'has an unexpected size' }
    $m = [regex]::Match($FileName, '^(?<sid>S-1-[0-9-]{5,180})_(?<session>\d{1,5})_[0-9a-f]{32}\.json$')
    if (-not $m.Success) { return 'has an unexpected name' }
    $sid = $m.Groups['sid'].Value
    if ($sid -notmatch $script:SidPattern) { return 'names no user account' }
    if ($OwnerSid -ne $sid) { return 'was not written by the account it names' }
    if ($ContentSid -ne $sid) { return 'speaks for another account' }
    return $null
}

function New-DrishtiBrandingReport {
    # The branding_report of a check-in (lib/branding/protocol.ts brandingReport). Sessions: @{ sid; session_id; session_kind; state;
    # reason; drift; attempts; observed_at; readback } each; at most 64.
    param([string]$VersionId, [string]$EndpointState, [string]$EndpointReason, [object[]]$Sessions, [string]$ObservedAt)
    $list = @()
    foreach ($s in @($Sessions | Where-Object { $null -ne $_ } | Select-Object -First 64)) { $list += , $s }
    $ep = [ordered]@{ state = $EndpointState }
    if ($EndpointReason) { $ep['reason'] = $EndpointReason.Substring(0, [Math]::Min(500, $EndpointReason.Length)) }
    return [ordered]@{ version_id = $VersionId; observed_at = $ObservedAt; endpoint = $ep; sessions = $list }
}

function Get-DrishtiHelperDue {
    # When the SYSTEM agent starts the helpers again in the open sessions: at once for a newly staged version, then every 15 minutes
    # in enforced mode (re-check, with the helper's own back-off) and every hour in default mode (drift is only reported).
    param([bool]$NewlyStaged, [string]$Mode, [double]$LastStartSec = -1, [double]$NowSec)
    if ($NewlyStaged) { return $true }
    if ($LastStartSec -lt 0) { return $true }
    $every = 3600
    if ($Mode -eq 'enforced') { $every = 900 }
    return (($NowSec - $LastStartSec) -ge $every)
}

# ---------------------------------------------------------------------------------------------------------------
# SYSTEM side (Drishti-Agent.ps1): download, verify, stage, policy cache, results, sessions, starting the helpers
# ---------------------------------------------------------------------------------------------------------------
function Invoke-DrishtiDownload {
    # The agent's second network call: POST {protocol, sha256} to /api/agent/asset of the ONE configured server, with the device
    # credential; the answer is written to $OutFile. Certificate validation stays ON, TLS 1.2, no redirect followed. Returns the
    # HTTP status (0: no answer). Never logs the bearer value.
    # F-1: also the package of one of this computer's signed commands (/api/agent/artifact): the same rules; only these two paths.
    param([string]$BaseUrl, [string]$Bearer, [string]$Sha256, [string]$OutFile, [ValidateSet('/api/agent/asset', '/api/agent/artifact')][string]$Path = '/api/agent/asset')
    [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]::Tls12
    $uri = $BaseUrl.TrimEnd('/') + $Path
    $json = '{"protocol":1,"sha256":"' + $Sha256 + '"}'
    try {
        $r = Invoke-WebRequest -Uri $uri -Method Post -Body ([System.Text.Encoding]::UTF8.GetBytes($json)) -ContentType 'application/json; charset=utf-8' -Headers @{ Authorization = ('Bearer ' + $Bearer) } -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 120 -OutFile $OutFile -PassThru
        return [int]$r.StatusCode
    }
    catch [System.Net.WebException] {
        $resp = $_.Exception.Response
        if ($null -eq $resp) { return 0 }
        return [int]$resp.StatusCode
    }
    catch { return 0 }
}

function Get-DrishtiFileSha256 {
    param([string]$Path)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    $fs = [System.IO.File]::OpenRead($Path)
    try { return (($sha.ComputeHash($fs) | ForEach-Object { $_.ToString('x2') }) -join '') }
    finally { $fs.Dispose(); $sha.Dispose() }
}

function Invoke-DrishtiStageBranding {
    # Downloads each image of the desired state once (kept by its SHA-256), verifies it, stages it, refreshes the slideshow folder,
    # removes staged images no longer needed and writes branding\policy.json last (the helper only ever sees a complete version).
    # Returns @{ State = 'staged' | 'failed'; Reason }.
    param([string]$BaseUrl, [string]$Bearer, $Desired, $Paths, [string]$LogPath)
    $problem = Test-DrishtiDesired $Desired
    if ($problem) { return @{ State = 'failed'; Reason = ('The desired state was not valid (' + $problem + ').') } }
    $need = Get-DrishtiNeededAssets $Desired
    foreach ($a in $need) {
        $final = Join-Path $Paths.Assets (Get-DrishtiStagedName -Sha256 $a.Sha256 -Format $a.Format)
        if ((Test-Path -LiteralPath $final) -and ((Get-DrishtiFileSha256 $final) -eq $a.Sha256)) { continue }
        $part = $final + '.part'
        if (Test-Path -LiteralPath $part) { Remove-Item -LiteralPath $part -Force }
        $status = Invoke-DrishtiDownload -BaseUrl $BaseUrl -Bearer $Bearer -Sha256 $a.Sha256 -OutFile $part
        if ($status -ne 200 -or -not (Test-Path -LiteralPath $part)) {
            if (Test-Path -LiteralPath $part) { Remove-Item -LiteralPath $part -Force }
            # W-1 fix round 2 (re-review M-R4): busy (503, 429) or no answer is still downloading, not failed (the rollout stays open).
            if (@(0, 429, 502, 503, 504) -contains $status) { return @{ State = 'downloading'; Reason = ('The server is busy (status ' + $status + '); the image is fetched at the next check-in.') } }
            return @{ State = 'failed'; Reason = ('An image could not be downloaded (status ' + $status + '); tried again at the next check-in.') }
        }
        $len = (Get-Item -LiteralPath $part).Length
        if ($len -gt $script:MaxAssetBytes -or (Get-DrishtiFileSha256 $part) -ne $a.Sha256) {
            Remove-Item -LiteralPath $part -Force
            return @{ State = 'failed'; Reason = 'A downloaded image did not match its SHA-256: it was discarded.' }
        }
        if (Test-Path -LiteralPath $final) { Remove-Item -LiteralPath $final -Force }
        Move-Item -LiteralPath $part -Destination $final
        Write-DrishtiLog -Path $LogPath -Message ('branding: staged image ' + $a.Sha256.Substring(0, 12))
    }
    # The slideshow folder holds exactly this version's slideshow images (the Photos screensaver shows that folder).
    if (-not (Test-Path -LiteralPath $Paths.Slideshow)) { New-Item -ItemType Directory -Path $Paths.Slideshow -Force | Out-Null }
    $show = @()
    $saver = Get-DrishtiProp $Desired 'screensaver'
    if ($null -ne $saver) { foreach ($x in @(Get-DrishtiProp $saver 'slideshow' | Where-Object { $null -ne $_ })) { $show += (Get-DrishtiStagedName -Sha256 ([string]$x.sha256) -Format ([string]$x.format)) } }
    foreach ($f in @(Get-ChildItem -LiteralPath $Paths.Slideshow -File -Force)) { if ($show -notcontains $f.Name) { Remove-Item -LiteralPath $f.FullName -Force } }
    foreach ($n in $show) {
        $dest = Join-Path $Paths.Slideshow $n
        if (-not (Test-Path -LiteralPath $dest)) { Copy-Item -LiteralPath (Join-Path $Paths.Assets $n) -Destination $dest }
    }
    # Staged images that this version does not need are removed (a newer version supersedes an older one).
    $keep = @($need | ForEach-Object { Get-DrishtiStagedName -Sha256 $_.Sha256 -Format $_.Format })
    foreach ($f in @(Get-ChildItem -LiteralPath $Paths.Assets -File -Force)) { if ($keep -notcontains $f.Name) { Remove-Item -LiteralPath $f.FullName -Force } }
    # The policy cache, last: version, hashes, settings and the staged paths.
    $cache = [ordered]@{
        version_id = [string]$Desired.version_id; policy_version = (Get-DrishtiProp $Desired 'policy_version'); mode = [string]$Desired.mode
        wallpaper = $null; screensaver = $null; enforce = $Desired.enforce; staged_at = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ', [Globalization.CultureInfo]::InvariantCulture)
    }
    $w = Get-DrishtiProp $Desired 'wallpaper'
    if ($null -ne $w) {
        $cache.wallpaper = [ordered]@{ sha256 = [string]$w.sha256; format = [string]$w.format; size_bytes = [int64]$w.size_bytes; style = [string]$w.style
            path = (Join-Path $Paths.Assets (Get-DrishtiStagedName -Sha256 ([string]$w.sha256) -Format ([string]$w.format))) }
    }
    if ($null -ne $saver) {
        $cache.screensaver = [ordered]@{ saver = [string]$saver.saver; timeout_sec = [int]$saver.timeout_sec; secure = [bool]$saver.secure
            slideshow = @(Get-DrishtiProp $saver 'slideshow' | Where-Object { $null -ne $_ }); slideshow_folder = $Paths.Slideshow }
    }
    Write-DrishtiFileAtomic -Path $Paths.Policy -Text ($cache | ConvertTo-Json -Compress -Depth 6)
    return @{ State = 'staged'; Reason = $null }
}

function Remove-DrishtiPolicyCache {
    # No policy applies any more: the helpers stop applying. Nothing is reverted on the PC (Drishti never touches what it does not own).
    # Fix round 1 (review M-12): and the staged images (and the slideshow copies) go too.
    param($Paths)
    if (Test-Path -LiteralPath $Paths.Policy) { Remove-Item -LiteralPath $Paths.Policy -Force }
    foreach ($d in @($Paths.Slideshow, $Paths.Assets)) {
        foreach ($x in @(Get-ChildItem -LiteralPath $d -File -Force -ErrorAction SilentlyContinue)) { Remove-Item -LiteralPath $x.FullName -Force }
    }
}

function Read-DrishtiBrandingResults {
    # The helpers' result files: each believed only per Test-DrishtiResultFacts, newest per account wins; every file is removed once
    # read (also the refused ones). At most 500 files per cycle.
    param($Paths, [string]$LogPath)
    $out = @{}
    $sidType = [System.Security.Principal.SecurityIdentifier]
    # Fix round 1 (review M-10): names in the expected form first, at most 5 per account, so junk files of one user can neither starve
    # the others nor be read in their place; everything else is deleted unread (at most 500 a cycle).
    $all = @(Get-ChildItem -LiteralPath $Paths.Results -File -Force -ErrorAction SilentlyContinue | Select-Object -First 2000)
    $pattern = '^(S-1-[0-9-]{5,180})_\d{1,5}_[0-9a-f]{32}\.json$'
    $junk = @($all | Where-Object { $_.Name -notmatch $pattern } | Select-Object -First 500)
    foreach ($j in $junk) { try { Remove-Item -LiteralPath $j.FullName -Force } catch { } }
    if ($junk.Count -gt 0) { Write-DrishtiLog -Path $LogPath -Message ('branding: ' + $junk.Count + ' unexpected file(s) in results removed unread') }
    # Fix round 2 (re-review M-R1): counted per OWNER (who really created the file), not per the SID a name claims, and a file whose
    # owner is not the SID in its name is removed unread at once: one user can no longer push another's results out with forged names.
    $perOwner = @{}
    $take = @()
    foreach ($x in @($all | Where-Object { $_.Name -match $pattern } | Select-Object -First 1000)) {
        $owner = ''
        try { if (($x.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -eq 0) { $owner = (Get-Acl -LiteralPath $x.FullName).GetOwner($sidType).Value } } catch { $owner = '' }
        if ($owner -ne $x.Name.Substring(0, $x.Name.IndexOf('_'))) { try { Remove-Item -LiteralPath $x.FullName -Force } catch { }; continue }
        if (-not $perOwner.ContainsKey($owner)) { $perOwner[$owner] = @() }
        $perOwner[$owner] += , $x
    }
    foreach ($owner in @($perOwner.Keys)) {
        $mine = @($perOwner[$owner] | Sort-Object LastWriteTimeUtc -Descending)
        $take += @($mine | Select-Object -First 5)
        foreach ($x in @($mine | Select-Object -Skip 5)) { try { Remove-Item -LiteralPath $x.FullName -Force } catch { } }
    }
    foreach ($f in @($take | Select-Object -First 500)) {
        $problem = $null
        $obj = $null
        try {
            $reparse = (($f.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)
            $owner = ''
            if (-not $reparse) { $owner = (Get-Acl -LiteralPath $f.FullName).GetOwner($sidType).Value }
            $text = ''
            if (-not $reparse -and $f.Length -le 16384) { $text = [System.IO.File]::ReadAllText($f.FullName) }
            if ($text) { $obj = $text | ConvertFrom-Json }
            $problem = Test-DrishtiResultFacts -FileName $f.Name -OwnerSid $owner -ContentSid ([string](Get-DrishtiProp $obj 'sid')) -IsReparse $reparse -Size $f.Length
        }
        catch { $problem = 'is not readable' }
        try { Remove-Item -LiteralPath $f.FullName -Force } catch { }
        if ($problem) {
            Write-DrishtiLog -Path $LogPath -Message ('branding: a result file ' + $problem + ': ignored')
            continue
        }
        $sid = [string]$obj.sid
        if (-not $out.ContainsKey($sid) -or [string]$obj.observed_at -gt [string]$out[$sid].observed_at) { $out[$sid] = $obj }
    }
    return $out
}

function Get-DrishtiSessionFacts {
    # The interactive sessions now: each Explorer process gives a session id and its owner's SID (no name is read), query.exe gives
    # the state (Active or Disc) and console / remote. Returns @(@{ Sid; SessionId; Kind; State }).
    $states = @{}
    try {
        $lines = @(& (Join-Path $env:SystemRoot 'System32\query.exe') user 2>$null)
        foreach ($s in (ConvertFrom-DrishtiQueryUser -Lines $lines)) { $states[[int]$s.SessionId] = $s }
    }
    catch { }
    $out = @()
    $seen = @{}
    foreach ($p in @(Get-CimInstance -ClassName Win32_Process -Filter "Name = 'explorer.exe'" -ErrorAction SilentlyContinue)) {
        $sid = $null
        try { $sid = (Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid).Sid } catch { $sid = $null }
        if (-not $sid -or $sid -notmatch $script:SidPattern) { continue }
        $key = $sid + '/' + $p.SessionId
        if ($seen.ContainsKey($key)) { continue }
        $seen[$key] = $true
        $st = 'Active'
        $kind = 'unknown'
        if ($states.ContainsKey([int]$p.SessionId)) { $st = $states[[int]$p.SessionId].State; $kind = $states[[int]$p.SessionId].Kind }
        $out += , @{ Sid = $sid; SessionId = [int]$p.SessionId; Kind = $kind; State = $st }
    }
    return , $out
}

function Start-DrishtiUserHelpers {
    # The registered task \Drishti\DrishtiUserHelper (group principal: the local Users group, limited rights) is started on demand:
    # Task Scheduler runs one instance inside each signed-in member's own session with that session's own token. No password, no
    # logoff, no Explorer restart, nothing unlocked. (UNVERIFIED on a real PC: tests/windows-lab/branding.lab.test.ts.)
    # Fix round 1 (review M-9): returns $null when started, else the reason (logged and reported by the agent).
    try {
        if (-not (Get-ScheduledTask -TaskPath $script:HelperTaskPath -TaskName $script:HelperTaskName -ErrorAction SilentlyContinue)) {
            return 'the per-user helper task \Drishti\DrishtiUserHelper is not registered (reinstall the agent)'
        }
        Start-ScheduledTask -TaskPath $script:HelperTaskPath -TaskName $script:HelperTaskName
        return $null
    }
    catch { return ('the per-user helper task could not be started (' + $_.Exception.GetType().Name + ')') }
}
