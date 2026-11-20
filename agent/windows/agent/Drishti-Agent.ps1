<#
.SYNOPSIS
  CityKart Drishti Windows agent (package E-1): checks in with the Drishti server and sends read-only telemetry.

.DESCRIPTION
  Runs as SYSTEM (a scheduled task made by Install-DrishtiAgent.ps1; why a task and not a service: see that file).
  One loop:
    1. Collect telemetry IN THIS PROCESS with the read-only collector (Collect-DrishtiInventory.ps1, next to this
       file): the full inventory when the server says one is due (or once a day), else the health sections.
    2. Journal the check-in: the next sequence number is saved FIRST (journal.json), then the check-in body is
       written to the outbox (outbox\<seq>.json). Both under C:\ProgramData\Drishti\Agent (SYSTEM and Administrators
       only). The outbox is bounded (200 entries, 20 MB; the oldest health check-ins go first).
    3. Send the outbox oldest first. The server accepts a check-in once (journal id + sequence number) and a document
       once (its SHA-256), so a replay after a crash or a lost answer never stores anything twice.
    4. Wait for the server's interval (with jitter), or back off with jitter after a failure.
  W-1: the answer also carries the desired wallpaper / screensaver state. The agent downloads each image of its OWN version
  once, verifies its SHA-256, stages it (assets\, readable by Users), writes branding\policy.json and starts the per-user
  helper in the open sessions (Drishti-UserHelper.ps1, through the task \Drishti\DrishtiUserHelper); the helpers' results
  travel back in the next check-in. It keeps working offline from that cache; an offline PC gets only the latest version.
  This SYSTEM process never writes a registry value and never opens another user's hive.
  A new credential in an answer is saved (DPAPI, machine scope, private ACL) before anything else. The answer's
  F-1: the answer's `commands` are signed fleet commands; each is verified (signature, this computer, window, replay, package hash,
  parameters) BEFORE anything runs, journalled before acting and verified afterwards by its detection rule (Drishti.Agent.Fleet.ps1).
  The agent talks only to the configured server address, over HTTPS with certificate validation on; plain http only
  for a development server named at install time with -AllowInsecureDevHttp, never for a production server.

.PARAMETER DataRoot
  The agent's data folder (default C:\ProgramData\Drishti\Agent).

.PARAMETER Once
  Run one cycle and stop (diagnostics).

.NOTES
  PowerShell 5.1. Started with -ExecutionPolicy RemoteSigned for this process only (never a policy that switches script checks off). Signing:
  the four script files are Authenticode-signed with the organisation's code-signing certificate and the task is changed to
  -ExecutionPolicy AllSigned (docs/drishti/agent-enrolment.md, "Signing").
#>
[CmdletBinding()]
param(
    [string]$DataRoot = (Join-Path $env:ProgramData 'Drishti\Agent'),
    [switch]$Once
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
. (Join-Path $PSScriptRoot 'Drishti.Agent.Common.ps1')
. (Join-Path $PSScriptRoot 'Drishti.Agent.Branding.ps1')
. (Join-Path $PSScriptRoot 'Drishti.Agent.Fleet.ps1')

$paths = Get-DrishtiAgentPaths -DataRoot $DataRoot
$bp = Get-DrishtiBrandingPaths -DataRoot $DataRoot
$fp = Get-DrishtiFleetPaths -DataRoot $DataRoot
$collector = Join-Path $PSScriptRoot 'Collect-DrishtiInventory.ps1'
$HealthSections = 'network,services,security,updates,metrics'
$InventoryEverySec = 86400

function Read-DrishtiJson {
    param([string]$Path)
    return (Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json)
}

function Get-DrishtiJournal {
    # Fix round 1 (review I-5): a damaged journal is kept aside and a new one starts (Read-DrishtiJournal).
    return (Read-DrishtiJournal -Path $paths.Journal -LogPath $paths.Log)
}

function Save-DrishtiJournal {
    param($Journal)
    Write-DrishtiFileAtomic -Path $paths.Journal -Text ($Journal | ConvertTo-Json -Compress)
}

function Get-DrishtiOutboxEntries {
    $out = @()
    foreach ($f in @(Get-ChildItem -LiteralPath $paths.Outbox -Filter '*.json' -File -ErrorAction SilentlyContinue)) {
        $seq = [int64]0
        if (-not [int64]::TryParse($f.BaseName, [ref]$seq)) { continue }
        $kind = 'none'
        $text = $null
        try { $text = [System.IO.File]::ReadAllText($f.FullName) } catch { continue }
        if ($text -match '"kind":"inventory"') { $kind = 'inventory' } elseif ($text -match '"kind":"health"') { $kind = 'health' }
        $out += , @{ Seq = $seq; Bytes = [int64]$f.Length; Kind = $kind; Path = $f.FullName }
    }
    return , @($out | Sort-Object { [int64]$_.Seq })
}

function Invoke-DrishtiCollect {
    # The read-only collector, in this process; its only write is the JSON file named here (in the private work folder).
    param([string]$Kind)
    $out = Join-Path $paths.Work 'telemetry.json'
    if (Test-Path -LiteralPath $out) { Remove-Item -LiteralPath $out -Force }
    $sections = $HealthSections
    if ($Kind -eq 'inventory') { $sections = 'host,os,hardware,network,software,services,security,updates,metrics' }
    $global:LASTEXITCODE = 0
    & $collector -Sections $sections -OutFile $out -Quiet
    if (-not (Test-Path -LiteralPath $out)) { return $null }
    return [System.IO.File]::ReadAllText($out)
}

function Get-DrishtiNowSec { return [double]([DateTimeOffset]::UtcNow.ToUnixTimeSeconds()) }

function Add-DrishtiCheckin {
    param($Journal, [string]$Kind, [string]$Document, $BrandingReport = $null, $Fleet = $null)
    # Fix round 1 (review I-1): never queue a body the server cannot take (it would block the outbox): too large an inventory leaves
    # out its application list (then its hotfixes), reported as unavailable; if it is still too large, the check-in goes without it.
    # W-1 fix round 1 (review M-8): the document is fitted to what the branding report leaves of the send limit.
    # F-1: the fleet reports take their room first too (at most 50 reports of at most 8 KB each are far below the limit).
    $fleetBytes = 0
    if ($null -ne $Fleet) { $fleetBytes = [System.Text.Encoding]::UTF8.GetByteCount(($Fleet | ConvertTo-Json -Compress -Depth 12)) }
    $fit = Get-DrishtiSendableDocument -Document $Document -MaxBytes (240000 - (Get-DrishtiReportBytes $BrandingReport) - $fleetBytes)
    if (@($fit.Trimmed).Count -gt 0) {
        Write-DrishtiLog -Path $paths.Log -Message ('document too large to send: left out ' + (@($fit.Trimmed) -join ', '))
    }
    # E-1 re-review N-2: an inventory that goes without its document is not collected again for an hour.
    if ($Kind -eq 'inventory' -and $Document -and -not $fit.Text) { $Journal.inventory_hold_until = [int64](Get-DrishtiNowSec) + 3600 }
    $seq = [int64]$Journal.next_seq
    # The sequence number is used up on disk BEFORE the check-in exists, so a crash can never reuse it.
    $Journal.next_seq = $seq + 1
    Save-DrishtiJournal $Journal
    $sentAt = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ', [Globalization.CultureInfo]::InvariantCulture)
    $file = Join-Path $paths.Outbox ($seq.ToString('D12') + '.json')
    Write-DrishtiFileAtomic -Path $file -Text (New-DrishtiCheckinBody -JournalId $Journal.journal_id -Seq $seq -Kind $Kind -Document $fit.Text -SentAt $sentAt -BrandingReport $BrandingReport -Fleet $Fleet)
    $drop = Select-DrishtiOutboxTrim -Entries (Get-DrishtiOutboxEntries)
    foreach ($e in (Get-DrishtiOutboxEntries)) {
        if ($drop -contains [int64]$e.Seq) {
            Remove-Item -LiteralPath $e.Path -Force
            Write-DrishtiLog -Path $paths.Log -Message ('outbox full: dropped check-in ' + $e.Seq)
        }
    }
}

function Move-DrishtiDeadEntry {
    # An entry the server keeps refusing is moved to dead\ (the newest 20 are kept there for a person to look at).
    param($Entry)
    if (-not (Test-Path -LiteralPath $paths.Dead)) { New-Item -ItemType Directory -Path $paths.Dead -Force | Out-Null }
    Move-Item -LiteralPath $Entry.Path -Destination (Join-Path $paths.Dead (Split-Path $Entry.Path -Leaf)) -Force
    $old = @(Get-ChildItem -LiteralPath $paths.Dead -Filter '*.json' -File | Sort-Object Name -Descending | Select-Object -Skip 20)
    foreach ($o in $old) { Remove-Item -LiteralPath $o.FullName -Force }
}

function Send-DrishtiOutbox {
    # Oldest first. Returns @{ Ok = all sent; Status = last status; Response = last accepted answer }.
    param($Config, $Credential, $Journal)
    $last = $null
    foreach ($e in (Get-DrishtiOutboxEntries)) {
        $json = [System.IO.File]::ReadAllText($e.Path)
        $r = Invoke-DrishtiPost -BaseUrl $Config.server_url -Path '/api/agent/checkin' -Json $json -Bearer ($Credential.EndpointId + '.' + $Credential.Secret)
        # W-1 fix round 2 (re-review N-1, M-R2): a 400 for a check-in that carried a branding report is tried ONCE more without the report.
        # Accepted then: this server does not take reports (e.g. a web app rolled back to E-1): the remembered results are forgotten and
        # reports pause for a day, and the check-in itself (health, inventory) is kept. Refused again: the 400 was about something else,
        # and the reports go on.
        # F-1: an older (E-1 / W-1) server does not know the fleet part either: a 400 for a check-in that carried one is tried ONCE more
        # without it (and without a branding report, which an E-1 server refuses too). The fleet reports stay in fleet\state.json until a
        # server acknowledges them, so nothing is lost; the check-in itself (health, inventory) is kept.
        if ($r.Status -eq 400) {
            $noFleet = Remove-DrishtiFleetPart -Json $json
            if ($noFleet) {
                $noBoth = Remove-DrishtiBrandingReport -Json $noFleet
                if (-not $noBoth) { $noBoth = $noFleet }
                $r3 = Invoke-DrishtiPost -BaseUrl $Config.server_url -Path '/api/agent/checkin' -Json $noBoth -Bearer ($Credential.EndpointId + '.' + $Credential.Secret)
                if ($r3.Status -eq 200) {
                    Write-DrishtiLog -Path $paths.Log -Message 'fleet: the server took the check-in without the fleet part (it does not know fleet changes yet)'
                    $r = $r3
                }
            }
        }
        if ($r.Status -eq 400) {
            $bare = Remove-DrishtiBrandingReport -Json $json
            if ($bare) {
                $r2 = Invoke-DrishtiPost -BaseUrl $Config.server_url -Path '/api/agent/checkin' -Json $bare -Bearer ($Credential.EndpointId + '.' + $Credential.Secret)
                if ($r2.Status -eq 200) {
                    $script:brand.sessions = @{}
                    $script:brand.report_paused_until = (Get-DrishtiNowSec) + 86400
                    Save-DrishtiBrandingMemory
                    Write-DrishtiLog -Path $paths.Log -Message 'branding: the server refused the report but took the check-in without it: reports pause for a day'
                    $r = $r2
                }
            }
        }
        $fails = 0
        if ([int64]$Journal.head_seq -eq [int64]$e.Seq) { $fails = [int]$Journal.head_fails }
        $decision = Get-DrishtiOutboxDecision -Status $r.Status -Fails $fails
        if ($decision -eq 'sent') {
            $a = $r.Body | ConvertFrom-Json
            # A new credential is saved before anything else (the old one keeps working for 24 hours).
            if ($a.PSObject.Properties['rotation'] -and $null -ne $a.rotation) {
                Save-DrishtiCredential -Path $paths.Credential -EndpointId $Credential.EndpointId -Secret ([string]$a.rotation.secret) -Generation ([int]$a.rotation.generation)
                $Credential.Secret = [string]$a.rotation.secret
                $Credential.Generation = [int]$a.rotation.generation
                Write-DrishtiLog -Path $paths.Log -Message ('credential rotated to generation ' + $Credential.Generation)
            }
            $Journal.inventory_due = [bool]$a.inventory_due
            $Journal.next_checkin_sec = [int]$a.next_checkin_sec
            $Journal.head_seq = [int64]0
            $Journal.head_fails = 0
            Save-DrishtiJournal $Journal
            Remove-Item -LiteralPath $e.Path -Force
            $last = $a
            continue
        }
        if ($decision -eq 'drop') {
            # This check-in can never be accepted (400 not valid, 413 too large, 415): drop it so it cannot block the rest.
            Write-DrishtiLog -Path $paths.Log -Message ('check-in ' + $e.Seq + ' refused for good (status ' + $r.Status + '): dropped')
            # W-1 fix round 1 (review C-1): a report that rode on a refused check-in is not sent again (its entries were checked one by one;
            # whatever is remembered is rebuilt and checked again before the next report).
            Remove-Item -LiteralPath $e.Path -Force
            # E-1 re-review N-2: a refused inventory is not collected again for an hour (the server would refuse the next one too).
            if ($e.Kind -eq 'inventory') { $Journal.inventory_hold_until = [int64](Get-DrishtiNowSec) + 3600; Save-DrishtiJournal $Journal }
            continue
        }
        if ($decision -eq 'dead') {
            Write-DrishtiLog -Path $paths.Log -Message ('check-in ' + $e.Seq + ' refused ' + ($fails + 1) + ' times (status ' + $r.Status + '): moved to dead')
            Move-DrishtiDeadEntry $e
            $Journal.head_seq = [int64]0
            $Journal.head_fails = 0
            Save-DrishtiJournal $Journal
            continue
        }
        if ($decision -eq 'retry') {
            $Journal.head_seq = [int64]$e.Seq
            $Journal.head_fails = $fails + 1
            Save-DrishtiJournal $Journal
        }
        Write-DrishtiLog -Path $paths.Log -Message ('check-in ' + $e.Seq + ' not sent (status ' + $r.Status + '): kept in the outbox')
        return @{ Ok = $false; Status = $r.Status; Response = $last }
    }
    return @{ Ok = $true; Status = 200; Response = $last }
}

# ---------------------------------------------------------------------------------------------------------------
# W-1: wallpaper and screensaver (desired state)
# ---------------------------------------------------------------------------------------------------------------
function Get-DrishtiBrandingMemory {
    $m = @{ version_id = ''; mode = 'default'; endpoint_state = 'downloading'; endpoint_reason = ''; sessions = @{}; last_helper_start = -1; report_paused_until = 0 }
    if (-not (Test-Path -LiteralPath $bp.State)) { return $m }
    try {
        $o = [System.IO.File]::ReadAllText($bp.State) | ConvertFrom-Json
        $m.version_id = [string](Get-DrishtiProp $o 'version_id')
        $m.mode = [string](Get-DrishtiProp $o 'mode')
        $m.endpoint_state = [string](Get-DrishtiProp $o 'endpoint_state')
        $m.endpoint_reason = [string](Get-DrishtiProp $o 'endpoint_reason')
        $m.last_helper_start = [double](Get-DrishtiProp $o 'last_helper_start')
        $m.report_paused_until = [double](Get-DrishtiProp $o 'report_paused_until')
        $s = Get-DrishtiProp $o 'sessions'
        if ($null -ne $s) { foreach ($p in $s.PSObject.Properties) { $m.sessions[$p.Name] = $p.Value } }
    }
    catch { Write-DrishtiLog -Path $paths.Log -Message 'branding-state.json was damaged: a new one starts' }
    return $m
}

function Save-DrishtiBrandingMemory {
    Write-DrishtiFileAtomic -Path $bp.State -Text ($script:brand | ConvertTo-Json -Compress -Depth 8)
}

function Get-DrishtiBrandingReportNow {
    # The helpers' new results (only for the version held), then every open session without a result for it: staged when active,
    # waiting_for_login when disconnected. $null before any version is held, or while reports are paused.
    # Fix round 1 (review C-1, I-4, I-5): every entry is rebuilt and checked against the server's schema (ConvertTo-DrishtiSessionItem);
    # what fails is dropped AND forgotten (never re-sent); a path leaves only as <sha256>.<ext> or 'other'; an account that signed out
    # and was not seen for 12 hours is reported as waiting for its next sign-in.
    $b = $script:brand
    if (-not $b.version_id) { return $null }
    $nowSec = Get-DrishtiNowSec
    $fresh = Read-DrishtiBrandingResults -Paths $bp -LogPath $paths.Log
    if ($fresh.Count -gt 0) { Write-DrishtiLog -Path $paths.Log -Message ('branding: ' + $fresh.Count + ' account result(s) read') }
    foreach ($sid in @($fresh.Keys)) {
        $r = $fresh[$sid]
        if ([string](Get-DrishtiProp $r 'version_id') -eq $b.version_id) { $b.sessions[$sid] = $r }
    }
    if ($nowSec -lt [double]$b.report_paused_until) { return $null }
    $facts = @()
    if ($b.endpoint_state -eq 'staged') { $facts = @(Get-DrishtiSessionFacts) }
    $present = @{}
    foreach ($s in $facts) { $present[$s.Sid] = $true }
    $now = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ', [Globalization.CultureInfo]::InvariantCulture)
    $list = @()
    $reported = @{}
    foreach ($sid in @($b.sessions.Keys)) {
        $item = ConvertTo-DrishtiSessionItem -Item $b.sessions[$sid] -Sid $sid -NowSec $nowSec -Present ($present.ContainsKey($sid))
        if ($null -eq $item) {
            $b.sessions.Remove($sid)
            Write-DrishtiLog -Path $paths.Log -Message 'branding: an account result did not match the report schema: left out and forgotten'
            continue
        }
        $list += , $item
        $reported[$sid] = $true
    }
    foreach ($s in $facts) {
        if ($reported.ContainsKey($s.Sid)) { continue }
        $st = 'staged'
        if ($s.State -ne 'Active') { $st = 'waiting_for_login' }
        $item = ConvertTo-DrishtiSessionItem -Item ([ordered]@{ session_id = $s.SessionId; session_kind = $s.Kind; state = $st; observed_at = $now }) -Sid $s.Sid -NowSec $nowSec
        if ($null -ne $item) { $list += , $item; $reported[$s.Sid] = $true }
    }
    return (New-DrishtiBrandingReport -VersionId $b.version_id -EndpointState $b.endpoint_state -EndpointReason $b.endpoint_reason -Sessions $list -ObservedAt $now)
}
function Update-DrishtiBranding {
    # The desired state of the last accepted answer (absent: nothing known now, the local cache keeps working).
    param($Answer, $Config, $Credential)
    if ($null -eq $Answer -or -not (Test-DrishtiProp $Answer 'branding')) { return }
    $d = $Answer.branding
    $b = $script:brand
    if ($null -eq $d) {
        if ($b.version_id) { Write-DrishtiLog -Path $paths.Log -Message 'branding: no policy applies any more (nothing is reverted)' }
        Remove-DrishtiPolicyCache -Paths $bp
        $b.version_id = ''
        $b.sessions = @{}
        Save-DrishtiBrandingMemory
        return
    }
    $newly = $false
    if ([string]$d.version_id -ne $b.version_id -or $b.endpoint_state -ne 'staged' -or -not (Test-Path -LiteralPath $bp.Policy)) {
        if ([string]$d.version_id -ne $b.version_id) { $b.sessions = @{} }
        $b.version_id = [string]$d.version_id
        $b.mode = [string]$d.mode
        $stage = Invoke-DrishtiStageBranding -BaseUrl $Config.server_url -Bearer ($Credential.EndpointId + '.' + $Credential.Secret) -Desired $d -Paths $bp -LogPath $paths.Log
        $b.endpoint_state = $stage.State
        $b.endpoint_reason = [string]$stage.Reason
        if ($stage.State -eq 'staged') { $newly = $true; Write-DrishtiLog -Path $paths.Log -Message ('branding: version staged ' + $b.version_id) }
        else { Write-DrishtiLog -Path $paths.Log -Message ('branding: not staged: ' + $stage.Reason) }
    }
    if ($b.endpoint_state -eq 'staged' -and (Get-DrishtiHelperDue -NewlyStaged $newly -Mode $b.mode -LastStartSec $b.last_helper_start -NowSec (Get-DrishtiNowSec))) {
        # Fix round 1 (review M-9): a helper task that cannot be started is logged and reported, never silent.
        $why = Start-DrishtiUserHelpers
        $b.last_helper_start = Get-DrishtiNowSec
        if ($why) { $b.endpoint_reason = ('Staged, but ' + $why + '.'); Write-DrishtiLog -Path $paths.Log -Message ('branding: ' + $why) }
        else { Write-DrishtiLog -Path $paths.Log -Message 'branding: helper started in the open sessions' }
    }
    Save-DrishtiBrandingMemory
}

# ---------------------------------------------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------------------------------------------
# Fix round 1 (review I-2): before anything is read or written, every folder the agent uses must be ours (SYSTEM or Administrators
# own it, nobody else may change it, no junction or link). The log is written only when its own folder is safe.
$unsafe = @()
foreach ($d in @((Split-Path $paths.Root -Parent), $paths.Root, $paths.Outbox, $paths.Work, $paths.Logs, $paths.Dead, $bp.Assets, $bp.Slideshow, $bp.Branding, $fp.Root, $fp.Staging, $fp.Journal, $fp.Work)) {
    $p = Get-DrishtiFolderProblem -Path $d
    if ($p) { $unsafe += $p }
}
# W-1: the results folder lets each user create (only) files; nothing more may be granted there.
$p = Get-DrishtiFolderProblem -Path $bp.Results -AllowUsersCreate
if ($p) { $unsafe += $p }
if ($unsafe.Count -gt 0) {
    if ((Test-Path -LiteralPath $paths.Logs) -and -not (Get-DrishtiFolderProblem -Path $paths.Logs) -and -not (Get-DrishtiFolderProblem -Path $paths.Root)) {
        Write-DrishtiLog -Path $paths.Log -Message ('refused to run: ' + ($unsafe -join '; ') + '. Reinstall the agent (Uninstall, then Install).')
    }
    exit 3
}
try {
    if (-not (Test-Path -LiteralPath $paths.Config)) { throw 'Not installed: config.json is missing (run Install-DrishtiAgent.ps1).' }
    try { $config = Read-DrishtiJson $paths.Config }
    catch { throw 'config.json cannot be read (damaged): reinstall the agent (Uninstall, then Install with a new token).' }
    $urlProblem = Test-DrishtiServerUrl -Url ([string]$config.server_url) -AllowInsecureDevHttp:([bool]$config.allow_insecure_dev_http)
    if ($urlProblem) { throw $urlProblem }
    Assert-DrishtiTransport -Url ([string]$config.server_url) -Environment ([string]$config.environment)
    foreach ($d in @($paths.Outbox, $paths.Work, $paths.Logs)) {
        if (-not (Test-Path -LiteralPath $d)) { New-Item -ItemType Directory -Path $d -Force | Out-Null }
    }
    # W-1: the branding folders (an agent installed before W-1 gets them here, with the same rights the installer gives).
    foreach ($d in @($bp.Assets, $bp.Slideshow, $bp.Branding)) { if (-not (Test-Path -LiteralPath $d)) { New-DrishtiPrivateFolder -Path $d -UsersRead } }
    if (-not (Test-Path -LiteralPath $bp.Results)) { New-DrishtiPrivateFolder -Path $bp.Results -UsersCreate }
    # F-1: the fleet folders (an agent installed before F-1 gets them here, SYSTEM and Administrators only).
    foreach ($d in @($fp.Root, $fp.Staging, $fp.Journal, $fp.Work)) { if (-not (Test-Path -LiteralPath $d)) { New-DrishtiPrivateFolder -Path $d } }
    try { $credential = Read-DrishtiCredential -Path $paths.Credential }
    catch { throw 'credential.bin cannot be read (missing, damaged or copied from another computer): revoke this computer on the Endpoints page, uninstall and install again with a new token.' }
    $journal = Get-DrishtiJournal
    Save-DrishtiJournal $journal
    $script:brand = Get-DrishtiBrandingMemory
    [void](Invoke-DrishtiUpgradeCheck -LogPath $paths.Log)
    Write-DrishtiLog -Path $paths.Log -Message ('started; ' + @(Get-DrishtiOutboxEntries).Count + ' check-in(s) waiting in the outbox')
}
catch {
    Write-DrishtiLog -Path $paths.Log -Message ('cannot start: ' + $_.Exception.Message)
    exit 1
}

# F-1 fix round (review I-4): a health check-in made NOW while a fleet command runs, carrying the fleet reports given ($Upload). It
# sends the acknowledgement before the run and keeps the computer visible (and its job's run lease alive) during it. Returns the
# accepted answer or $null.
$fleetHeartbeat = {
    param($Upload)
    $hdoc = $null
    try { $hdoc = Invoke-DrishtiCollect -Kind 'health' } catch { $hdoc = $null }
    Add-DrishtiCheckin -Journal $journal -Kind 'health' -Document $hdoc -BrandingReport $null -Fleet $Upload
    $hsent = Send-DrishtiOutbox -Config $config -Credential $credential -Journal $journal
    if ($hsent.Ok) { return $hsent.Response }
    return $null
}

$failures = 0
$unauthorised = 0
while ($true) {
    $delay = 300
    try {
        # Recovery: whatever a crash left in the outbox is sent first, in sequence order and with its own sequence number,
        # before the check-in made now (Send-DrishtiOutbox sends the whole outbox oldest first).
        $lastInvSec = -1
        $lastInv = [DateTime]::MinValue
        if ($journal.last_inventory_utc -and [DateTime]::TryParse([string]$journal.last_inventory_utc, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AdjustToUniversal, [ref]$lastInv)) {
            $lastInvSec = [double]([DateTimeOffset]::new($lastInv.ToUniversalTime(), [TimeSpan]::Zero).ToUnixTimeSeconds())
        }
        # E-1 re-review N-2: inside the hold after a refused inventory, health only.
        $kind = Get-DrishtiInventoryKind -InventoryDue ([bool]$journal.inventory_due) -LastInventorySec $lastInvSec -HoldUntilSec ([double]$journal.inventory_hold_until) -NowSec (Get-DrishtiNowSec) -EverySec $InventoryEverySec
        $doc = $null
        try { $doc = Invoke-DrishtiCollect -Kind $kind }
        catch { Write-DrishtiLog -Path $paths.Log -Message ('collector failed: ' + $_.Exception.GetType().Name) }
        $report = $null
        try { $report = Get-DrishtiBrandingReportNow }
        catch { Write-DrishtiLog -Path $paths.Log -Message ('branding report failed: ' + $_.Exception.GetType().Name) }
        $fleetUpload = $null
        try { $fleetUpload = Get-DrishtiFleetUpload -Paths $fp -State (Read-DrishtiFleetState -Paths $fp -LogPath $paths.Log) }
        catch { Write-DrishtiLog -Path $paths.Log -Message ('fleet upload failed: ' + $_.Exception.GetType().Name) }
        Add-DrishtiCheckin -Journal $journal -Kind $kind -Document $doc -BrandingReport $report -Fleet $fleetUpload
        if ($doc -and $kind -eq 'inventory') {
            $journal.last_inventory_utc = [DateTime]::UtcNow.ToString('o', [Globalization.CultureInfo]::InvariantCulture)
            Save-DrishtiJournal $journal
        }
        $sent = Send-DrishtiOutbox -Config $config -Credential $credential -Journal $journal
        if ($sent.Ok) {
            $failures = 0
            $unauthorised = 0
            try { Update-DrishtiBranding -Answer $sent.Response -Config $config -Credential $credential }
            catch { Write-DrishtiLog -Path $paths.Log -Message ('branding failed: ' + $_.Exception.GetType().Name) }
            # F-1: signed commands and read-only requests (Drishti.Agent.Fleet.ps1). A failure is logged; the journal makes it safe to retry.
            try { Invoke-DrishtiFleetAnswer -Answer $sent.Response -Paths $fp -DeviceId $credential.EndpointId -BaseUrl $config.server_url -Bearer ($credential.EndpointId + '.' + $credential.Secret) -LogPath $paths.Log -Heartbeat $fleetHeartbeat }
            catch { Write-DrishtiLog -Path $paths.Log -Message ('fleet failed: ' + $_.Exception.GetType().Name) }
            $delay = Get-DrishtiNextDelaySeconds -ServerSec $journal.next_checkin_sec
            if ($journal.inventory_due -and (Get-DrishtiNowSec) -ge [double]$journal.inventory_hold_until) { $delay = 60 }
        }
        elseif ($sent.Status -eq 401) {
            # Revoked or unknown: nothing will work until an administrator acts. E-1 re-review N-4: 1, 2, 4 ... hours, at most a day.
            $failures++
            $unauthorised++
            $delay = Get-DrishtiUnauthorisedDelaySeconds -Count $unauthorised
        }
        else {
            $failures++
            $delay = Get-DrishtiBackoffSeconds -Attempt $failures
        }
    }
    catch {
        $failures++
        Write-DrishtiLog -Path $paths.Log -Message ('cycle failed: ' + $_.Exception.GetType().Name)
        $delay = Get-DrishtiBackoffSeconds -Attempt $failures
    }
    if ($Once) { break }
    Start-Sleep -Seconds $delay
}
