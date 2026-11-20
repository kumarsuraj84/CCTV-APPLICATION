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
  A new credential in an answer is saved (DPAPI, machine scope, private ACL) before anything else. The answer's
  `commands` list is reserved for signed commands (E-2) and is always empty: this agent runs no command at all.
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

$paths = Get-DrishtiAgentPaths -DataRoot $DataRoot
$collector = Join-Path $PSScriptRoot 'Collect-DrishtiInventory.ps1'
$HealthSections = 'network,services,security,updates,metrics'
$InventoryEverySec = 86400

function Read-DrishtiJson {
    param([string]$Path)
    return (Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json)
}

function Get-DrishtiJournal {
    if (Test-Path -LiteralPath $paths.Journal) {
        $j = Read-DrishtiJson $paths.Journal
        return @{ journal_id = [string]$j.journal_id; next_seq = [int64]$j.next_seq; inventory_due = [bool]$j.inventory_due; last_inventory_utc = [string]$j.last_inventory_utc; next_checkin_sec = [int]$j.next_checkin_sec }
    }
    return @{ journal_id = [guid]::NewGuid().ToString(); next_seq = [int64]1; inventory_due = $true; last_inventory_utc = ''; next_checkin_sec = 300 }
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

function Add-DrishtiCheckin {
    param($Journal, [string]$Kind, [string]$Document)
    $seq = [int64]$Journal.next_seq
    # The sequence number is used up on disk BEFORE the check-in exists, so a crash can never reuse it.
    $Journal.next_seq = $seq + 1
    Save-DrishtiJournal $Journal
    $body = [ordered]@{
        protocol      = 1
        journal_id    = $Journal.journal_id
        seq           = $seq
        agent_version = $script:DrishtiAgentVersion
        sent_at       = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ', [Globalization.CultureInfo]::InvariantCulture)
    }
    if ($Document) {
        $body['telemetry'] = [ordered]@{ kind = $Kind; sha256 = (ConvertTo-DrishtiSha256Hex $Document); document = $Document }
    }
    $file = Join-Path $paths.Outbox ($seq.ToString('D12') + '.json')
    Write-DrishtiFileAtomic -Path $file -Text ($body | ConvertTo-Json -Compress -Depth 4)
    $drop = Select-DrishtiOutboxTrim -Entries (Get-DrishtiOutboxEntries)
    foreach ($e in (Get-DrishtiOutboxEntries)) {
        if ($drop -contains [int64]$e.Seq) {
            Remove-Item -LiteralPath $e.Path -Force
            Write-DrishtiLog -Path $paths.Log -Message ('outbox full: dropped check-in ' + $e.Seq)
        }
    }
}

function Send-DrishtiOutbox {
    # Oldest first. Returns @{ Ok = all sent; Status = last status; Response = last accepted answer }.
    param($Config, $Credential, $Journal)
    $last = $null
    foreach ($e in (Get-DrishtiOutboxEntries)) {
        $json = [System.IO.File]::ReadAllText($e.Path)
        $r = Invoke-DrishtiPost -BaseUrl $Config.server_url -Path '/api/agent/checkin' -Json $json -Bearer ($Credential.EndpointId + '.' + $Credential.Secret)
        if ($r.Status -eq 200) {
            $a = $r.Body | ConvertFrom-Json
            # A new credential is saved before anything else (the old one keeps working for 24 hours).
            if ($a.PSObject.Properties['rotation'] -and $null -ne $a.rotation) {
                Save-DrishtiCredential -Path $paths.Credential -EndpointId $Credential.EndpointId -Secret ([string]$a.rotation.secret) -Generation ([int]$a.rotation.generation)
                $Credential.Secret = [string]$a.rotation.secret
                $Credential.Generation = [int]$a.rotation.generation
                Write-DrishtiLog -Path $paths.Log -Message ('credential rotated to generation ' + $Credential.Generation)
            }
            if (@($a.commands).Count -gt 0) {
                Write-DrishtiLog -Path $paths.Log -Message 'the server sent commands: ignored (this agent runs no command; signed commands come with a later version)'
            }
            $Journal.inventory_due = [bool]$a.inventory_due
            $Journal.next_checkin_sec = [int]$a.next_checkin_sec
            Save-DrishtiJournal $Journal
            Remove-Item -LiteralPath $e.Path -Force
            $last = $a
            continue
        }
        if ($r.Status -eq 400) {
            # This check-in can never be accepted (a document the server refuses): drop it so it cannot block the rest.
            Write-DrishtiLog -Path $paths.Log -Message ('check-in ' + $e.Seq + ' refused as not valid (400): dropped')
            Remove-Item -LiteralPath $e.Path -Force
            continue
        }
        Write-DrishtiLog -Path $paths.Log -Message ('check-in ' + $e.Seq + ' not sent (status ' + $r.Status + '): kept in the outbox')
        return @{ Ok = $false; Status = $r.Status; Response = $last }
    }
    return @{ Ok = $true; Status = 200; Response = $last }
}

# ---------------------------------------------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------------------------------------------
try {
    if (-not (Test-Path -LiteralPath $paths.Config)) { throw 'Not installed: config.json is missing (run Install-DrishtiAgent.ps1).' }
    $config = Read-DrishtiJson $paths.Config
    $urlProblem = Test-DrishtiServerUrl -Url ([string]$config.server_url) -AllowInsecureDevHttp:([bool]$config.allow_insecure_dev_http)
    if ($urlProblem) { throw $urlProblem }
    Assert-DrishtiTransport -Url ([string]$config.server_url) -Environment ([string]$config.environment)
    foreach ($d in @($paths.Outbox, $paths.Work, $paths.Logs)) {
        if (-not (Test-Path -LiteralPath $d)) { New-Item -ItemType Directory -Path $d -Force | Out-Null }
    }
    $credential = Read-DrishtiCredential -Path $paths.Credential
    $journal = Get-DrishtiJournal
    Save-DrishtiJournal $journal
    [void](Invoke-DrishtiUpgradeCheck -LogPath $paths.Log)
    Write-DrishtiLog -Path $paths.Log -Message ('started; ' + @(Get-DrishtiOutboxEntries).Count + ' check-in(s) waiting in the outbox')
}
catch {
    Write-DrishtiLog -Path $paths.Log -Message ('cannot start: ' + $_.Exception.Message)
    exit 1
}

$failures = 0
while ($true) {
    $delay = 300
    try {
        # Recovery: whatever a crash left in the outbox is sent first, in sequence order and with its own sequence number,
        # before the check-in made now (Send-DrishtiOutbox sends the whole outbox oldest first).
        $kind = 'health'
        $lastInv = [DateTime]::MinValue
        if ($journal.last_inventory_utc) { [void][DateTime]::TryParse([string]$journal.last_inventory_utc, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AdjustToUniversal, [ref]$lastInv) }
        if ($journal.inventory_due -or ([DateTime]::UtcNow - $lastInv).TotalSeconds -gt $InventoryEverySec) { $kind = 'inventory' }
        $doc = $null
        try { $doc = Invoke-DrishtiCollect -Kind $kind }
        catch { Write-DrishtiLog -Path $paths.Log -Message ('collector failed: ' + $_.Exception.GetType().Name) }
        Add-DrishtiCheckin -Journal $journal -Kind $kind -Document $doc
        if ($doc -and $kind -eq 'inventory') {
            $journal.last_inventory_utc = [DateTime]::UtcNow.ToString('o', [Globalization.CultureInfo]::InvariantCulture)
            Save-DrishtiJournal $journal
        }
        $sent = Send-DrishtiOutbox -Config $config -Credential $credential -Journal $journal
        if ($sent.Ok) {
            $failures = 0
            $delay = Get-DrishtiNextDelaySeconds -ServerSec $journal.next_checkin_sec
            if ($journal.inventory_due) { $delay = 60 }
        }
        elseif ($sent.Status -eq 401) {
            # Revoked or unknown: nothing will work until an administrator acts. Try again in an hour, quietly.
            $failures++
            $delay = 3600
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
