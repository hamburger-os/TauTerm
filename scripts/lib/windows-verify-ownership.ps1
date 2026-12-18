# Ownership state machine shared by scripts/verify-installed-package.ps1 and
# scripts/test-windows-verify-ownership.ps1.
#
# The Windows package verifier mutates real machine state (installs TauTerm, starts and stops
# processes, creates/removes com0com port pairs and the driver). It may only remove resources for
# which THIS run recorded evidence:
#
#   1. a read-only pre-run snapshot that proved the resource state was absent (or, for probes that
#      look for the absence of a set, was empty) and fully observable, and
#   2. an actual action this run performed (installer exit code, setupc result, launch PID/start
#      time, ...) plus the resource identity observed after that action.
#
# Nothing in this file touches the host. All reads and mutations go through caller-supplied
# inventory data and an adapter of scriptblocks (see Invoke-OwnedCleanup). The same engine is used
# by the hosted and full verifier modes, and by the in-memory simulation tests.

Set-StrictMode -Version Latest

# The preflight snapshot must answer every one of these questions. A missing probe is treated as
# indeterminate state and refuses the run rather than silently assuming "clean".
function Get-OwnershipRequiredProbeIds {
    return @(
        'install-registration'
        'install-directory'
        'install-location-key'
        'desktop-shortcut'
        'service:tautterm-service'
        'service:com0com'
        'driver-registration-key'
        'driver-ownership-marker'
        'com0com-pairs'
        'processes'
        'data:programdata-tauterm'
        'data:localappdata-tauterm'
        'data:appdata-bundle-id'
        'data:localappdata-bundle-id'
        'data:appdata-tauterm'
        'data:localappdata-com-tauterm'
        'data:temp-tauterm'
        'data:temp-crash'
    )
}

function Get-OwnershipField {
    <# Strict-mode-safe property/key access for hashtables and PSCustomObjects. #>
    param($Object, [string]$Name, $Default = $null)
    if ($null -eq $Object) { return $Default }
    if ($Object -is [System.Collections.IDictionary]) {
        if ($Object.Contains($Name)) { return $Object[$Name] }
        return $Default
    }
    $property = $Object.PSObject.Properties[$Name]
    if ($null -eq $property) { return $Default }
    return $property.Value
}

function Get-OwnershipCleanupType {
    <# Canonical cleanup strategies and the adapter operation that carries each one out. #>
    return @(
        'stop-process'
        'uninstaller'
        'remove-service'
        'remove-pair'
        'uninstall-driver'
        'remove-path'
        'remove-registry-key'
    )
}

function Get-OwnershipCleanupOperationName {
    param([string]$CleanupType)
    switch ($CleanupType) {
        'stop-process' { return 'StopProcess' }
        'uninstaller' { return 'InvokeUninstall' }
        'remove-service' { return 'RemoveService' }
        'remove-pair' { return 'RemovePair' }
        'uninstall-driver' { return 'UninstallDriver' }
        'remove-path' { return 'RemovePath' }
        'remove-registry-key' { return 'RemoveRegistryKey' }
        default { return '' }
    }
}

function Get-OwnershipCleanupPriority {
    <# Processes and the package uninstaller run first; after that services, com0com pairs, the
       shared driver, files and finally registry keys. #>
    param([string]$CleanupType)
    switch ($CleanupType) {
        'stop-process' { return 10 }
        'uninstaller' { return 20 }
        'remove-service' { return 30 }
        'remove-pair' { return 40 }
        'uninstall-driver' { return 50 }
        'remove-path' { return 60 }
        'remove-registry-key' { return 70 }
        default { return 100 }
    }
}

function Normalize-OwnershipPath {
    param([string]$Path)
    if ([string]::IsNullOrWhiteSpace($Path)) { return '' }
    $trimmed = $Path.Trim().Trim('"').Trim()
    try { return [System.IO.Path]::GetFullPath($trimmed).TrimEnd('\') } catch { return $trimmed.TrimEnd('\') }
}

function Test-OwnershipRemovalPathSafe {
    <# Last-line guard for remove-path entries: an owned filesystem path must be absolute, must not
       contain wildcards and must not be a drive root, a well-known top-level directory or a
       user-profile root. #>
    param([string]$Path)
    if ([string]::IsNullOrWhiteSpace($Path)) { return $false }
    $p = $Path.Trim().Trim('"')
    if ($p -match '[*?]') { return $false }
    if ($p -notmatch '^[A-Za-z]:[\\/]' -and $p -notmatch '^\\\\[^\\]+\\[^\\]+\\') { return $false }
    $trimmed = $p.TrimEnd('\', '/')
    if ($trimmed -match '^[A-Za-z]:$') { return $false }
    if ($trimmed -match '^[A-Za-z]:\\(Windows|Program Files|Program Files \(x86\)|ProgramData|Users)$') { return $false }
    if ($trimmed -match '^[A-Za-z]:\\Users\\[^\\]+$') { return $false }
    if ($trimmed -match '^[A-Za-z]:\\Windows\\[^\\]+$') { return $false }
    if ($trimmed -match '^\\\\[^\\]+\\[^\\]+$') { return $false }
    return $true
}

# ── Snapshot + preflight ───────────────────────────────────────────────────────────────────────

function New-OwnershipProbe {
    param(
        [Parameter(Mandatory = $true)][string]$Id,
        [string]$Label = '',
        [Parameter(Mandatory = $true)][ValidateSet('absent', 'present', 'error')][string]$State,
        [string]$Detail = '',
        [string]$ObservedAtUtc = ''
    )
    if (-not $Label) { $Label = $Id }
    return [pscustomobject]@{
        Id = $Id
        Label = $Label
        State = $State
        Detail = $Detail
        ObservedAtUtc = $ObservedAtUtc
    }
}

function New-OwnershipSnapshot {
    param(
        [Parameter(Mandatory = $true)][AllowEmptyCollection()][object[]]$Probes,
        [string]$CapturedAtUtc = '',
        [hashtable]$Context = @{},
        $Inventory = $null
    )
    if (-not $CapturedAtUtc) { $CapturedAtUtc = [DateTime]::UtcNow.ToString('o') }
    return [pscustomobject]@{
        FormatVersion = 1
        CapturedAtUtc = $CapturedAtUtc
        Probes = @($Probes)
        Context = $Context
        Inventory = $Inventory
    }
}

function ConvertTo-OwnershipSnapshot {
    <#
    Turn a read-only host inventory into the normalized preflight snapshot. Any probe that cannot
    answer "absent" is recorded as present (existing state) or error (indeterminate state); both
    make Get-OwnershipPreflightDecision refuse the run.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)]$Inventory,
        [hashtable]$Context = @{},
        [string]$NowUtc = ''
    )
    if (-not $NowUtc) { $NowUtc = [DateTime]::UtcNow.ToString('o') }
    $errors = Get-OwnershipField $Inventory 'ProbeErrors' @{}
    if ($errors -isnot [System.Collections.IDictionary]) { $errors = @{} }
    $uninstall = Get-OwnershipField $Inventory 'UninstallRegistration' $null
    $installDirExists = [bool](Get-OwnershipField $Inventory 'InstallDirectoryExists' $false)
    $installLocationKeyExists = [bool](Get-OwnershipField $Inventory 'InstallLocationKeyExists' $false)
    $desktopShortcutExists = [bool](Get-OwnershipField $Inventory 'DesktopShortcutExists' $false)
    $tauTermService = Get-OwnershipField $Inventory 'TauTermService' $null
    $com0com = Get-OwnershipField $Inventory 'Com0com' $null
    $processes = @(Get-OwnershipField $Inventory 'Processes' @())
    $dataPaths = @(Get-OwnershipField $Inventory 'DataPaths' @())
    $tempCrashDirs = @(Get-OwnershipField $Inventory 'TempCrashDirs' @())

    $tauTermServiceExists = [bool](Get-OwnershipField $tauTermService 'Exists' $false)
    $comServiceExists = [bool](Get-OwnershipField $com0com 'ServiceExists' $false)
    $driverKeyExists = [bool](Get-OwnershipField $com0com 'DriverKeyExists' $false)
    $ownerValue = Get-OwnershipField $com0com 'OwnerValue' $null
    $pairs = @(Get-OwnershipField $com0com 'Pairs' @())
    $pairsQueryOk = [bool](Get-OwnershipField $com0com 'PairsQueryOk' $true)
    $pairsError = [string](Get-OwnershipField $com0com 'PairsError' '')

    $probes = [System.Collections.Generic.List[object]]::new()
    foreach ($id in @(Get-OwnershipRequiredProbeIds)) {
        $label = $id
        $state = 'absent'
        $detail = ''
        $probeError = [string](Get-OwnershipField $errors $id '')
        if ($probeError) {
            $state = 'error'
            $detail = $probeError
        }
        elseif ($id -eq 'install-registration') {
            $label = 'TauTerm uninstall registration'
            if ($null -ne $uninstall) {
                $state = 'present'
                $detail = ('{0} = {1} (installDir={2})' -f (Get-OwnershipField $uninstall 'Key' ''), (Get-OwnershipField $uninstall 'DisplayVersion' ''), (Get-OwnershipField $uninstall 'InstallDir' ''))
            }
        }
        elseif ($id -eq 'install-directory') {
            $label = 'per-machine install directory'
            if ($installDirExists) {
                $state = 'present'
                $detail = [string](Get-OwnershipField $Context 'InstallDir' 'Program Files\TauTerm')
            }
        }
        elseif ($id -eq 'install-location-key') {
            $label = 'HKLM\Software\TauTerm install-location key'
            if ($installLocationKeyExists) {
                $state = 'present'
                $detail = [string](Get-OwnershipField $Context 'InstallLocationKey' 'HKLM:\Software\TauTerm')
            }
        }
        elseif ($id -eq 'desktop-shortcut') {
            $label = 'common desktop shortcut'
            if ($desktopShortcutExists) {
                $state = 'present'
                $detail = [string](Get-OwnershipField $Context 'DesktopShortcut' 'TauTerm.lnk')
            }
        }
        elseif ($id -eq 'service:tautterm-service') {
            $label = 'TauTermService service'
            if ($tauTermServiceExists) {
                $state = 'present'
                $detail = ('status={0} binPath={1}' -f (Get-OwnershipField $tauTermService 'Status' ''), (Get-OwnershipField $tauTermService 'BinaryPath' ''))
            }
        }
        elseif ($id -eq 'service:com0com') {
            $label = 'com0com driver service'
            if ($comServiceExists) {
                $state = 'present'
                $detail = ('status={0} binPath={1}' -f (Get-OwnershipField $com0com 'ServiceStatus' ''), (Get-OwnershipField $com0com 'BinaryPath' ''))
            }
        }
        elseif ($id -eq 'driver-registration-key') {
            $label = 'com0com driver service registry key'
            if ($driverKeyExists) {
                $state = 'present'
                $detail = 'HKLM:\SYSTEM\CurrentControlSet\Services\com0com'
            }
        }
        elseif ($id -eq 'driver-ownership-marker') {
            $label = 'com0com TauTermInstalled ownership marker'
            if ($null -ne $ownerValue) {
                $state = 'present'
                $detail = ('TauTermInstalled={0}' -f $ownerValue)
            }
        }
        elseif ($id -eq 'com0com-pairs') {
            $label = 'com0com port pairs'
            if (-not $pairsQueryOk) {
                $state = 'error'
                $detail = if ($pairsError) { $pairsError } else { 'com0com port-pair listing was not observable' }
            }
            elseif ($pairs.Count -gt 0) {
                $state = 'present'
                $detail = ($pairs -join ' | ')
            }
        }
        elseif ($id -eq 'processes') {
            $label = 'TauTerm/com0com helper processes'
            if ($processes.Count -gt 0) {
                $state = 'present'
                $detail = (($processes | ForEach-Object { '{0}:{1}' -f (Get-OwnershipField $_ 'Name' '?'), (Get-OwnershipField $_ 'Id' 0) }) -join ', ')
            }
        }
        elseif ($id -eq 'data:temp-crash') {
            $label = 'TEMP TauTerm-crash-* directories'
            if ($tempCrashDirs.Count -gt 0) {
                $state = 'present'
                $detail = (($tempCrashDirs | ForEach-Object { [string]$_ }) -join ', ')
            }
        }
        elseif ($id -like 'data:*') {
            $dataId = $id.Substring(5)
            $entry = @($dataPaths | Where-Object { (Get-OwnershipField $_ 'Id' '') -eq $dataId } | Select-Object -First 1)
            if ($entry.Count -eq 0) {
                $state = 'error'
                $detail = "inventory did not report a state for data path '$dataId'"
            }
            else {
                $path = [string](Get-OwnershipField $entry[0] 'Path' $dataId)
                $label = "user data path $path"
                if ([bool](Get-OwnershipField $entry[0] 'Exists' $false)) {
                    $state = 'present'
                    $detail = $path
                }
            }
        }
        $probes.Add((New-OwnershipProbe -Id $id -Label $label -State $state -Detail $detail -ObservedAtUtc $NowUtc))
    }
    return New-OwnershipSnapshot -Probes $probes.ToArray() -CapturedAtUtc $NowUtc -Context $Context -Inventory $Inventory
}

function Get-OwnershipPreflightDecision {
    <#
    Pure decision over a read-only snapshot. The verifier must call this before creating its work
    directory, registering ownership or invoking any cleanup. A refusal is final and read-only:
    DestructiveOperations is always zero.
    #>
    param([Parameter(Mandatory = $true)]$Snapshot)
    $reasons = [System.Collections.Generic.List[string]]::new()
    $existing = [System.Collections.Generic.List[string]]::new()
    $indeterminate = [System.Collections.Generic.List[string]]::new()
    $missing = [System.Collections.Generic.List[string]]::new()
    $probes = @(Get-OwnershipField $Snapshot 'Probes' @())
    $byId = @{}
    foreach ($probe in $probes) {
        $probeId = [string](Get-OwnershipField $probe 'Id' '')
        if ($probeId -and -not $byId.ContainsKey($probeId)) { $byId[$probeId] = $probe }
    }

    foreach ($probe in $probes) {
        $probeId = [string](Get-OwnershipField $probe 'Id' '')
        $state = [string](Get-OwnershipField $probe 'State' '')
        $label = [string](Get-OwnershipField $probe 'Label' $probeId)
        $detail = [string](Get-OwnershipField $probe 'Detail' '')
        $text = if ($detail) { "$label ($detail)" } else { $label }
        if ($state -eq 'present') {
            $existing.Add($probeId)
            $reasons.Add("existing state: $text")
        }
        elseif ($state -eq 'error') {
            $indeterminate.Add($probeId)
            $reasons.Add("indeterminate state: $text")
        }
        elseif ($state -ne 'absent') {
            $indeterminate.Add($probeId)
            $reasons.Add("indeterminate state: probe '$probeId' reported '$state'")
        }
    }
    foreach ($requiredId in @(Get-OwnershipRequiredProbeIds)) {
        if (-not $byId.ContainsKey($requiredId)) {
            $missing.Add($requiredId)
            $indeterminate.Add($requiredId)
            $reasons.Add("indeterminate state: probe '$requiredId' was not captured")
        }
    }
    return [pscustomobject]@{
        Ok = ($reasons.Count -eq 0)
        RefusalReasons = @($reasons)
        Existing = @($existing)
        Indeterminate = @($indeterminate)
        Missing = @($missing)
        ProbeCount = $probes.Count
        SnapshotCapturedAtUtc = [string](Get-OwnershipField $Snapshot 'CapturedAtUtc' '')
        EvaluatedAtUtc = [DateTime]::UtcNow.ToString('o')
        DestructiveOperations = 0
    }
}

# ── Journal, actions and ownership registration ────────────────────────────────────────────────

function New-OwnershipJournal {
    param(
        [Parameter(Mandatory = $true)]$Snapshot,
        [string]$RunId = '',
        [string]$NowUtc = ''
    )
    if (-not $NowUtc) { $NowUtc = [DateTime]::UtcNow.ToString('o') }
    if (-not $RunId) { $RunId = 'run-' + [Guid]::NewGuid().ToString('N') }
    $decision = Get-OwnershipPreflightDecision -Snapshot $Snapshot
    if (-not $decision.Ok) {
        throw ('Cannot create an ownership journal: preflight did not pass ({0}).' -f ($decision.RefusalReasons -join '; '))
    }
    return [pscustomobject]@{
        FormatVersion = 1
        Kind = 'tauterm-windows-verify-ownership-journal'
        RunId = $RunId
        CreatedAtUtc = $NowUtc
        StartupSnapshot = $Snapshot
        Preflight = $decision
        Actions = [System.Collections.Generic.List[object]]::new()
        Entries = [System.Collections.Generic.List[object]]::new()
        CleanupRuns = [System.Collections.Generic.List[object]]::new()
        Notes = [System.Collections.Generic.List[string]]::new()
    }
}

function Add-OwnershipAction {
    <# Record what this run actually did. Every owned resource must reference one of these actions. #>
    param(
        [Parameter(Mandatory = $true)]$Journal,
        [Parameter(Mandatory = $true)][string]$Kind,
        [Parameter(Mandatory = $true)][string]$Label,
        [string]$Outcome = 'succeeded',
        [int]$ExitCode = 0,
        [bool]$TimedOut = $false,
        [hashtable]$Detail = @{},
        [string]$Scenario = '',
        [string]$NowUtc = ''
    )
    if (-not $NowUtc) { $NowUtc = [DateTime]::UtcNow.ToString('o') }
    $preflightOk = [bool](Get-OwnershipField (Get-OwnershipField $Journal 'Preflight' $null) 'Ok' $false)
    if (-not $preflightOk) { throw 'Ownership rule violation: actions may only be recorded in a journal whose preflight passed.' }
    $actionId = 'A{0:D3}' -f ($Journal.Actions.Count + 1)
    $action = [pscustomobject]@{
        Id = $actionId
        Kind = $Kind
        Label = $Label
        Outcome = $Outcome
        ExitCode = $ExitCode
        TimedOut = $TimedOut
        Detail = $Detail
        Scenario = $Scenario
        RecordedAtUtc = $NowUtc
    }
    $Journal.Actions.Add($action)
    return $actionId
}

function Find-OwnershipActiveEntry {
    param(
        [Parameter(Mandatory = $true)]$Journal,
        [Parameter(Mandatory = $true)][string]$Key,
        [string]$Scenario = ''
    )
    foreach ($entry in @($Journal.Entries)) {
        if ($entry.Key -eq $Key -and $entry.Scenario -eq $Scenario -and $entry.State -ne 'cleaned') { return $entry }
    }
    return $null
}

function Add-OwnedResource {
    <#
    Register one resource as owned by this run. Registration fails closed when:
      - the journal's read-only preflight did not pass,
      - the referenced action was not recorded by this run,
      - no baseline probe is cited, or a cited probe was not "absent" in the startup snapshot,
      - a remove-path identity is not a safe absolute path, or the cleanup strategy is unknown.
    An active entry with the same key/scenario is refreshed (its identity and action evidence are
    extended) instead of being duplicated.
    #>
    param(
        [Parameter(Mandatory = $true)]$Journal,
        [Parameter(Mandatory = $true)][string]$Kind,
        [Parameter(Mandatory = $true)][string]$Key,
        [Parameter(Mandatory = $true)][hashtable]$Identity,
        [Parameter(Mandatory = $true)][string]$CleanupType,
        [Parameter(Mandatory = $true)][string]$ActionId,
        [Parameter(Mandatory = $true)][AllowEmptyCollection()][string[]]$BaselineProbes,
        [string]$Scenario = '',
        [hashtable]$Meta = @{},
        [string]$NowUtc = ''
    )
    if (-not $NowUtc) { $NowUtc = [DateTime]::UtcNow.ToString('o') }
    $preflightOk = [bool](Get-OwnershipField (Get-OwnershipField $Journal 'Preflight' $null) 'Ok' $false)
    if (-not $preflightOk) {
        throw "Ownership rule violation: refusing to register '$Key' because the journal preflight did not pass."
    }
    if (@(Get-OwnershipCleanupType) -notcontains $CleanupType) {
        throw "Ownership rule violation: unknown cleanup strategy '$CleanupType' for '$Key'."
    }
    $action = $null
    foreach ($candidate in @($Journal.Actions)) { if ($candidate.Id -eq $ActionId) { $action = $candidate; break } }
    if ($null -eq $action) {
        throw "Ownership rule violation: refusing to register '$Key' because action '$ActionId' was not recorded by this run."
    }
    if ($Identity.Count -eq 0) {
        throw "Ownership rule violation: refusing to register '$Key' without resource identity evidence."
    }
    $probeList = @($BaselineProbes | Where-Object { $_ })
    if ($probeList.Count -eq 0) {
        throw "Ownership rule violation: refusing to register '$Key' without a pre-run baseline probe."
    }
    $snapshot = Get-OwnershipField $Journal 'StartupSnapshot' $null
    $snapshotProbes = @(Get-OwnershipField $snapshot 'Probes' @())
    $baselineStates = @{}
    foreach ($probeId in $probeList) {
        $probe = $null
        foreach ($candidate in $snapshotProbes) { if ($candidate.Id -eq $probeId) { $probe = $candidate; break } }
        if ($null -eq $probe) {
            throw "Ownership rule violation: refusing to register '$Key' because baseline probe '$probeId' is missing from the read-only startup snapshot."
        }
        if ([string]$probe.State -ne 'absent') {
            throw "Ownership rule violation: refusing to register '$Key' because baseline probe '$probeId' was '$($probe.State)' before the run."
        }
        $baselineStates[$probeId] = 'absent'
    }
    if ($CleanupType -eq 'remove-path') {
        $ownedPath = [string](Get-OwnershipField $Identity 'Path' '')
        if (-not (Test-OwnershipRemovalPathSafe -Path $ownedPath)) {
            throw "Ownership rule violation: refusing to register remove-path '$Key' with unsafe path '$ownedPath'."
        }
    }
    $existing = Find-OwnershipActiveEntry -Journal $Journal -Key $Key -Scenario $Scenario
    if ($null -ne $existing) {
        foreach ($name in @($Identity.Keys)) { $existing.Identity[$name] = $Identity[$name] }
        $existing.Evidence.LatestActionId = $ActionId
        $actionIds = @($existing.Evidence.ActionIds)
        if ($actionIds -notcontains $ActionId) { $existing.Evidence.ActionIds = @($actionIds + $ActionId) }
        $existing.Evidence.UpdatedAtUtc = $NowUtc
        $existing.UpdatedAtUtc = $NowUtc
        return $existing
    }
    $identityCopy = @{}
    foreach ($name in @($Identity.Keys)) { $identityCopy[$name] = $Identity[$name] }
    $entry = [pscustomobject]@{
        Id = 'R{0:D3}' -f ($Journal.Entries.Count + 1)
        Key = $Key
        Kind = $Kind
        CleanupType = $CleanupType
        Scenario = $Scenario
        Identity = $identityCopy
        Meta = $Meta
        Evidence = [pscustomobject]@{
            BaselineProbes = @($probeList)
            BaselineStates = $baselineStates
            StartupSnapshotCapturedAtUtc = [string](Get-OwnershipField $snapshot 'CapturedAtUtc' '')
            ActionId = $ActionId
            ActionIds = @($ActionId)
            LatestActionId = $ActionId
            ActionKind = [string]$action.Kind
            ActionOutcome = [string]$action.Outcome
            ActionExitCode = [int]$action.ExitCode
            ActionTimedOut = [bool]$action.TimedOut
            ActionRecordedAtUtc = [string]$action.RecordedAtUtc
            ObservedAtUtc = $NowUtc
            UpdatedAtUtc = $NowUtc
            NewlyObservedAfterAction = $true
        }
        State = 'active'
        Attempts = 0
        LastError = ''
        LastObservation = ''
        RetainedReason = ''
        CreatedAtUtc = $NowUtc
        UpdatedAtUtc = $NowUtc
        CleanupHistory = [System.Collections.Generic.List[object]]::new()
    }
    $Journal.Entries.Add($entry)
    return $entry
}

function Get-OwnershipPairIdentities {
    <#
    Group `setupc list` lines by bus index (CNCA<n>/CNCB<n>). Lines that cannot be attributed to a
    bus are deliberately not turned into removable pair identities; the driver cleanup only
    uninstalls when the live pair list is empty, so unknown pairs protect the shared driver.
    #>
    param([string[]]$Pairs = @())
    $groups = @{}
    foreach ($pair in @($Pairs)) {
        $line = ([string]$pair).Trim()
        if (-not $line) { continue }
        $match = [regex]::Match($line, '^(CNC[AB])(\d+)\b', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
        if (-not $match.Success) { continue }
        $bus = [int]$match.Groups[2].Value
        if (-not $groups.ContainsKey($bus)) { $groups[$bus] = [System.Collections.Generic.List[string]]::new() }
        $groups[$bus].Add($line)
    }
    $result = @()
    foreach ($bus in @($groups.Keys | Sort-Object)) {
        $lines = @($groups[$bus] | Sort-Object)
        $endpoints = @($lines | ForEach-Object { ($_ -split '\s+')[0] })
        $result += [pscustomobject]@{
            BusIndex = [int]$bus
            Lines = $lines
            Endpoints = $endpoints
            PairKey = ('com0com-pair:{0}:{1}' -f $bus, ($lines -join '|'))
        }
    }
    return @($result)
}

function Get-InventoryDataPathExists {
    param($Inventory, [string]$DataId)
    if ($null -eq $Inventory) { return $false }
    foreach ($entry in @(Get-OwnershipField $Inventory 'DataPaths' @())) {
        if ((Get-OwnershipField $entry 'Id' '') -eq $DataId) { return [bool](Get-OwnershipField $entry 'Exists' $false) }
    }
    return $false
}

function Get-InventoryCom0comState {
    param($Inventory)
    if ($null -eq $Inventory) { return $null }
    return Get-OwnershipField $Inventory 'Com0com' $null
}

function Register-Com0comResources {
    <#
    Register the com0com driver and its port pairs from a post-action observation. Only resources
    absent before the action are claimed (a supplied BeforeInventory is the pre-action observation;
    without it, the clean preflight baseline plays that role). Active entries owned by this same
    scenario are refreshed with the new action evidence.
    #>
    param(
        [Parameter(Mandatory = $true)]$Journal,
        [Parameter(Mandatory = $true)]$Inventory,
        [Parameter(Mandatory = $true)][string]$ActionId,
        [string]$ToolDir = '',
        [string]$Scenario = '',
        $BeforeInventory = $null,
        [string]$NowUtc = ''
    )
    if (-not $NowUtc) { $NowUtc = [DateTime]::UtcNow.ToString('o') }
    $registered = [System.Collections.Generic.List[object]]::new()
    $com = Get-InventoryCom0comState $Inventory
    $beforeCom = Get-InventoryCom0comState $BeforeInventory
    $driverAfter = ($null -ne $com) -and ([bool](Get-OwnershipField $com 'ServiceExists' $false) -or [bool](Get-OwnershipField $com 'DriverKeyExists' $false))
    $driverBefore = ($null -ne $beforeCom) -and ([bool](Get-OwnershipField $beforeCom 'ServiceExists' $false) -or [bool](Get-OwnershipField $beforeCom 'DriverKeyExists' $false))
    if ($driverAfter -and (-not $driverBefore -or $null -ne (Find-OwnershipActiveEntry -Journal $Journal -Key 'com0com-driver' -Scenario $Scenario))) {
        $driverIdentity = @{
            ServiceName = 'com0com'
            DriverKey = 'HKLM:\SYSTEM\CurrentControlSet\Services\com0com'
            ServiceBinaryPath = [string](Get-OwnershipField $com 'BinaryPath' '')
            ToolDir = $ToolDir
        }
        [void]$registered.Add((Add-OwnedResource -Journal $Journal -Kind 'com0com-driver' -Key 'com0com-driver' `
            -Identity $driverIdentity -CleanupType 'uninstall-driver' -ActionId $ActionId `
            -BaselineProbes @('service:com0com', 'driver-registration-key') -Scenario $Scenario -NowUtc $NowUtc))
    }
    if ($null -ne $com -and [bool](Get-OwnershipField $com 'PairsQueryOk' $true)) {
        $afterPairs = @(Get-OwnershipField $com 'Pairs' @())
        $beforePairs = @()
        if ($null -ne $beforeCom) { $beforePairs = @(Get-OwnershipField $beforeCom 'Pairs' @()) }
        $beforePairIds = @(Get-OwnershipPairIdentities -Pairs $beforePairs)
        $beforeHadUnknownPairs = ($beforePairs.Count -gt 0) -and ($beforePairIds.Count -eq 0)
        foreach ($pair in @(Get-OwnershipPairIdentities -Pairs $afterPairs)) {
            $inBefore = $beforeHadUnknownPairs
            if (-not $inBefore) {
                foreach ($beforePair in $beforePairIds) { if ($beforePair.BusIndex -eq $pair.BusIndex) { $inBefore = $true; break } }
            }
            $existing = Find-OwnershipActiveEntry -Journal $Journal -Key $pair.PairKey -Scenario $Scenario
            if ($inBefore -and $null -eq $existing) { continue }
            $pairIdentity = @{
                BusIndex = [int]$pair.BusIndex
                Lines = @($pair.Lines)
                Endpoints = @($pair.Endpoints)
                ToolDir = $ToolDir
            }
            [void]$registered.Add((Add-OwnedResource -Journal $Journal -Kind 'com0com-pair' -Key $pair.PairKey `
                -Identity $pairIdentity -CleanupType 'remove-pair' -ActionId $ActionId `
                -BaselineProbes @('com0com-pairs') -Scenario $Scenario -NowUtc $NowUtc))
        }
    }
    return @($registered)
}

function Register-OwnedDataResources {
    <# Register user-data roots and TEMP crash directories that appeared after the referenced action. #>
    param(
        [Parameter(Mandatory = $true)]$Journal,
        [Parameter(Mandatory = $true)]$Inventory,
        [Parameter(Mandatory = $true)][string]$ActionId,
        [string]$Scenario = '',
        $BeforeInventory = $null,
        [string]$NowUtc = ''
    )
    if (-not $NowUtc) { $NowUtc = [DateTime]::UtcNow.ToString('o') }
    $registered = [System.Collections.Generic.List[object]]::new()
    foreach ($data in @(Get-OwnershipField $Inventory 'DataPaths' @())) {
        if (-not [bool](Get-OwnershipField $data 'Exists' $false)) { continue }
        $dataId = [string](Get-OwnershipField $data 'Id' '')
        if (-not $dataId) { continue }
        $key = "data:$dataId"
        $beforeExists = Get-InventoryDataPathExists -Inventory $BeforeInventory -DataId $dataId
        $existing = Find-OwnershipActiveEntry -Journal $Journal -Key $key -Scenario $Scenario
        if ($beforeExists -and $null -eq $existing) { continue }
        $identity = @{ Id = $dataId; Path = [string](Get-OwnershipField $data 'Path' '') }
        [void]$registered.Add((Add-OwnedResource -Journal $Journal -Kind 'data-directory' -Key $key `
            -Identity $identity -CleanupType 'remove-path' -ActionId $ActionId `
            -BaselineProbes @("data:$dataId") -Scenario $Scenario -NowUtc $NowUtc))
    }
    $beforeCrash = @()
    if ($null -ne $BeforeInventory) { $beforeCrash = @(Get-OwnershipField $BeforeInventory 'TempCrashDirs' @()) }
    foreach ($crashDir in @(Get-OwnershipField $Inventory 'TempCrashDirs' @())) {
        $crashPath = [string]$crashDir
        if (-not $crashPath) { continue }
        $existedBefore = $false
        foreach ($beforePath in $beforeCrash) { if ([string]$beforePath -ieq $crashPath) { $existedBefore = $true; break } }
        $key = "temp-crash:$crashPath"
        $existing = Find-OwnershipActiveEntry -Journal $Journal -Key $key -Scenario $Scenario
        if ($existedBefore -and $null -eq $existing) { continue }
        $identity = @{ Path = $crashPath }
        [void]$registered.Add((Add-OwnedResource -Journal $Journal -Kind 'temp-crash-directory' -Key $key `
            -Identity $identity -CleanupType 'remove-path' -ActionId $ActionId `
            -BaselineProbes @('data:temp-crash') -Scenario $Scenario -NowUtc $NowUtc))
    }
    return @($registered)
}

function Register-OwnedInstallResources {
    <#
    Register everything a TauTerm install action is observed to have created. Works for a complete
    install and for partial creation after an interrupted/failed installer: registration only
    reflects the post-action observation and never assumes the package is fully installed.
    #>
    param(
        [Parameter(Mandatory = $true)]$Journal,
        [Parameter(Mandatory = $true)]$Inventory,
        [Parameter(Mandatory = $true)][string]$ActionId,
        [string]$ExpectedInstallDir = '',
        [string]$ExpectedVersion = '',
        [string]$ToolDir = '',
        [string]$Scenario = '',
        $BeforeInventory = $null,
        [hashtable]$Context = @{},
        [string]$NowUtc = ''
    )
    if (-not $NowUtc) { $NowUtc = [DateTime]::UtcNow.ToString('o') }
    $registered = [System.Collections.Generic.List[object]]::new()
    $expected = Normalize-OwnershipPath $ExpectedInstallDir
    $uninstall = Get-OwnershipField $Inventory 'UninstallRegistration' $null
    $beforeUninstall = $null
    if ($null -ne $BeforeInventory) { $beforeUninstall = Get-OwnershipField $BeforeInventory 'UninstallRegistration' $null }
    $registeredDir = if ($null -ne $uninstall) { Normalize-OwnershipPath ([string](Get-OwnershipField $uninstall 'InstallDir' '')) } else { '' }
    $registrationMatches = ($null -ne $uninstall) -and ($registeredDir -ieq $expected)
    $dirExists = [bool](Get-OwnershipField $Inventory 'InstallDirectoryExists' $false)
    $beforeDir = ($null -ne $BeforeInventory) -and [bool](Get-OwnershipField $BeforeInventory 'InstallDirectoryExists' $false)
    $beforeReg = $null -ne $beforeUninstall
    $uninstallerPath = ''
    $uninstallerExists = $false
    if ($registrationMatches) {
        $uninstallerPath = [string](Get-OwnershipField $uninstall 'UninstallerPath' '')
        $uninstallerExists = [bool](Get-OwnershipField $uninstall 'UninstallerExists' $false)
        if (-not $uninstallerPath) { $uninstallerPath = Join-Path $expected 'uninstall.exe' }
        $insideInstallDir = (Normalize-OwnershipPath (Split-Path -Parent $uninstallerPath)) -ieq $expected
        if (-not $insideInstallDir) { $uninstallerExists = $false }
    }
    $beforeUninstaller = $false
    if ($null -ne $beforeUninstall -and (Normalize-OwnershipPath ([string](Get-OwnershipField $beforeUninstall 'InstallDir' ''))) -ieq $expected) {
        $beforeUninstallerPath = [string](Get-OwnershipField $beforeUninstall 'UninstallerPath' (Join-Path $expected 'uninstall.exe'))
        if ($beforeUninstallerPath -and (Normalize-OwnershipPath (Split-Path -Parent $beforeUninstallerPath)) -ieq $expected) {
            $beforeUninstaller = [bool](Get-OwnershipField $beforeUninstall 'UninstallerExists' $false)
        }
    }

    # Install directory (fallback removal when the package uninstaller cannot be used).
    if ($dirExists) {
        $key = "install-dir:$expected"
        $existing = Find-OwnershipActiveEntry -Journal $Journal -Key $key -Scenario $Scenario
        if (-not $beforeDir -or $null -ne $existing) {
            [void]$registered.Add((Add-OwnedResource -Journal $Journal -Kind 'install-directory' -Key $key `
                -Identity @{ Path = $expected } -CleanupType 'remove-path' -ActionId $ActionId `
                -BaselineProbes @('install-directory') -Scenario $Scenario -NowUtc $NowUtc))
        }
    }
    if ($registrationMatches) {
        $key = 'uninstall-registration'
        $existing = Find-OwnershipActiveEntry -Journal $Journal -Key $key -Scenario $Scenario
        if (-not $beforeReg -or $null -ne $existing) {
            [void]$registered.Add((Add-OwnedResource -Journal $Journal -Kind 'uninstall-registration' -Key $key `
                -Identity @{
                    Path = [string](Get-OwnershipField $uninstall 'Key' 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\TauTerm')
                    InstallDir = $expected
                    DisplayVersion = [string](Get-OwnershipField $uninstall 'DisplayVersion' '')
                } -CleanupType 'remove-registry-key' -ActionId $ActionId `
                -BaselineProbes @('install-registration') -Scenario $Scenario -NowUtc $NowUtc))
        }
        if ($uninstallerExists) {
            $key = 'installation'
            $existing = Find-OwnershipActiveEntry -Journal $Journal -Key $key -Scenario $Scenario
            # Never claim a package uninstaller inside an install directory that existed before this
            # action unless this run already owned that installation (e.g. the upgrade baseline).
            if ((-not $beforeUninstaller -and -not $beforeDir) -or $null -ne $existing) {
                [void]$registered.Add((Add-OwnedResource -Journal $Journal -Kind 'installation' -Key $key `
                    -Identity @{
                        InstallDir = $expected
                        UninstallerPath = $uninstallerPath
                        UninstallKey = [string](Get-OwnershipField $uninstall 'Key' 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\TauTerm')
                        DisplayVersion = [string](Get-OwnershipField $uninstall 'DisplayVersion' '')
                    } -CleanupType 'uninstaller' -ActionId $ActionId `
                    -BaselineProbes @('install-registration', 'install-directory') -Scenario $Scenario -NowUtc $NowUtc))
            }
        }
    }
    if ([bool](Get-OwnershipField $Inventory 'InstallLocationKeyExists' $false)) {
        $beforeKey = ($null -ne $BeforeInventory) -and [bool](Get-OwnershipField $BeforeInventory 'InstallLocationKeyExists' $false)
        $key = 'install-location-key'
        $existing = Find-OwnershipActiveEntry -Journal $Journal -Key $key -Scenario $Scenario
        if (-not $beforeKey -or $null -ne $existing) {
            $keyPath = [string](Get-OwnershipField $Context 'InstallLocationKey' 'HKLM:\Software\TauTerm')
            [void]$registered.Add((Add-OwnedResource -Journal $Journal -Kind 'install-location-key' -Key $key `
                -Identity @{ Path = $keyPath } -CleanupType 'remove-registry-key' -ActionId $ActionId `
                -BaselineProbes @('install-location-key') -Scenario $Scenario -NowUtc $NowUtc))
        }
    }
    if ([bool](Get-OwnershipField $Inventory 'DesktopShortcutExists' $false)) {
        $beforeShortcut = ($null -ne $BeforeInventory) -and [bool](Get-OwnershipField $BeforeInventory 'DesktopShortcutExists' $false)
        $key = 'desktop-shortcut'
        $existing = Find-OwnershipActiveEntry -Journal $Journal -Key $key -Scenario $Scenario
        if (-not $beforeShortcut -or $null -ne $existing) {
            $shortcutPath = [string](Get-OwnershipField $Context 'DesktopShortcut' 'TauTerm.lnk')
            [void]$registered.Add((Add-OwnedResource -Journal $Journal -Kind 'desktop-shortcut' -Key $key `
                -Identity @{ Path = $shortcutPath } -CleanupType 'remove-path' -ActionId $ActionId `
                -BaselineProbes @('desktop-shortcut') -Scenario $Scenario -NowUtc $NowUtc))
        }
    }
    $tauTermService = Get-OwnershipField $Inventory 'TauTermService' $null
    if ($null -ne $tauTermService -and [bool](Get-OwnershipField $tauTermService 'Exists' $false)) {
        $beforeService = $false
        if ($null -ne $BeforeInventory) {
            $beforeSvc = Get-OwnershipField $BeforeInventory 'TauTermService' $null
            $beforeService = ($null -ne $beforeSvc) -and [bool](Get-OwnershipField $beforeSvc 'Exists' $false)
        }
        $key = 'service:tautterm-service'
        $existing = Find-OwnershipActiveEntry -Journal $Journal -Key $key -Scenario $Scenario
        if (-not $beforeService -or $null -ne $existing) {
            [void]$registered.Add((Add-OwnedResource -Journal $Journal -Kind 'tautterm-service' -Key $key `
                -Identity @{
                    Name = 'TauTermService'
                    BinaryPath = [string](Get-OwnershipField $tauTermService 'BinaryPath' '')
                } -CleanupType 'remove-service' -ActionId $ActionId `
                -BaselineProbes @('service:tautterm-service') -Scenario $Scenario -NowUtc $NowUtc))
        }
    }
    foreach ($entry in @(Register-Com0comResources -Journal $Journal -Inventory $Inventory -ActionId $ActionId `
        -ToolDir $ToolDir -Scenario $Scenario -BeforeInventory $BeforeInventory -NowUtc $NowUtc)) {
        [void]$registered.Add($entry)
    }
    foreach ($entry in @(Register-OwnedDataResources -Journal $Journal -Inventory $Inventory -ActionId $ActionId `
        -Scenario $Scenario -BeforeInventory $BeforeInventory -NowUtc $NowUtc)) {
        [void]$registered.Add($entry)
    }
    return @($registered)
}

function Add-OwnedProcessResource {
    <# Record a process this run launched. Identity is PID + start time (UTC ticks) + image path. #>
    param(
        [Parameter(Mandatory = $true)]$Journal,
        [Parameter(Mandatory = $true)]$Process,
        [Parameter(Mandatory = $true)][string]$ActionId,
        [string]$Scenario = '',
        [string]$NowUtc = ''
    )
    if (-not $NowUtc) { $NowUtc = [DateTime]::UtcNow.ToString('o') }
    $processId = [int](Get-OwnershipField $Process 'Id' 0)
    $startTicks = [long](Get-OwnershipField $Process 'StartTimeUtcTicks' 0)
    if ($processId -le 0 -or $startTicks -le 0) {
        throw 'Ownership rule violation: a launched process needs PID and start-time identity before it can be owned.'
    }
    $identity = @{
        Id = $processId
        StartTimeUtcTicks = $startTicks
        Path = [string](Get-OwnershipField $Process 'Path' '')
        Name = [string](Get-OwnershipField $Process 'Name' '')
    }
    return Add-OwnedResource -Journal $Journal -Kind 'tautterm-process' -Key ('process:{0}:{1}' -f $processId, $startTicks) `
        -Identity $identity -CleanupType 'stop-process' -ActionId $ActionId `
        -BaselineProbes @('processes') -Scenario $Scenario -NowUtc $NowUtc
}

# ── Cleanup driven exclusively by the ownership journal ───────────────────────────────────────

function Get-OwnedCleanupPlan {
    <#
    Active, cleanup-failed and retained entries (optionally only one scenario), ordered by cleanup
    priority. Entries already verified cleaned are never returned; repeated cleanup is a no-op only
    once no active, cleanup-failed or retained entries remain. Retained/cleanup-failed entries are
    retried so a cleanup that can now proceed is not abandoned.
    #>
    param(
        [Parameter(Mandatory = $true)]$Journal,
        [string]$Scenario = ''
    )
    $candidates = @()
    foreach ($entry in @($Journal.Entries)) {
        if ($entry.State -notin @('active', 'cleanup-failed', 'retained')) { continue }
        if ($Scenario -and $entry.Scenario -ne $Scenario) { continue }
        $candidates += $entry
    }
    $ordered = @($candidates | Sort-Object @{ Expression = { Get-OwnershipCleanupPriority -CleanupType $_.CleanupType } })
    return $ordered
}

function Invoke-OwnedCleanup {
    <#
    Execute the cleanup plan through an adapter of scriptblocks:

      GetEntryStatus  { param($Entry, $Context) -> @{ Present = bool; Foreign = bool; Detail = string } }
      StopProcess / InvokeUninstall / RemoveService / RemovePair / UninstallDriver /
      RemovePath / RemoveRegistryKey  { param($Entry, $Context) -> optional @{ Retained = bool; Reason = string } }

    Contract:
      - only entries in this journal's cleanup plan are inspected or touched;
      - an entry whose recorded identity is absent is marked cleaned with no destructive call;
      - a colliding foreign resource (Present=$false, Foreign=$true) is preserved;
      - an adapter operation that returns Retained=$true preserves the resource (e.g. the shared
        com0com driver while foreign port pairs remain) without counting as a failure;
      - every failure is captured per entry (original error text, attempts, timestamps) and the
        remaining entries are still attempted; this function does not throw for cleanup errors;
      - a successful operation is re-verified through GetEntryStatus before an entry is marked
        cleaned;
      - entries already cleaned are not probed or touched on a repeated call.
    #>
    param(
        [Parameter(Mandatory = $true)]$Journal,
        [Parameter(Mandatory = $true)][hashtable]$Adapter,
        [string]$Scenario = '',
        [string]$NowUtc = '',
        [hashtable]$Context = @{}
    )
    if (-not $NowUtc) { $NowUtc = [DateTime]::UtcNow.ToString('o') }
    $operations = [System.Collections.Generic.List[object]]::new()
    $failures = [System.Collections.Generic.List[object]]::new()
    $counts = @{ attempted = 0; cleaned = 0; alreadyAbsent = 0; retained = 0; failed = 0 }
    $plan = @(Get-OwnedCleanupPlan -Journal $Journal -Scenario $Scenario)
    $statusProbe = Get-OwnershipField $Adapter 'GetEntryStatus' $null

    foreach ($entry in $plan) {
        if ($entry.State -eq 'cleaned') { continue }
        $entryId = [string]$entry.Id
        $entryKey = [string]$entry.Key
        $entryKind = [string]$entry.Kind
        $cleanupType = [string]$entry.CleanupType
        if ($null -eq $statusProbe) {
            $message = 'cleanup adapter has no GetEntryStatus probe'
            $entry.State = 'cleanup-failed'
            $entry.LastError = $message
            $entry.UpdatedAtUtc = $NowUtc
            $counts.failed += 1
            $failures.Add([pscustomobject]@{ EntryId = $entryId; Key = $entryKey; Kind = $entryKind; CleanupType = $cleanupType; Phase = 'probe'; Error = $message; AtUtc = $NowUtc })
            $operations.Add([pscustomobject]@{ EntryId = $entryId; Key = $entryKey; Kind = $entryKind; CleanupType = $cleanupType; Outcome = 'failed'; Phase = 'probe'; Detail = ''; Error = $message; AtUtc = $NowUtc })
            continue
        }
        try {
            $status = & $statusProbe $entry $Context
        }
        catch {
            $message = 'status probe failed: ' + $_.Exception.Message
            $entry.State = 'cleanup-failed'
            $entry.LastError = $message
            $entry.UpdatedAtUtc = $NowUtc
            $counts.failed += 1
            $failures.Add([pscustomobject]@{ EntryId = $entryId; Key = $entryKey; Kind = $entryKind; CleanupType = $cleanupType; Phase = 'probe'; Error = $message; AtUtc = $NowUtc })
            $operations.Add([pscustomobject]@{ EntryId = $entryId; Key = $entryKey; Kind = $entryKind; CleanupType = $cleanupType; Outcome = 'failed'; Phase = 'probe'; Detail = ''; Error = $message; AtUtc = $NowUtc })
            continue
        }
        $present = [bool](Get-OwnershipField $status 'Present' $false)
        $foreign = [bool](Get-OwnershipField $status 'Foreign' $false)
        $statusDetail = [string](Get-OwnershipField $status 'Detail' '')
        if (-not $present) {
            $entry.State = 'cleaned'
            $entry.LastError = ''
            $entry.LastObservation = $statusDetail
            $entry.UpdatedAtUtc = $NowUtc
            if ($foreign) {
                $entry.Meta['PreservedForeign'] = $true
                $entry.Meta['PreservedForeignDetail'] = $statusDetail
                $counts.alreadyAbsent += 1
                $operations.Add([pscustomobject]@{ EntryId = $entryId; Key = $entryKey; Kind = $entryKind; CleanupType = $cleanupType; Outcome = 'foreign-preserved'; Phase = 'probe'; Detail = $statusDetail; Error = ''; AtUtc = $NowUtc })
            }
            else {
                $counts.alreadyAbsent += 1
            }
            continue
        }
        $operationName = Get-OwnershipCleanupOperationName -CleanupType $cleanupType
        $operation = if ($operationName) { Get-OwnershipField $Adapter $operationName $null } else { $null }
        if ($null -eq $operation) {
            $message = "cleanup adapter has no operation '$operationName' for strategy '$cleanupType'"
            $entry.State = 'cleanup-failed'
            $entry.LastError = $message
            $entry.UpdatedAtUtc = $NowUtc
            $counts.failed += 1
            $failures.Add([pscustomobject]@{ EntryId = $entryId; Key = $entryKey; Kind = $entryKind; CleanupType = $cleanupType; Phase = 'dispatch'; Error = $message; AtUtc = $NowUtc })
            $operations.Add([pscustomobject]@{ EntryId = $entryId; Key = $entryKey; Kind = $entryKind; CleanupType = $cleanupType; Outcome = 'failed'; Phase = 'dispatch'; Detail = ''; Error = $message; AtUtc = $NowUtc })
            continue
        }
        $counts.attempted += 1
        $entry.Attempts = [int]$entry.Attempts + 1
        $attemptAt = [DateTime]::UtcNow.ToString('o')
        try {
            $operationResult = & $operation $entry $Context
        }
        catch {
            $message = $_.Exception.Message
            $entry.State = 'cleanup-failed'
            $entry.LastError = $message
            $entry.UpdatedAtUtc = $NowUtc
            $entry.CleanupHistory.Add([pscustomobject]@{ AtUtc = $attemptAt; Outcome = 'failed'; Error = $message })
            $counts.failed += 1
            $failures.Add([pscustomobject]@{ EntryId = $entryId; Key = $entryKey; Kind = $entryKind; CleanupType = $cleanupType; Phase = 'operation'; Error = $message; Attempts = [int]$entry.Attempts; AtUtc = $attemptAt })
            $operations.Add([pscustomobject]@{ EntryId = $entryId; Key = $entryKey; Kind = $entryKind; CleanupType = $cleanupType; Outcome = 'failed'; Phase = 'operation'; Detail = ''; Error = $message; AtUtc = $attemptAt })
            continue
        }
        $retained = [bool](Get-OwnershipField $operationResult 'Retained' $false)
        if ($retained) {
            $reason = [string](Get-OwnershipField $operationResult 'Reason' 'preserved by ownership rule')
            $entry.State = 'retained'
            $entry.LastError = ''
            $entry.RetainedReason = $reason
            $entry.LastObservation = $reason
            $entry.UpdatedAtUtc = $NowUtc
            $entry.CleanupHistory.Add([pscustomobject]@{ AtUtc = $attemptAt; Outcome = 'retained'; Reason = $reason })
            $counts.retained += 1
            $operations.Add([pscustomobject]@{ EntryId = $entryId; Key = $entryKey; Kind = $entryKind; CleanupType = $cleanupType; Outcome = 'retained'; Phase = 'operation'; Detail = $reason; Error = ''; AtUtc = $attemptAt })
            continue
        }
        try {
            $after = & $statusProbe $entry $Context
        }
        catch {
            $message = 'post-cleanup status probe failed: ' + $_.Exception.Message
            $entry.State = 'cleanup-failed'
            $entry.LastError = $message
            $entry.UpdatedAtUtc = $NowUtc
            $entry.CleanupHistory.Add([pscustomobject]@{ AtUtc = $attemptAt; Outcome = 'failed'; Error = $message })
            $counts.failed += 1
            $failures.Add([pscustomobject]@{ EntryId = $entryId; Key = $entryKey; Kind = $entryKind; CleanupType = $cleanupType; Phase = 'verification'; Error = $message; Attempts = [int]$entry.Attempts; AtUtc = $attemptAt })
            $operations.Add([pscustomobject]@{ EntryId = $entryId; Key = $entryKey; Kind = $entryKind; CleanupType = $cleanupType; Outcome = 'failed'; Phase = 'verification'; Detail = ''; Error = $message; AtUtc = $attemptAt })
            continue
        }
        $stillPresent = [bool](Get-OwnershipField $after 'Present' $false)
        $afterDetail = [string](Get-OwnershipField $after 'Detail' '')
        if ($stillPresent) {
            $message = 'resource is still present after the cleanup operation'
            if ($afterDetail) { $message = "$message ($afterDetail)" }
            $entry.State = 'cleanup-failed'
            $entry.LastError = $message
            $entry.LastObservation = $afterDetail
            $entry.UpdatedAtUtc = $NowUtc
            $entry.CleanupHistory.Add([pscustomobject]@{ AtUtc = $attemptAt; Outcome = 'failed'; Error = $message })
            $counts.failed += 1
            $failures.Add([pscustomobject]@{ EntryId = $entryId; Key = $entryKey; Kind = $entryKind; CleanupType = $cleanupType; Phase = 'verification'; Error = $message; Attempts = [int]$entry.Attempts; AtUtc = $attemptAt })
            $operations.Add([pscustomobject]@{ EntryId = $entryId; Key = $entryKey; Kind = $entryKind; CleanupType = $cleanupType; Outcome = 'failed'; Phase = 'verification'; Detail = $afterDetail; Error = $message; AtUtc = $attemptAt })
            continue
        }
        $entry.State = 'cleaned'
        $entry.LastError = ''
        $entry.LastObservation = $afterDetail
        $entry.UpdatedAtUtc = $NowUtc
        $entry.CleanupHistory.Add([pscustomobject]@{ AtUtc = $attemptAt; Outcome = 'removed'; Error = '' })
        $counts.cleaned += 1
        $operations.Add([pscustomobject]@{ EntryId = $entryId; Key = $entryKey; Kind = $entryKind; CleanupType = $cleanupType; Outcome = 'removed'; Phase = 'operation'; Detail = $afterDetail; Error = ''; AtUtc = $attemptAt })
    }

    $result = [pscustomobject]@{
        Ok = ($counts.failed -eq 0)
        Scenario = $Scenario
        StartedAtUtc = $NowUtc
        FinishedAtUtc = [DateTime]::UtcNow.ToString('o')
        PlanCount = $plan.Count
        Attempted = [int]$counts.attempted
        Cleaned = [int]$counts.cleaned
        AlreadyAbsent = [int]$counts.alreadyAbsent
        Retained = [int]$counts.retained
        Failed = [int]$counts.failed
        Failures = @($failures)
        Operations = @($operations)
        DestructiveOperationCount = [int]$counts.attempted
        JournalEntryStates = @(
            foreach ($entry in @($Journal.Entries)) {
                [pscustomobject]@{ Id = $entry.Id; Key = $entry.Key; Kind = $entry.Kind; Scenario = $entry.Scenario; State = $entry.State; Attempts = $entry.Attempts; LastError = $entry.LastError }
            }
        )
    }
    $Journal.CleanupRuns.Add([pscustomobject]@{
        Scenario = $Scenario
        StartedAtUtc = $result.StartedAtUtc
        FinishedAtUtc = $result.FinishedAtUtc
        PlanCount = $result.PlanCount
        Attempted = $result.Attempted
        Cleaned = $result.Cleaned
        AlreadyAbsent = $result.AlreadyAbsent
        Retained = $result.Retained
        Failed = $result.Failed
        Failures = @($result.Failures)
        Operations = @($result.Operations)
    })
    return $result
}

function Get-OwnershipJournalSummary {
    param([Parameter(Mandatory = $true)]$Journal)
    $byState = [ordered]@{}
    $byKind = [ordered]@{}
    $entries = @(Get-OwnershipField $Journal 'Entries' @())
    foreach ($entry in $entries) {
        $state = [string]$entry.State
        if (-not $byState.Contains($state)) { $byState[$state] = 0 }
        $byState[$state] += 1
        $kind = [string]$entry.Kind
        if (-not $byKind.Contains($kind)) { $byKind[$kind] = 0 }
        $byKind[$kind] += 1
    }
    return [pscustomobject]@{
        RunId = [string]$Journal.RunId
        TotalEntries = $entries.Count
        ByState = $byState
        ByKind = $byKind
        Actions = @($Journal.Actions).Count
        CleanupRuns = @($Journal.CleanupRuns).Count
    }
}
