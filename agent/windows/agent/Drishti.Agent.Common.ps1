<#
.SYNOPSIS
  CityKart Drishti Windows agent: shared functions (package E-1). Dot-sourced by Drishti-Agent.ps1,
  Install-DrishtiAgent.ps1 and Uninstall-DrishtiAgent.ps1. Defines functions only; running it does nothing else.

.DESCRIPTION
  Protocol: docs/drishti/agent-enrolment.md. Rules that hold for every function here:
    - The only network call is Invoke-DrishtiPost, to the ONE configured server address, with certificate
      validation left on (no certificate callback is ever set), TLS 1.2, no redirects followed.
    - Secrets (the enrolment token, the device secret) are never written to a log or to the console.
    - Files that hold secrets or the journal live under C:\ProgramData\Drishti\Agent, readable and writable
      only by SYSTEM and the Administrators (Set-DrishtiPrivateAcl); the device secret is also encrypted with
      DPAPI in the machine scope.
    - Nothing here collects or handles any user password, and nothing changes antivirus settings.
  PowerShell 5.1, plain ASCII.
#>

$script:DrishtiAgentVersion = '0.4.0'
$script:DrishtiEntropy = [System.Text.Encoding]::ASCII.GetBytes('CityKart-Drishti-Agent-Credential-v1')
$script:SidSystem = 'S-1-5-18'
$script:SidAdministrators = 'S-1-5-32-544'
$script:SidUsers = 'S-1-5-32-545'

function Get-DrishtiAgentPaths {
    param([string]$DataRoot = (Join-Path $env:ProgramData 'Drishti\Agent'))
    return @{
        Root       = $DataRoot
        Config     = (Join-Path $DataRoot 'config.json')
        Credential = (Join-Path $DataRoot 'credential.bin')
        Journal    = (Join-Path $DataRoot 'journal.json')
        Outbox     = (Join-Path $DataRoot 'outbox')
        Work       = (Join-Path $DataRoot 'work')
        Logs       = (Join-Path $DataRoot 'logs')
        Log        = (Join-Path $DataRoot 'logs\agent.log')
        Dead       = (Join-Path $DataRoot 'dead')
    }
}

function Test-DrishtiIsAdministrator {
    $id = [System.Security.Principal.WindowsIdentity]::GetCurrent()
    $p = New-Object System.Security.Principal.WindowsPrincipal($id)
    return $p.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Test-DrishtiServerUrl {
    # Returns $null when the address may be used, else the reason. HTTPS only; plain http only with the explicit
    # development switch AND a development host (this computer, *.localhost, *.test). Production refuses http
    # (Assert-DrishtiTransport, from the server's own answer).
    param([string]$Url, [switch]$AllowInsecureDevHttp)
    if ([string]::IsNullOrWhiteSpace($Url)) { return 'No server address was given.' }
    $u = $null
    if (-not [System.Uri]::TryCreate($Url.Trim(), [System.UriKind]::Absolute, [ref]$u)) { return 'The server address is not a valid address.' }
    if ($u.UserInfo) { return 'The server address must not contain user information.' }
    if ($u.Query -or $u.Fragment) { return 'The server address must not contain a query or fragment.' }
    if ($u.Scheme -eq 'https') { return $null }
    if ($u.Scheme -ne 'http') { return 'The server address must start with https://.' }
    if (-not $AllowInsecureDevHttp) { return 'The server address must start with https:// (plain http only for development, with -AllowInsecureDevHttp).' }
    $h = $u.Host.ToLowerInvariant().Trim('[', ']')
    $devHost = ($h -eq 'localhost') -or ($h -eq '127.0.0.1') -or ($h -eq '::1') -or $h.EndsWith('.localhost') -or $h.EndsWith('.test')
    if (-not $devHost) { return 'Plain http is allowed only for a development server on this computer (localhost) or a .test name.' }
    return $null
}

function Assert-DrishtiTransport {
    # After the server answered: a production server is never used over plain http, whatever switch was given.
    param([string]$Url, [string]$Environment)
    if ($Environment -eq 'production' -and $Url.Trim().ToLowerInvariant().StartsWith('http://')) {
        throw 'The server says it is production: plain http is refused. Use its https address.'
    }
}

function Get-DrishtiBackoffSeconds {
    # Exponential back-off with jitter: base * 2^attempt, capped, then a random 50..100 percent of it.
    param([int]$Attempt, [int]$BaseSec = 30, [int]$MaxSec = 900, [double]$Random = -1)
    if ($Attempt -lt 0) { $Attempt = 0 }
    if ($Attempt -gt 16) { $Attempt = 16 }
    $cap = [Math]::Min([double]$MaxSec, [double]$BaseSec * [Math]::Pow(2, $Attempt))
    if ($Random -lt 0) { $Random = (Get-Random -Minimum 0.0 -Maximum 1.0) }
    return [int][Math]::Max(1, [Math]::Round($cap * (0.5 + 0.5 * $Random)))
}

function Get-DrishtiNextDelaySeconds {
    # The server's interval (bounded 60..3600) plus up to 10 percent of jitter, so a fleet does not check in in step.
    param($ServerSec, [double]$Random = -1)
    $s = 300
    if ($null -ne $ServerSec) { $s = [int]$ServerSec }
    if ($s -lt 60) { $s = 60 }
    if ($s -gt 3600) { $s = 3600 }
    if ($Random -lt 0) { $Random = (Get-Random -Minimum 0.0 -Maximum 1.0) }
    return [int]($s + [Math]::Floor($s * 0.1 * $Random))
}

function Select-DrishtiOutboxTrim {
    # The outbox is bounded (count and bytes). Returns the sequence numbers to drop: the oldest health check-ins first,
    # then the oldest of any kind. Each entry: @{ Seq = [int64]; Bytes = [int64]; Kind = 'inventory'|'health'|'none' }.
    param([object[]]$Entries, [int]$MaxCount = 200, [int64]$MaxBytes = 20MB)
    $list = @($Entries | Sort-Object { [int64]$_.Seq })
    $count = $list.Count
    $bytes = [int64]0
    foreach ($e in $list) { $bytes += [int64]$e.Bytes }
    $drop = New-Object System.Collections.Generic.List[int64]
    foreach ($pass in @('health', 'any')) {
        foreach ($e in $list) {
            if ($count -le $MaxCount -and $bytes -le $MaxBytes) { break }
            if ($drop.Contains([int64]$e.Seq)) { continue }
            if ($pass -eq 'health' -and $e.Kind -eq 'inventory') { continue }
            $drop.Add([int64]$e.Seq)
            $count--
            $bytes -= [int64]$e.Bytes
        }
    }
    return , ($drop.ToArray())
}

function ConvertTo-DrishtiSha256Hex {
    param([string]$Text)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $bytes = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($Text))
        return (($bytes | ForEach-Object { $_.ToString('x2') }) -join '')
    }
    finally { $sha.Dispose() }
}

function Set-DrishtiPrivateAcl {
    # SYSTEM and the Administrators only (by SID, so it works in any Windows language); inherited entries removed.
    # -UsersRead adds read and execute for the local Users group (the program folder only, never the data folder).
    [CmdletBinding(SupportsShouldProcess = $true)]
    param([string]$Path, [switch]$UsersRead)
    if (-not $PSCmdlet.ShouldProcess($Path, 'Restrict access to SYSTEM and Administrators')) { return }
    $item = Get-Item -LiteralPath $Path -Force
    # W-1 (E-1 re-review N-1): never through a junction, symbolic link or mount point (it would re-ACL the folder it points to).
    if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { throw ($Path + ' is a junction or link: refused') }
    $isDir = $item.PSIsContainer
    if ($isDir) { $acl = New-Object System.Security.AccessControl.DirectorySecurity }
    else { $acl = New-Object System.Security.AccessControl.FileSecurity }
    $acl.SetAccessRuleProtection($true, $false)
    $inherit = [System.Security.AccessControl.InheritanceFlags]::None
    if ($isDir) { $inherit = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit' }
    $prop = [System.Security.AccessControl.PropagationFlags]::None
    foreach ($sid in @($script:SidSystem, $script:SidAdministrators)) {
        $who = New-Object System.Security.Principal.SecurityIdentifier($sid)
        $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($who, 'FullControl', $inherit, $prop, 'Allow')))
    }
    if ($UsersRead) {
        $users = New-Object System.Security.Principal.SecurityIdentifier($script:SidUsers)
        $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($users, 'ReadAndExecute', $inherit, $prop, 'Allow')))
    }
    $acl.SetOwner((New-Object System.Security.Principal.SecurityIdentifier($script:SidAdministrators)))
    Set-Acl -LiteralPath $Path -AclObject $acl
}

function New-DrishtiPrivateFolder {
    # W-1 (E-1 re-review N-1): create-then-verify, never check-then-create. A folder that does not exist yet is created WITHOUT -Force,
    # so creation fails when somebody made it (or a junction) in the meantime; the ACL is then set (refused on a reparse point) and the
    # result is checked again before anything is written into it. -UsersCreate: the results folder (Set-DrishtiResultsAcl).
    [CmdletBinding(SupportsShouldProcess = $true)]
    param([string]$Path, [switch]$UsersRead, [switch]$UsersCreate)
    if (-not (Test-Path -LiteralPath $Path)) {
        if ($PSCmdlet.ShouldProcess($Path, 'Create folder')) {
            try { New-Item -ItemType Directory -Path $Path | Out-Null }
            catch { throw ($Path + ' appeared while it was being created (another account may have made it): refused') }
        }
        else { return }
    }
    if ($UsersCreate) { Set-DrishtiResultsAcl -Path $Path } else { Set-DrishtiPrivateAcl -Path $Path -UsersRead:$UsersRead }
    $problem = Get-DrishtiFolderProblem -Path $Path -AllowUsersCreate:$UsersCreate
    if ($problem) { throw ('refused: ' + $problem) }
}

function Set-DrishtiResultsAcl {
    # W-1: the results folder. SYSTEM and the Administrators: full control. The Users group: create files in this folder only (no
    # listing, no reading, no deleting: nobody sees or changes another user's results). CREATOR OWNER: full control of the files that
    # account created itself. Refused on a reparse point.
    [CmdletBinding(SupportsShouldProcess = $true)]
    param([string]$Path)
    if (-not $PSCmdlet.ShouldProcess($Path, 'Let each user create (only) their own result files')) { return }
    $item = Get-Item -LiteralPath $Path -Force
    if (-not $item.PSIsContainer -or (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)) { throw ($Path + ' is not a plain folder: refused') }
    $acl = New-Object System.Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    $both = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    $none = [System.Security.AccessControl.InheritanceFlags]::None
    $prop = [System.Security.AccessControl.PropagationFlags]::None
    foreach ($sid in @($script:SidSystem, $script:SidAdministrators)) {
        $who = New-Object System.Security.Principal.SecurityIdentifier($sid)
        $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($who, 'FullControl', $both, $prop, 'Allow')))
    }
    $users = New-Object System.Security.Principal.SecurityIdentifier($script:SidUsers)
    $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($users, [System.Security.AccessControl.FileSystemRights]'CreateFiles, Traverse, ReadAttributes, Synchronize', $none, $prop, 'Allow')))
    $creator = New-Object System.Security.Principal.SecurityIdentifier('S-1-3-0')
    $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($creator, 'FullControl', [System.Security.AccessControl.InheritanceFlags]::ObjectInherit, [System.Security.AccessControl.PropagationFlags]::InheritOnly, 'Allow')))
    $acl.SetOwner((New-Object System.Security.Principal.SecurityIdentifier($script:SidAdministrators)))
    Set-Acl -LiteralPath $Path -AclObject $acl
}

function Write-DrishtiFileAtomic {
    # Writes the whole text to a temporary file in the same (locked) folder, then replaces the target in one step,
    # so a crash leaves either the old or the new file, never half of one.
    param([string]$Path, [string]$Text)
    # Fix round 1 (review I-5): the data is flushed to the disk (not only to the cache) before the replace.
    $tmp = $Path + '.tmp'
    $bytes = (New-Object System.Text.UTF8Encoding($false)).GetBytes($Text)
    $fs = New-Object System.IO.FileStream($tmp, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
    try {
        $fs.Write($bytes, 0, $bytes.Length)
        $fs.Flush($true)
    }
    finally { $fs.Dispose() }
    if (Test-Path -LiteralPath $Path) { [System.IO.File]::Replace($tmp, $Path, [NullString]::Value) }
    else { [System.IO.File]::Move($tmp, $Path) }
}

# ---------------------------------------------------------------------------------------------------------------
# Fix round 1 (review I-2): the data folders must be ours. A folder that already exists before the installation (a standard user
# may create folders in C:\ProgramData) or that is a junction / symbolic link could let someone else steer what the SYSTEM agent
# writes or deletes. The installer and the agent refuse such folders.
# ---------------------------------------------------------------------------------------------------------------
$script:TrustedSids = @('S-1-5-18', 'S-1-5-32-544')

function Test-DrishtiFolderFacts {
    # Pure: the problem with a folder from its facts, or $null. Owner and every account that may write must be SYSTEM or the
    # Administrators; it must not be a reparse point (junction, symbolic link, mount point).
    param([bool]$IsReparse, [string]$OwnerSid, [string[]]$WriterSids)
    if ($IsReparse) { return 'is a junction or link' }
    if ($script:TrustedSids -notcontains $OwnerSid) { return 'is owned by another account' }
    foreach ($w in @($WriterSids)) {
        if ($w -and ($script:TrustedSids -notcontains $w)) { return 'can be changed by another account' }
    }
    return $null
}

function Test-DrishtiUsersCreateRule {
    # Pure: on the results folder (W-1) the Users group may hold exactly "create files" on the folder itself (no write, delete or
    # permission right, nothing inherited to the files) and CREATOR OWNER its inherit-only rule; any other right is still a writer.
    param([string]$Sid, [int64]$Rights, [string]$Inheritance)
    $createOnly = [int64][System.Security.AccessControl.FileSystemRights]'CreateFiles, Traverse, ReadAttributes, Synchronize'
    if ($Sid -eq 'S-1-3-0') { return $true }
    if ($Sid -eq 'S-1-5-32-545' -and (($Rights -band (-bnot $createOnly)) -eq 0) -and ($Inheritance -eq 'None')) { return $true }
    return $false
}

function Get-DrishtiFolderProblem {
    # The facts of an existing folder (Get-Item, Get-Acl) judged by Test-DrishtiFolderFacts; $null when it does not exist or is safe.
    # -AllowUsersCreate: the results folder, where the Users group may create files (Test-DrishtiUsersCreateRule) and nothing more.
    param([string]$Path, [switch]$AllowUsersCreate)
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    $item = Get-Item -LiteralPath $Path -Force
    $reparse = (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)
    if ($reparse) { return ($Path + ' ' + (Test-DrishtiFolderFacts -IsReparse $true -OwnerSid '' -WriterSids @())) }
    $acl = Get-Acl -LiteralPath $Path
    $sidType = [System.Security.Principal.SecurityIdentifier]
    $owner = ''
    try { $owner = $acl.GetOwner($sidType).Value } catch { $owner = '' }
    $writeMask = [System.Security.AccessControl.FileSystemRights]'WriteData, AppendData, WriteExtendedAttributes, WriteAttributes, Delete, DeleteSubdirectoriesAndFiles, ChangePermissions, TakeOwnership'
    $writers = @()
    foreach ($r in $acl.GetAccessRules($true, $true, $sidType)) {
        if ($r.AccessControlType -ne 'Allow') { continue }
        if ($AllowUsersCreate -and (Test-DrishtiUsersCreateRule -Sid $r.IdentityReference.Value -Rights ([int64]$r.FileSystemRights) -Inheritance ([string]$r.InheritanceFlags))) { continue }
        if (($r.FileSystemRights -band $writeMask) -ne 0) { $writers += $r.IdentityReference.Value }
    }
    $p = Test-DrishtiFolderFacts -IsReparse $false -OwnerSid $owner -WriterSids $writers
    if ($p) { return ($Path + ' ' + $p) }
    return $null
}

# ---------------------------------------------------------------------------------------------------------------
# Fix round 1 (review I-5): a damaged journal never stops the agent. It is kept aside and a new journal starts (a new journal id with
# sequence 1 is safe: the server accepts a check-in once per journal id AND sequence number).
# ---------------------------------------------------------------------------------------------------------------
function New-DrishtiJournal {
    return @{ journal_id = [guid]::NewGuid().ToString(); next_seq = [int64]1; inventory_due = $true; last_inventory_utc = ''; next_checkin_sec = 300; head_seq = [int64]0; head_fails = 0; inventory_hold_until = [int64]0 }
}

function Read-DrishtiJournal {
    param([string]$Path, [string]$LogPath)
    if (-not (Test-Path -LiteralPath $Path)) { return (New-DrishtiJournal) }
    $why = $null
    try {
        $j = [System.IO.File]::ReadAllText($Path) | ConvertFrom-Json
        $g = [guid]::Empty
        $seq = [int64]0
        if ($null -eq $j) { $why = 'empty' }
        elseif (-not [guid]::TryParse([string]$j.journal_id, [ref]$g)) { $why = 'no journal id' }
        elseif (-not [int64]::TryParse([string]$j.next_seq, [ref]$seq) -or $seq -lt 1) { $why = 'no sequence number' }
        else {
            $headSeq = [int64]0
            $headFails = 0
            if ($j.PSObject.Properties['head_seq']) { [void][int64]::TryParse([string]$j.head_seq, [ref]$headSeq) }
            if ($j.PSObject.Properties['head_fails']) { [void][int]::TryParse([string]$j.head_fails, [ref]$headFails) }
            $interval = 300
            if ($j.PSObject.Properties['next_checkin_sec']) { [void][int]::TryParse([string]$j.next_checkin_sec, [ref]$interval) }
            $hold = [int64]0
            if ($j.PSObject.Properties['inventory_hold_until']) { [void][int64]::TryParse([string]$j.inventory_hold_until, [ref]$hold) }
            $lastInv = ''
            if ($j.PSObject.Properties['last_inventory_utc']) { $lastInv = [string]$j.last_inventory_utc }
            $due = $true
            if ($j.PSObject.Properties['inventory_due']) { $due = [bool]$j.inventory_due }
            return @{ journal_id = $g.ToString(); next_seq = $seq; inventory_due = $due; last_inventory_utc = $lastInv
                next_checkin_sec = $interval; head_seq = $headSeq; head_fails = $headFails; inventory_hold_until = $hold }
        }
    }
    catch { $why = 'not readable' }
    $aside = $Path + '.corrupt-' + [DateTime]::UtcNow.ToString('yyyyMMddHHmmss', [Globalization.CultureInfo]::InvariantCulture)
    try { Move-Item -LiteralPath $Path -Destination $aside -Force } catch { }
    Write-DrishtiLog -Path $LogPath -Message ('journal.json was damaged (' + $why + '): kept as ' + (Split-Path $aside -Leaf) + '; a new journal starts')
    return (New-DrishtiJournal)
}

# ---------------------------------------------------------------------------------------------------------------
# Fix round 1 (review I-1): a check-in that is too large to send would block the outbox for good. The body (with the document as a
# JSON string, which escapes quotes and more) is measured before it is queued; a full inventory that is too large leaves out its
# application list (reported as unavailable, with the reason), then its hotfix list; if it is still too large, no document is sent.
# ---------------------------------------------------------------------------------------------------------------
$script:MaxBodyBytes = 240000

function New-DrishtiCheckinBody {
    # The exact check-in body (JSON text). Pure.
    param([string]$JournalId, [int64]$Seq, [string]$Kind, [string]$Document, [string]$SentAt, $BrandingReport = $null, $Fleet = $null)
    $body = [ordered]@{ protocol = 1; journal_id = $JournalId; seq = $Seq; agent_version = $script:DrishtiAgentVersion; sent_at = $SentAt }
    if ($Document) { $body['telemetry'] = [ordered]@{ kind = $Kind; sha256 = (ConvertTo-DrishtiSha256Hex $Document); document = $Document } }
    # W-1: the wallpaper / screensaver results of the version this PC holds (New-DrishtiBrandingReport).
    if ($null -ne $BrandingReport) { $body['branding_report'] = $BrandingReport }
    # F-1: the fleet part (Get-DrishtiFleetUpload): keys held, their ids, unacknowledged reports.
    if ($null -ne $Fleet) { $body['fleet'] = $Fleet }
    return ($body | ConvertTo-Json -Compress -Depth 12)
}

function Remove-DrishtiBrandingReport {
    # Pure (W-1 fix round 2, re-review N-1 / M-R2): the same check-in body without its branding_report (the document text is kept exactly:
    # it is a JSON string, so its parsed value and hence its SHA-256 do not change). $null when there was no report.
    param([string]$Json)
    $o = $Json | ConvertFrom-Json
    if (-not $o.PSObject.Properties['branding_report']) { return $null }
    $o.PSObject.Properties.Remove('branding_report')
    return ($o | ConvertTo-Json -Compress -Depth 10)
}

function Get-DrishtiBodyBytes {
    param([string]$Document)
    if (-not $Document) { return 300 }
    return ([System.Text.Encoding]::UTF8.GetByteCount((ConvertTo-Json -InputObject $Document -Compress)) + 400)
}

function Get-DrishtiSendableDocument {
    # Returns @{ Text = the document to send (or $null); Trimmed = what was left out }.
    param([string]$Document, [int]$MaxBytes = $script:MaxBodyBytes)
    if (-not $Document) { return @{ Text = $null; Trimmed = @() } }
    if ((Get-DrishtiBodyBytes $Document) -le $MaxBytes) { return @{ Text = $Document; Trimmed = @() } }
    $doc = $Document | ConvertFrom-Json
    $trimmed = @()
    foreach ($step in @('software', 'hotfixes')) {
        if ($step -eq 'software' -and $doc.PSObject.Properties['software'] -and $null -ne $doc.software) {
            $n = @($doc.software).Count
            $doc.software = $null
            $keep = @($doc.collection.items | Where-Object { $_.section -ne 'software' -and -not ([string]$_.section).StartsWith('software.') })
            $keep += [pscustomobject]@{ section = 'software'; status = 'unavailable'; reason = ('The application list (' + $n + ' entries) was too large to send; it is left out of this inventory.') }
            $doc.collection.items = $keep
            $trimmed += 'software'
        }
        elseif ($step -eq 'hotfixes' -and $doc.PSObject.Properties['updates'] -and $null -ne $doc.updates -and $doc.updates.PSObject.Properties['hotfixes']) {
            $doc.updates.hotfixes = @()
            $doc.collection.items = @($doc.collection.items) + @([pscustomobject]@{ section = 'updates.hotfixes'; status = 'unavailable'; reason = 'The hotfix list was too large to send; it is left out of this inventory.' })
            $trimmed += 'hotfixes'
        }
        else { continue }
        $text = $doc | ConvertTo-Json -Compress -Depth 10
        if ((Get-DrishtiBodyBytes $text) -le $MaxBytes) { return @{ Text = $text; Trimmed = $trimmed } }
    }
    return @{ Text = $null; Trimmed = ($trimmed + 'document') }
}

function Get-DrishtiOutboxDecision {
    # Pure: what to do with an outbox entry after an answer. 'sent' (200), 'drop' (400, 413, 415: it can never be accepted), 'stop'
    # (no answer, 401, 429: try again later, never counted against the entry), 'dead' (any other answer, the same entry for the
    # MaxFails-th time: moved to dead\ so the queue behind it moves), 'retry' (any other answer, fewer times).
    param([int]$Status, [int]$Fails, [int]$MaxFails = 30)
    # W-1 (E-1 re-review N-3): 502, 503 and 504 are the server being away (a restart, the database down, the proxy without its
    # upstream): like no answer, they are retried with back-off for as long as it takes and never counted against the entry.
    if ($Status -eq 200) { return 'sent' }
    if (@(400, 413, 415) -contains $Status) { return 'drop' }
    if (@(0, 401, 429, 502, 503, 504) -contains $Status) { return 'stop' }
    if ($Fails + 1 -ge $MaxFails) { return 'dead' }
    return 'retry'
}

function Get-DrishtiInventoryKind {
    # Pure (W-1, E-1 re-review N-2): what to collect this cycle. A full inventory when the server asks or once a day, EXCEPT inside the
    # hold after an inventory the server could not take (dropped, or fitted down to no document): then health only, so a collector /
    # schema mismatch never makes the agent collect the full software list every minute.
    param([bool]$InventoryDue, [double]$LastInventorySec = -1, [double]$HoldUntilSec = 0, [double]$NowSec, [int]$EverySec = 86400)
    if ($NowSec -lt $HoldUntilSec) { return 'health' }
    if ($InventoryDue -or $LastInventorySec -lt 0 -or ($NowSec - $LastInventorySec) -gt $EverySec) { return 'inventory' }
    return 'health'
}

function Get-DrishtiUnauthorisedDelaySeconds {
    # Pure (W-1, E-1 re-review N-4): after the Nth refused credential in a row (a revoked PC left installed) the agent waits 1, 2, 4,
    # 8 ... hours, at most a day, so a forgotten PC asks (and is audited) about once a day, not every hour.
    param([int]$Count)
    if ($Count -lt 1) { $Count = 1 }
    if ($Count -gt 6) { return 86400 }
    return [int][Math]::Min(86400, 3600 * [Math]::Pow(2, $Count - 1))
}

function Protect-DrishtiSecret {
    # DPAPI, machine scope (any process on THIS computer can decrypt; a copied file on another computer cannot).
    # The file's ACL (SYSTEM and Administrators only) is what keeps other accounts of this computer out.
    param([string]$Secret)
    Add-Type -AssemblyName System.Security
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($Secret)
    return [System.Security.Cryptography.ProtectedData]::Protect($bytes, $script:DrishtiEntropy, [System.Security.Cryptography.DataProtectionScope]::LocalMachine)
}

function Unprotect-DrishtiSecret {
    param([byte[]]$Data)
    Add-Type -AssemblyName System.Security
    $plain = [System.Security.Cryptography.ProtectedData]::Unprotect($Data, $script:DrishtiEntropy, [System.Security.Cryptography.DataProtectionScope]::LocalMachine)
    return [System.Text.Encoding]::UTF8.GetString($plain)
}

function Save-DrishtiCredential {
    param([string]$Path, [string]$EndpointId, [string]$Secret, [int]$Generation)
    $blob = Protect-DrishtiSecret -Secret ($EndpointId + '.' + $Secret)
    $text = (@{ generation = $Generation; data = [Convert]::ToBase64String($blob) } | ConvertTo-Json -Compress)
    Write-DrishtiFileAtomic -Path $Path -Text $text
    Set-DrishtiPrivateAcl -Path $Path -Confirm:$false
}

function Read-DrishtiCredential {
    param([string]$Path)
    $o = Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json
    $pair = Unprotect-DrishtiSecret -Data ([Convert]::FromBase64String([string]$o.data))
    $dot = $pair.IndexOf('.')
    return @{ EndpointId = $pair.Substring(0, $dot); Secret = $pair.Substring($dot + 1); Generation = [int]$o.generation }
}

function Write-DrishtiLog {
    # One line per event; rolled at 1 MB, three old files kept. Callers never pass a secret, a token or an address.
    param([string]$Path, [string]$Message)
    try {
        if ((Test-Path -LiteralPath $Path) -and ((Get-Item -LiteralPath $Path).Length -gt 1MB)) {
            for ($i = 2; $i -ge 1; $i--) {
                $from = $Path + '.' + $i
                if (Test-Path -LiteralPath $from) { Move-Item -LiteralPath $from -Destination ($Path + '.' + ($i + 1)) -Force }
            }
            Move-Item -LiteralPath $Path -Destination ($Path + '.1') -Force
        }
        $line = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ', [Globalization.CultureInfo]::InvariantCulture) + ' ' + $Message
        Add-Content -LiteralPath $Path -Value $line -Encoding ASCII
    }
    catch { }
}

function Invoke-DrishtiPost {
    # The agent's only network call: POST JSON to the configured server. Certificate validation stays ON (no
    # callback is ever installed), TLS 1.2, no redirect followed, 60 s timeout. Returns @{ Status; Body } where
    # Status 0 means no answer (network). Never throws for an HTTP error; never logs the bearer value.
    param([string]$BaseUrl, [string]$Path, [string]$Json, [string]$Bearer)
    [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]::Tls12
    $uri = $BaseUrl.TrimEnd('/') + $Path
    # W-1 fix round 2 (re-review N-1): the capability travels as a HEADER, which an older (E-1) server ignores; a body field would make
    # its strict schema refuse every check-in. The server gives the desired branding state only to an agent that says 'branding'.
    # F-1: and 'fleet' (signed commands; the server sends them only to an agent that can verify them).
    $headers = @{ 'X-Drishti-Features' = 'branding,fleet' }
    if ($Bearer) { $headers['Authorization'] = 'Bearer ' + $Bearer }
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($Json)
    try {
        $r = Invoke-WebRequest -Uri $uri -Method Post -Body $bytes -ContentType 'application/json; charset=utf-8' -Headers $headers -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 60
        return @{ Status = [int]$r.StatusCode; Body = [string]$r.Content }
    }
    catch [System.Net.WebException] {
        $resp = $_.Exception.Response
        if ($null -eq $resp) { return @{ Status = 0; Body = '' } }
        $text = ''
        try {
            $reader = New-Object System.IO.StreamReader($resp.GetResponseStream())
            $text = $reader.ReadToEnd()
            $reader.Dispose()
        }
        catch { }
        return @{ Status = [int]$resp.StatusCode; Body = $text }
    }
    catch {
        return @{ Status = 0; Body = '' }
    }
}

function Invoke-DrishtiUpgradeCheck {
    # E-1 hook: only REPORTS the running version (it travels in every check-in as agent_version). Self-update needs the
    # signed-package path of E-2/F-1 and is deliberately not here: nothing is downloaded or replaced.
    param([string]$LogPath)
    Write-DrishtiLog -Path $LogPath -Message ('agent version ' + $script:DrishtiAgentVersion + ' (no self-update in this version)')
    return $script:DrishtiAgentVersion
}
