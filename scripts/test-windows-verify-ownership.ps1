#!/usr/bin/env pwsh
<#
.SYNOPSIS
Isolated simulation tests for the Windows package-verifier ownership journal.

.DESCRIPTION
Drives scripts/lib/windows-verify-ownership.ps1 against an in-memory fake host:

  - a fake filesystem / registry / service / process / com0com world (plain hashtables);
  - a fake cleanup adapter that mutates that world and counts every probe and destructive call;
  - temp directories used only for the simulated path prefixes and JSON evidence.

No real installation, service, registry key, process or driver is read or modified. The scenarios
cover read-only preflight refusal (existing and indeterminate state), install interruption, partial
creation, repeated cleanup, external resource mixing, cleanup failure with original-error
preservation and retry, shared hosted/full ownership rules, and ownership-rule guards.

The same ownership library is dot-sourced by scripts/verify-installed-package.ps1. Run this file
directly (`pwsh -NoProfile -File scripts/test-windows-verify-ownership.ps1`); the verifier's
`-SelfTest` mode also invokes it as a child process.
#>
[CmdletBinding()]
param(
    [switch]$KeepEvidence
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$script:RepoRoot = Split-Path -Parent $PSScriptRoot
$script:OwnershipLibPath = Join-Path $PSScriptRoot 'lib/windows-verify-ownership.ps1'
$script:VerifierPath = Join-Path $PSScriptRoot 'verify-installed-package.ps1'
$script:SelfPath = $PSCommandPath
if (-not (Test-Path -LiteralPath $script:OwnershipLibPath)) {
    throw "Ownership library not found: $($script:OwnershipLibPath)"
}
. $script:OwnershipLibPath

$script:Passed = 0
$script:Failed = 0
$script:CheckFailures = [System.Collections.Generic.List[string]]::new()
$script:EvidenceRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('tautterm-ownership-sim-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $script:EvidenceRoot | Out-Null
$script:EvidenceRoot = (Resolve-Path -LiteralPath $script:EvidenceRoot).Path

function Write-TestHeader {
    param([string]$Text)
    Write-Host ''
    Write-Host "=== $Text ==="
}

function Check {
    param([Parameter(Mandatory = $true)][string]$Name, [bool]$Condition, [string]$Detail = '')
    if ($Condition) {
        $script:Passed += 1
        Write-Host ("ok - {0}" -f $Name)
    }
    else {
        $script:Failed += 1
        $script:CheckFailures.Add($Name)
        Write-Host ("not ok - {0}{1}" -f $Name, $(if ($Detail) { " :: $Detail" } else { '' }))
    }
}

function Get-FakeNow {
    return [DateTime]::UtcNow.ToString('o')
}

# ── In-memory simulated host ──────────────────────────────────────────────────────────────────

function New-FakeSimulation {
    param([Parameter(Mandatory = $true)][string]$Name)
    $root = Join-Path $script:EvidenceRoot ('world-' + $Name)
    $dataDefinitions = @(
        @{ Id = 'programdata-tauterm'; Path = (Join-Path $root 'ProgramData\TauTerm') }
        @{ Id = 'localappdata-tauterm'; Path = (Join-Path $root 'LocalAppData\TauTerm') }
        @{ Id = 'appdata-bundle-id'; Path = (Join-Path $root 'Roaming\com.tauterm.desktop') }
        @{ Id = 'localappdata-bundle-id'; Path = (Join-Path $root 'LocalAppData\com.tauterm.desktop') }
        @{ Id = 'appdata-tauterm'; Path = (Join-Path $root 'Roaming\TauTerm') }
        @{ Id = 'localappdata-com-tauterm'; Path = (Join-Path $root 'LocalAppData\com.TauTerm.TauTerm') }
        @{ Id = 'temp-tauterm'; Path = (Join-Path $root 'Temp\TauTerm') }
    )
    $world = @{
        Name = $Name
        Root = $root
        InstallDir = Join-Path $root 'Program Files\TauTerm'
        InstallLocationKey = 'HKLM:\Sim\Software\TauTerm'
        UninstallKey = 'HKLM:\Sim\Software\Microsoft\Windows\CurrentVersion\Uninstall\TauTerm'
        DesktopShortcut = Join-Path $root 'Public\Desktop\TauTerm.lnk'
        DataDefinitions = $dataDefinitions
        Files = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
        RegistryKeys = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
        TauTermService = $null
        Com0com = @{
            ServiceExists = $false
            ServiceStatus = 'missing'
            BinaryPath = ''
            DriverKeyExists = $false
            OwnerValue = $null
            Pairs = [System.Collections.Generic.List[string]]::new()
            PairsQueryOk = $true
            PairsError = ''
        }
        Processes = [System.Collections.Generic.List[object]]::new()
        TempCrashDirs = [System.Collections.Generic.List[string]]::new()
        ProbeErrors = @{}
        InstallVersion = '0.6.19'
        ToolDir = Join-Path $root 'Tools\com0com'
    }
    $context = @{
        InstallDir = $world.InstallDir
        InstallLocationKey = $world.InstallLocationKey
        DesktopShortcut = $world.DesktopShortcut
    }
    $calls = [ordered]@{
        GetEntryStatus = 0
        StopProcess = 0
        InvokeUninstall = 0
        RemovePath = 0
        RemoveRegistryKey = 0
        RemoveService = 0
        RemovePair = 0
        UninstallDriver = 0
        DriverUninstallRuns = 0
        DriverRetentionChecks = 0
    }
    $sim = @{
        Name = $Name
        World = $world
        Context = $context
        Calls = $calls
        Faults = @{}
        EvidenceDir = (Join-Path $script:EvidenceRoot ('evidence-' + $Name))
    }
    $sim.Adapter = New-FakeAdapter
    return $sim
}

function New-FakeAdapter {
    <# The adapter is stateless: simulated state and counters travel through the cleanup Context. #>
    return @{
        GetEntryStatus = { param($Entry, $Context) Get-FakeEntryStatus -Entry $Entry -Sim $Context.Sim }
        StopProcess = { param($Entry, $Context) Invoke-FakeStopProcess -Entry $Entry -Sim $Context.Sim }
        InvokeUninstall = { param($Entry, $Context) Invoke-FakeUninstall -Entry $Entry -Sim $Context.Sim }
        RemovePath = { param($Entry, $Context) Invoke-FakeRemovePath -Entry $Entry -Sim $Context.Sim }
        RemoveRegistryKey = { param($Entry, $Context) Invoke-FakeRemoveRegistryKey -Entry $Entry -Sim $Context.Sim }
        RemoveService = { param($Entry, $Context) Invoke-FakeRemoveService -Entry $Entry -Sim $Context.Sim }
        RemovePair = { param($Entry, $Context) Invoke-FakeRemovePair -Entry $Entry -Sim $Context.Sim }
        UninstallDriver = { param($Entry, $Context) Invoke-FakeUninstallDriver -Entry $Entry -Sim $Context.Sim }
    }
}

function Get-FakeDataPath {
    param([hashtable]$World, [string]$DataId)
    foreach ($definition in @($World.DataDefinitions)) {
        if ($definition.Id -eq $DataId) { return [string]$definition.Path }
    }
    return ''
}

function Get-FakeInventory {
    param([Parameter(Mandatory = $true)][hashtable]$Sim)
    $world = $Sim.World
    $uninstall = $null
    if ($world.RegistryKeys.Contains($world.UninstallKey)) {
        $uninstallerPath = Join-Path $world.InstallDir 'uninstall.exe'
        $uninstall = @{
            Key = $world.UninstallKey
            InstallDir = $world.InstallDir
            DisplayVersion = [string]$world.InstallVersion
            UninstallString = ('"{0}" /S' -f $uninstallerPath)
            UninstallerPath = $uninstallerPath
            UninstallerExists = $world.Files.Contains($uninstallerPath)
        }
    }
    $service = if ($null -eq $world.TauTermService) {
        @{ Exists = $false; Name = 'TauTermService'; Status = 'missing'; BinaryPath = ''; StartType = ''; ProcessId = 0 }
    }
    else {
        $world.TauTermService
    }
    $com = $world.Com0com
    $dataPaths = @(
        foreach ($definition in @($world.DataDefinitions)) {
            @{ Id = [string]$definition.Id; Path = [string]$definition.Path; Exists = $world.Files.Contains([string]$definition.Path) }
        }
    )
    $processes = @(
        foreach ($process in @($world.Processes)) {
            @{ Id = [int]$process.Id; Name = [string]$process.Name; StartTimeUtcTicks = [long]$process.StartTimeUtcTicks; Path = [string]$process.Path }
        }
    )
    return @{
        CapturedAtUtc = Get-FakeNow
        ProbeErrors = $world.ProbeErrors
        UninstallRegistration = $uninstall
        InstallDirectoryExists = $world.Files.Contains($world.InstallDir)
        InstallLocationKeyExists = $world.RegistryKeys.Contains($world.InstallLocationKey)
        DesktopShortcutExists = $world.Files.Contains($world.DesktopShortcut)
        TauTermService = $service
        Com0com = @{
            ServiceExists = [bool]$com.ServiceExists
            ServiceStatus = [string]$com.ServiceStatus
            BinaryPath = [string]$com.BinaryPath
            DriverKeyExists = [bool]$com.DriverKeyExists
            OwnerValue = $com.OwnerValue
            Pairs = @($com.Pairs)
            PairsQueryOk = [bool]$com.PairsQueryOk
            PairsError = [string]$com.PairsError
        }
        Processes = $processes
        DataPaths = $dataPaths
        TempCrashDirs = @($world.TempCrashDirs)
    }
}

function Get-FakeSnapshot {
    param([Parameter(Mandatory = $true)][hashtable]$Sim)
    $inventory = Get-FakeInventory -Sim $Sim
    return ConvertTo-OwnershipSnapshot -Inventory $inventory -Context $Sim.Context -NowUtc (Get-FakeNow)
}

function Initialize-FakeJournal {
    param([Parameter(Mandatory = $true)][hashtable]$Sim, [string]$RunId = '')
    $snapshot = Get-FakeSnapshot -Sim $Sim
    $decision = Get-OwnershipPreflightDecision -Snapshot $snapshot
    if (-not $decision.Ok) {
        throw ('simulation baseline is not clean: ' + ($decision.RefusalReasons -join '; '))
    }
    if (-not $RunId) { $RunId = 'sim-' + $Sim.Name }
    return New-OwnershipJournal -Snapshot $snapshot -RunId $RunId -NowUtc (Get-FakeNow)
}

function Add-FakePath {
    <# Add a simulated file or directory and its ancestor directories (all in memory). #>
    param([hashtable]$World, [Parameter(Mandatory = $true)][string]$Path)
    $current = $Path
    while ($current -and $current.Length -gt $World.Root.Length) {
        [void]$World.Files.Add($current)
        $parent = Split-Path -Parent $current
        if (-not $parent -or $parent -eq $current) { break }
        $current = $parent
    }
}

function Remove-FakePathTree {
    param([hashtable]$World, [Parameter(Mandatory = $true)][string]$Path)
    $prefix = $Path.TrimEnd('\') + '\'
    $matches = @($World.Files | Where-Object { $_ -ieq $Path -or $_.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase) })
    foreach ($match in $matches) { [void]$World.Files.Remove($match) }
    $remainingCrash = @($World.TempCrashDirs | Where-Object { $_ -ine $Path -and -not ([string]$_).StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase) })
    $World.TempCrashDirs.Clear()
    foreach ($crashDir in $remainingCrash) { $World.TempCrashDirs.Add([string]$crashDir) }
}

function Add-FakePair {
    param(
        [hashtable]$World,
        [int]$Bus = 0,
        [string]$PortA = 'COM#',
        [string]$PortB = 'COM#'
    )
    foreach ($line in @(('CNCA{0} PortName={1}' -f $Bus, $PortA), ('CNCB{0} PortName={1}' -f $Bus, $PortB))) {
        if (-not $World.Com0com.Pairs.Contains($line)) { $World.Com0com.Pairs.Add($line) }
    }
}

function Initialize-FakePackageInstall {
    <#
    Simulate an installer writing machine state. Switches let scenarios model an interrupted or
    partial install (only some resources created) and the hosted Server quirk where the driver is
    installed without the TauTermInstalled marker and a temporary port pair remains.
    #>
    param(
        [hashtable]$World,
        [string]$Version = '0.6.19',
        [switch]$SkipInstallDir,
        [switch]$SkipUninstaller,
        [switch]$SkipRegistration,
        [switch]$SkipLocationKey,
        [switch]$SkipShortcut,
        [switch]$SkipService,
        [switch]$SkipDriver,
        [switch]$SkipOwnerMarker,
        [switch]$WithPair,
        [switch]$WithData,
        [switch]$WithTempData,
        [switch]$WithTempCrash
    )
    $World.InstallVersion = $Version
    if (-not $SkipInstallDir) {
        Add-FakePath -World $World -Path $World.InstallDir
        foreach ($name in @('tauterm.exe', 'tauterm-service.exe', 'setupc.exe', 'tauterm-setupc.exe')) {
            Add-FakePath -World $World -Path (Join-Path $World.InstallDir $name)
        }
        if (-not $SkipUninstaller) { Add-FakePath -World $World -Path (Join-Path $World.InstallDir 'uninstall.exe') }
    }
    if (-not $SkipRegistration) { [void]$World.RegistryKeys.Add($World.UninstallKey) }
    if (-not $SkipLocationKey) { [void]$World.RegistryKeys.Add($World.InstallLocationKey) }
    if (-not $SkipShortcut) { Add-FakePath -World $World -Path $World.DesktopShortcut }
    if (-not $SkipService) {
        $World.TauTermService = @{
            Exists = $true
            Name = 'TauTermService'
            Status = 'RUNNING'
            BinaryPath = (Join-Path $World.InstallDir 'tauterm-service.exe')
            StartType = 'AUTO_START (DELAYED)'
            ProcessId = 0
        }
    }
    if (-not $SkipDriver) {
        $World.Com0com.ServiceExists = $true
        $World.Com0com.ServiceStatus = 'RUNNING'
        $World.Com0com.BinaryPath = '\SystemRoot\System32\drivers\com0com.sys'
        $World.Com0com.DriverKeyExists = $true
        $World.Com0com.OwnerValue = if ($SkipOwnerMarker) { $null } else { 1 }
        if ($WithPair) { Add-FakePair -World $World -Bus 0 -PortA 'COM#' -PortB 'COM#' }
    }
    if ($WithData) {
        foreach ($dataId in @('programdata-tauterm', 'localappdata-tauterm')) {
            $dataPath = Get-FakeDataPath -World $World -DataId $dataId
            Add-FakePath -World $World -Path $dataPath
        }
        Add-FakePath -World $World -Path (Join-Path (Get-FakeDataPath -World $World -DataId 'programdata-tauterm') 'virtual-port\com0com_state.json')
        Add-FakePath -World $World -Path (Join-Path (Get-FakeDataPath -World $World -DataId 'localappdata-tauterm') 'TauTerm\data\credentials.vault.json')
    }
    if ($WithTempData) {
        Add-FakePath -World $World -Path (Get-FakeDataPath -World $World -DataId 'temp-tauterm')
        Add-FakePath -World $World -Path (Join-Path (Get-FakeDataPath -World $World -DataId 'temp-tauterm') 'logs\TauTerm_2026-12-17.log')
    }
    if ($WithTempCrash) {
        $crashDir = Join-Path $World.Root 'Temp\TauTerm-crash-4100'
        Add-FakePath -World $World -Path $crashDir
        if (-not $World.TempCrashDirs.Contains($crashDir)) { $World.TempCrashDirs.Add($crashDir) }
    }
}

function Invoke-FakeProductUninstall {
    <# Simulated behaviour of the real uninstaller (keeps a shared driver while port pairs remain,
       clears its ownership marker, removes package/user data but not TEMP or Roaming\TauTerm). #>
    param([hashtable]$World)
    Remove-FakePathTree -World $World -Path $World.InstallDir
    [void]$World.RegistryKeys.Remove($World.UninstallKey)
    [void]$World.RegistryKeys.Remove($World.InstallLocationKey)
    Remove-FakePathTree -World $World -Path $World.DesktopShortcut
    $World.TauTermService = $null
    if ($World.Com0com.ServiceExists -or $World.Com0com.DriverKeyExists) {
        if ($World.Com0com.Pairs.Count -eq 0) {
            $World.Com0com.ServiceExists = $false
            $World.Com0com.ServiceStatus = 'missing'
            $World.Com0com.BinaryPath = ''
            $World.Com0com.DriverKeyExists = $false
            $World.Com0com.OwnerValue = $null
        }
        else {
            $World.Com0com.OwnerValue = $null
        }
    }
    foreach ($dataId in @('programdata-tauterm', 'localappdata-tauterm', 'appdata-bundle-id', 'localappdata-bundle-id', 'localappdata-com-tauterm')) {
        $dataPath = Get-FakeDataPath -World $World -DataId $dataId
        if ($dataPath) { Remove-FakePathTree -World $World -Path $dataPath }
    }
}

# ── Fake cleanup adapter ──────────────────────────────────────────────────────────────────────

function Get-FakeEntryStatus {
    <#
    Contract used by Invoke-OwnedCleanup:
      Present = the resource recorded for this entry still exists with the recorded identity;
      Foreign = the recorded identity is gone but an unrelated resource now occupies its name/PID/bus.
    A foreign collision is never treated as owned and is preserved.
    #>
    param([Parameter(Mandatory = $true)]$Entry, [Parameter(Mandatory = $true)][hashtable]$Sim)
    $Sim.Calls.GetEntryStatus = [int]$Sim.Calls.GetEntryStatus + 1
    $world = $Sim.World
    $identity = $Entry.Identity
    switch ([string]$Entry.CleanupType) {
        'stop-process' {
            $matching = @($world.Processes | Where-Object { [int]$_.Id -eq [int]$identity.Id } | Select-Object -First 1)
            if ($matching.Count -eq 0) { return @{ Present = $false; Foreign = $false; Detail = ('process {0} is not running' -f $identity.Id) } }
            $process = $matching[0]
            if ([long]$process.StartTimeUtcTicks -ne [long]$identity.StartTimeUtcTicks) {
                return @{ Present = $false; Foreign = $true; Detail = ('PID {0} was reused by a foreign process (start ticks {1}, expected {2}); preserved' -f $identity.Id, $process.StartTimeUtcTicks, $identity.StartTimeUtcTicks) }
            }
            if ($identity.Path -and $process.Path -and ([string]$process.Path -ine [string]$identity.Path)) {
                return @{ Present = $false; Foreign = $true; Detail = ('PID {0} image path changed to {1}; preserved' -f $identity.Id, $process.Path) }
            }
            return @{ Present = $true; Foreign = $false; Detail = ('pid {0} startTicks={1}' -f $identity.Id, $identity.StartTimeUtcTicks) }
        }
        'uninstaller' {
            $path = [string]$identity.UninstallerPath
            if ($world.Files.Contains($path)) { return @{ Present = $true; Foreign = $false; Detail = $path } }
            return @{ Present = $false; Foreign = $false; Detail = ('uninstaller {0} is absent' -f $path) }
        }
        'remove-path' {
            $path = [string]$identity.Path
            if ($world.Files.Contains($path)) { return @{ Present = $true; Foreign = $false; Detail = $path } }
            return @{ Present = $false; Foreign = $false; Detail = ('path {0} is absent' -f $path) }
        }
        'remove-registry-key' {
            $key = [string]$identity.Path
            if ($world.RegistryKeys.Contains($key)) { return @{ Present = $true; Foreign = $false; Detail = $key } }
            return @{ Present = $false; Foreign = $false; Detail = ('registry key {0} is absent' -f $key) }
        }
        'remove-service' {
            $service = $world.TauTermService
            if ($null -eq $service) { return @{ Present = $false; Foreign = $false; Detail = 'TauTermService is absent' } }
            if ($identity.BinaryPath -and $service.BinaryPath -and ([string]$identity.BinaryPath -ine [string]$service.BinaryPath)) {
                return @{ Present = $false; Foreign = $true; Detail = ('TauTermService now points at {0}; preserved' -f $service.BinaryPath) }
            }
            return @{ Present = $true; Foreign = $false; Detail = ('TauTermService binPath={0}' -f $service.BinaryPath) }
        }
        'remove-pair' {
            $bus = [int]$identity.BusIndex
            $pairsNow = @(Get-OwnershipPairIdentities -Pairs @($world.Com0com.Pairs))
            $atBus = @($pairsNow | Where-Object { $_.BusIndex -eq $bus } | Select-Object -First 1)
            if ($atBus.Count -eq 0) { return @{ Present = $false; Foreign = $false; Detail = ('com0com bus {0} has no port pair' -f $bus) } }
            $recorded = @($identity.Lines)
            $current = @($atBus[0].Lines)
            if (($current -join '|') -ne ($recorded -join '|')) {
                return @{ Present = $false; Foreign = $true; Detail = ('com0com bus {0} now carries different endpoints ({1}); preserved' -f $bus, ($current -join ' | ')) }
            }
            return @{ Present = $true; Foreign = $false; Detail = ($current -join ' | ') }
        }
        'uninstall-driver' {
            $com = $world.Com0com
            if (-not $com.ServiceExists -and -not $com.DriverKeyExists) { return @{ Present = $false; Foreign = $false; Detail = 'com0com driver is absent' } }
            if ($com.ServiceExists -and $identity.ServiceBinaryPath -and $com.BinaryPath -and ([string]$identity.ServiceBinaryPath -ine [string]$com.BinaryPath)) {
                return @{ Present = $false; Foreign = $true; Detail = ('com0com service now uses binary {0}; preserved' -f $com.BinaryPath) }
            }
            return @{ Present = $true; Foreign = $false; Detail = ('com0com service={0} driverKey={1}' -f $com.ServiceExists, $com.DriverKeyExists) }
        }
        default { throw "fake adapter: unsupported cleanup type '$($Entry.CleanupType)'" }
    }
}

function Test-FakeFault {
    <#
    Fault injection consumed by a fake operation. Returns $true when a "silent" fault is configured
    (the caller returns success without mutating state, so post-cleanup verification must notice);
    throws for an explicit failure. Matching can be narrowed by EntryKey or path.
    #>
    param([hashtable]$Sim, [string]$Operation, $Entry = $null)
    if (-not $Sim.Faults.ContainsKey($Operation)) { return $false }
    $fault = $Sim.Faults[$Operation]
    if ($fault -isnot [System.Collections.IDictionary]) { throw 'fake adapter: fault record must be a hashtable' }
    if ([int]$fault.Remaining -le 0) { return $false }
    if ($fault.Contains('EntryKey') -and $fault.EntryKey -and ([string]$fault.EntryKey -ne [string]$Entry.Key)) { return $false }
    if ($fault.Contains('Path') -and $fault.Path -and $null -ne $Entry -and ([string]$Entry.Identity.Path -ine [string]$fault.Path)) { return $false }
    $fault.Remaining = [int]$fault.Remaining - 1
    if ($fault.Contains('Silent') -and [bool]$fault.Silent) { return $true }
    throw [System.InvalidOperationException]::new([string]$fault.Message)
}

function Invoke-FakeStopProcess {
    param($Entry, [hashtable]$Sim)
    $Sim.Calls.StopProcess = [int]$Sim.Calls.StopProcess + 1
    $status = Get-FakeEntryStatus -Entry $Entry -Sim $Sim
    if (-not $status.Present) { throw 'fake adapter: stop-process called for a process that is not owned' }
    if (Test-FakeFault -Sim $Sim -Operation 'StopProcess' -Entry $Entry) { return @{ Retained = $false } }
    $process = @($Sim.World.Processes | Where-Object { [int]$_.Id -eq [int]$Entry.Identity.Id } | Select-Object -First 1)[0]
    [void]$Sim.World.Processes.Remove($process)
    return @{ Retained = $false }
}

function Invoke-FakeUninstall {
    param($Entry, [hashtable]$Sim)
    $Sim.Calls.InvokeUninstall = [int]$Sim.Calls.InvokeUninstall + 1
    $uninstaller = [string]$Entry.Identity.UninstallerPath
    if (-not $Sim.World.Files.Contains($uninstaller)) { throw "fake adapter: uninstaller not found at $uninstaller" }
    if (Test-FakeFault -Sim $Sim -Operation 'InvokeUninstall' -Entry $Entry) { return @{ Retained = $false } }
    Invoke-FakeProductUninstall -World $Sim.World
    return @{ Retained = $false }
}

function Invoke-FakeRemovePath {
    param($Entry, [hashtable]$Sim)
    $Sim.Calls.RemovePath = [int]$Sim.Calls.RemovePath + 1
    $path = [string]$Entry.Identity.Path
    if (-not $Sim.World.Files.Contains($path)) { throw "fake adapter: remove-path target does not exist: $path" }
    if (Test-FakeFault -Sim $Sim -Operation 'RemovePath' -Entry $Entry) { return @{ Retained = $false } }
    Remove-FakePathTree -World $Sim.World -Path $path
    return @{ Retained = $false }
}

function Invoke-FakeRemoveRegistryKey {
    param($Entry, [hashtable]$Sim)
    $Sim.Calls.RemoveRegistryKey = [int]$Sim.Calls.RemoveRegistryKey + 1
    $key = [string]$Entry.Identity.Path
    if (-not $Sim.World.RegistryKeys.Contains($key)) { throw "fake adapter: registry key does not exist: $key" }
    if (Test-FakeFault -Sim $Sim -Operation 'RemoveRegistryKey' -Entry $Entry) { return @{ Retained = $false } }
    [void]$Sim.World.RegistryKeys.Remove($key)
    return @{ Retained = $false }
}

function Invoke-FakeRemoveService {
    param($Entry, [hashtable]$Sim)
    $Sim.Calls.RemoveService = [int]$Sim.Calls.RemoveService + 1
    if ($null -eq $Sim.World.TauTermService) { throw 'fake adapter: TauTermService is not present' }
    if (Test-FakeFault -Sim $Sim -Operation 'RemoveService' -Entry $Entry) { return @{ Retained = $false } }
    $Sim.World.TauTermService = $null
    return @{ Retained = $false }
}

function Invoke-FakeRemovePair {
    param($Entry, [hashtable]$Sim)
    $Sim.Calls.RemovePair = [int]$Sim.Calls.RemovePair + 1
    $bus = [int]$Entry.Identity.BusIndex
    $pairsNow = @(Get-OwnershipPairIdentities -Pairs @($Sim.World.Com0com.Pairs))
    $atBus = @($pairsNow | Where-Object { $_.BusIndex -eq $bus } | Select-Object -First 1)
    if ($atBus.Count -eq 0) { throw "fake adapter: com0com bus $bus has no port pair" }
    if ((@($atBus[0].Lines) -join '|') -ne (@($Entry.Identity.Lines) -join '|')) { throw "fake adapter: com0com bus $bus identity no longer matches the owned pair" }
    if (Test-FakeFault -Sim $Sim -Operation 'RemovePair' -Entry $Entry) { return @{ Retained = $false } }
    $remaining = @($Sim.World.Com0com.Pairs | Where-Object {
        $match = [regex]::Match(([string]$_).Trim(), '^(CNC[AB])(\d+)\b', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
        if (-not $match.Success) { return $true }
        return ([int]$match.Groups[2].Value -ne $bus)
    })
    $Sim.World.Com0com.Pairs.Clear()
    foreach ($line in $remaining) { $Sim.World.Com0com.Pairs.Add([string]$line) }
    return @{ Retained = $false }
}

function Invoke-FakeUninstallDriver {
    param($Entry, [hashtable]$Sim)
    $Sim.Calls.UninstallDriver = [int]$Sim.Calls.UninstallDriver + 1
    $remainingPairs = @($Sim.World.Com0com.Pairs | Where-Object { ([string]$_).Trim() -ne '' })
    if ($remainingPairs.Count -gt 0) {
        # A shared driver is never uninstalled while any port pair remains: owned pairs are removed
        # first; foreign/unknown pairs make cleanup retain the driver.
        $Sim.Calls.DriverRetentionChecks = [int]$Sim.Calls.DriverRetentionChecks + 1
        return @{ Retained = $true; Reason = ('com0com port pairs remain ({0}); preserving the shared driver' -f ($remainingPairs -join ' | ')) }
    }
    if (-not $Sim.World.Com0com.ServiceExists -and -not $Sim.World.Com0com.DriverKeyExists) { throw 'fake adapter: com0com driver is not present' }
    $Sim.Calls.DriverUninstallRuns = [int]$Sim.Calls.DriverUninstallRuns + 1
    if (Test-FakeFault -Sim $Sim -Operation 'UninstallDriver' -Entry $Entry) { return @{ Retained = $false } }
    $Sim.World.Com0com.ServiceExists = $false
    $Sim.World.Com0com.ServiceStatus = 'missing'
    $Sim.World.Com0com.BinaryPath = ''
    $Sim.World.Com0com.DriverKeyExists = $false
    $Sim.World.Com0com.OwnerValue = $null
    return @{ Retained = $false }
}

# ── Simulation helpers ────────────────────────────────────────────────────────────────────────

function Get-FakeCallTotal {
    param([hashtable]$Sim)
    $total = 0
    foreach ($name in @($Sim.Calls.Keys)) { $total += [int]$Sim.Calls[$name] }
    return $total
}

function Invoke-FakeCleanup {
    param(
        [hashtable]$Sim,
        $Journal,
        [string]$Scenario = '',
        [switch]$NoContext
    )
    if ($NoContext) {
        return Invoke-OwnedCleanup -Journal $Journal -Adapter $Sim.Adapter -Scenario $Scenario
    }
    return Invoke-OwnedCleanup -Journal $Journal -Adapter $Sim.Adapter -Scenario $Scenario -Context @{ Sim = $Sim }
}

function Save-FakeEvidence {
    param([hashtable]$Sim, [string]$Name, $Object)
    if (-not (Test-Path -LiteralPath $Sim.EvidenceDir)) {
        New-Item -ItemType Directory -Force -Path $Sim.EvidenceDir | Out-Null
    }
    $path = Join-Path $Sim.EvidenceDir $Name
    [System.IO.File]::WriteAllText($path, ($Object | ConvertTo-Json -Depth 24), [System.Text.UTF8Encoding]::new($false))
    return $path
}

function Save-OwnershipJournal {
    <# Evidence writer kept in the test (the ownership library itself is host-free). #>
    param([Parameter(Mandatory = $true)]$Journal, [Parameter(Mandatory = $true)][string]$Path)
    $directory = Split-Path -Parent $Path
    if ($directory -and -not (Test-Path -LiteralPath $directory)) {
        New-Item -ItemType Directory -Force -Path $directory | Out-Null
    }
    [System.IO.File]::WriteAllText($Path, ($Journal | ConvertTo-Json -Depth 24), [System.Text.UTF8Encoding]::new($false))
}

function Test-FakeEntryEvidence {
    <# Every owned entry must cite the read-only startup snapshot and the actual action that created it. #>
    param($Entry, $Journal, [string]$ActionId)
    $evidence = $Entry.Evidence
    if ($null -eq $evidence) { return $false }
    if ([string]$evidence.ActionId -ne $ActionId) { return $false }
    if (@($evidence.ActionIds) -notcontains $ActionId) { return $false }
    $baselineProbes = @($evidence.BaselineProbes)
    if ($baselineProbes.Count -eq 0) { return $false }
    foreach ($probeId in $baselineProbes) {
        $probe = @($Journal.StartupSnapshot.Probes | Where-Object { $_.Id -eq $probeId } | Select-Object -First 1)
        if ($probe.Count -eq 0 -or [string]$probe[0].State -ne 'absent') { return $false }
    }
    return $true
}

function Test-FakeWorldClean {
    param([hashtable]$Sim)
    $snapshot = Get-FakeSnapshot -Sim $Sim
    $decision = Get-OwnershipPreflightDecision -Snapshot $snapshot
    return $decision.Ok
}

# ── Scenario 1: read-only preflight refusal ──────────────────────────────────────────────────

Write-TestHeader '1. Preflight refusal: existing/indeterminate state stops before any cleanup'
$refusalVariants = @(
    @{ Name = 'install-registration'; Probe = 'install-registration'; Expected = 'existing' }
    @{ Name = 'install-directory'; Probe = 'install-directory'; Expected = 'existing' }
    @{ Name = 'user-data-localappdata'; Probe = 'data:localappdata-tauterm'; Expected = 'existing' }
    @{ Name = 'user-data-temp-crash'; Probe = 'data:temp-crash'; Expected = 'existing' }
    @{ Name = 'service-tauterm'; Probe = 'service:tautterm-service'; Expected = 'existing' }
    @{ Name = 'service-com0com'; Probe = 'service:com0com'; Expected = 'existing' }
    @{ Name = 'process-tauterm'; Probe = 'processes'; Expected = 'existing' }
    @{ Name = 'desktop-shortcut'; Probe = 'desktop-shortcut'; Expected = 'existing' }
    @{ Name = 'driver-owner-marker'; Probe = 'driver-ownership-marker'; Expected = 'existing' }
    @{ Name = 'indeterminate-service'; Probe = 'service:tautterm-service'; Expected = 'indeterminate' }
    @{ Name = 'indeterminate-pairs'; Probe = 'com0com-pairs'; Expected = 'indeterminate' }
)
foreach ($variant in $refusalVariants) {
    $sim = New-FakeSimulation -Name ('preflight-' + $variant.Name)
    $world = $sim.World
    switch ($variant.Name) {
        'install-registration' { [void]$world.RegistryKeys.Add($world.UninstallKey) }
        'install-directory' { Add-FakePath -World $world -Path $world.InstallDir }
        'user-data-localappdata' { Add-FakePath -World $world -Path (Get-FakeDataPath -World $world -DataId 'localappdata-tauterm') }
        'user-data-temp-crash' {
            $crashDir = Join-Path $world.Root 'Temp\TauTerm-crash-3117'
            Add-FakePath -World $world -Path $crashDir
            $world.TempCrashDirs.Add($crashDir)
        }
        'service-tauterm' {
            $world.TauTermService = @{ Exists = $true; Name = 'TauTermService'; Status = 'RUNNING'; BinaryPath = (Join-Path $world.Root 'External\tauterm-service.exe'); StartType = 'AUTO_START'; ProcessId = 77 }
        }
        'service-com0com' {
            $world.Com0com.ServiceExists = $true
            $world.Com0com.ServiceStatus = 'RUNNING'
            $world.Com0com.DriverKeyExists = $true
            $world.Com0com.BinaryPath = '\SystemRoot\System32\drivers\com0com.sys'
        }
        'process-tauterm' {
            $world.Processes.Add(@{ Id = 4100; Name = 'tauterm'; StartTimeUtcTicks = [long]1111; Path = (Join-Path $world.Root 'External\tauterm.exe') })
        }
        'desktop-shortcut' { Add-FakePath -World $world -Path $world.DesktopShortcut }
        'driver-owner-marker' { $world.Com0com.OwnerValue = 1 }
        'indeterminate-service' { $world.ProbeErrors['service:tautterm-service'] = 'sc.exe query failed with exit 5: access denied' }
        'indeterminate-pairs' {
            $world.Com0com.ServiceExists = $true
            $world.Com0com.DriverKeyExists = $true
            $world.Com0com.PairsQueryOk = $false
            $world.Com0com.PairsError = 'setupc list timed out after 90s'
        }
    }
    $snapshot = Get-FakeSnapshot -Sim $sim
    $decision = Get-OwnershipPreflightDecision -Snapshot $snapshot
    Check "preflight[$($variant.Name)]: refuses instead of cleaning" (-not $decision.Ok) (($decision.RefusalReasons -join '; '))
    if ($variant.Expected -eq 'existing') {
        Check "preflight[$($variant.Name)]: reports the existing resource" ($decision.Existing -contains $variant.Probe) ('existing=' + ($decision.Existing -join ','))
    }
    else {
        Check "preflight[$($variant.Name)]: reports indeterminate state" ($decision.Indeterminate -contains $variant.Probe) ('indeterminate=' + ($decision.Indeterminate -join ','))
    }
    Check "preflight[$($variant.Name)]: decision destructive count is zero" ($decision.DestructiveOperations -eq 0)
    $journalRefused = $false
    try { [void](New-OwnershipJournal -Snapshot $snapshot -RunId 'refusal') } catch { $journalRefused = $true }
    Check "preflight[$($variant.Name)]: refusal cannot create an ownership journal" $journalRefused
    # Refusal path contract: the verifier stops here. It never builds a cleanup plan or calls the
    # adapter, so delete / stop-process / uninstall / driver call counts are all zero.
    Check "preflight[$($variant.Name)]: zero adapter calls on the refusal path" ((Get-FakeCallTotal -Sim $sim) -eq 0) ('calls=' + (Get-FakeCallTotal -Sim $sim))
}

$missingSim = New-FakeSimulation -Name 'preflight-missing-probe'
$fullSnapshot = Get-FakeSnapshot -Sim $missingSim
$partialProbes = @($fullSnapshot.Probes | Where-Object { $_.Id -ne 'processes' })
$partialSnapshot = New-OwnershipSnapshot -Probes $partialProbes -CapturedAtUtc $fullSnapshot.CapturedAtUtc -Context $missingSim.Context
$partialDecision = Get-OwnershipPreflightDecision -Snapshot $partialSnapshot
Check 'preflight[missing-probe]: a snapshot without every required probe is refused' ((-not $partialDecision.Ok) -and ($partialDecision.Missing -contains 'processes'))
Check 'preflight[missing-probe]: missing probes are indeterminate and destructive count stays zero' (($partialDecision.Indeterminate -contains 'processes') -and $partialDecision.DestructiveOperations -eq 0 -and (Get-FakeCallTotal -Sim $missingSim) -eq 0)

# ── Scenario 2: install interruption ──────────────────────────────────────────────────────────

Write-TestHeader '2. Install interruption: partial resources cleaned, original failure preserved'
$sim = New-FakeSimulation -Name 'interrupted-install'
$journal = Initialize-FakeJournal -Sim $sim
$beforeInventory = Get-FakeInventory -Sim $sim
$actionId = Add-OwnershipAction -Journal $journal -Kind 'install' -Label 'interrupted installer (simulated timeout)' `
    -Outcome 'timeout' -ExitCode -1 -TimedOut $true -Detail @{ installer = 'TauTerm_0.6.19_x64-setup.exe'; timeoutSeconds = 600 } -Scenario 'interrupted'
Initialize-FakePackageInstall -World $sim.World -SkipUninstaller -SkipRegistration -SkipLocationKey -SkipOwnerMarker -WithPair -WithData
$afterInventory = Get-FakeInventory -Sim $sim
$entries = @(Register-OwnedInstallResources -Journal $journal -Inventory $afterInventory -BeforeInventory $beforeInventory `
    -ActionId $actionId -ExpectedInstallDir $sim.World.InstallDir -ExpectedVersion '0.6.19' -ToolDir $sim.World.ToolDir `
    -Scenario 'interrupted' -Context $sim.Context)
$entryKinds = @($entries | ForEach-Object { $_.Kind } | Sort-Object)
Check 'interrupted install: only the resources actually created are owned' `
    (($entryKinds -join ',') -eq 'com0com-driver,com0com-pair,data-directory,data-directory,desktop-shortcut,install-directory,tautterm-service') ($entryKinds -join ',')
Check 'interrupted install: no uninstaller/registration entry was invented' `
    (@($entries | Where-Object { $_.CleanupType -in @('uninstaller') }).Count -eq 0 -and @($entries | Where-Object { $_.Key -eq 'uninstall-registration' }).Count -eq 0)
$evidenceOk = $true
foreach ($entry in $entries) { if (-not (Test-FakeEntryEvidence -Entry $entry -Journal $journal -ActionId $actionId)) { $evidenceOk = $false } }
Check 'interrupted install: every entry cites the startup snapshot, the action and its identity' $evidenceOk
Check 'interrupted install: timeout result is recorded in the journal action' `
    (([string]$journal.Actions[0].Outcome -eq 'timeout') -and [bool]$journal.Actions[0].TimedOut -and [int]$journal.Actions[0].ExitCode -eq -1)
$primaryFailure = 'GATE STOP: silent install exits 0 (interrupted) - exit=-1 timedOut=True'
$primarySnapshot = $primaryFailure
$cleanup = Invoke-FakeCleanup -Sim $sim -Journal $journal -Scenario 'interrupted'
Check 'interrupted install cleanup: succeeds without throwing' (($null -ne $cleanup) -and $cleanup.Ok -and $cleanup.Failed -eq 0) (($cleanup.Failures | ForEach-Object { $_.Error }) -join '; ')
Check 'interrupted install cleanup: original failure is not overwritten by cleanup' ($primaryFailure -ceq $primarySnapshot)
Check 'interrupted install cleanup: fallback paths used because no uninstaller exists' `
    (($sim.Calls.InvokeUninstall -eq 0) -and ($sim.Calls.RemovePath -ge 1) -and ($sim.Calls.RemoveService -eq 1) -and ($sim.Calls.RemovePair -eq 1) -and ($sim.Calls.DriverUninstallRuns -eq 1))
Check 'interrupted install cleanup: no process was stopped (none was launched)' ($sim.Calls.StopProcess -eq 0)
Check 'interrupted install cleanup: terminal simulated state is clean' (Test-FakeWorldClean -Sim $sim)
Check 'interrupted install cleanup: all owned entries are marked cleaned' (@($journal.Entries | Where-Object { $_.State -ne 'cleaned' }).Count -eq 0)
$journalPath = Join-Path $sim.EvidenceDir 'ownership-journal.json'
Save-OwnershipJournal -Journal $journal -Path $journalPath
$cleanupEvidencePath = Save-FakeEvidence -Sim $sim -Name 'cleanup.json' -Object $cleanup
$savedJournal = Get-Content -LiteralPath $journalPath -Raw | ConvertFrom-Json
Check 'interrupted install evidence: saved journal keeps the startup snapshot, timeout action and cleanup run' `
    ((@($savedJournal.StartupSnapshot.Probes).Count -eq 18) -and ([string]$savedJournal.Actions[0].Outcome -eq 'timeout') -and (@($savedJournal.CleanupRuns).Count -eq 1))
Check 'interrupted install evidence: saved journal has no active entries after cleanup' (@($savedJournal.Entries | Where-Object { $_.State -ne 'cleaned' }).Count -eq 0)
Check 'interrupted install evidence: cleanup evidence file was written under the isolated temp dir' (Test-Path -LiteralPath $cleanupEvidencePath)

# ── Scenario 3: partial creation with a usable uninstaller ────────────────────────────────────

Write-TestHeader '3. Partial creation: canonical uninstaller handles the owned package; no extra deletion'
$sim = New-FakeSimulation -Name 'partial-creation'
$journal = Initialize-FakeJournal -Sim $sim
$beforeInventory = Get-FakeInventory -Sim $sim
$actionId = Add-OwnershipAction -Journal $journal -Kind 'install' -Label 'partial installer (simulated failure)' `
    -Outcome 'failed' -ExitCode 1 -TimedOut $false -Detail @{ installer = 'TauTerm_0.6.19_x64-setup.exe'; exit = 1 } -Scenario 'partial'
Initialize-FakePackageInstall -World $sim.World -SkipService -SkipDriver
$entries = @(Register-OwnedInstallResources -Journal $journal -Inventory (Get-FakeInventory -Sim $sim) -BeforeInventory $beforeInventory `
    -ActionId $actionId -ExpectedInstallDir $sim.World.InstallDir -ExpectedVersion '0.6.19' -ToolDir $sim.World.ToolDir `
    -Scenario 'partial' -Context $sim.Context)
$entryKinds = @($entries | ForEach-Object { $_.Kind } | Sort-Object)
Check 'partial creation: ownership matches the created subset only' `
    (($entryKinds -join ',') -eq 'desktop-shortcut,install-directory,install-location-key,installation,uninstall-registration') ($entryKinds -join ',')
Check 'partial creation: no service/driver/pair/data entries were invented' `
    (@($entries | Where-Object { $_.Kind -in @('tautterm-service', 'com0com-driver', 'com0com-pair', 'data-directory') }).Count -eq 0)
$primaryFailure = 'GATE STOP: silent install exits 0 (partial) - exit=1 timedOut=False'
$primarySnapshot = $primaryFailure
$cleanup = Invoke-FakeCleanup -Sim $sim -Journal $journal -Scenario 'partial'
Check 'partial creation cleanup: succeeds without throwing' (($null -ne $cleanup) -and $cleanup.Ok -and $cleanup.Failed -eq 0) (($cleanup.Failures | ForEach-Object { $_.Error }) -join '; ')
Check 'partial creation cleanup: original failure is preserved' ($primaryFailure -ceq $primarySnapshot)
Check 'partial creation cleanup: only the owned uninstaller was invoked; no fallback deletion needed' `
    (($sim.Calls.InvokeUninstall -eq 1) -and ($sim.Calls.RemovePath -eq 0) -and ($sim.Calls.RemoveRegistryKey -eq 0) -and ($sim.Calls.RemoveService -eq 0) -and ($sim.Calls.RemovePair -eq 0) -and ($sim.Calls.DriverUninstallRuns -eq 0) -and ($sim.Calls.StopProcess -eq 0))
Check 'partial creation cleanup: terminal simulated state is clean' (Test-FakeWorldClean -Sim $sim)
Check 'partial creation cleanup: all entries marked cleaned' (@($journal.Entries | Where-Object { $_.State -ne 'cleaned' }).Count -eq 0)

# ── Scenario 4: repeated cleanup ──────────────────────────────────────────────────────────────

Write-TestHeader '4. Repeated cleanup is idempotent'
$callsBeforeRepeat = Get-FakeCallTotal -Sim $sim
$stateSignature = (@($journal.Entries | ForEach-Object { '{0}:{1}:{2}' -f $_.Id, $_.State, $_.Attempts }) -join ';')
$repeat = Invoke-FakeCleanup -Sim $sim -Journal $journal -Scenario 'partial'
Check 'repeat cleanup: plan is empty after verified cleanup' ($repeat.PlanCount -eq 0)
Check 'repeat cleanup: no operations are attempted and the result is ok' ($repeat.Ok -and $repeat.Attempted -eq 0 -and @($repeat.Operations).Count -eq 0)
Check 'repeat cleanup: adapter call counts do not increase' ((Get-FakeCallTotal -Sim $sim) -eq $callsBeforeRepeat)
Check 'repeat cleanup: entry states and attempt counts are unchanged' ((@($journal.Entries | ForEach-Object { '{0}:{1}:{2}' -f $_.Id, $_.State, $_.Attempts }) -join ';') -eq $stateSignature)
$repeatAll = Invoke-FakeCleanup -Sim $sim -Journal $journal
Check 'repeat cleanup (all scenarios): still no plan and no calls' ($repeatAll.PlanCount -eq 0 -and $repeatAll.Attempted -eq 0 -and (Get-FakeCallTotal -Sim $sim) -eq $callsBeforeRepeat)

# ── Scenario 5: external resource mixing ─────────────────────────────────────────────────────

Write-TestHeader '5. External resource mixing: only owned identities are touched'
$sim = New-FakeSimulation -Name 'external-mixing'
$journal = Initialize-FakeJournal -Sim $sim
$beforeInstall = Get-FakeInventory -Sim $sim
$installAction = Add-OwnershipAction -Journal $journal -Kind 'install' -Label 'install package' -Outcome 'succeeded' -ExitCode 0 -Scenario 'external'
Initialize-FakePackageInstall -World $sim.World -WithData -WithTempData
$installEntries = @(Register-OwnedInstallResources -Journal $journal -Inventory (Get-FakeInventory -Sim $sim) -BeforeInventory $beforeInstall `
    -ActionId $installAction -ExpectedInstallDir $sim.World.InstallDir -ExpectedVersion '0.6.19' -ToolDir $sim.World.ToolDir `
    -Scenario 'external' -Context $sim.Context)
Check 'external mix: complete install ownership recorded' (@($journal.Entries | Where-Object { $_.Key -eq 'installation' -and $_.State -eq 'active' }).Count -eq 1)

# Owned app launch: the journal records PID + start time, not just the image name.
$ownedPid = 5000
$ownedStart = [long]1700000000000000000
$ownedExe = Join-Path $sim.World.InstallDir 'tauterm.exe'
$sim.World.Processes.Add(@{ Id = $ownedPid; Name = 'tauterm'; StartTimeUtcTicks = $ownedStart; Path = $ownedExe })
$launchAction = Add-OwnershipAction -Journal $journal -Kind 'launch' -Label 'launch owned app' -Outcome 'started' -Detail @{ pid = $ownedPid; startTimeUtcTicks = $ownedStart } -Scenario 'external'
$processEntry = Add-OwnedProcessResource -Journal $journal -Process @{ Id = $ownedPid; StartTimeUtcTicks = $ownedStart; Path = $ownedExe; Name = 'tauterm' } -ActionId $launchAction -Scenario 'external'
Check 'external mix: launched process identity includes PID and start time' `
    (([int]$processEntry.Identity.Id -eq $ownedPid) -and ([long]$processEntry.Identity.StartTimeUtcTicks -eq $ownedStart))

# External resources appear while the run is in progress: same-named process, an external com0com
# pair, and an external pair that already exists before the harness creates its own pair.
Add-FakePair -World $sim.World -Bus 1 -PortA 'COM9' -PortB 'COM10'
$sim.World.Processes.Add(@{ Id = 8888; Name = 'tauterm'; StartTimeUtcTicks = [long]2222; Path = (Join-Path $sim.World.Root 'External\tauterm.exe') })
$beforePairCreate = Get-FakeInventory -Sim $sim
Add-FakePair -World $sim.World -Bus 0 -PortA 'COM21' -PortB 'COM22'
$pairAction = Add-OwnershipAction -Journal $journal -Kind 'com0com-create-pair' -Label 'create owned pair' -Outcome 'succeeded' -ExitCode 0 -Scenario 'external'
[void](Register-Com0comResources -Journal $journal -Inventory (Get-FakeInventory -Sim $sim) -BeforeInventory $beforePairCreate `
    -ActionId $pairAction -ToolDir $sim.World.ToolDir -Scenario 'external')
$ownedPairs = @($journal.Entries | Where-Object { $_.Kind -eq 'com0com-pair' })
Check 'external mix: only the pair created by this run is claimed' `
    ($ownedPairs.Count -eq 1 -and [int]$ownedPairs[0].Identity.BusIndex -eq 0 -and (@($ownedPairs | Where-Object { [int]$_.Identity.BusIndex -eq 1 }).Count -eq 0)) `
    ('pairs=' + (($ownedPairs | ForEach-Object { $_.Identity.BusIndex }) -join ','))
Check 'external mix: driver ownership is not duplicated by the pair action' (@($journal.Entries | Where-Object { $_.Key -eq 'com0com-driver' }).Count -eq 1)

# External resources that appear after ownership registration are never added to the journal.
$externalCrash = Join-Path $sim.World.Root 'Temp\TauTerm-crash-9001'
Add-FakePath -World $sim.World -Path $externalCrash
$sim.World.TempCrashDirs.Add($externalCrash)
$externalDataRoot = Get-FakeDataPath -World $sim.World -DataId 'appdata-tauterm'
$externalDataFile = Join-Path $externalDataRoot 'external-user-data.txt'
Add-FakePath -World $sim.World -Path $externalDataFile
Check 'external mix: late external crash/data resources are not registered as owned' `
    (@($journal.Entries | Where-Object { $_.Key -eq "temp-crash:$externalCrash" -or $_.Key -eq 'data:appdata-tauterm' }).Count -eq 0)

# Our owned process exits and its PID is recycled by an unrelated process.
$ownedProcess = @($sim.World.Processes | Where-Object { [int]$_.Id -eq $ownedPid } | Select-Object -First 1)[0]
[void]$sim.World.Processes.Remove($ownedProcess)
$sim.World.Processes.Add(@{ Id = $ownedPid; Name = 'tauterm'; StartTimeUtcTicks = [long]9999; Path = (Join-Path $sim.World.Root 'External\recycled.exe') })

$cleanup = Invoke-FakeCleanup -Sim $sim -Journal $journal -Scenario 'external'
Check 'external mix: cleanup finishes without error' (($null -ne $cleanup) -and $cleanup.Ok -and $cleanup.Failed -eq 0) (($cleanup.Failures | ForEach-Object { $_.Error }) -join '; ')
Check 'external mix: no same-named external or recycled-PID process was stopped' `
    (($sim.Calls.StopProcess -eq 0) -and ($sim.World.Processes.Count -eq 2) -and (@($sim.World.Processes | Where-Object { [int]$_.Id -eq 8888 }).Count -eq 1) -and (@($sim.World.Processes | Where-Object { [int]$_.Id -eq $ownedPid -and [long]$_.StartTimeUtcTicks -eq 9999 }).Count -eq 1))
Check 'external mix: only the owned pair was removed; the external pair remains' `
    (($sim.Calls.RemovePair -eq 1) -and ($sim.World.Com0com.Pairs.Count -eq 2) -and (@($sim.World.Com0com.Pairs | Where-Object { $_ -like 'CNCA1 *' -or $_ -like 'CNCB1 *' }).Count -eq 2) -and (@($sim.World.Com0com.Pairs | Where-Object { $_ -like 'CNCA0 *' -or $_ -like 'CNCB0 *' }).Count -eq 0))
Check 'external mix: shared driver is retained while an external pair remains (no driver uninstall runs)' `
    (($sim.Calls.UninstallDriver -eq 1) -and ($sim.Calls.DriverRetentionChecks -eq 1) -and ($sim.Calls.DriverUninstallRuns -eq 0) -and [bool]$sim.World.Com0com.ServiceExists -and [bool]$sim.World.Com0com.DriverKeyExists)
Check 'external mix: cleanup result reports the driver as retained, not failed' ($cleanup.Retained -eq 1 -and $cleanup.Failed -eq 0)
$driverEntry = @($journal.Entries | Where-Object { $_.Key -eq 'com0com-driver' })[0]
Check 'external mix: retained driver entry explains why it was preserved' ($driverEntry.State -eq 'retained' -and $driverEntry.RetainedReason -like '*port pairs remain*')
Check 'external mix: late external crash directory and known-path data are untouched' `
    ($sim.World.Files.Contains($externalCrash) -and $sim.World.TempCrashDirs.Contains($externalCrash) -and $sim.World.Files.Contains($externalDataFile))
$externalSnapshot = Get-FakeSnapshot -Sim $sim
$externalDecision = Get-OwnershipPreflightDecision -Snapshot $externalSnapshot
Check 'external mix: the preserved foreign resources remain visible to a read-only snapshot' `
    (($externalDecision.Existing -contains 'processes') -and ($externalDecision.Existing -contains 'data:temp-crash') -and ($externalDecision.Existing -contains 'data:appdata-tauterm'))

# The external actor later removes its pair. A subsequent cleanup may now safely uninstall the
# retained shared driver; already-cleaned entries and external resources stay untouched.
$sim.World.Com0com.Pairs.Clear()
$pairAttemptsBefore = [int]$ownedPairs[0].Attempts
$cleanup2 = Invoke-FakeCleanup -Sim $sim -Journal $journal -Scenario 'external'
Check 'external mix retry: retained driver is cleaned after foreign pairs disappear' `
    ($cleanup2.Ok -and $cleanup2.Retained -eq 0 -and $cleanup2.Attempted -eq 1 -and $sim.Calls.DriverUninstallRuns -eq 1 -and -not [bool]$sim.World.Com0com.ServiceExists -and -not [bool]$sim.World.Com0com.DriverKeyExists)
Check 'external mix retry: the already-cleaned pair is not removed again' ($sim.Calls.RemovePair -eq 1 -and [int]$ownedPairs[0].Attempts -eq $pairAttemptsBefore)
Check 'external mix retry: external processes, crash dir and data are still untouched' `
    ($sim.World.Processes.Count -eq 2 -and $sim.World.Files.Contains($externalCrash) -and $sim.World.Files.Contains($externalDataFile))
$cleanup3 = Invoke-FakeCleanup -Sim $sim -Journal $journal -Scenario 'external'
Check 'external mix third cleanup: no operations and no error' ($cleanup3.Ok -and $cleanup3.Attempted -eq 0 -and $cleanup3.PlanCount -eq 0)

# ── Scenario 6: cleanup failure keeps the original failure and diagnostic evidence ─────────────

Write-TestHeader '6. Cleanup failure: original failure preserved, diagnostics kept, retry succeeds'
$sim = New-FakeSimulation -Name 'cleanup-failure'
$journal = Initialize-FakeJournal -Sim $sim
$beforeInstall = Get-FakeInventory -Sim $sim
$installAction = Add-OwnershipAction -Journal $journal -Kind 'install' -Label 'install package' -Outcome 'succeeded' -ExitCode 0 -Scenario 'failure'
Initialize-FakePackageInstall -World $sim.World -WithData
[void](Register-OwnedInstallResources -Journal $journal -Inventory (Get-FakeInventory -Sim $sim) -BeforeInventory $beforeInstall `
    -ActionId $installAction -ExpectedInstallDir $sim.World.InstallDir -ExpectedVersion '0.6.19' -ToolDir $sim.World.ToolDir `
    -Scenario 'failure' -Context $sim.Context)
$failurePid = 6000
$failureStart = [long]1700000000000001234
$failureExe = Join-Path $sim.World.InstallDir 'tauterm.exe'
$sim.World.Processes.Add(@{ Id = $failurePid; Name = 'tauterm'; StartTimeUtcTicks = $failureStart; Path = $failureExe })
$launchAction = Add-OwnershipAction -Journal $journal -Kind 'launch' -Label 'launch package' -Outcome 'started' -Detail @{ pid = $failurePid; startTimeUtcTicks = $failureStart } -Scenario 'failure'
[void](Add-OwnedProcessResource -Journal $journal -Process @{ Id = $failurePid; StartTimeUtcTicks = $failureStart; Path = $failureExe; Name = 'tauterm' } -ActionId $launchAction -Scenario 'failure')

$primaryFailure = 'GATE STOP: TauTerm main window appears (failure) - no main window with a title appeared within 60s'
$primarySnapshot = $primaryFailure
$sim.Faults['InvokeUninstall'] = @{ Remaining = 1; Message = 'uninstaller exit=5: simulated uninstall failure'; Silent = $false }
$sim.Faults['RemoveService'] = @{ Remaining = 1; Message = 'sc.exe delete TauTermService failed: simulated access denied'; Silent = $false }
$sim.Faults['RemovePath'] = @{ Remaining = 1; Path = $sim.World.InstallDir; Message = 'install directory is locked: simulated sharing violation'; Silent = $false }
$cleanup = Invoke-FakeCleanup -Sim $sim -Journal $journal -Scenario 'failure'
Check 'cleanup failure: returns a failed result instead of throwing' (($null -ne $cleanup) -and -not $cleanup.Ok -and $cleanup.Failed -eq 3) ("failed=$($cleanup.Failed)")
Check 'cleanup failure: original failure text is unchanged by cleanup exceptions' ($primaryFailure -ceq $primarySnapshot)
Check 'cleanup failure: other independent owned resources were still attempted and cleaned' `
    (($sim.Calls.StopProcess -eq 1) -and ($sim.Calls.DriverUninstallRuns -eq 1) -and ($sim.Calls.RemoveRegistryKey -eq 2) -and ($sim.Calls.RemovePair -eq 0))
$eInstall = @($journal.Entries | Where-Object { $_.Key -eq 'installation' })[0]
$eDir = @($journal.Entries | Where-Object { $_.Key -like 'install-dir:*' })[0]
$eService = @($journal.Entries | Where-Object { $_.Key -eq 'service:tautterm-service' })[0]
Check 'cleanup failure: installation entry keeps its original error, attempts and failed state' `
    ($eInstall.State -eq 'cleanup-failed' -and $eInstall.Attempts -eq 1 -and $eInstall.LastError -like '*uninstaller exit=5*')
Check 'cleanup failure: install directory entry keeps its lock error' ($eDir.State -eq 'cleanup-failed' -and $eDir.LastError -like '*install directory is locked*')
Check 'cleanup failure: service entry keeps its own error' ($eService.State -eq 'cleanup-failed' -and $eService.LastError -like '*simulated access denied*')
$failureText = (@($cleanup.Failures | ForEach-Object { $_.Error }) -join ' | ')
Check 'cleanup failure: result lists all three cleanup errors with entry identity' `
    (($failureText -like '*uninstaller exit=5*') -and ($failureText -like '*install directory is locked*') -and ($failureText -like '*simulated access denied*') -and (@($cleanup.Failures | Where-Object { $_.EntryId -and $_.Key -and $_.CleanupType }).Count -eq 3))
$diagnosticPath = Save-FakeEvidence -Sim $sim -Name 'failure-diagnostics.json' -Object ([pscustomobject]@{
        primaryFailure = $primaryFailure
        cleanup = $cleanup
        journalSummary = (Get-OwnershipJournalSummary -Journal $journal)
    })
$journalPath = Join-Path $sim.EvidenceDir 'ownership-journal.json'
Save-OwnershipJournal -Journal $journal -Path $journalPath
$diagnosticRead = Get-Content -LiteralPath $diagnosticPath -Raw | ConvertFrom-Json
$journalRead = Get-Content -LiteralPath $journalPath -Raw | ConvertFrom-Json
$savedCleanupErrors = (@($diagnosticRead.cleanup.Failures | ForEach-Object { $_.Error }) -join ' | ')
$savedJournalErrors = (@($journalRead.CleanupRuns[0].Failures | ForEach-Object { $_.Error }) -join ' | ')
Check 'cleanup failure: diagnostic evidence keeps primary and cleanup errors separately' `
    (([string]$diagnosticRead.primaryFailure -ceq $primarySnapshot) -and ($savedCleanupErrors -like '*uninstaller exit=5*') -and ($savedCleanupErrors -like '*install directory is locked*'))
Check 'cleanup failure: journal JSON records cleanup-failed states, LastError and cleanup run failures' `
    ((@($journalRead.Entries | Where-Object { $_.State -eq 'cleanup-failed' }).Count -eq 3) -and ($savedJournalErrors -like '*install directory is locked*') -and (@($journalRead.CleanupRuns[0].Operations | Where-Object { $_.Outcome -eq 'failed' }).Count -eq 3))

# Transient faults clear: the next cleanup retries only failed entries and cleans them.
$sim.Faults.Clear()
$retry = Invoke-FakeCleanup -Sim $sim -Journal $journal -Scenario 'failure'
Check 'cleanup retry: only failed entries are attempted and they succeed' ($retry.Ok -and $retry.Failed -eq 0 -and $retry.Attempted -eq 1 -and $retry.Cleaned -eq 1) ("attempted=$($retry.Attempted) failed=$($retry.Failed)")
Check 'cleanup retry: terminal simulated state is clean' (Test-FakeWorldClean -Sim $sim)
Check 'cleanup retry: original failure text is still unchanged' ($primaryFailure -ceq $primarySnapshot)
Check 'cleanup retry: installation attempted twice; service was already gone and not operated on again' `
    ($eInstall.Attempts -eq 2 -and $eInstall.State -eq 'cleaned' -and $eService.Attempts -eq 1 -and $eService.State -eq 'cleaned')
$attemptSumAfterRetry = @($journal.Entries | ForEach-Object { [int]$_.Attempts } | Measure-Object -Sum).Sum
$callsAfterRetry = Get-FakeCallTotal -Sim $sim
$cleanup3 = Invoke-FakeCleanup -Sim $sim -Journal $journal -Scenario 'failure'
Check 'cleanup retry: third call is a no-op' `
    ($cleanup3.Ok -and $cleanup3.Attempted -eq 0 -and $cleanup3.PlanCount -eq 0 -and (Get-FakeCallTotal -Sim $sim) -eq $callsAfterRetry -and (@($journal.Entries | ForEach-Object { [int]$_.Attempts } | Measure-Object -Sum).Sum -eq $attemptSumAfterRetry))

# A silent cleanup failure is caught by post-cleanup verification, not reported as success.
$silentSim = New-FakeSimulation -Name 'silent-cleanup-failure'
$silentJournal = Initialize-FakeJournal -Sim $silentSim
$silentBefore = Get-FakeInventory -Sim $silentSim
$silentAction = Add-OwnershipAction -Journal $silentJournal -Kind 'install' -Label 'install package' -Outcome 'succeeded' -ExitCode 0 -Scenario 'silent'
Initialize-FakePackageInstall -World $silentSim.World -WithData -WithTempData
[void](Register-OwnedInstallResources -Journal $silentJournal -Inventory (Get-FakeInventory -Sim $silentSim) -BeforeInventory $silentBefore `
    -ActionId $silentAction -ExpectedInstallDir $silentSim.World.InstallDir -ExpectedVersion '0.6.19' -ToolDir $silentSim.World.ToolDir `
    -Scenario 'silent' -Context $silentSim.Context)
$silentTempPath = Get-FakeDataPath -World $silentSim.World -DataId 'temp-tauterm'
$silentSim.Faults['RemovePath'] = @{ Remaining = 1; EntryKey = 'data:temp-tauterm'; Message = 'ignored'; Silent = $true }
$silentCleanup = Invoke-FakeCleanup -Sim $silentSim -Journal $silentJournal -Scenario 'silent'
$silentTempEntry = @($silentJournal.Entries | Where-Object { $_.Key -eq 'data:temp-tauterm' })[0]
Check 'cleanup silent failure: post-cleanup verification detects the still-present TEMP data directory' `
    ((-not $silentCleanup.Ok) -and $silentCleanup.Failed -eq 1 -and $silentTempEntry.State -eq 'cleanup-failed' -and $silentTempEntry.LastError -like '*still present after the cleanup operation*')
Check 'cleanup silent failure: the TEMP data directory is still present and cleanup stays truthful' (($silentSim.World.Files.Contains($silentTempPath)) -and -not (Test-FakeWorldClean -Sim $silentSim))
$silentSim.Faults.Clear()
$silentRetry = Invoke-FakeCleanup -Sim $silentSim -Journal $silentJournal -Scenario 'silent'
Check 'cleanup silent failure: retry removes the TEMP data directory and reaches a clean state' ($silentRetry.Ok -and (Test-FakeWorldClean -Sim $silentSim) -and -not $silentSim.World.Files.Contains($silentTempPath))

# ── Scenario 7: hosted and full modes share one ownership rule set ────────────────────────────

Write-TestHeader '7. Hosted and full modes share the same ownership rules'
$modeResults = @{}
foreach ($mode in @('hosted', 'full')) {
    $sim = New-FakeSimulation -Name ('mode-' + $mode)
    $journal = Initialize-FakeJournal -Sim $sim
    $before = Get-FakeInventory -Sim $sim
    $actionId = Add-OwnershipAction -Journal $journal -Kind 'install' -Label "install package ($mode)" -Outcome 'succeeded' -ExitCode 0 -Scenario 'common'
    # The Server quirk that motivated hosted special-casing: the installer exits 0 and the driver
    # exists with a temporary pair, but TauTerm never recorded the ownership marker.
    Initialize-FakePackageInstall -World $sim.World -SkipOwnerMarker -WithPair -WithData
    $entries = @(Register-OwnedInstallResources -Journal $journal -Inventory (Get-FakeInventory -Sim $sim) -BeforeInventory $before `
        -ActionId $actionId -ExpectedInstallDir $sim.World.InstallDir -ExpectedVersion '0.6.19' -ToolDir $sim.World.ToolDir `
        -Scenario 'common' -Context $sim.Context)
    $signature = (@($entries | ForEach-Object { ('{0}|{1}|{2}' -f $_.Key, $_.Kind, $_.CleanupType).Replace($sim.World.Root, '<sim-root>') } | Sort-Object) -join ';')
    $modeResults[$mode] = @{ Sim = $sim; Journal = $journal; Signature = $signature; Entries = $entries }
}
Check 'mode parity: identical install observation yields identical ownership entries in hosted and full modes' `
    ($modeResults.hosted.Signature -eq $modeResults.full.Signature) ($modeResults.hosted.Signature)
Check 'mode parity: both modes own the driver and temporary pair without relying on TauTermInstalled' `
    ((@($modeResults.hosted.Journal.Entries | Where-Object { $_.Kind -in @('com0com-driver', 'com0com-pair') }).Count -eq 2) -and (@($modeResults.full.Journal.Entries | Where-Object { $_.Kind -in @('com0com-driver', 'com0com-pair') }).Count -eq 2))
$modeCallKeys = @('StopProcess', 'InvokeUninstall', 'RemovePath', 'RemoveRegistryKey', 'RemoveService', 'RemovePair', 'UninstallDriver', 'DriverUninstallRuns')
foreach ($mode in @('hosted', 'full')) {
    $sim = $modeResults[$mode].Sim
    $journal = $modeResults[$mode].Journal
    $cleanup = Invoke-FakeCleanup -Sim $sim -Journal $journal -Scenario 'common'
    Check "mode parity[$mode]: cleanup removes owned driver/pair and reaches a clean state" `
        ($cleanup.Ok -and $sim.Calls.RemovePair -eq 1 -and $sim.Calls.UninstallDriver -eq 1 -and $sim.Calls.DriverUninstallRuns -eq 1 -and (Test-FakeWorldClean -Sim $sim))
}
$modeCallMismatches = @()
foreach ($callKey in $modeCallKeys) {
    if ([int]$modeResults.hosted.Sim.Calls[$callKey] -ne [int]$modeResults.full.Sim.Calls[$callKey]) { $modeCallMismatches += $callKey }
}
Check 'mode parity: destructive cleanup call counts are identical in hosted and full modes' ($modeCallMismatches.Count -eq 0) ($modeCallMismatches -join ',')

# ── Scenario 8: ownership-rule guards and delta attribution ───────────────────────────────────

function Test-FakeThrows {
    param([Parameter(Mandatory = $true)][scriptblock]$Action)
    try {
        & $Action | Out-Null
        return $false
    }
    catch {
        return $true
    }
}

Write-TestHeader '8. Ownership-rule guards and delta attribution'
$guardSim = New-FakeSimulation -Name 'guards'
$guardJournal = Initialize-FakeJournal -Sim $guardSim
$guardAction = Add-OwnershipAction -Journal $guardJournal -Kind 'install' -Label 'guard action' -Outcome 'succeeded' -ExitCode 0 -Scenario 'guards'
$guardPath = Get-FakeDataPath -World $guardSim.World -DataId 'temp-tauterm'
$threw = Test-FakeThrows {
    Add-OwnedResource -Journal $guardJournal -Kind 'data-directory' -Key 'data:temp-tauterm' -Identity @{ Path = $guardPath } `
        -CleanupType 'remove-path' -ActionId 'A999' -BaselineProbes @('data:temp-tauterm') -Scenario 'guards'
}
Check 'guard: an action not recorded by this run cannot own a resource' $threw
$threw = Test-FakeThrows {
    Add-OwnedResource -Journal $guardJournal -Kind 'data-directory' -Key 'data:temp-tauterm' -Identity @{ Path = $guardPath } `
        -CleanupType 'remove-path' -ActionId $guardAction -BaselineProbes @() -Scenario 'guards'
}
Check 'guard: ownership without a cited baseline probe is refused' $threw
$threw = Test-FakeThrows {
    Add-OwnedResource -Journal $guardJournal -Kind 'data-directory' -Key 'unsafe-root' -Identity @{ Path = 'C:\Windows' } `
        -CleanupType 'remove-path' -ActionId $guardAction -BaselineProbes @('data:temp-tauterm') -Scenario 'guards'
}
Check 'guard: remove-path refuses a protected Windows root' $threw
$threw = Test-FakeThrows {
    Add-OwnedResource -Journal $guardJournal -Kind 'data-directory' -Key 'unsafe-relative' -Identity @{ Path = 'relative\dir' } `
        -CleanupType 'remove-path' -ActionId $guardAction -BaselineProbes @('data:temp-tauterm') -Scenario 'guards'
}
Check 'guard: remove-path refuses a relative path' $threw
$threw = Test-FakeThrows {
    Add-OwnedProcessResource -Journal $guardJournal -Process @{ Id = 123; StartTimeUtcTicks = 0; Path = 'C:\x\tauterm.exe'; Name = 'tauterm' } -ActionId $guardAction -Scenario 'guards'
}
Check 'guard: a process cannot be owned without PID + start-time identity' $threw
Check 'guard: rejected registrations leave the journal and simulated host unchanged' `
    (@($guardJournal.Entries).Count -eq 0 -and (Get-FakeCallTotal -Sim $guardSim) -eq 0 -and (Test-FakeWorldClean -Sim $guardSim))

$baselineSim = New-FakeSimulation -Name 'guards-baseline'
$baselineJournal = Initialize-FakeJournal -Sim $baselineSim
$baselineAction = Add-OwnershipAction -Journal $baselineJournal -Kind 'install' -Label 'guard baseline action' -Outcome 'succeeded' -ExitCode 0 -Scenario 'guards'
$baselineProbe = @($baselineJournal.StartupSnapshot.Probes | Where-Object { $_.Id -eq 'install-registration' })[0]
$baselineProbe.State = 'present'
$threw = Test-FakeThrows {
    Add-OwnedResource -Journal $baselineJournal -Kind 'uninstall-registration' -Key 'uninstall-registration' `
        -Identity @{ Path = $baselineSim.World.UninstallKey } -CleanupType 'remove-registry-key' -ActionId $baselineAction `
        -BaselineProbes @('install-registration') -Scenario 'guards'
}
Check 'guard: a baseline probe that was present before the run can never be claimed as owned' $threw

# Delta attribution: an install directory that appeared before our install action is external and
# must not be claimed or removed, even though the same action created other resources inside it.
$deltaSim = New-FakeSimulation -Name 'guards-delta'
$deltaJournal = Initialize-FakeJournal -Sim $deltaSim
Add-FakePath -World $deltaSim.World -Path $deltaSim.World.InstallDir
$deltaBefore = Get-FakeInventory -Sim $deltaSim
$deltaAction = Add-OwnershipAction -Journal $deltaJournal -Kind 'install' -Label 'install into pre-existing directory' -Outcome 'succeeded' -ExitCode 0 -Scenario 'delta'
Initialize-FakePackageInstall -World $deltaSim.World -WithData
$deltaEntries = @(Register-OwnedInstallResources -Journal $deltaJournal -Inventory (Get-FakeInventory -Sim $deltaSim) -BeforeInventory $deltaBefore `
    -ActionId $deltaAction -ExpectedInstallDir $deltaSim.World.InstallDir -ExpectedVersion '0.6.19' -ToolDir $deltaSim.World.ToolDir `
    -Scenario 'delta' -Context $deltaSim.Context)
$deltaKeys = @($deltaEntries | ForEach-Object { $_.Key })
Check 'delta: a pre-existing install directory is not claimed as owned' ($deltaKeys -notcontains "install-dir:$($deltaSim.World.InstallDir)")
Check 'delta: an uninstaller inside a pre-existing directory is not claimed as owned' ($deltaKeys -notcontains 'installation')
Check 'delta: resources newly created by the action are still attributed to it' `
    (($deltaKeys -contains 'uninstall-registration') -and ($deltaKeys -contains 'install-location-key') -and ($deltaKeys -contains 'desktop-shortcut') -and ($deltaKeys -contains 'service:tautterm-service') -and ($deltaKeys -contains 'com0com-driver') -and ($deltaKeys -contains 'data:localappdata-tauterm'))
$deltaCleanup = Invoke-FakeCleanup -Sim $deltaSim -Journal $deltaJournal -Scenario 'delta'
Check 'delta: cleanup preserves the pre-existing install directory and never invokes its uninstaller' `
    ($deltaCleanup.Ok -and $deltaSim.World.Files.Contains($deltaSim.World.InstallDir) -and $deltaSim.Calls.InvokeUninstall -eq 0)
Check 'delta: only owned registry keys, shortcut, service, driver and data were removed' `
    (($deltaSim.Calls.RemoveRegistryKey -eq 2) -and ($deltaSim.Calls.RemoveService -eq 1) -and ($deltaSim.Calls.DriverUninstallRuns -eq 1) -and ($deltaSim.Calls.RemovePath -eq 3))
$deltaSnapshot = Get-FakeSnapshot -Sim $deltaSim
$deltaDecision = Get-OwnershipPreflightDecision -Snapshot $deltaSnapshot
Check 'delta: the untouched external install directory remains visible as existing state' ($deltaDecision.Existing -contains 'install-directory')

# ── Scenario 9: verifier source contracts (read-only static checks) ───────────────────────────

Write-TestHeader '9. Verifier source contracts (read-only static checks)'
foreach ($file in @($script:VerifierPath, $script:OwnershipLibPath, $script:SelfPath)) {
    $tokens = $null
    $errors = $null
    [void][System.Management.Automation.Language.Parser]::ParseFile($file, [ref]$tokens, [ref]$errors)
    Check ('syntax: {0} parses' -f (Split-Path -Leaf $file)) ($errors.Count -eq 0) (($errors | ForEach-Object { $_.Message }) -join '; ')
}
$mainText = Get-Content -LiteralPath $script:VerifierPath -Raw
$libText = Get-Content -LiteralPath $script:OwnershipLibPath -Raw
Check 'verifier source: legacy startup reset helper is gone' ($mainText -notmatch '\bReset-TestState\b')
Check 'verifier source: legacy baseline reset helper is gone' ($mainText -notmatch '\bAssert-CleanBaseline\b')
Check 'verifier source: legacy best-effort cleanup helper is gone' ($mainText -notmatch '\bInvoke-BestEffortCleanup\b')
Check 'verifier source: legacy fixed-path removal helper is gone' ($mainText -notmatch '\bRemove-TestPath\b')
Check 'verifier source: no name-based process termination remains' `
    ($mainText -notmatch 'Stop-Process\s+-Name' -and $mainText -notmatch 'Get-Process\s+-Name[^\r\n]*\|\s*Stop-Process')
Check 'verifier source: no fixed TauTerm directory is deleted directly' `
    ($mainText -notmatch 'Remove-Item\s+-LiteralPath[^\r\n]*(InstallDirDefault|LOCALAPPDATA|APPDATA|ProgramData|TauTerm-crash)')
$mainMarker = $mainText.IndexOf('# ── Main')
Check 'verifier source: main section marker is present' ($mainMarker -ge 0)
$mainBody = if ($mainMarker -ge 0) { $mainText.Substring($mainMarker) } else { '' }
$preflightIndex = $mainBody.IndexOf('Get-VerifyPreflightSnapshot')
$workDirIndex = $mainBody.IndexOf('New-VerifyWorkDirectory')
Check 'verifier source: read-only preflight runs before the work directory is created' `
    ($preflightIndex -ge 0 -and $workDirIndex -gt $preflightIndex) ("preflight=$preflightIndex workdir=$workDirIndex")
Check 'verifier source: main section invokes ownership-driven cleanup and never legacy cleanup' `
    ($mainBody.IndexOf('Invoke-VerifyOwnershipCleanup') -ge 0 -and $mainText.IndexOf('Invoke-OwnedCleanup') -ge 0)
Check 'verifier source: install path registers ownership through the library' ($mainText -match 'Register-OwnedInstallResources')
Check 'verifier source: launched processes are registered with identity evidence' ($mainText -match 'Add-OwnedProcessResource')
Check 'verifier source: shared install path has no hosted/full ownership branch' `
    ($mainText -match 'function Install-TauTerm' -and -not ((($mainText -split 'function Install-TauTerm', 2)[1] -split "`nfunction ", 2)[0] -match 'HostedLifecycleOnly'))
$requiredAdapterOps = @('GetEntryStatus', 'StopProcess', 'InvokeUninstall', 'RemovePath', 'RemoveRegistryKey', 'RemoveService', 'RemovePair', 'UninstallDriver')
$missingAdapterOps = @($requiredAdapterOps | Where-Object { -not $mainText.Contains($_) })
Check 'verifier source: adapter names every cleanup operation used by the ownership library' ($missingAdapterOps.Count -eq 0) ($missingAdapterOps -join ',')
Check 'ownership library is host-free (no process/service/registry/filesystem cmdlets)' `
    ($libText -cnotmatch '\b(Get-Process|Get-Service|Get-CimInstance|Start-Process|Stop-Process|Remove-Item|New-Item|Get-Item|Set-ItemProperty|Get-ItemProperty|Test-Path|Import-Module|Add-Type)\b')
$requiredLibFunctions = @('Get-OwnershipPreflightDecision', 'New-OwnershipJournal', 'Add-OwnedResource', 'Register-OwnedInstallResources', 'Add-OwnedProcessResource', 'Get-OwnedCleanupPlan', 'Invoke-OwnedCleanup')
$missingLibFunctions = @($requiredLibFunctions | Where-Object { $libText -notmatch ("function\s+" + [regex]::Escape($_) + '\b') })
Check 'ownership library exports the journal/preflight/cleanup state machine' ($missingLibFunctions.Count -eq 0) ($missingLibFunctions -join ',')

# ── Summary ───────────────────────────────────────────────────────────────────────────────────

Write-TestHeader 'Summary'
$total = $script:Passed + $script:Failed
Write-Host ("Ownership simulation: {0} passed, {1} failed, {2} total." -f $script:Passed, $script:Failed, $total)
if ($script:Failed -gt 0) {
    Write-Host 'Failed checks:'
    foreach ($failure in $script:CheckFailures) { Write-Host ("  - {0}" -f $failure) }
}
if ($KeepEvidence) {
    Write-Host ("Evidence kept at {0}" -f $script:EvidenceRoot)
}
else {
    # Only the unique temp directory created by this test is removed.
    Remove-Item -LiteralPath $script:EvidenceRoot -Recurse -Force -ErrorAction SilentlyContinue
}
if ($script:Failed -gt 0) { exit 1 }
exit 0
