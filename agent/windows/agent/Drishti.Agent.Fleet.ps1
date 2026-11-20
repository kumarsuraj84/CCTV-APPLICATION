<#
.SYNOPSIS
  CityKart Drishti Windows agent: fleet changes (package F-1). Dot-sourced by Drishti-Agent.ps1 after Drishti.Agent.Common.ps1 and
  Drishti.Agent.Branding.ps1. Defines functions only; running it does nothing else.

.DESCRIPTION
  docs/drishti/fleet-changes.md. A signed command from the check-in answer is handled in this order, and nothing runs unless every
  step passes:
    1. VERIFY: the ECDSA P-256 signature (Windows CNG) over the exact text received, by a key this computer trusts (from enrolment, or
       introduced later by a signed rotation message; a retiring key only until its bound end; never a revoked one); then the fields:
       this computer, not before / not after (five minutes of clock skew), not seen before, counter above the floor, the package hash
       in the library's form, the parameters against the declared schema (safe characters only, never a switch).
    2. STAGE: download the package of THIS command (POST /api/agent/artifact), check its SHA-256, keep it in the administrators-only
       staging folder (never a user-writable path).
    3. JOURNAL the intent (the envelope, the attempt) BEFORE acting; acknowledge and say "started".
    4. EXECUTE with a timeout, the output captured to files in the private work folder, read back bounded (4 KB tail) and scrubbed.
       msi: msiexec.exe /i|/x <staged> <args>; exe: <staged> <args>; ps1: powershell.exe -NoProfile -NonInteractive
       -ExecutionPolicy RemoteSigned -File <staged> <args>; cmd: cmd.exe /d /c <staged> <args>. Never Invoke-Expression, never an
       encoded command, never a policy that switches script checks off.
       Built-in actions: a controlled restart (shutdown.exe /r with a user-visible warning of at least five minutes, within the
       signed window, aborted by shutdown.exe /a on the administrator's stop request; never an immediate restart) and Windows Updates
       through the Windows Update Agent API (search, download, install; a pending restart is reported, never done here).
    5. JOURNAL the outcome, then VERIFY by the detection rule (never the exit code alone) and report both.
  After a restart or a lost answer the journal decides: a recorded outcome is reported again; an intent without an outcome is
  decided by the detection rule when the server asks (reconcile), never by running again. Queued commands are re-checked before they
  run (expiry, withdrawal by the server, stop requests).
  Nothing here asks for, stores or handles a user's sign-in secret, and nothing enables or changes a local administrator account.
  PowerShell 5.1, plain ASCII.
#>

$script:FleetCommandDomain = 'drishti.command.v1'
$script:FleetKeyDomain = 'drishti.key.v1'
$script:FleetSkewSec = 300
$script:FleetSafeValue = '^[A-Za-z0-9 ._:/\\@=,+{}#-]*$'
$script:FleetMaxOutput = 4096

function Get-DrishtiFleetPaths {
    param([string]$DataRoot = (Join-Path $env:ProgramData 'Drishti\Agent'))
    $root = Join-Path $DataRoot 'fleet'
    return @{
        Root    = $root
        Staging = (Join-Path $root 'staging')
        Journal = (Join-Path $root 'journal')
        Work    = (Join-Path $root 'work')
        Keys    = (Join-Path $root 'keys.json')
        State   = (Join-Path $root 'state.json')
    }
}

# ---------------------------------------------------------------------------------------------------------------
# Pure functions (no I/O). Each one has a TypeScript twin (lib/fleet/envelope.ts, lib/fleet/library.ts) and a parity test.
# ---------------------------------------------------------------------------------------------------------------
function ConvertFrom-DrishtiB64Url {
    param([string]$Text)
    $s = $Text.Replace('-', '+').Replace('_', '/')
    switch ($s.Length % 4) { 2 { $s += '==' } 3 { $s += '=' } }
    return [System.Convert]::FromBase64String($s)
}

function Get-DrishtiKeyId {
    # The key id derived from the public point (lib/fleet/envelope.ts keyIdOf).
    param([string]$X, [string]$Y)
    return ('k-' + (ConvertTo-DrishtiSha256Hex ($script:FleetKeyDomain + "`n" + $X + '.' + $Y)).Substring(0, 24))
}

function Test-DrishtiSignature {
    # ECDSA P-256 / SHA-256 over UTF-8 (domain + LF + text); signature IEEE P1363 (r || s), base64url. The public key is imported as a
    # CNG ECCPUBLICBLOB ('ECS1', 32, X, Y): no compiled code, no third-party library. Any malformed input is $false.
    param([string]$Domain, [string]$Text, [string]$Signature, [string]$X, [string]$Y)
    try {
        if ($Signature -notmatch '^[A-Za-z0-9_-]{86}$') { return $false }
        $xb = ConvertFrom-DrishtiB64Url $X
        $yb = ConvertFrom-DrishtiB64Url $Y
        if ($xb.Length -ne 32 -or $yb.Length -ne 32) { return $false }
        $blob = New-Object byte[] 72
        # BCRYPT_ECDSA_PUBLIC_P256_MAGIC 'ECS1' and the key length 32, little-endian.
        $blob[0] = 0x45; $blob[1] = 0x43; $blob[2] = 0x53; $blob[3] = 0x31; $blob[4] = 0x20
        [System.Array]::Copy($xb, 0, $blob, 8, 32)
        [System.Array]::Copy($yb, 0, $blob, 40, 32)
        $key = [System.Security.Cryptography.CngKey]::Import($blob, [System.Security.Cryptography.CngKeyBlobFormat]::EccPublicBlob)
        $ec = New-Object System.Security.Cryptography.ECDsaCng($key)
        try {
            $ec.HashAlgorithm = [System.Security.Cryptography.CngAlgorithm]::Sha256
            $data = [System.Text.Encoding]::UTF8.GetBytes($Domain + "`n" + $Text)
            return [bool]$ec.VerifyData($data, (ConvertFrom-DrishtiB64Url $Signature))
        }
        finally { $ec.Dispose(); $key.Dispose() }
    }
    catch { return $false }
}

function ConvertFrom-DrishtiUtc {
    # "YYYY-MM-DDTHH:MM:SSZ" to Unix seconds; $null for anything else.
    param([string]$Text)
    if ($Text -notmatch '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$') { return $null }
    $d = [DateTime]::MinValue
    if (-not [DateTime]::TryParseExact($Text, "yyyy-MM-dd'T'HH:mm:ss'Z'", [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]'AdjustToUniversal, AssumeUniversal', [ref]$d)) { return $null }
    return [double]([DateTimeOffset]::new($d, [TimeSpan]::Zero).ToUnixTimeSeconds())
}

function Test-DrishtiParamValue {
    # A parameter value never carries a quote or a shell / cmd.exe metacharacter, and never starts like a switch (- or /).
    param([string]$Value)
    if ($Value -notmatch $script:FleetSafeValue) { return $false }
    if ($Value -match '^[-/]') { return $false }
    return $true
}

function Test-DrishtiCommandParams {
    # The exact parameters against the declared schema (lib/fleet/library.ts checkParams, the part that matters for execution).
    param($Schema, $Params)
    $names = @()
    if ($null -ne $Schema) { $names = @($Schema.PSObject.Properties | ForEach-Object { $_.Name }) }
    if ($null -ne $Params) {
        foreach ($p in $Params.PSObject.Properties) {
            if ($names -notcontains $p.Name) { return $false }
            $spec = $Schema.($p.Name)
            $t = [string](Get-DrishtiProp $spec 'type')
            if ($t -eq 'string') {
                if (-not ($p.Value -is [string])) { return $false }
                if (-not (Test-DrishtiParamValue $p.Value)) { return $false }
                $max = Get-DrishtiProp $spec 'max_length'
                if ($null -ne $max -and $p.Value.Length -gt [int]$max) { return $false }
                $enum = Get-DrishtiProp $spec 'enum'
                if ($null -ne $enum -and @($enum) -notcontains $p.Value) { return $false }
            }
            elseif ($t -eq 'integer') {
                if (-not ($p.Value -is [int] -or $p.Value -is [long] -or $p.Value -is [int64])) { return $false }
                if ([int64]$p.Value -lt [int64](Get-DrishtiProp $spec 'min') -or [int64]$p.Value -gt [int64](Get-DrishtiProp $spec 'max')) { return $false }
            }
            elseif ($t -eq 'boolean') {
                if (-not ($p.Value -is [bool])) { return $false }
            }
            else { return $false }
        }
    }
    return $true
}

function Get-DrishtiEnvelopeCheck {
    # The agent's acceptance of one delivered command, in the order of lib/fleet/envelope.ts checkEnvelope. $Keys: hashtable key id ->
    # @{ x; y; not_after (Unix s or $null); revoked }. $Seen: hashtable command id -> @{ counter; not_after }. Returns
    # @{ Ok; Reason; Envelope }.
    param($Command, [string]$DeviceId, [hashtable]$Keys, [hashtable]$Seen, [double]$CounterFloor, [double]$NowSec)
    $kid = [string](Get-DrishtiProp $Command 'key_id')
    $text = [string](Get-DrishtiProp $Command 'envelope')
    $sig = [string](Get-DrishtiProp $Command 'signature')
    if (-not $Keys.ContainsKey($kid)) { return @{ Ok = $false; Reason = 'unknown_key'; Envelope = $null } }
    $k = $Keys[$kid]
    if ([bool]$k.revoked) { return @{ Ok = $false; Reason = 'revoked_key'; Envelope = $null } }
    if ($null -ne $k.not_after -and $NowSec -gt [double]$k.not_after) { return @{ Ok = $false; Reason = 'retired_key'; Envelope = $null } }
    if (-not (Test-DrishtiSignature -Domain $script:FleetCommandDomain -Text $text -Signature $sig -X $k.x -Y $k.y)) { return @{ Ok = $false; Reason = 'bad_signature'; Envelope = $null } }
    $e = $null
    try { $e = $text | ConvertFrom-Json } catch { return @{ Ok = $false; Reason = 'malformed'; Envelope = $null } }
    if ([int](Get-DrishtiProp $e 'v') -ne 1 -or [string](Get-DrishtiProp $e 'type') -ne 'command' -or [string](Get-DrishtiProp $e 'command_id') -ne [string](Get-DrishtiProp $Command 'command_id') -or [string](Get-DrishtiProp $e 'key_id') -ne $kid) {
        return @{ Ok = $false; Reason = 'malformed'; Envelope = $null }
    }
    if ([string](Get-DrishtiProp $e 'device_id') -ne $DeviceId) { return @{ Ok = $false; Reason = 'wrong_device'; Envelope = $null } }
    $nb = ConvertFrom-DrishtiUtc ([string](Get-DrishtiProp $e 'not_before'))
    $na = ConvertFrom-DrishtiUtc ([string](Get-DrishtiProp $e 'not_after'))
    if ($null -eq $nb -or $null -eq $na) { return @{ Ok = $false; Reason = 'malformed'; Envelope = $null } }
    if ($NowSec + $script:FleetSkewSec -lt $nb) { return @{ Ok = $false; Reason = 'not_yet'; Envelope = $null } }
    if ($NowSec -ge $na) { return @{ Ok = $false; Reason = 'expired'; Envelope = $null } }
    if ($Seen.ContainsKey([string]$e.command_id)) { return @{ Ok = $false; Reason = 'replayed'; Envelope = $null } }
    if ([double]$e.counter -le $CounterFloor) { return @{ Ok = $false; Reason = 'counter_too_old'; Envelope = $null } }
    if ([string]$e.artifact.sha256 -notmatch '^[0-9a-f]{64}$') { return @{ Ok = $false; Reason = 'unknown_artifact_hash'; Envelope = $null } }
    if (-not (Test-DrishtiCommandParams -Schema $e.definition.params_schema -Params $e.params)) { return @{ Ok = $false; Reason = 'bad_parameters'; Envelope = $null } }
    return @{ Ok = $true; Reason = ''; Envelope = $e }
}

function Get-DrishtiKeyMessageResult {
    # Applies a signed key message to the trusted keys (lib/fleet/envelope.ts applyKeyMessage). Rotation: signed by a trusted key, it
    # adds the new key (whose id must match its point) and bounds the signer's acceptance (at most 31 days). Revocation: signed by
    # ANOTHER trusted key. Returns @{ Ok; Reason; Keys }.
    param([hashtable]$Keys, $Message, [double]$NowSec)
    $by = [string](Get-DrishtiProp $Message 'signed_by')
    if (-not $Keys.ContainsKey($by)) { return @{ Ok = $false; Reason = 'unknown signer'; Keys = $Keys } }
    $s = $Keys[$by]
    if ([bool]$s.revoked -or ($null -ne $s.not_after -and [double]$s.not_after -le $NowSec)) { return @{ Ok = $false; Reason = 'untrusted signer'; Keys = $Keys } }
    $text = [string](Get-DrishtiProp $Message 'envelope')
    if (-not (Test-DrishtiSignature -Domain $script:FleetKeyDomain -Text $text -Signature ([string](Get-DrishtiProp $Message 'signature')) -X $s.x -Y $s.y)) {
        return @{ Ok = $false; Reason = 'bad signature'; Keys = $Keys }
    }
    $b = $text | ConvertFrom-Json
    if ([string]$b.type -eq 'key_rotation') {
        $nk = $b.new_key
        if ([string]$b.old_key_id -ne $by -or (Get-DrishtiKeyId -X ([string]$nk.x) -Y ([string]$nk.y)) -ne [string]$nk.key_id) { return @{ Ok = $false; Reason = 'mismatch'; Keys = $Keys } }
        $until = ConvertFrom-DrishtiUtc ([string]$b.old_key_not_after)
        if ($null -eq $until -or $until -gt $NowSec + 31 * 86400) { return @{ Ok = $false; Reason = 'unbounded'; Keys = $Keys } }
        if (-not $Keys.ContainsKey([string]$nk.key_id)) { $Keys[[string]$nk.key_id] = @{ x = [string]$nk.x; y = [string]$nk.y; not_after = $null; revoked = $false } }
        if ($null -eq $s.not_after -or [double]$s.not_after -gt $until) { $s.not_after = $until }
        return @{ Ok = $true; Reason = ''; Keys = $Keys }
    }
    if ([string]$b.type -eq 'key_revocation') {
        if ([string]$b.key_id -eq $by) { return @{ Ok = $false; Reason = 'self'; Keys = $Keys } }
        if ($Keys.ContainsKey([string]$b.key_id)) { $Keys[[string]$b.key_id].revoked = $true }
        return @{ Ok = $true; Reason = ''; Keys = $Keys }
    }
    return @{ Ok = $false; Reason = 'unknown message'; Keys = $Keys }
}

function Get-DrishtiCommandArguments {
    # The run definition's argument templates with "{name}" replaced by the checked parameter values (lib/fleet/library.ts
    # buildArguments); one element per argument.
    param($Definition, $Params)
    $out = @()
    $run = Get-DrishtiProp $Definition 'run'
    if ($null -eq $run) { return , $out }
    foreach ($t in @($run.args)) {
        $a = [regex]::Replace([string]$t, '\{([a-z][a-z0-9_]*)\}', {
                param($m)
                $v = Get-DrishtiProp $Params $m.Groups[1].Value
                if ($null -eq $v) { return '' }
                if ($v -is [bool]) { if ($v) { return 'true' } else { return 'false' } }
                return [string]$v
            })
        $out += , $a
    }
    return , $out
}

function ConvertTo-DrishtiArgument {
    # One argument for a Windows command line: quoted when it holds a space (values cannot hold a quote: Test-DrishtiParamValue).
    param([string]$Value)
    if ($Value -eq '') { return '""' }
    if ($Value -notmatch '\s') { return $Value }
    $v = $Value
    if ($v.EndsWith('\')) { $v = $v + '\' }
    return ('"' + $v + '"')
}

function Get-DrishtiProcessPlan {
    # What is started for a package: @{ File; Args } (Args already quoted). The staged path comes from the administrators-only folder.
    param([string]$PackageType, [string]$Action, [string]$StagedPath, [string[]]$Arguments)
    $q = @($Arguments | ForEach-Object { ConvertTo-DrishtiArgument $_ })
    $sys = Join-Path $env:SystemRoot 'System32'
    switch ($PackageType) {
        'msi' {
            $verb = '/i'
            if ($Action -eq 'software.uninstall') { $verb = '/x' }
            return @{ File = (Join-Path $sys 'msiexec.exe'); Args = (@($verb, (ConvertTo-DrishtiArgument $StagedPath)) + $q) }
        }
        'exe' { return @{ File = $StagedPath; Args = $q } }
        'ps1' { return @{ File = (Join-Path $sys 'WindowsPowerShell\v1.0\powershell.exe'); Args = (@('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', (ConvertTo-DrishtiArgument $StagedPath)) + $q) } }
        'cmd' { return @{ File = (Join-Path $sys 'cmd.exe'); Args = (@('/d', '/c', (ConvertTo-DrishtiArgument $StagedPath)) + $q) } }
    }
    return $null
}

function Get-DrishtiRedactedOutput {
    # The bounded tail of a program's output (at most $Max characters), with "name=value" secrets scrubbed (lib/jobs/redact.ts).
    param([string]$Text, [int]$Max = $script:FleetMaxOutput)
    if (-not $Text) { return '' }
    $t = $Text
    if ($t.Length -gt $Max) { $t = $t.Substring($t.Length - $Max) }
    $t = [regex]::Replace($t, '(?i)\b(passw\w*|pwd|passphrase|secret|token|psk|api[_-]?key|community)(\s*[=:]\s*)("[^"]*"|''[^'']*''|[^\s,;&]+)', '$1$2[redacted]')
    $t = [regex]::Replace($t, '(?i)\bbearer\s+\S+', 'Bearer [redacted]')
    $t = [regex]::Replace($t, '[^\x09\x0a\x0d\x20-\x7e]', '?')
    return $t
}

function Get-DrishtiJournalDecision {
    # What to do with a verified command given its journal entry (by idempotency key): 'run' (never journalled, or an earlier attempt
    # that reconciliation showed did not happen and this is a LATER attempt), 'report' (an outcome is recorded: report it again), or
    # 'wait' (an intent without an outcome: only the detection rule decides, when the server asks).
    param($Entry, [int]$Attempt)
    if ($null -eq $Entry) { return 'run' }
    $st = [string](Get-DrishtiProp $Entry 'state')
    if ($st -eq 'done') { return 'report' }
    if ($st -eq 'not_applied' -and $Attempt -gt [int](Get-DrishtiProp $Entry 'attempt')) { return 'run' }
    return 'wait'
}

function Get-DrishtiReconcileAnswer {
    # The answer to "what does your journal say about this job?" (never by running again): a recorded outcome; for an intent without an
    # outcome, the detection rule decides (match: applied; mismatch: not_applied; otherwise unknown); no entry: not_applied.
    param($Entry, [string]$Detection)
    if ($null -eq $Entry) { return 'not_applied' }
    $st = [string](Get-DrishtiProp $Entry 'state')
    if ($st -eq 'not_applied') { return 'not_applied' }
    if ($st -eq 'done') {
        $o = [string](Get-DrishtiProp $Entry 'outcome')
        if ($o -eq 'applied') { return 'applied' }
        if ($o -eq 'partial') { return 'partial' }
        return 'not_applied'
    }
    if ($Detection -eq 'match') { return 'applied' }
    if ($Detection -eq 'mismatch') { return 'not_applied' }
    return 'unknown'
}

function Get-DrishtiExitOutcome {
    # An exit code is only the program's own claim: success codes give 'applied' (to be verified), others 'failed'.
    param($Run, [int]$ExitCode, [bool]$TimedOut)
    if ($TimedOut) { return @{ Outcome = 'unknown'; RebootPending = $false } }
    $ok = @($Run.success_exit_codes) -contains $ExitCode
    $reboot = @(Get-DrishtiProp $Run 'reboot_exit_codes') -contains $ExitCode
    if ($ok) { return @{ Outcome = 'applied'; RebootPending = $reboot } }
    return @{ Outcome = 'failed'; RebootPending = $reboot }
}

function Get-DrishtiRestartPlan {
    # A controlled restart is never immediate: the warning is at least five minutes (or the library's minimum, or the parameter if
    # larger) and the restart must happen before the signed end. Returns @{ Ok; DelaySec; Reason }.
    param([int]$WarningMinutes, [int]$MinWarningMinutes, [double]$NotAfterSec, [double]$NowSec)
    $min = [Math]::Max(5, $MinWarningMinutes)
    $w = [Math]::Max($min, $WarningMinutes)
    $delay = $w * 60
    if ($NowSec + $delay -ge $NotAfterSec) { return @{ Ok = $false; DelaySec = 0; Reason = 'the warning would end after the maintenance window' } }
    return @{ Ok = $true; DelaySec = [int]$delay; Reason = '' }
}

function Compare-DrishtiVersion {
    # -1 / 0 / 1 for dotted numeric versions; missing parts count as 0.
    param([string]$A, [string]$B)
    $pa = @($A -split '\.' | ForEach-Object { [int64]($_ -replace '[^0-9].*$', '0') })
    $pb = @($B -split '\.' | ForEach-Object { [int64]($_ -replace '[^0-9].*$', '0') })
    for ($i = 0; $i -lt [Math]::Max($pa.Count, $pb.Count); $i++) {
        $x = 0; $y = 0
        if ($i -lt $pa.Count) { $x = $pa[$i] }
        if ($i -lt $pb.Count) { $y = $pb[$i] }
        if ($x -lt $y) { return -1 }
        if ($x -gt $y) { return 1 }
    }
    return 0
}

function Test-DrishtiStagedPath {
    # The staged file must be a plain name directly inside the staging folder (no "..", no other folder).
    param([string]$Path, [string]$StagingRoot)
    $full = [System.IO.Path]::GetFullPath($Path)
    $root = [System.IO.Path]::GetFullPath($StagingRoot).TrimEnd('\') + '\'
    return ($full.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase) -and ($full.Substring($root.Length) -notmatch '[\\/]'))
}

function New-DrishtiFleetReport {
    param([string]$Kind, [string]$JobId, [string]$CommandId, $Body)
    $rid = $Kind + ':' + $(if ($CommandId) { $CommandId } else { $JobId }) + ':' + ([guid]::NewGuid().ToString('N').Substring(0, 8))
    $r = [ordered]@{ report_id = $rid; job_id = $JobId; kind = $Kind; body = $Body }
    if ($CommandId) { $r['command_id'] = $CommandId }
    return $r
}

# ---------------------------------------------------------------------------------------------------------------
# Detection rules (read-only)
# ---------------------------------------------------------------------------------------------------------------
function Get-DrishtiDetection {
    # Evaluates the library's detection rule on this computer. Returns @{ Outcome = match|mismatch|inconclusive|unsupported;
    # Expected; Observed } (small maps, no paths of user profiles, no values beyond what the rule names).
    param($Rule, $Entry = $null)
    $t = [string](Get-DrishtiProp $Rule 'type')
    try {
        switch ($t) {
            'msi_product' {
                $code = [string]$Rule.product_code
                $found = $null
                foreach ($base in @('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall')) {
                    $k = Join-Path $base $code
                    if (Test-Path -LiteralPath $k) { $found = Get-ItemProperty -LiteralPath $k -ErrorAction SilentlyContinue; break }
                }
                $present = $null -ne $found
                $ok = ($present -eq [bool]$Rule.present)
                $minv = Get-DrishtiProp $Rule 'min_version'
                if ($ok -and $present -and $minv) { $ok = (Compare-DrishtiVersion ([string](Get-DrishtiProp $found 'DisplayVersion')) ([string]$minv)) -ge 0 }
                return @{ Outcome = $(if ($ok) { 'match' } else { 'mismatch' }); Expected = @{ present = [bool]$Rule.present }; Observed = @{ present = $present } }
            }
            'file_sha256' {
                if (-not (Test-Path -LiteralPath $Rule.path -PathType Leaf)) { return @{ Outcome = 'mismatch'; Expected = @{ sha256 = $Rule.sha256 }; Observed = @{ present = $false } } }
                $h = Get-DrishtiFileSha256 -Path $Rule.path
                return @{ Outcome = $(if ($h -eq $Rule.sha256) { 'match' } else { 'mismatch' }); Expected = @{ sha256 = $Rule.sha256 }; Observed = @{ sha256 = $h } }
            }
            'file_version' {
                if (-not (Test-Path -LiteralPath $Rule.path -PathType Leaf)) { return @{ Outcome = 'mismatch'; Expected = @{ min_version = $Rule.min_version }; Observed = @{ present = $false } } }
                $v = [string](Get-Item -LiteralPath $Rule.path).VersionInfo.FileVersion
                return @{ Outcome = $(if ((Compare-DrishtiVersion $v $Rule.min_version) -ge 0) { 'match' } else { 'mismatch' }); Expected = @{ min_version = $Rule.min_version }; Observed = @{ version = $v } }
            }
            'file_absent' {
                $present = Test-Path -LiteralPath $Rule.path
                return @{ Outcome = $(if ($present) { 'mismatch' } else { 'match' }); Expected = @{ absent = $true }; Observed = @{ absent = (-not $present) } }
            }
            'registry_value' {
                $k = 'HKLM:\' + $Rule.key
                $v = $null
                if (Test-Path -LiteralPath $k) { $v = (Get-ItemProperty -LiteralPath $k -ErrorAction SilentlyContinue).($Rule.name) }
                return @{ Outcome = $(if ($null -ne $v -and [string]$v -eq [string]$Rule.equals) { 'match' } else { 'mismatch' }); Expected = @{ value = [string]$Rule.equals }; Observed = @{ value = [string]$v } }
            }
            'service_state' {
                $svc = Get-Service -Name $Rule.name -ErrorAction SilentlyContinue
                $st = 'absent'
                if ($null -ne $svc) { $st = ([string]$svc.Status).ToLowerInvariant() }
                return @{ Outcome = $(if ($st -eq $Rule.state) { 'match' } else { 'mismatch' }); Expected = @{ state = $Rule.state }; Observed = @{ state = $st } }
            }
            'boot_after_command' {
                $sched = [double](Get-DrishtiProp $Entry 'restart_at')
                $boot = [double]([DateTimeOffset]::new((Get-CimInstance -ClassName Win32_OperatingSystem).LastBootUpTime.ToUniversalTime(), [TimeSpan]::Zero).ToUnixTimeSeconds())
                if ($sched -le 0) { return @{ Outcome = 'inconclusive'; Expected = @{}; Observed = @{ boot = $boot } } }
                return @{ Outcome = $(if ($boot -gt $sched - 600) { 'match' } else { 'mismatch' }); Expected = @{ boot_after = $sched }; Observed = @{ boot = $boot } }
            }
            'no_missing_updates' {
                $missing = Get-DrishtiMissingUpdates -Classes @((Get-DrishtiProp $Entry 'classes'))
                return @{ Outcome = $(if ($missing.Count -eq 0) { 'match' } else { 'mismatch' }); Expected = @{ missing = 0 }; Observed = @{ missing = $missing.Count } }
            }
            default { return @{ Outcome = 'unsupported'; Expected = @{}; Observed = @{} } }
        }
    }
    catch { return @{ Outcome = 'inconclusive'; Expected = @{}; Observed = @{ error = $_.Exception.GetType().Name } } }
}

# ---------------------------------------------------------------------------------------------------------------
# Windows Update (the supported Windows Update Agent API; nothing here restarts the computer)
# ---------------------------------------------------------------------------------------------------------------
$script:UpdateClassNames = @{ security = 'Security Updates'; critical = 'Critical Updates'; definition = 'Definition Updates'; other = 'Updates' }

function Get-DrishtiMissingUpdates {
    param([string[]]$Classes)
    $want = @($Classes | ForEach-Object { $script:UpdateClassNames[$_] })
    $session = New-Object -ComObject Microsoft.Update.Session
    $searcher = $session.CreateUpdateSearcher()
    $res = $searcher.Search("IsInstalled=0 and Type='Software' and IsHidden=0")
    $out = @()
    foreach ($u in $res.Updates) {
        $names = @($u.Categories | ForEach-Object { $_.Name })
        if (@($names | Where-Object { $want -contains $_ }).Count -gt 0) { $out += , $u }
    }
    return , $out
}

function Invoke-DrishtiWindowsUpdate {
    # Returns @{ Outcome; ExitCode (the WUA result code); RebootPending; Message }.
    param([string[]]$Classes, [int]$TimeoutSec = 7200)
    $updates = Get-DrishtiMissingUpdates -Classes $Classes
    if ($updates.Count -eq 0) { return @{ Outcome = 'applied'; ExitCode = 2; RebootPending = $false; Message = 'no update of the selected classes was missing' } }
    $session = New-Object -ComObject Microsoft.Update.Session
    $coll = New-Object -ComObject Microsoft.Update.UpdateColl
    foreach ($u in $updates) { if (-not $u.EulaAccepted) { continue }; [void]$coll.Add($u) }
    if ($coll.Count -eq 0) { return @{ Outcome = 'failed'; ExitCode = 0; RebootPending = $false; Message = 'every missing update needs a licence acceptance: install it by hand' } }
    $dl = $session.CreateUpdateDownloader()
    $dl.Updates = $coll
    [void]$dl.Download()
    $inst = $session.CreateUpdateInstaller()
    $inst.Updates = $coll
    $r = $inst.Install()
    # OperationResultCode: 2 succeeded, 3 succeeded with errors, 4 failed, 5 aborted.
    $code = [int]$r.ResultCode
    $outcome = 'failed'
    if ($code -eq 2) { $outcome = 'applied' } elseif ($code -eq 3) { $outcome = 'partial' }
    return @{ Outcome = $outcome; ExitCode = $code; RebootPending = [bool]$r.RebootRequired; Message = ('' + $coll.Count + ' update(s), result ' + $code) }
}

# ---------------------------------------------------------------------------------------------------------------
# State, journal, staging
# ---------------------------------------------------------------------------------------------------------------
function Read-DrishtiFleetState {
    param($Paths, [string]$LogPath)
    $s = @{ seen = @{}; counter_floor = 0; pending = @(); queued = @() }
    if (-not (Test-Path -LiteralPath $Paths.State)) { return $s }
    try {
        $o = [System.IO.File]::ReadAllText($Paths.State) | ConvertFrom-Json
        $s.counter_floor = [double](Get-DrishtiProp $o 'counter_floor')
        $seen = Get-DrishtiProp $o 'seen'
        if ($null -ne $seen) { foreach ($p in $seen.PSObject.Properties) { $s.seen[$p.Name] = @{ counter = [double]$p.Value.counter; not_after = [double]$p.Value.not_after } } }
        $s.pending = @(Get-DrishtiProp $o 'pending' | Where-Object { $null -ne $_ })
        $s.queued = @(Get-DrishtiProp $o 'queued' | Where-Object { $null -ne $_ })
    }
    catch {
        # A damaged state file: the seen ids are lost, so the counter floor is raised to the highest counter in the journal (nothing
        # older can come back) and the file is set aside.
        Move-Item -LiteralPath $Paths.State -Destination ($Paths.State + '.corrupt-' + [DateTime]::UtcNow.ToString('yyyyMMddHHmmss')) -Force
        Write-DrishtiLog -Path $LogPath -Message 'fleet: state.json was damaged: kept aside; the replay floor is raised from the journal'
        foreach ($f in @(Get-ChildItem -LiteralPath $Paths.Journal -Filter '*.json' -File -ErrorAction SilentlyContinue)) {
            try { $j = [System.IO.File]::ReadAllText($f.FullName) | ConvertFrom-Json; $s.counter_floor = [Math]::Max($s.counter_floor, [double]$j.counter) } catch { }
        }
    }
    return $s
}

function Save-DrishtiFleetState {
    param($Paths, $State)
    $o = [ordered]@{ counter_floor = $State.counter_floor; seen = $State.seen; pending = @($State.pending); queued = @($State.queued) }
    Write-DrishtiFileAtomic -Path $Paths.State -Text ($o | ConvertTo-Json -Compress -Depth 12)
}

function Read-DrishtiFleetKeys {
    param($Paths)
    $keys = @{}
    if (-not (Test-Path -LiteralPath $Paths.Keys)) { return $keys }
    $o = [System.IO.File]::ReadAllText($Paths.Keys) | ConvertFrom-Json
    foreach ($p in $o.PSObject.Properties) {
        $na = $null
        if ($null -ne $p.Value.not_after) { $na = [double]$p.Value.not_after }
        $keys[$p.Name] = @{ x = [string]$p.Value.x; y = [string]$p.Value.y; not_after = $na; revoked = [bool]$p.Value.revoked }
    }
    return $keys
}

function Save-DrishtiFleetKeys {
    param($Paths, [hashtable]$Keys)
    Write-DrishtiFileAtomic -Path $Paths.Keys -Text ($Keys | ConvertTo-Json -Compress -Depth 5)
}

function Add-DrishtiTrustedKeys {
    # Keys from the enrolment answer or the first fleet check-in (bootstrap over the authenticated TLS channel). Only when none is held:
    # once a computer trusts a key, a new one comes only by a signed rotation message.
    param($Paths, $KeyList)
    $keys = Read-DrishtiFleetKeys $Paths
    if ($keys.Count -gt 0) { return $keys }
    foreach ($k in @($KeyList)) {
        if ($null -eq $k) { continue }
        $id = [string]$k.key_id
        if ((Get-DrishtiKeyId -X ([string]$k.x) -Y ([string]$k.y)) -ne $id) { continue }
        $na = $null
        $t = ConvertFrom-DrishtiUtc ([string](Get-DrishtiProp $k 'not_after'))
        if ($null -ne $t) { $na = $t }
        $keys[$id] = @{ x = [string]$k.x; y = [string]$k.y; not_after = $na; revoked = $false }
    }
    if ($keys.Count -gt 0) { Save-DrishtiFleetKeys -Paths $Paths -Keys $keys }
    return $keys
}

function Get-DrishtiJournalPath {
    param($Paths, [string]$IdempotencyKey)
    return (Join-Path $Paths.Journal ((ConvertTo-DrishtiSha256Hex $IdempotencyKey) + '.json'))
}

function Read-DrishtiJournalEntry {
    param($Paths, [string]$IdempotencyKey)
    $p = Get-DrishtiJournalPath -Paths $Paths -IdempotencyKey $IdempotencyKey
    if (-not (Test-Path -LiteralPath $p)) { return $null }
    try { return ([System.IO.File]::ReadAllText($p) | ConvertFrom-Json) } catch { return $null }
}

function Save-DrishtiJournalEntry {
    param($Paths, $Entry)
    Write-DrishtiFileAtomic -Path (Get-DrishtiJournalPath -Paths $Paths -IdempotencyKey ([string]$Entry.idempotency_key)) -Text ($Entry | ConvertTo-Json -Compress -Depth 12)
}

function Invoke-DrishtiStagePackage {
    # Downloads the package of THIS command into the staging folder (administrators only), checks the SHA-256, and returns the staged
    # path ($null with a reason when it cannot). The name is <sha256>.<type>: nothing from the server chooses a path.
    param($Paths, [string]$BaseUrl, [string]$Bearer, $Envelope)
    $sha = [string]$Envelope.artifact.sha256
    $type = [string]$Envelope.artifact.package_type
    if ($type -notin @('msi', 'exe', 'ps1', 'cmd')) { return @{ Path = $null; Reason = 'unknown_artifact_hash' } }
    $final = Join-Path $Paths.Staging ($sha + '.' + $type)
    if (-not (Test-DrishtiStagedPath -Path $final -StagingRoot $Paths.Staging)) { return @{ Path = $null; Reason = 'staging_unsafe' } }
    if ((Test-Path -LiteralPath $final) -and (Get-DrishtiFileSha256 -Path $final) -eq $sha) { return @{ Path = $final; Reason = '' } }
    $tmp = Join-Path $Paths.Staging ($sha + '.download')
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force }
    $status = Invoke-DrishtiDownload -BaseUrl $BaseUrl -Bearer $Bearer -Sha256 $sha -OutFile $tmp -Path '/api/agent/artifact'
    # A busy or unreachable server (no answer, 429, 502, 503, 504) is not a refusal: the command waits for the next check-in.
    if (@(0, 429, 502, 503, 504) -contains $status) { return @{ Path = $null; Reason = 'download_busy' } }
    if ($status -ne 200 -or -not (Test-Path -LiteralPath $tmp)) { return @{ Path = $null; Reason = 'download_failed' } }
    if ((Get-DrishtiFileSha256 -Path $tmp) -ne $sha) {
        Remove-Item -LiteralPath $tmp -Force
        return @{ Path = $null; Reason = 'artifact_hash_mismatch' }
    }
    if (Test-Path -LiteralPath $final) { Remove-Item -LiteralPath $final -Force }
    Move-Item -LiteralPath $tmp -Destination $final
    return @{ Path = $final; Reason = '' }
}

function Invoke-DrishtiPackage {
    # Runs a staged package with its checked arguments, hidden, with a timeout; output to files in the private work folder, read back
    # bounded and scrubbed. A program that runs past its timeout is ended with its child processes (taskkill /T /F).
    param($Paths, $Envelope, [string]$StagedPath)
    $argList = Get-DrishtiCommandArguments -Definition $Envelope.definition -Params $Envelope.params
    foreach ($a in $argList) { if (-not (Test-DrishtiParamValue ($a -replace '^[-/]', ''))) { return @{ Outcome = 'failed'; ExitCode = -1; RebootPending = $false; Message = 'refused: an argument holds a character that is not allowed'; Output = '' } } }
    $plan = Get-DrishtiProcessPlan -PackageType ([string]$Envelope.artifact.package_type) -Action ([string]$Envelope.action) -StagedPath $StagedPath -Arguments $argList
    $out = Join-Path $Paths.Work ([string]$Envelope.command_id + '.out')
    $err = Join-Path $Paths.Work ([string]$Envelope.command_id + '.err')
    $timeout = [int]$Envelope.definition.run.timeout_sec
    $p = Start-Process -FilePath $plan.File -ArgumentList $plan.Args -WindowStyle Hidden -PassThru -RedirectStandardOutput $out -RedirectStandardError $err
    $timedOut = -not $p.WaitForExit($timeout * 1000)
    if ($timedOut) {
        Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\taskkill.exe') -ArgumentList @('/PID', [string]$p.Id, '/T', '/F') -WindowStyle Hidden -Wait
    }
    $code = -1
    if (-not $timedOut) { $code = [int]$p.ExitCode }
    $text = ''
    foreach ($f in @($out, $err)) { if (Test-Path -LiteralPath $f) { $text += [System.IO.File]::ReadAllText($f); Remove-Item -LiteralPath $f -Force } }
    $o = Get-DrishtiExitOutcome -Run $Envelope.definition.run -ExitCode $code -TimedOut $timedOut
    $msg = 'exit code ' + $code
    if ($timedOut) { $msg = 'timed out after ' + $timeout + ' s (ended)' }
    return @{ Outcome = $o.Outcome; ExitCode = $code; RebootPending = $o.RebootPending; Message = $msg; Output = (Get-DrishtiRedactedOutput $text) }
}

function Invoke-DrishtiRestartCommand {
    # A controlled restart: a user-visible warning (shutdown.exe /c) of at least five minutes, inside the signed window; the
    # administrator's stop request aborts it (shutdown.exe /a). Never an immediate restart.
    param($Envelope, [double]$NowSec)
    $warn = [int](Get-DrishtiProp $Envelope.params 'warning_minutes')
    $minw = [int](Get-DrishtiProp $Envelope.definition.restart 'min_warning_minutes')
    $plan = Get-DrishtiRestartPlan -WarningMinutes $warn -MinWarningMinutes $minw -NotAfterSec (ConvertFrom-DrishtiUtc ([string]$Envelope.not_after)) -NowSec $NowSec
    if (-not $plan.Ok) { return @{ Outcome = 'failed'; ExitCode = -1; RebootPending = $false; Message = $plan.Reason; Output = ''; RestartAt = 0 } }
    $msg = [string](Get-DrishtiProp $Envelope.params 'message')
    if (-not $msg -or -not (Test-DrishtiParamValue $msg)) { $msg = 'IT will restart this computer for maintenance' }
    $msg = $msg + ' (in ' + [int]($plan.DelaySec / 60) + ' minutes; save your work)'
    $p = Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\shutdown.exe') -ArgumentList @('/r', '/t', [string]$plan.DelaySec, '/c', ('"' + $msg + '"'), '/d', 'p:4:1') -WindowStyle Hidden -PassThru -Wait
    if ($p.ExitCode -ne 0) { return @{ Outcome = 'failed'; ExitCode = [int]$p.ExitCode; RebootPending = $false; Message = 'the restart could not be scheduled'; Output = ''; RestartAt = 0 } }
    return @{ Outcome = 'applied'; ExitCode = 0; RebootPending = $true; Message = ('restart scheduled in ' + $plan.DelaySec + ' s'); Output = ''; RestartAt = ($NowSec + $plan.DelaySec) }
}

function Stop-DrishtiScheduledRestart {
    $p = Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\shutdown.exe') -ArgumentList @('/a') -WindowStyle Hidden -PassThru -Wait
    return ($p.ExitCode -eq 0)
}

# ---------------------------------------------------------------------------------------------------------------
# One fleet step per accepted check-in answer
# ---------------------------------------------------------------------------------------------------------------
function Get-DrishtiFleetUpload {
    # The `fleet` part of the next check-in: whether keys are held, their ids, and up to 50 reports not yet acknowledged.
    param($Paths, $State)
    $keys = Read-DrishtiFleetKeys $Paths
    return [ordered]@{ has_keys = ($keys.Count -gt 0); key_ids = @($keys.Keys); reports = @($State.pending | Select-Object -First 50) }
}

function Remove-DrishtiFleetPart {
    # Pure: the same check-in body without its fleet part (an older server that does not know it refuses the body). $null when none.
    param([string]$Json)
    $o = $Json | ConvertFrom-Json
    if (-not $o.PSObject.Properties['fleet']) { return $null }
    $o.PSObject.Properties.Remove('fleet')
    return ($o | ConvertTo-Json -Compress -Depth 12)
}

function Invoke-DrishtiFleetCommand {
    # Runs ONE verified command under the journal discipline. Adds its reports to $State.pending.
    param($Paths, $State, $Envelope, [string]$BaseUrl, [string]$Bearer, [string]$LogPath, [double]$NowSec)
    $e = $Envelope
    $entry = Read-DrishtiJournalEntry -Paths $Paths -IdempotencyKey ([string]$e.idempotency_key)
    $decision = Get-DrishtiJournalDecision -Entry $entry -Attempt ([int]$e.attempt)
    if ($decision -eq 'report') {
        $State.pending += , (New-DrishtiFleetReport -Kind 'result' -JobId $e.job_id -CommandId ([string]$entry.command_id) -Body ([ordered]@{ outcome = [string]$entry.outcome; exit_code = [int]$entry.exit_code; message = 'from the journal' }))
        return
    }
    if ($decision -eq 'wait') { Write-DrishtiLog -Path $LogPath -Message ('fleet: job ' + $e.job_id + ' has an unfinished journal entry: waiting for the server to ask (never run twice)'); return }
    $staged = $null
    if ([string]$e.artifact.package_type -ne 'none') {
        $st = Invoke-DrishtiStagePackage -Paths $Paths -BaseUrl $BaseUrl -Bearer $Bearer -Envelope $e
        if ($st.Reason -eq 'download_busy') { return 'busy' }
        if (-not $st.Path) {
            $State.pending += , (New-DrishtiFleetReport -Kind 'refused' -JobId $e.job_id -CommandId $e.command_id -Body ([ordered]@{ reason = $st.Reason }))
            return
        }
        $staged = $st.Path
    }
    # The intent, BEFORE acting.
    $j = [ordered]@{ idempotency_key = [string]$e.idempotency_key; job_id = [string]$e.job_id; command_id = [string]$e.command_id; attempt = [int]$e.attempt; counter = [double]$e.counter
        state = 'intent'; started_at = $NowSec; envelope = $e; outcome = ''; exit_code = 0; restart_at = 0; classes = @(Get-DrishtiProp (Get-DrishtiProp $e.definition 'patch') 'classes') }
    Save-DrishtiJournalEntry -Paths $Paths -Entry $j
    $State.pending += , (New-DrishtiFleetReport -Kind 'ack' -JobId $e.job_id -CommandId $e.command_id -Body ([ordered]@{}))
    $State.pending += , (New-DrishtiFleetReport -Kind 'start' -JobId $e.job_id -CommandId $e.command_id -Body ([ordered]@{}))
    Save-DrishtiFleetState -Paths $Paths -State $State
    $t0 = [DateTime]::UtcNow
    $r = $null
    try {
        switch ([string]$e.action) {
            'device.restart' { $r = Invoke-DrishtiRestartCommand -Envelope $e -NowSec $NowSec; $j.restart_at = $r.RestartAt }
            'windows.patch' { $r = Invoke-DrishtiWindowsUpdate -Classes @($j.classes); $r['Output'] = '' }
            default { $r = Invoke-DrishtiPackage -Paths $Paths -Envelope $e -StagedPath $staged }
        }
    }
    catch { $r = @{ Outcome = 'unknown'; ExitCode = -1; RebootPending = $false; Message = ('error: ' + $_.Exception.GetType().Name); Output = '' } }
    $j.state = 'done'
    $j.outcome = [string]$r.Outcome
    $j.exit_code = [int]$r.ExitCode
    Save-DrishtiJournalEntry -Paths $Paths -Entry $j
    $State.pending += , (New-DrishtiFleetReport -Kind 'result' -JobId $e.job_id -CommandId $e.command_id -Body ([ordered]@{
                outcome = [string]$r.Outcome; exit_code = [int]$r.ExitCode; message = [string]$r.Message; output_tail = (Get-DrishtiRedactedOutput ([string]$r.Output) 2000)
                reboot_pending = [bool]$r.RebootPending; duration_ms = [int]([DateTime]::UtcNow - $t0).TotalMilliseconds }))
    # Verification by the detection rule (a restart is verified after the computer has booted, when the server asks).
    if ($r.Outcome -eq 'applied' -and [string]$e.action -ne 'device.restart') {
        $d = Get-DrishtiDetection -Rule $e.definition.detection -Entry $j
        $State.pending += , (New-DrishtiFleetReport -Kind 'verify' -JobId $e.job_id -CommandId $e.command_id -Body ([ordered]@{ outcome = $d.Outcome; expected = $d.Expected; observed = $d.Observed }))
    }
    Save-DrishtiFleetState -Paths $Paths -State $State
    Write-DrishtiLog -Path $LogPath -Message ('fleet: job ' + $e.job_id + ' ' + $e.action + ' ' + $r.Outcome + ' (' + $r.Message + ')')
}

function Invoke-DrishtiFleetAnswer {
    # Everything the fleet part of an accepted check-in answer asks for, in order: keys, acknowledgements, withdrawals, read-only
    # requests (reconcile from the journal, verify by the detection rule, stop), new commands (verified, then queued), then the queue
    # (each re-checked for its end first). The state is saved after each step.
    param($Answer, $Paths, [string]$DeviceId, [string]$BaseUrl, [string]$Bearer, [string]$LogPath)
    if ($null -eq $Answer -or -not (Test-DrishtiProp $Answer 'fleet') -or $null -eq $Answer.fleet) { return }
    $f = $Answer.fleet
    $now = [double]([DateTimeOffset]::UtcNow.ToUnixTimeSeconds())
    $state = Read-DrishtiFleetState -Paths $Paths -LogPath $LogPath
    $keys = Read-DrishtiFleetKeys $Paths
    if ($keys.Count -eq 0 -and $null -ne (Get-DrishtiProp $f 'keys')) { $keys = Add-DrishtiTrustedKeys -Paths $Paths -KeyList $f.keys }
    foreach ($m in @(Get-DrishtiProp $f 'key_messages')) {
        if ($null -eq $m) { continue }
        $res = Get-DrishtiKeyMessageResult -Keys $keys -Message $m -NowSec $now
        if ($res.Ok) { $keys = $res.Keys; Save-DrishtiFleetKeys -Paths $Paths -Keys $keys; Write-DrishtiLog -Path $LogPath -Message ('fleet: key message applied (' + $m.kind + ')') }
        else { Write-DrishtiLog -Path $LogPath -Message ('fleet: key message refused: ' + $res.Reason) }
    }
    $acked = @(Get-DrishtiProp $f 'acked')
    $state.pending = @($state.pending | Where-Object { $acked -notcontains [string]$_.report_id })
    $withdrawn = @(Get-DrishtiProp $f 'withdrawn')
    $state.queued = @($state.queued | Where-Object { $withdrawn -notcontains [string]$_.command_id })
    foreach ($q in @(Get-DrishtiProp $f 'requests')) {
        if ($null -eq $q) { continue }
        $entry = Read-DrishtiJournalEntry -Paths $Paths -IdempotencyKey ([string]$q.idempotency_key)
        $cid = $null
        if ($null -ne $entry) { $cid = [string]$entry.command_id }
        if ($q.kind -eq 'reconcile') {
            $det = 'unsupported'
            if ($null -ne $entry -and [string]$entry.state -eq 'intent') { $det = (Get-DrishtiDetection -Rule $entry.envelope.definition.detection -Entry $entry).Outcome }
            $ans = Get-DrishtiReconcileAnswer -Entry $entry -Detection $det
            if ($null -ne $entry -and [string]$entry.state -eq 'intent' -and $ans -eq 'not_applied') { $entry.state = 'not_applied'; Save-DrishtiJournalEntry -Paths $Paths -Entry $entry }
            $state.pending += , (New-DrishtiFleetReport -Kind 'reconcile' -JobId $q.job_id -CommandId $cid -Body ([ordered]@{ state = $ans; evidence = $(if ($entry) { 'journal:' + $entry.state } else { 'no journal entry' }) }))
        }
        elseif ($q.kind -eq 'verify' -and $null -ne $entry) {
            $d = Get-DrishtiDetection -Rule $entry.envelope.definition.detection -Entry $entry
            $state.pending += , (New-DrishtiFleetReport -Kind 'verify' -JobId $q.job_id -CommandId $cid -Body ([ordered]@{ outcome = $d.Outcome; expected = $d.Expected; observed = $d.Observed }))
        }
        elseif ($q.kind -eq 'stop') {
            $waiting = @($state.queued | Where-Object { [string]$_.job_id -eq [string]$q.job_id })
            if ($waiting.Count -gt 0) {
                $state.queued = @($state.queued | Where-Object { [string]$_.job_id -ne [string]$q.job_id })
                $state.pending += , (New-DrishtiFleetReport -Kind 'stopped' -JobId $q.job_id -CommandId ([string]$waiting[0].command_id) -Body ([ordered]@{ message = 'dropped before it ran: the rollout was stopped' }))
            }
            elseif ($null -ne $entry -and [double](Get-DrishtiProp $entry 'restart_at') -gt $now) {
                if (Stop-DrishtiScheduledRestart) { $state.pending += , (New-DrishtiFleetReport -Kind 'stopped' -JobId $q.job_id -CommandId $cid -Body ([ordered]@{ message = 'restart cancelled by the administrator' })) }
            }
        }
    }
    # Forget seen ids past their end (raising the floor, so they can never come back).
    foreach ($id in @($state.seen.Keys)) {
        if ([double]$state.seen[$id].not_after + $script:FleetSkewSec -lt $now) { $state.counter_floor = [Math]::Max($state.counter_floor, [double]$state.seen[$id].counter); $state.seen.Remove($id) }
    }
    foreach ($c in @(Get-DrishtiProp $Answer 'commands')) {
        if ($null -eq $c) { continue }
        $chk = Get-DrishtiEnvelopeCheck -Command $c -DeviceId $DeviceId -Keys $keys -Seen $state.seen -CounterFloor $state.counter_floor -NowSec $now
        if (-not $chk.Ok) {
            if ($chk.Reason -ne 'replayed') {
                $jid = ''
                try { $jid = [string](([string]$c.envelope | ConvertFrom-Json).job_id) } catch { }
                if ($jid) { $state.pending += , (New-DrishtiFleetReport -Kind 'refused' -JobId $jid -CommandId ([string]$c.command_id) -Body ([ordered]@{ reason = $chk.Reason })) }
                Write-DrishtiLog -Path $LogPath -Message ('fleet: command refused: ' + $chk.Reason)
            }
            continue
        }
        $e = $chk.Envelope
        $state.seen[[string]$e.command_id] = @{ counter = [double]$e.counter; not_after = (ConvertFrom-DrishtiUtc ([string]$e.not_after)) }
        $state.queued += , [ordered]@{ command_id = [string]$e.command_id; job_id = [string]$e.job_id; envelope = [string]$c.envelope }
    }
    Save-DrishtiFleetState -Paths $Paths -State $state
    while (@($state.queued).Count -gt 0) {
        $item = @($state.queued)[0]
        $state.queued = @(@($state.queued) | Select-Object -Skip 1)
        $e = [string]$item.envelope | ConvertFrom-Json
        $now = [double]([DateTimeOffset]::UtcNow.ToUnixTimeSeconds())
        if ($now -ge (ConvertFrom-DrishtiUtc ([string]$e.not_after))) {
            $state.pending += , (New-DrishtiFleetReport -Kind 'refused' -JobId $e.job_id -CommandId $e.command_id -Body ([ordered]@{ reason = 'expired' }))
            Save-DrishtiFleetState -Paths $Paths -State $state
            continue
        }
        Save-DrishtiFleetState -Paths $Paths -State $state
        $res = Invoke-DrishtiFleetCommand -Paths $Paths -State $state -Envelope $e -BaseUrl $BaseUrl -Bearer $Bearer -LogPath $LogPath -NowSec $now
        if ($res -eq 'busy') {
            # Back to the front of the queue; tried again after the next check-in (re-checked for its end then).
            $state.queued = @(@($item) + @($state.queued))
            Write-DrishtiLog -Path $LogPath -Message 'fleet: the package server is busy: the command waits for the next check-in'
            break
        }
    }
    Save-DrishtiFleetState -Paths $Paths -State $state
}
