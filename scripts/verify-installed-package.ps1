#!/usr/bin/env pwsh
<#
.SYNOPSIS
Package-level verification of the Windows NSIS installer on a GitHub-hosted Windows runner.

.DESCRIPTION
Builds nothing itself: the workflow hands it the signed current installer and the installer of the
newest published stable release older than the current version. The script then exercises the
installed lifecycle and records evidence under -EvidenceDir:

  Scenario 1 - third-party com0com preservation
    A pre-existing com0com driver (staged with the repository's bundled upstream payload, without
    TauTerm's ownership marker) and its port pair must be reused by the installer, not claimed,
    and left untouched by uninstall.

  Scenario 2 - TauTerm-owned driver with a remaining port pair
    After a clean install (driver installed and marked owned, temporary installer pair removed) a
    port pair is created with the installed setupc.exe. Uninstall must keep the shared driver,
    the ownership marker, the pair and the endpoint ownership ledger for a later cleanup attempt.

  Scenario 3 - upgrade from the previous published release + full uninstall cleanup
    Install the previous release, launch it and assert its startup banner; install the current
    installer over it; launch the upgraded app; assert version metadata, window, logs and absence
    of crash artifacts; plant vault and endpoint-ledger canaries; uninstall; assert the install
    directory, service, owned driver (no pairs), ledger files, %ProgramData%\TauTerm,
    %LOCALAPPDATA%\TauTerm (vault/crash), desktop shortcut and uninstall registration are gone.

RESOURCE OWNERSHIP CONTRACT
The verifier mutates real machine state, so it follows a strict ownership lifecycle implemented by
scripts/lib/windows-verify-ownership.ps1:

  1. Startup preflight is READ-ONLY. An inventory of the uninstall registration, install directory,
     install-location key, desktop shortcut, TauTermService, com0com service/key/ownership marker,
     port pairs, helper processes and user-data paths is turned into a snapshot. Pre-existing state
     or any probe that cannot be answered (indeterminate) refuses the run with a failure. Nothing is
     cleaned before or after a refusal; only the run's own -EvidenceDir is written. The work
     directory is not created until preflight has passed.
  2. Every resource the run later removes must be recorded in the ownership journal with evidence:
     a read-only startup probe that was "absent", the actual action result this run performed
     (installer exit code/timeout, setupc exit code, launched PID + start time), and the observed
     resource identity. Resources observed before the action (or not observed after it) are never
     claimed. Hosted and full modes share this exact engine; they differ only in which scenarios
     run.
  3. Teardown never stops processes by name, never deletes fixed directories and never uninstalls
     or driver-removes from mere existence. Cleanup walks active journal entries only: identity
     checks (PID + start time, service binPath, recorded com0com pair lines, recorded paths/keys)
     run before every destructive adapter call. Foreign collisions are preserved; a shared
     com0com driver is retained while any (unowned) port pair remains.
  4. Cleanup is idempotent and failure-isolated: every entry error is recorded with attempts and
     timestamps while other entries are still attempted; cleaned entries are not re-probed or
     touched; the original failure is stored separately in the summary and is never replaced by a
     cleanup exception.

Every assertion fails closed. The script refuses to run unless TAUTERM_PACKAGE_VERIFY=1 AND
GITHUB_ACTIONS=true are set by the hosted workflow: it installs and uninstalls TauTerm and may
install/uninstall the com0com driver. NEVER run it on a developer machine.

.NOTES
Requires: administrator (GitHub-hosted runners run elevated), Node.js on PATH, 7-Zip not required.
The process is intentionally self-contained: log/marker parsing is delegated to
`node scripts/verify-installed-package.mjs verify-logs` so the same rules are unit-tested locally.

`-SelfTest` runs pure PowerShell helper checks plus an isolated ownership simulation (in-memory
fake host and temp directories only) and exits. It is safe to run on any machine; the lifecycle
mode below is not.
#>
[CmdletBinding(DefaultParameterSetName = 'Verify')]
param(
    [Parameter(ParameterSetName = 'SelfTest', Mandatory = $true)][switch]$SelfTest,
    [Parameter(ParameterSetName = 'Verify', Mandatory = $true)][string]$CurrentInstaller,
    [Parameter(ParameterSetName = 'Verify', Mandatory = $true)][string]$CurrentVersion,
    [Parameter(ParameterSetName = 'Verify', Mandatory = $true)][string]$PreviousInstaller,
    [Parameter(ParameterSetName = 'Verify', Mandatory = $true)][string]$PreviousVersion,
    [Parameter(ParameterSetName = 'Verify', Mandatory = $true)][string]$EvidenceDir,
    # GitHub-hosted Windows images are Server builds: the published 0.6.15 installer blocks
    # forever in the untimed `ExecWait setupc install`, and Server's setupc does not exit after
    # creating the driver/pair. Hosted runs therefore exercise the current package install ->
    # launch -> uninstall only; the full three-scenario suite needs a real Windows 10/11 host.
    # Both modes use the same preflight, ownership journal and cleanup rules below.
    [Parameter(ParameterSetName = 'Verify')][switch]$HostedLifecycleOnly,
    [string]$RepoRoot = (Split-Path -Parent $PSScriptRoot)
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if (Get-Variable -Name PSNativeCommandUseErrorActionPreference -ErrorAction SilentlyContinue) {
    $PSNativeCommandUseErrorActionPreference = $false
}

if (-not $SelfTest -and ($env:TAUTERM_PACKAGE_VERIFY -ne '1' -or $env:GITHUB_ACTIONS -ne 'true')) {
    throw 'Refusing to run the Windows install lifecycle outside a GitHub-hosted runner. This script installs and uninstalls TauTerm and the com0com driver. Set TAUTERM_PACKAGE_VERIFY=1 only inside the hosted workflow.'
}

$script:Checks = [System.Collections.Generic.List[object]]::new()
$script:Failures = [System.Collections.Generic.List[string]]::new()
$script:Details = [ordered]@{}
$script:GateStopped = $false
$script:PrimaryFailure = $null
$script:PreflightPassed = $false
$script:StartupSnapshot = $null
$script:Journal = $null
$script:OwnershipAdapter = $null
$script:CurrentScenario = 'startup'
$script:LastInstallActionId = ''
$script:LastInstallBeforeInventory = $null
$script:CleanupResults = [System.Collections.Generic.List[object]]::new()
$script:RepoRoot = (Resolve-Path -LiteralPath $RepoRoot).Path
$script:EvidenceDir = if ($EvidenceDir) { [System.IO.Path]::GetFullPath($EvidenceDir) } else { '' }
$script:TranscriptPath = if ($script:EvidenceDir) { Join-Path $script:EvidenceDir 'verify.log' } else { '' }
$script:WorkDir = ''
$script:HarnessToolDir = ''
$script:NodeExe = ''
$script:NodeScript = Join-Path $script:RepoRoot 'scripts/verify-installed-package.mjs'
$script:RepoCom0comDir = Join-Path $script:RepoRoot 'resources/com0com/x64'
$script:InstallDirDefault = Join-Path $env:ProgramFiles 'TauTerm'
$script:InstallLocationKey = 'HKLM:\Software\TauTerm'
$script:UninstallKey = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\TauTerm'
$script:Com0comDriverKey = 'HKLM:\SYSTEM\CurrentControlSet\Services\com0com'
$script:DesktopShortcut = Join-Path ([Environment]::GetFolderPath('CommonDesktopDirectory')) 'TauTerm.lnk'
$script:OwnershipLibPath = Join-Path $PSScriptRoot 'lib/windows-verify-ownership.ps1'

if (-not (Test-Path -LiteralPath $script:OwnershipLibPath)) {
    throw "Ownership library not found: $($script:OwnershipLibPath)"
}
. $script:OwnershipLibPath

function Write-Log {
    param([string]$Message)
    Write-Host $Message
    if ($script:TranscriptPath) {
        [System.IO.File]::AppendAllText($script:TranscriptPath, "$Message`n", [System.Text.UTF8Encoding]::new($false))
    }
}

function Get-Prop {
    param($Object, [string]$Name)
    if ($null -eq $Object) { return $null }
    $property = $Object.PSObject.Properties[$Name]
    if ($null -eq $property) { return $null }
    return $property.Value
}

function Add-Check {
    param([ValidateSet('pass', 'fail', 'info')][string]$Status, [string]$Name, [string]$Detail = '')
    $cleanName = ($Name -replace '[\t\r\n]+', ' ').Trim()
    $cleanDetail = ($Detail -replace '[\t\r\n]+', ' ').Trim()
    $script:Checks.Add([pscustomobject]@{ Status = $Status; Name = $cleanName; Detail = $cleanDetail })
    $line = '[{0}] {1}{2}' -f $Status.ToUpperInvariant(), $cleanName, $(if ($cleanDetail) { " - $cleanDetail" } else { '' })
    Write-Log $line
    if ($Status -eq 'fail') { $script:Failures.Add($cleanName) }
}

function Assert-That {
    param([bool]$Condition, [string]$Name, [string]$Detail = '')
    if ($Condition) {
        Add-Check 'pass' $Name $Detail
    }
    else {
        Add-Check 'fail' $Name $Detail
        $script:GateStopped = $true
        throw "GATE STOP: $Name"
    }
}

function Stop-Gate {
    param([string]$Name, [string]$Detail = '')
    Add-Check 'fail' $Name $Detail
    $script:GateStopped = $true
    throw "GATE STOP: $Name"
}

function Get-UtcNowText {
    return [DateTime]::UtcNow.ToString('o')
}

function Normalize-PathText {
    param([string]$Path)
    if ([string]::IsNullOrWhiteSpace($Path)) { return '' }
    $trimmed = $Path.Trim().Trim('"').Trim()
    try { return [System.IO.Path]::GetFullPath($trimmed).TrimEnd('\') } catch { return $trimmed.TrimEnd('\') }
}

function Test-VersionMatches {
    param([string]$Actual, [string]$Expected)
    $pattern = '^v?(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?(?:-(alpha|beta|rc)\.(\d+))?$'
    $a = [regex]::Match(($Actual ?? '').Trim(), $pattern)
    $b = [regex]::Match(($Expected ?? '').Trim(), $pattern)
    if (-not $a.Success -or -not $b.Success) { return $false }
    if ($a.Groups[1].Value -ne $b.Groups[1].Value -or $a.Groups[2].Value -ne $b.Groups[2].Value -or $a.Groups[3].Value -ne $b.Groups[3].Value) { return $false }
    if ($a.Groups[5].Value -ne $b.Groups[5].Value) { return $false }
    if ($a.Groups[6].Value -ne $b.Groups[6].Value) { return $false }
    if ($a.Groups[4].Success -and $a.Groups[4].Value -ne '0') { return $false }
    if ($b.Groups[4].Success -and $b.Groups[4].Value -ne '0') { return $false }
    return $true
}

function Wait-Until {
    param([Parameter(Mandatory = $true)][scriptblock]$Condition, [int]$TimeoutSeconds = 60, [int]$IntervalMilliseconds = 500)
    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    do {
        $value = & $Condition
        if ($value) { return $value }
        Start-Sleep -Milliseconds $IntervalMilliseconds
    } while ([DateTime]::UtcNow -lt $deadline)
    return $null
}

function Invoke-Captured {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$Arguments = @(),
        [string]$WorkingDirectory = '',
        [int]$TimeoutSeconds = 120
    )
    if (-not [System.IO.Path]::IsPathRooted($FilePath)) {
        $command = Get-Command $FilePath -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($null -eq $command) { throw "Executable not found on PATH: $FilePath" }
        $FilePath = $command.Source
    }
    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = $FilePath
    if ($WorkingDirectory) { $psi.WorkingDirectory = $WorkingDirectory }
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $psi.StandardOutputEncoding = [System.Text.UTF8Encoding]::new($false)
    $psi.StandardErrorEncoding = [System.Text.UTF8Encoding]::new($false)
    foreach ($argument in $Arguments) { [void]$psi.ArgumentList.Add($argument) }
    $process = [System.Diagnostics.Process]::Start($psi)
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    $timedOut = $false
    if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
        $timedOut = $true
        try { $process.Kill($true) } catch { }
    }
    $process.WaitForExit()
    $stdout = $stdoutTask.GetAwaiter().GetResult()
    $stderr = $stderrTask.GetAwaiter().GetResult()
    $exitCode = if ($timedOut) { -1 } else { $process.ExitCode }
    return [pscustomobject]@{
        ExitCode = $exitCode
        TimedOut = $timedOut
        StdOut = $stdout
        StdErr = $stderr
        Command = ('{0} {1}' -f $FilePath, ($Arguments -join ' ')).Trim()
    }
}

function Get-RegValue {
    param([string]$Path, [string]$Name)
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    $item = Get-ItemProperty -LiteralPath $Path -ErrorAction SilentlyContinue
    return (Get-Prop $item $Name)
}

# ── Read-only inventory (the only host reads used by preflight and ownership registration) ────

function Get-VerifyUserDataDefinitions {
    return @(
        @{ Id = 'programdata-tauterm'; Path = (Join-Path $env:ProgramData 'TauTerm') }
        @{ Id = 'localappdata-tauterm'; Path = (Join-Path $env:LOCALAPPDATA 'TauTerm') }
        @{ Id = 'appdata-bundle-id'; Path = (Join-Path $env:APPDATA 'com.tauterm.desktop') }
        @{ Id = 'localappdata-bundle-id'; Path = (Join-Path $env:LOCALAPPDATA 'com.tauterm.desktop') }
        @{ Id = 'appdata-tauterm'; Path = (Join-Path $env:APPDATA 'TauTerm') }
        @{ Id = 'localappdata-com-tauterm'; Path = (Join-Path $env:LOCALAPPDATA 'com.TauTerm.TauTerm') }
        @{ Id = 'temp-tauterm'; Path = (Join-Path $env:TEMP 'TauTerm') }
    )
}

function Get-VerifyOwnershipContext {
    $dataPaths = @(Get-VerifyUserDataDefinitions | ForEach-Object { @{ Id = [string]$_.Id; Path = [string]$_.Path } })
    return @{
        InstallDir = $script:InstallDirDefault
        InstallLocationKey = $script:InstallLocationKey
        UninstallKey = $script:UninstallKey
        DesktopShortcut = $script:DesktopShortcut
        DataPaths = $dataPaths
        ToolDir = $script:HarnessToolDir
    }
}

function Get-VerifyServiceProbe {
    <# Strict read-only service probe: only SCM's "service does not exist" (1060) means absent.
       Any other query failure is reported as an indeterminate query error. #>
    param([Parameter(Mandatory = $true)][string]$Name)
    $empty = @{ QueryOk = $false; QueryError = ''; Exists = $false; Status = 'unknown'; BinaryPath = ''; StartType = ''; ProcessId = 0 }
    $query = Invoke-Captured -FilePath 'sc.exe' -Arguments @('query', $Name) -TimeoutSeconds 30
    if ($query.TimedOut) {
        $empty.QueryError = "sc.exe query $Name timed out"
        return $empty
    }
    if ($query.ExitCode -ne 0) {
        $text = ($query.StdOut + ' ' + $query.StdErr).Trim()
        if ($query.ExitCode -eq 1060 -or $text -match 'does not exist as an installed service') {
            return @{ QueryOk = $true; QueryError = ''; Exists = $false; Status = 'missing'; BinaryPath = ''; StartType = ''; ProcessId = 0 }
        }
        $empty.QueryError = ("sc.exe query {0} failed with exit {1}: {2}" -f $Name, $query.ExitCode, $text)
        return $empty
    }
    $status = 'unknown'
    if ($query.StdOut -match 'STATE\s*:\s*\d+\s+(\w+)') { $status = $Matches[1] }
    $processId = 0
    if ($query.StdOut -match 'PID\s*:\s*(\d+)') { $processId = [int]$Matches[1] }
    $qc = Invoke-Captured -FilePath 'sc.exe' -Arguments @('qc', $Name) -TimeoutSeconds 30
    if ($qc.TimedOut -or $qc.ExitCode -ne 0) {
        return @{ QueryOk = $false; QueryError = ("sc.exe qc {0} failed with exit {1}: {2}" -f $Name, $qc.ExitCode, ($qc.StdOut + ' ' + $qc.StdErr).Trim()); Exists = $true; Status = $status; BinaryPath = ''; StartType = ''; ProcessId = $processId }
    }
    $binaryPath = ''
    if ($qc.StdOut -match 'BINARY_PATH_NAME\s*:\s*(.+)') { $binaryPath = $Matches[1].Trim() }
    $startType = ''
    if ($qc.StdOut -match 'START_TYPE\s*:\s*(.+)') { $startType = $Matches[1].Trim() }
    return @{ QueryOk = $true; QueryError = ''; Exists = $true; Status = $status; BinaryPath = $binaryPath; StartType = $startType; ProcessId = $processId }
}

function Get-ServiceSnapshot {
    param([string]$Name)
    $probe = Get-VerifyServiceProbe -Name $Name
    return [pscustomobject]@{
        Name = $Name
        Exists = [bool]$probe.Exists
        Status = [string]$probe.Status
        BinaryPath = [string]$probe.BinaryPath
        StartType = [string]$probe.StartType
        ProcessId = [int]$probe.ProcessId
        QueryOk = [bool]$probe.QueryOk
    }
}

function Get-TauTermServiceProcessPath {
    param([int]$ProcessId)
    if ($ProcessId -le 0) { return '' }
    $process = Get-CimInstance Win32_Process -Filter "ProcessId=$ProcessId" -ErrorAction SilentlyContinue
    if ($null -eq $process) { return '' }
    $path = Get-Prop $process 'ExecutablePath'
    if ($path) { return [string]$path }
    return ''
}

function Get-SetupcState {
    param([string]$PreferredDir = '')
    $owners = @()
    if ($PreferredDir) { $owners += $PreferredDir }
    if ($script:RepoCom0comDir) { $owners += $script:RepoCom0comDir }
    foreach ($dir in $owners) {
        $candidate = Join-Path $dir 'setupc.exe'
        if (Test-Path -LiteralPath $candidate) {
            $listing = Invoke-Captured -FilePath $candidate -Arguments @('--silent', 'list') -WorkingDirectory $dir -TimeoutSeconds 90
            $lines = @()
            if ($listing.StdOut) {
                $lines = @($listing.StdOut -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
            }
            return [pscustomobject]@{
                Setupc = $candidate
                Directory = $dir
                ExitCode = $listing.ExitCode
                TimedOut = $listing.TimedOut
                Pairs = $lines
                StdErr = $listing.StdErr.Trim()
            }
        }
    }
    return [pscustomobject]@{ Setupc = ''; Directory = ''; ExitCode = $null; TimedOut = $false; Pairs = @(); StdErr = 'no setupc.exe available' }
}

function Get-Com0comState {
    param([string]$InstalledDir = '')
    $service = Get-ServiceSnapshot 'com0com'
    $ownerValue = $null
    if ($service.Exists) {
        $ownerValue = Get-RegValue $script:Com0comDriverKey 'TauTermInstalled'
    }
    $pairs = @()
    $listExit = $null
    $listTimedOut = $false
    $listError = ''
    $setupcUsed = ''
    if ($service.Exists) {
        $listing = Get-SetupcState -PreferredDir $InstalledDir
        $pairs = $listing.Pairs
        $listExit = $listing.ExitCode
        $listTimedOut = [bool]$listing.TimedOut
        $listError = $listing.StdErr
        $setupcUsed = $listing.Setupc
    }
    return [pscustomobject]@{
        ServiceExists = $service.Exists
        ServiceStatus = $service.Status
        OwnerValue = $ownerValue
        Pairs = $pairs
        PairEndpoints = @($pairs | ForEach-Object { ($_ -split '\s+')[0] })
        ListExitCode = $listExit
        ListTimedOut = $listTimedOut
        ListError = $listError
        SetupcUsed = $setupcUsed
        Service = $service
    }
}

function Get-Com0comPairEndpoints {
    param([string[]]$Pairs)
    return @($Pairs | ForEach-Object { ($_ -split '\s+')[0] } | Sort-Object)
}

function Invoke-Setupc {
    param([string]$Directory, [string[]]$Arguments, [string]$Name, [int]$TimeoutSeconds = 180)
    $setupc = Join-Path $Directory 'setupc.exe'
    if (-not (Test-Path -LiteralPath $setupc)) { throw "setupc.exe not found in $Directory" }
    $result = Invoke-Captured -FilePath $setupc -Arguments $Arguments -WorkingDirectory $Directory -TimeoutSeconds $TimeoutSeconds
    Write-Log ("setupc {0} -> exit {1} (timeout={2})" -f ($Arguments -join ' '), $result.ExitCode, $result.TimedOut)
    if ($result.StdErr.Trim()) { Write-Log ("  stderr: {0}" -f $result.StdErr.Trim()) }
    if ($result.StdOut.Trim()) {
        $stdoutTail = ($result.StdOut.Trim() -split "`r?`n" | Select-Object -Last 8) -join ' | '
        Write-Log ("  stdout: {0}" -f $stdoutTail)
    }
    return $result
}

function Get-VerifyProcessInventory {
    <# Read-only list of relevant helper/app processes with PID, start time and image path. #>
    $names = @('tauterm', 'tauterm-service', 'setupc', 'tauterm-setupc')
    $result = @()
    foreach ($process in @(Get-Process -ErrorAction Stop)) {
        if ($names -notcontains [string]$process.ProcessName) { continue }
        $startTicks = [long]0
        try { $startTicks = [long]$process.StartTime.ToUniversalTime().Ticks } catch { }
        $path = ''
        try { $path = [string]$process.Path } catch { }
        $result += @{ Id = [int]$process.Id; Name = [string]$process.ProcessName; StartTimeUtcTicks = $startTicks; Path = $path }
    }
    return $result
}

function Get-VerifyInventory {
    <#
    Read-only host inventory. `Preflight` does not execute setupc (a pre-existing driver refuses the
    run anyway); `Observe` may run `setupc list` to observe com0com pairs after an action. Probe
    failures are recorded per probe so ConvertTo-OwnershipSnapshot marks them indeterminate.
    #>
    [CmdletBinding()]
    param([ValidateSet('Preflight', 'Observe')][string]$Purpose = 'Preflight')
    $errors = @{}
    $inventory = @{
        CapturedAtUtc = Get-UtcNowText
        ProbeErrors = $errors
        UninstallRegistration = $null
        InstallDirectoryExists = $false
        InstallLocationKeyExists = $false
        DesktopShortcutExists = $false
        TauTermService = @{ Exists = $false; Name = 'TauTermService'; Status = 'missing'; BinaryPath = ''; StartType = ''; ProcessId = 0 }
        Com0com = @{ ServiceExists = $false; ServiceStatus = 'missing'; BinaryPath = ''; DriverKeyExists = $false; OwnerValue = $null; Pairs = @(); PairsQueryOk = $true; PairsError = '' }
        Processes = @()
        DataPaths = @()
        TempCrashDirs = @()
    }
    try {
        if (Test-Path -LiteralPath $script:UninstallKey) {
            $props = Get-ItemProperty -LiteralPath $script:UninstallKey -ErrorAction Stop
            $location = ([string](Get-Prop $props 'InstallLocation')).Trim().Trim('"')
            $uninstallerPath = if ($location) { Join-Path $location 'uninstall.exe' } else { '' }
            $uninstallerExists = $false
            if ($uninstallerPath) { $uninstallerExists = [bool](Test-Path -LiteralPath $uninstallerPath) }
            $inventory.UninstallRegistration = @{
                Key = $script:UninstallKey
                InstallDir = $location
                DisplayVersion = [string](Get-Prop $props 'DisplayVersion')
                UninstallString = [string](Get-Prop $props 'UninstallString')
                UninstallerPath = $uninstallerPath
                UninstallerExists = $uninstallerExists
            }
        }
    }
    catch { $errors['install-registration'] = $_.Exception.Message }
    try { $inventory.InstallDirectoryExists = [bool](Test-Path -LiteralPath $script:InstallDirDefault) } catch { $errors['install-directory'] = $_.Exception.Message }
    try { $inventory.InstallLocationKeyExists = [bool](Test-Path -LiteralPath $script:InstallLocationKey) } catch { $errors['install-location-key'] = $_.Exception.Message }
    try { $inventory.DesktopShortcutExists = [bool](Test-Path -LiteralPath $script:DesktopShortcut) } catch { $errors['desktop-shortcut'] = $_.Exception.Message }
    try {
        $service = Get-VerifyServiceProbe -Name 'TauTermService'
        $inventory.TauTermService = @{ Exists = [bool]$service.Exists; Name = 'TauTermService'; Status = [string]$service.Status; BinaryPath = [string]$service.BinaryPath; StartType = [string]$service.StartType; ProcessId = [int]$service.ProcessId }
        if (-not $service.QueryOk) { $errors['service:tautterm-service'] = [string]$service.QueryError }
    }
    catch { $errors['service:tautterm-service'] = $_.Exception.Message }
    $comServiceExists = $false
    $driverKeyExists = $false
    $ownerValue = $null
    $comStatus = 'missing'
    $comBinary = ''
    try {
        $comService = Get-VerifyServiceProbe -Name 'com0com'
        $comServiceExists = [bool]$comService.Exists
        $comStatus = [string]$comService.Status
        $comBinary = [string]$comService.BinaryPath
        if (-not $comService.QueryOk) { $errors['service:com0com'] = [string]$comService.QueryError }
    }
    catch { $errors['service:com0com'] = $_.Exception.Message }
    try { $driverKeyExists = [bool](Test-Path -LiteralPath $script:Com0comDriverKey) } catch { $errors['driver-registration-key'] = $_.Exception.Message }
    if ($driverKeyExists) {
        try { $ownerValue = Get-RegValue $script:Com0comDriverKey 'TauTermInstalled' } catch { $errors['driver-ownership-marker'] = $_.Exception.Message }
    }
    $inventory.Com0com = @{
        ServiceExists = $comServiceExists
        ServiceStatus = $comStatus
        BinaryPath = $comBinary
        DriverKeyExists = $driverKeyExists
        OwnerValue = $ownerValue
        Pairs = @()
        PairsQueryOk = $true
        PairsError = ''
    }
    if ($Purpose -eq 'Observe' -and ($comServiceExists -or $driverKeyExists)) {
        try {
            $preferred = ''
            if ($null -ne $inventory.UninstallRegistration -and $inventory.UninstallRegistration.InstallDir) { $preferred = [string]$inventory.UninstallRegistration.InstallDir }
            if (-not $preferred) { $preferred = $script:HarnessToolDir }
            $listing = Get-SetupcState -PreferredDir $preferred
            $inventory.Com0com.Pairs = @($listing.Pairs)
            if ($null -eq $listing.ExitCode -or $listing.TimedOut -or $listing.ExitCode -ne 0) {
                $inventory.Com0com.PairsQueryOk = $false
                $inventory.Com0com.PairsError = if ($listing.TimedOut) { 'setupc list timed out' } elseif ($null -eq $listing.ExitCode) { 'no setupc.exe available' } else { ("setupc list exited {0}: {1}" -f $listing.ExitCode, $listing.StdErr) }
            }
        }
        catch {
            $inventory.Com0com.PairsQueryOk = $false
            $inventory.Com0com.PairsError = $_.Exception.Message
        }
    }
    elseif ($Purpose -eq 'Preflight' -and ($comServiceExists -or $driverKeyExists)) {
        # Read-only preflight never executes setupc; an existing driver already refuses the run and
        # the pair probe is reported as indeterminate instead of guessed.
        $inventory.Com0com.PairsQueryOk = $false
        $inventory.Com0com.PairsError = 'com0com driver present during preflight; setupc was not executed (read-only preflight)'
    }
    try { $inventory.Processes = @(Get-VerifyProcessInventory) } catch { $errors['processes'] = $_.Exception.Message }
    $dataPaths = @()
    foreach ($definition in @(Get-VerifyUserDataDefinitions)) {
        $exists = $false
        try { $exists = [bool](Test-Path -LiteralPath $definition.Path) } catch { $errors["data:$($definition.Id)"] = $_.Exception.Message }
        $dataPaths += @{ Id = [string]$definition.Id; Path = [string]$definition.Path; Exists = $exists }
    }
    $inventory.DataPaths = $dataPaths
    try {
        $tempDir = [string]$env:TEMP
        if ($tempDir -and (Test-Path -LiteralPath $tempDir)) {
            $inventory.TempCrashDirs = @(Get-ChildItem -LiteralPath $tempDir -Directory -Filter 'TauTerm-crash-*' -ErrorAction Stop | ForEach-Object { [string]$_.FullName })
        }
    }
    catch { $errors['data:temp-crash'] = $_.Exception.Message }
    return $inventory
}

function Get-VerifyPreflightSnapshot {
    <# Read-only startup snapshot. Must run before any work directory or mutation. #>
    $inventory = Get-VerifyInventory -Purpose Preflight
    return ConvertTo-OwnershipSnapshot -Inventory $inventory -Context (Get-VerifyOwnershipContext) -NowUtc (Get-UtcNowText)
}

function Get-Com0comPairListing {
    <# Read-only helper for cleanup identity checks; uses the recorded harness setupc copy first. #>
    param([string]$PreferredDir = '')
    $service = Get-VerifyServiceProbe -Name 'com0com'
    if (-not $service.QueryOk) { throw "com0com service query failed: $($service.QueryError)" }
    $keyExists = $false
    try { $keyExists = [bool](Test-Path -LiteralPath $script:Com0comDriverKey) } catch { throw "cannot query com0com driver key: $($_.Exception.Message)" }
    if (-not $service.Exists -and -not $keyExists) {
        return [pscustomobject]@{ DriverPresent = $false; Pairs = @(); PairsQueryOk = $true; PairsError = ''; Service = $service }
    }
    $listing = Get-SetupcState -PreferredDir $PreferredDir
    $ok = ($null -ne $listing.ExitCode) -and (-not $listing.TimedOut) -and ($listing.ExitCode -eq 0)
    $errorText = ''
    if (-not $ok) {
        $errorText = if ($listing.TimedOut) { 'setupc list timed out' } elseif ($null -eq $listing.ExitCode) { 'no setupc.exe available' } else { ("setupc list exited {0}: {1}" -f $listing.ExitCode, $listing.StdErr) }
    }
    return [pscustomobject]@{ DriverPresent = $true; Pairs = @($listing.Pairs); PairsQueryOk = $ok; PairsError = $errorText; Service = $service }
}

# ── Cleanup adapter (identity-verified, journal-driven operations only) ────────────────────────

function Get-VerifyEntryStatus {
    <#
    Read-only status for one journal entry:
      Present = the recorded owned identity exists with the recorded identity attributes;
      Foreign = the owned identity is gone but an unrelated resource now occupies its name/PID/bus.
    #>
    param([Parameter(Mandatory = $true)]$Entry)
    $identity = $Entry.Identity
    switch ([string]$Entry.CleanupType) {
        'stop-process' {
            $process = Get-Process -Id ([int]$identity.Id) -ErrorAction SilentlyContinue
            if ($null -eq $process) { return @{ Present = $false; Foreign = $false; Detail = ('process {0} is not running' -f $identity.Id) } }
            $startTicks = [long]0
            try { $startTicks = [long]$process.StartTime.ToUniversalTime().Ticks } catch { }
            if ($startTicks -ne [long]$identity.StartTimeUtcTicks) {
                return @{ Present = $false; Foreign = $true; Detail = ('PID {0} start time changed ({1} vs recorded {2}); preserved' -f $identity.Id, $startTicks, $identity.StartTimeUtcTicks) }
            }
            $path = ''
            try { $path = [string]$process.Path } catch { }
            if ($identity.Path -and $path -and ((Normalize-PathText $path) -ine (Normalize-PathText ([string]$identity.Path)))) {
                return @{ Present = $false; Foreign = $true; Detail = ('PID {0} image path changed to {1}; preserved' -f $identity.Id, $path) }
            }
            return @{ Present = $true; Foreign = $false; Detail = ('pid {0} startTicks={1}' -f $identity.Id, $identity.StartTimeUtcTicks) }
        }
        'uninstaller' {
            $path = [string]$identity.UninstallerPath
            if ($path -and (Test-Path -LiteralPath $path)) { return @{ Present = $true; Foreign = $false; Detail = $path } }
            return @{ Present = $false; Foreign = $false; Detail = ('uninstaller {0} is absent' -f $path) }
        }
        'remove-path' {
            $path = [string]$identity.Path
            if ($path -and (Test-Path -LiteralPath $path)) { return @{ Present = $true; Foreign = $false; Detail = $path } }
            return @{ Present = $false; Foreign = $false; Detail = ('path {0} is absent' -f $path) }
        }
        'remove-registry-key' {
            $key = [string]$identity.Path
            if ($key -and (Test-Path -LiteralPath $key)) { return @{ Present = $true; Foreign = $false; Detail = $key } }
            return @{ Present = $false; Foreign = $false; Detail = ('registry key {0} is absent' -f $key) }
        }
        'remove-service' {
            $service = Get-VerifyServiceProbe -Name ([string]$identity.Name)
            if (-not $service.QueryOk) { throw "TauTermService query failed: $($service.QueryError)" }
            if (-not $service.Exists) { return @{ Present = $false; Foreign = $false; Detail = 'TauTermService is absent' } }
            if ($identity.BinaryPath -and $service.BinaryPath -and ((Normalize-PathText ([string]$service.BinaryPath)) -ine (Normalize-PathText ([string]$identity.BinaryPath)))) {
                return @{ Present = $false; Foreign = $true; Detail = ('TauTermService now points at {0}; preserved' -f $service.BinaryPath) }
            }
            return @{ Present = $true; Foreign = $false; Detail = ('TauTermService binPath={0}' -f $service.BinaryPath) }
        }
        'remove-pair' {
            $toolDir = [string]$identity.ToolDir
            $listing = Get-Com0comPairListing -PreferredDir $toolDir
            if (-not $listing.DriverPresent) { return @{ Present = $false; Foreign = $false; Detail = 'com0com driver is absent' } }
            if (-not $listing.PairsQueryOk) { throw "cannot list com0com pairs: $($listing.PairsError)" }
            $bus = [int]$identity.BusIndex
            $atBus = @(Get-OwnershipPairIdentities -Pairs @($listing.Pairs) | Where-Object { $_.BusIndex -eq $bus } | Select-Object -First 1)
            if ($atBus.Count -eq 0) { return @{ Present = $false; Foreign = $false; Detail = ('com0com bus {0} has no port pair' -f $bus) } }
            if ((@($atBus[0].Lines) -join '|') -ne (@($identity.Lines) -join '|')) {
                return @{ Present = $false; Foreign = $true; Detail = ('com0com bus {0} now carries different endpoints ({1}); preserved' -f $bus, (@($atBus[0].Lines) -join ' | ')) }
            }
            return @{ Present = $true; Foreign = $false; Detail = (@($atBus[0].Lines) -join ' | ') }
        }
        'uninstall-driver' {
            $service = Get-VerifyServiceProbe -Name 'com0com'
            if (-not $service.QueryOk) { throw "com0com service query failed: $($service.QueryError)" }
            $keyExists = $false
            try { $keyExists = [bool](Test-Path -LiteralPath $script:Com0comDriverKey) } catch { throw "cannot query com0com driver key: $($_.Exception.Message)" }
            if (-not $service.Exists -and -not $keyExists) { return @{ Present = $false; Foreign = $false; Detail = 'com0com driver is absent' } }
            if ($service.Exists -and $identity.ServiceBinaryPath -and $service.BinaryPath -and ((Normalize-PathText ([string]$service.BinaryPath)) -ine (Normalize-PathText ([string]$identity.ServiceBinaryPath)))) {
                return @{ Present = $false; Foreign = $true; Detail = ('com0com service now uses binary {0}; preserved' -f $service.BinaryPath) }
            }
            return @{ Present = $true; Foreign = $false; Detail = ('com0com service={0} driverKey={1}' -f $service.Exists, $keyExists) }
        }
        default { throw ("unknown cleanup strategy '{0}' for entry {1}" -f $Entry.CleanupType, $Entry.Id) }
    }
}

function Stop-VerifyOwnedProcess {
    param([Parameter(Mandatory = $true)]$Entry)
    $identity = $Entry.Identity
    $status = Get-VerifyEntryStatus -Entry $Entry
    if (-not $status.Present) { return @{ Retained = $false } }
    $process = Get-Process -Id ([int]$identity.Id) -ErrorAction SilentlyContinue
    if ($null -eq $process) { return @{ Retained = $false } }
    $startTicks = [long]0
    try { $startTicks = [long]$process.StartTime.ToUniversalTime().Ticks } catch { }
    if ($startTicks -ne [long]$identity.StartTimeUtcTicks) { throw "owned process PID $($identity.Id) identity changed before stop; refusing to stop it" }
    Write-Log ("Cleanup: stopping owned process PID {0} (startTicks={1}, path={2})" -f $identity.Id, $identity.StartTimeUtcTicks, $identity.Path)
    try {
        Stop-Process -Id ([int]$identity.Id) -Force -ErrorAction Stop
    }
    catch {
        $still = Get-Process -Id ([int]$identity.Id) -ErrorAction SilentlyContinue
        if ($null -ne $still) { throw ("Stop-Process PID {0} failed: {1}" -f $identity.Id, $_.Exception.Message) }
        return @{ Retained = $false }
    }
    $exited = Wait-Until { if ($null -eq (Get-Process -Id ([int]$identity.Id) -ErrorAction SilentlyContinue)) { $true } else { $null } } -TimeoutSeconds 15
    if (-not $exited) { throw "owned process PID $($identity.Id) is still running after Stop-Process" }
    return @{ Retained = $false }
}

function Invoke-VerifyOwnedUninstall {
    param([Parameter(Mandatory = $true)]$Entry)
    $uninstaller = [string]$Entry.Identity.UninstallerPath
    $installDir = [string]$Entry.Identity.InstallDir
    if (-not $uninstaller -or -not (Test-Path -LiteralPath $uninstaller)) { throw "owned uninstaller is missing: $uninstaller" }
    if ((Normalize-PathText (Split-Path -Parent $uninstaller)) -ine (Normalize-PathText $installDir)) { throw "owned uninstaller $uninstaller is outside the recorded install directory $installDir" }
    Write-Log ("Cleanup: invoking owned uninstaller {0} (entry {1})" -f $uninstaller, $Entry.Id)
    $result = Invoke-Captured -FilePath $uninstaller -Arguments @('/S') -TimeoutSeconds 300
    Write-Log ("Cleanup: uninstaller exit {0} (timedOut={1})" -f $result.ExitCode, $result.TimedOut)
    if ($result.TimedOut -or $result.ExitCode -ne 0) {
        $tail = ($result.StdErr.Trim() + ' ' + $result.StdOut.Trim()).Trim()
        throw ("owned uninstaller failed: exit={0} timedOut={1} output={2}" -f $result.ExitCode, $result.TimedOut, $tail)
    }
    $gone = Wait-Until { if ((Test-Path -LiteralPath $installDir) -or (Test-Path -LiteralPath $uninstaller)) { $null } else { $true } } -TimeoutSeconds 300
    if (-not $gone) { throw "owned uninstaller exited 0 but installation remains at $installDir" }
    return @{ Retained = $false }
}

function Remove-VerifyOwnedPath {
    param([Parameter(Mandatory = $true)]$Entry)
    $path = [string]$Entry.Identity.Path
    if (-not (Test-OwnershipRemovalPathSafe -Path $path)) { throw "refusing to remove unsafe owned path '$path'" }
    if (-not (Test-Path -LiteralPath $path)) { return @{ Retained = $false } }
    Write-Log ("Cleanup: removing owned path {0} (entry {1})" -f $path, $Entry.Id)
    Remove-Item -LiteralPath $path -Recurse -Force -ErrorAction Stop
    if (Test-Path -LiteralPath $path) { throw "owned path still exists after removal: $path" }
    return @{ Retained = $false }
}

function Remove-VerifyOwnedRegistryKey {
    param([Parameter(Mandatory = $true)]$Entry)
    $key = [string]$Entry.Identity.Path
    if ($key -notmatch '^HKLM:\\Software\\(TauTerm|Microsoft\\Windows\\CurrentVersion\\Uninstall\\TauTerm)$') {
        throw "refusing to remove unexpected registry key '$key'"
    }
    if (-not (Test-Path -LiteralPath $key)) { return @{ Retained = $false } }
    Write-Log ("Cleanup: removing owned registry key {0} (entry {1})" -f $key, $Entry.Id)
    Remove-Item -LiteralPath $key -Recurse -Force -ErrorAction Stop
    if (Test-Path -LiteralPath $key) { throw "owned registry key still exists after removal: $key" }
    return @{ Retained = $false }
}

function Remove-VerifyOwnedService {
    param([Parameter(Mandatory = $true)]$Entry)
    $name = [string]$Entry.Identity.Name
    if ($name -ne 'TauTermService') { throw "refusing to remove unexpected service '$name'" }
    $status = Get-VerifyEntryStatus -Entry $Entry
    if (-not $status.Present) { return @{ Retained = $false } }
    Write-Log ("Cleanup: stopping and deleting owned service {0} (entry {1})" -f $name, $Entry.Id)
    [void](Invoke-Captured -FilePath 'sc.exe' -Arguments @('stop', $name) -TimeoutSeconds 60)
    $stopped = Wait-Until {
        $probe = Get-VerifyServiceProbe -Name $name
        if ((-not $probe.QueryOk) -or (-not $probe.Exists) -or ($probe.Status -eq 'STOPPED')) { $true } else { $null }
    } -TimeoutSeconds 60
    if (-not $stopped) { throw "owned service $name did not reach STOPPED/absent" }
    $delete = Invoke-Captured -FilePath 'sc.exe' -Arguments @('delete', $name) -TimeoutSeconds 60
    $gone = Wait-Until {
        $probe = Get-VerifyServiceProbe -Name $name
        if ($probe.QueryOk -and -not $probe.Exists) { $true } else { $null }
    } -TimeoutSeconds 60
    if (-not $gone) {
        throw ("owned service {0} still exists after sc delete (exit={1}): {2}" -f $name, $delete.ExitCode, $delete.StdErr.Trim())
    }
    return @{ Retained = $false }
}

function Remove-VerifyOwnedPair {
    param([Parameter(Mandatory = $true)]$Entry)
    $identity = $Entry.Identity
    $toolDir = [string]$identity.ToolDir
    $bus = [int]$identity.BusIndex
    $listing = Get-Com0comPairListing -PreferredDir $toolDir
    if (-not $listing.DriverPresent) { return @{ Retained = $false } }
    if (-not $listing.PairsQueryOk) { throw "cannot list com0com pairs before removing bus $bus`: $($listing.PairsError)" }
    $atBus = @(Get-OwnershipPairIdentities -Pairs @($listing.Pairs) | Where-Object { $_.BusIndex -eq $bus } | Select-Object -First 1)
    if ($atBus.Count -eq 0) { return @{ Retained = $false } }
    if ((@($atBus[0].Lines) -join '|') -ne (@($identity.Lines) -join '|')) { throw "com0com bus $bus identity changed; refusing to remove a foreign pair" }
    $setupc = Join-Path $toolDir 'setupc.exe'
    if (-not $toolDir -or -not (Test-Path -LiteralPath $setupc)) { throw "owned setupc tool copy is missing: $setupc" }
    Write-Log ("Cleanup: removing owned com0com port pair on bus {0} ({1})" -f $bus, (@($identity.Lines) -join ' | '))
    $result = Invoke-Setupc -Directory $toolDir -Arguments @('--silent', 'remove', "$bus") -Name 'cleanup-remove-owned-pair' -TimeoutSeconds 120
    if ($result.TimedOut -or $result.ExitCode -ne 0) { throw ("owned setupc remove {0} failed: exit={1} timedOut={2} stderr={3}" -f $bus, $result.ExitCode, $result.TimedOut, $result.StdErr.Trim()) }
    return @{ Retained = $false }
}

function Uninstall-VerifyOwnedDriver {
    param([Parameter(Mandatory = $true)]$Entry)
    $identity = $Entry.Identity
    $toolDir = [string]$identity.ToolDir
    $listing = Get-Com0comPairListing -PreferredDir $toolDir
    if (-not $listing.DriverPresent) { return @{ Retained = $false } }
    if (-not $listing.PairsQueryOk) { throw "cannot list com0com pairs before driver uninstall: $($listing.PairsError)" }
    $remaining = @($listing.Pairs | Where-Object { ([string]$_).Trim() -ne '' })
    if ($remaining.Count -gt 0) {
        return @{ Retained = $true; Reason = ('com0com port pairs remain ({0}); preserving the shared driver' -f ($remaining -join ' | ')) }
    }
    $setupc = Join-Path $toolDir 'setupc.exe'
    if (-not $toolDir -or -not (Test-Path -LiteralPath $setupc)) { throw "owned setupc tool copy is missing: $setupc" }
    Write-Log ("Cleanup: uninstalling owned com0com driver via {0} (entry {1})" -f $setupc, $Entry.Id)
    $result = Invoke-Setupc -Directory $toolDir -Arguments @('--silent', 'uninstall') -Name 'cleanup-uninstall-owned-driver' -TimeoutSeconds 180
    if ($result.TimedOut -or $result.ExitCode -ne 0) { throw ("owned setupc uninstall failed: exit={0} timedOut={1} stderr={2}" -f $result.ExitCode, $result.TimedOut, $result.StdErr.Trim()) }
    $gone = Wait-Until {
        $probe = Get-VerifyServiceProbe -Name 'com0com'
        $keyExists = $false
        try { $keyExists = [bool](Test-Path -LiteralPath $script:Com0comDriverKey) } catch { return $null }
        if ($probe.QueryOk -and -not $probe.Exists -and -not $keyExists) { $true } else { $null }
    } -TimeoutSeconds 90
    if (-not $gone) { throw 'owned com0com driver service/registry key still present after setupc uninstall' }
    return @{ Retained = $false }
}

function New-VerifyOwnershipAdapter {
    return @{
        GetEntryStatus = { param($Entry, $Context) Get-VerifyEntryStatus -Entry $Entry }
        StopProcess = { param($Entry, $Context) Stop-VerifyOwnedProcess -Entry $Entry }
        InvokeUninstall = { param($Entry, $Context) Invoke-VerifyOwnedUninstall -Entry $Entry }
        RemovePath = { param($Entry, $Context) Remove-VerifyOwnedPath -Entry $Entry }
        RemoveRegistryKey = { param($Entry, $Context) Remove-VerifyOwnedRegistryKey -Entry $Entry }
        RemoveService = { param($Entry, $Context) Remove-VerifyOwnedService -Entry $Entry }
        RemovePair = { param($Entry, $Context) Remove-VerifyOwnedPair -Entry $Entry }
        UninstallDriver = { param($Entry, $Context) Uninstall-VerifyOwnedDriver -Entry $Entry }
    }
}

# ── Evidence helpers and ownership lifecycle helpers ──────────────────────────────────────────

function Save-OwnershipJournal {
    param([Parameter(Mandatory = $true)]$Journal, [Parameter(Mandatory = $true)][string]$Path)
    $directory = Split-Path -Parent $Path
    if ($directory -and -not (Test-Path -LiteralPath $directory)) { New-Item -ItemType Directory -Force -Path $directory | Out-Null }
    [System.IO.File]::WriteAllText($Path, ($Journal | ConvertTo-Json -Depth 24), [System.Text.UTF8Encoding]::new($false))
}

function Save-VerifyJson {
    param([Parameter(Mandatory = $true)][string]$Name, $Object)
    if (-not $script:EvidenceDir) { return '' }
    $path = Join-Path $script:EvidenceDir $Name
    [System.IO.File]::WriteAllText($path, ($Object | ConvertTo-Json -Depth 24), [System.Text.UTF8Encoding]::new($false))
    return $path
}

function Update-VerifyJournalEvidence {
    if ($null -eq $script:Journal -or -not $script:EvidenceDir) { return }
    try {
        Save-OwnershipJournal -Journal $script:Journal -Path (Join-Path $script:EvidenceDir 'ownership-journal.json')
    }
    catch { Write-Log ("Ownership: could not persist ownership journal: {0}" -f $_.Exception.Message) }
}

function Invoke-VerifyOwnershipCleanup {
    <# Run the ownership-journal cleanup through the real adapter and record checks + evidence. #>
    param([string]$Scenario = '', [string]$Reason = '')
    if ($null -eq $script:Journal) { return $null }
    if ($null -eq $script:OwnershipAdapter) {
        Add-Check 'fail' 'cleanup: ownership adapter is not initialized' 'cleanup cannot run without an adapter'
        return $null
    }
    Write-Log ''
    Write-Log ("Cleanup via ownership journal (scenario='{0}', reason={1})..." -f $Scenario, $Reason)
    $result = $null
    try {
        $result = Invoke-OwnedCleanup -Journal $script:Journal -Adapter $script:OwnershipAdapter -Scenario $Scenario -Context @{}
    }
    catch {
        Add-Check 'fail' 'cleanup: ownership cleanup engine error' $_.Exception.Message
        Write-Log ("Cleanup engine error: {0}" -f $_.Exception.Message)
        Update-VerifyJournalEvidence
        return $null
    }
    $script:CleanupResults.Add($result)
    Update-VerifyJournalEvidence
    foreach ($operation in @($result.Operations)) {
        Write-Log ("  cleanup[{0}] {1} {2} -> {3}{4}" -f $operation.EntryId, $operation.CleanupType, $operation.Key, $operation.Outcome, $(if ($operation.Error) { ': ' + $operation.Error } elseif ($operation.Detail) { ' (' + $operation.Detail + ')' } else { '' }))
    }
    foreach ($failure in @($result.Failures)) {
        Add-Check 'fail' ("cleanup: {0} {1} ({2})" -f $failure.CleanupType, $failure.Key, $failure.Phase) ("entry={0}; attempts={1}; error={2}" -f $failure.EntryId, $failure.Attempts, $failure.Error)
    }
    if ($result.Retained -gt 0) {
        $retainedText = (@($result.Operations | Where-Object { $_.Outcome -eq 'retained' } | ForEach-Object { '{0}: {1}' -f $_.Key, $_.Detail }) -join '; ')
        Add-Check 'info' ("cleanup: {0} owned resource(s) retained to protect foreign state" -f $result.Retained) $retainedText
    }
    if ($result.Attempted -gt 0 -and $result.Failed -eq 0) {
        Add-Check 'pass' ("cleanup: owned resources cleaned via the ownership journal ({0} operation(s))" -f $result.Attempted) ("cleaned={0} alreadyAbsent={1} retained={2}" -f $result.Cleaned, $result.AlreadyAbsent, $result.Retained)
    }
    return $result
}

function Assert-CleanEnvironment {
    <# Read-only baseline assertion. It never resets or cleans anything. #>
    param([string]$Stage, [switch]$UseStartupSnapshot)
    $snapshot = if ($UseStartupSnapshot) { $script:StartupSnapshot } else { Get-VerifyPreflightSnapshot }
    $decision = Get-OwnershipPreflightDecision -Snapshot $snapshot
    $script:Details["baseline-$Stage"] = [ordered]@{
        ok = $decision.Ok
        existing = @($decision.Existing)
        indeterminate = @($decision.Indeterminate)
        missing = @($decision.Missing)
        refusalReasons = @($decision.RefusalReasons)
        destructiveOperations = $decision.DestructiveOperations
    }
    Assert-That ($decision.Ok) "baseline ($Stage): environment is clean and fully observable (read-only)" (($decision.RefusalReasons) -join '; ')
}

function Complete-VerifyScenario {
    <# Journal-driven end-of-scenario cleanup, then a fresh read-only baseline check. #>
    param([string]$Stage, [string]$Scenario = '')
    if (-not $Scenario) { $Scenario = $script:CurrentScenario }
    $result = Invoke-VerifyOwnershipCleanup -Scenario $Scenario -Reason ("scenario '{0}' completion" -f $Stage)
    if ($null -eq $result -or -not $result.Ok -or $result.Failed -gt 0) {
        $script:GateStopped = $true
        throw "GATE STOP: ownership cleanup failed ($Stage)"
    }
    Assert-CleanEnvironment -Stage $Stage
    return $result
}

function Register-VerifyInstallOwnership {
    param([string]$ActionId, [string]$Scenario, [string]$ExpectedVersion, $BeforeInventory = $null)
    $inventory = Get-VerifyInventory -Purpose Observe
    $entries = @(Register-OwnedInstallResources -Journal $script:Journal -Inventory $inventory -BeforeInventory $BeforeInventory `
        -ActionId $ActionId -ExpectedInstallDir $script:InstallDirDefault -ExpectedVersion $ExpectedVersion -ToolDir $script:HarnessToolDir `
        -Scenario $Scenario -Context (Get-VerifyOwnershipContext) -NowUtc (Get-UtcNowText))
    Update-VerifyJournalEvidence
    return $entries
}

function Sync-VerifyDataOwnership {
    param([string]$ActionId, [string]$Scenario, $BeforeInventory = $null)
    if (-not $ActionId) { return @() }
    $inventory = Get-VerifyInventory -Purpose Observe
    $entries = @(Register-OwnedDataResources -Journal $script:Journal -Inventory $inventory -ActionId $ActionId -Scenario $Scenario -BeforeInventory $BeforeInventory -NowUtc (Get-UtcNowText))
    Update-VerifyJournalEvidence
    return $entries
}

function Sync-VerifyInstallDataOwnership {
    param([string]$Scenario = '')
    if (-not $script:LastInstallActionId) { return @() }
    if (-not $Scenario) { $Scenario = $script:CurrentScenario }
    # Re-observe after the service is running: data roots and com0com pairs may be created slightly
    # after the installer exits (notably the hosted Server driver transaction). They are still
    # attributed to the recorded install action only when absent before that action.
    $inventory = Get-VerifyInventory -Purpose Observe
    $entries = @(Register-OwnedDataResources -Journal $script:Journal -Inventory $inventory -ActionId $script:LastInstallActionId -Scenario $Scenario -BeforeInventory $script:LastInstallBeforeInventory -NowUtc (Get-UtcNowText))
    $comEntries = @(Register-Com0comResources -Journal $script:Journal -Inventory $inventory -BeforeInventory $script:LastInstallBeforeInventory -ActionId $script:LastInstallActionId -ToolDir $script:HarnessToolDir -Scenario $Scenario -NowUtc (Get-UtcNowText))
    Update-VerifyJournalEvidence
    return @($entries + $comEntries)
}

function New-VerifyWorkDirectory {
    <# Only called after read-only preflight has passed. Holds the run's own com0com payload copy. #>
    $script:WorkDir = Join-Path ([System.IO.Path]::GetTempPath()) ("tauterm-windows-verify-{0}" -f [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $script:WorkDir | Out-Null
    $script:HarnessToolDir = Join-Path $script:WorkDir 'com0com-tools'
    New-Item -ItemType Directory -Force -Path $script:HarnessToolDir | Out-Null
    Copy-Item -Path (Join-Path $script:RepoCom0comDir '*') -Destination $script:HarnessToolDir -Recurse -Force
    if (-not (Test-Path -LiteralPath (Join-Path $script:HarnessToolDir 'setupc.exe'))) {
        throw "failed to stage the repository com0com payload in $($script:HarnessToolDir)"
    }
    return $script:WorkDir
}

function Copy-VerifyInstalledCom0comTools {
    param([string]$InstallDir)
    foreach ($name in @('setupc.exe', 'setup.dll', 'com0com.sys', 'com0com.inf', 'com0com.cat', 'cncport.inf', 'comport.inf')) {
        $source = Join-Path $InstallDir $name
        if (-not (Test-Path -LiteralPath $source)) { throw "installed com0com toolset is missing $name" }
        Copy-Item -LiteralPath $source -Destination (Join-Path $script:HarnessToolDir $name) -Force
    }
}

# ── Core lifecycle assertions and actions ─────────────────────────────────────────────────────

function Get-InstalledState {
    $key = $script:UninstallKey
    if (-not (Test-Path -LiteralPath $key)) { return $null }
    $props = Get-ItemProperty -LiteralPath $key -ErrorAction SilentlyContinue
    if ($null -eq $props) { return $null }
    $location = Get-Prop $props 'InstallLocation'
    if ($null -eq $location) { return $null }
    return [pscustomobject]@{
        Key = $key
        InstallDir = ([string]$location).Trim().Trim('"')
        DisplayVersion = [string](Get-Prop $props 'DisplayVersion')
        UninstallString = [string](Get-Prop $props 'UninstallString')
        DisplayName = [string](Get-Prop $props 'DisplayName')
    }
}

function Get-AppVersionInfo {
    param([string]$Executable)
    $item = Get-Item -LiteralPath $Executable
    $info = $item.VersionInfo
    return [pscustomobject]@{
        Path = $Executable
        ProductVersion = ([string](Get-Prop $info 'ProductVersion')).Trim()
        FileVersion = ([string](Get-Prop $info 'FileVersion')).Trim()
        ProductName = ([string](Get-Prop $info 'ProductName')).Trim()
        CompanyName = ([string](Get-Prop $info 'CompanyName')).Trim()
    }
}

function Invoke-InstallerFile {
    param([string]$Installer, [string]$Label, [string[]]$Arguments = @('/S'), [int]$TimeoutSeconds = 600)
    $result = Invoke-Captured -FilePath $Installer -Arguments $Arguments -TimeoutSeconds $TimeoutSeconds
    $logText = @(
        "`$ `"$Installer`" $($Arguments -join ' ')"
        "ExitCode=$($result.ExitCode) TimedOut=$($result.TimedOut)"
        '--- stdout ---'
        $result.StdOut.TrimEnd()
        '--- stderr ---'
        $result.StdErr.TrimEnd()
    ) -join "`n"
    Set-Content -LiteralPath (Join-Path $script:EvidenceDir "installer-$Label.txt") -Value $logText -Encoding utf8
    Write-Log ("installer {0}: exit {1} (timeout={2})" -f $Label, $result.ExitCode, $result.TimedOut)
    if ($result.StdOut.Trim()) { Write-Log ("  stdout: {0}" -f $result.StdOut.Trim()) }
    if ($result.StdErr.Trim()) { Write-Log ("  stderr: {0}" -f $result.StdErr.Trim()) }
    return $result
}

function Install-TauTerm {
    param([string]$Installer, [string]$Label, [string]$ExpectedVersion)
    Assert-That (Test-Path -LiteralPath $Installer) "installer exists ($Label)" $Installer
    $scenario = $script:CurrentScenario
    $beforeInventory = Get-VerifyInventory -Purpose Observe
    $result = Invoke-InstallerFile -Installer $Installer -Label $Label -Arguments @('/S')
    $outcome = if ($result.TimedOut) { 'timeout' } elseif ($result.ExitCode -eq 0) { 'succeeded' } else { 'failed' }
    $actionId = Add-OwnershipAction -Journal $script:Journal -Kind 'install' -Label ("installer ({0})" -f $Label) -Outcome $outcome `
        -ExitCode ([int]$result.ExitCode) -TimedOut ([bool]$result.TimedOut) `
        -Detail @{ installer = $Installer; label = $Label; expectedVersion = $ExpectedVersion } -Scenario $scenario -NowUtc (Get-UtcNowText)
    $script:LastInstallActionId = $actionId
    $script:LastInstallBeforeInventory = $beforeInventory
    # Record what this attempt actually created even when it failed or timed out; this is what makes
    # an interrupted install recoverable without guessing from names or fixed paths.
    $observedAfter = @(Register-VerifyInstallOwnership -ActionId $actionId -Scenario $scenario -ExpectedVersion $ExpectedVersion -BeforeInventory $beforeInventory)
    if (-not ($result.ExitCode -eq 0 -and -not $result.TimedOut)) {
        Add-Check 'info' "install attempt observation ($Label)" ("owned resources recorded from the partial state: {0}" -f (($observedAfter | ForEach-Object { $_.Key }) -join ', '))
    }
    Assert-That ($result.ExitCode -eq 0 -and -not $result.TimedOut) "silent install exits 0 ($Label)" "exit=$($result.ExitCode) timedOut=$($result.TimedOut)"
    $state = Wait-Until { Get-InstalledState } -TimeoutSeconds 30
    Assert-That ($null -ne $state) "install writes the HKLM uninstall registration ($Label)"
    # Refresh ownership from the settled post-install state using the same recorded action.
    [void](Register-VerifyInstallOwnership -ActionId $actionId -Scenario $scenario -ExpectedVersion $ExpectedVersion -BeforeInventory $beforeInventory)
    Assert-That ($state.DisplayVersion -eq $ExpectedVersion) "uninstall registration DisplayVersion is $ExpectedVersion ($Label)" $state.DisplayVersion
    Assert-That ((Normalize-PathText $state.InstallDir) -ieq (Normalize-PathText $script:InstallDirDefault)) "per-machine install directory is under Program Files ($Label)" $state.InstallDir
    Assert-That (Test-Path -LiteralPath (Join-Path $state.InstallDir 'tauterm.exe')) "installed tauterm.exe exists ($Label)"
    Assert-That (Test-Path -LiteralPath (Join-Path $state.InstallDir 'uninstall.exe')) "installed uninstall.exe exists ($Label)"
    Assert-That (Test-Path -LiteralPath (Join-Path $state.InstallDir 'tauterm-service.exe')) "installed tauterm-service.exe exists ($Label)"
    Assert-That (Test-Path -LiteralPath (Join-Path $state.InstallDir 'tauterm-trdp-bridge.exe')) "installed tauterm-trdp-bridge.exe exists ($Label)"
    Assert-That (Test-Path -LiteralPath (Join-Path $state.InstallDir 'conpty/win-x64/conpty.dll')) "installed ConPTY payload exists ($Label)" 'conpty/win-x64/conpty.dll'
    Assert-That (Test-Path -LiteralPath (Join-Path $state.InstallDir 'conpty/win-x64/OpenConsole.exe')) "installed ConPTY engine exists ($Label)" 'conpty/win-x64/OpenConsole.exe'
    Assert-That (Test-Path -LiteralPath (Join-Path $state.InstallDir 'setupc.exe')) "installed com0com setupc.exe exists ($Label)"
    Assert-That (Test-Path -LiteralPath (Join-Path $state.InstallDir 'tauterm-setupc.exe')) "installed bounded setupc helper tauterm-setupc.exe exists ($Label)"
    Assert-That (Test-Path -LiteralPath $script:DesktopShortcut) "silent install creates the desktop shortcut ($Label)" $script:DesktopShortcut
    return $state
}

function Assert-InstalledVersion {
    param([string]$Label, [string]$ExpectedVersion)
    $state = Get-InstalledState
    Assert-That ($null -ne $state) "installation metadata is present ($Label)"
    Assert-That ($state.DisplayVersion -eq $ExpectedVersion) "uninstall registration DisplayVersion is $ExpectedVersion ($Label)" $state.DisplayVersion
    $versionInfo = Get-AppVersionInfo -Executable (Join-Path $state.InstallDir 'tauterm.exe')
    Assert-That (Test-VersionMatches $versionInfo.ProductVersion $ExpectedVersion) "tauterm.exe ProductVersion matches $ExpectedVersion ($Label)" "ProductVersion=$($versionInfo.ProductVersion)"
    Assert-That (Test-VersionMatches $versionInfo.FileVersion $ExpectedVersion) "tauterm.exe FileVersion matches $ExpectedVersion ($Label)" "FileVersion=$($versionInfo.FileVersion)"
    $bridgeInfo = Get-AppVersionInfo -Executable (Join-Path $state.InstallDir 'tauterm-trdp-bridge.exe')
    Add-Check 'info' "tauterm-trdp-bridge.exe version resource ($Label)" "ProductVersion=$($bridgeInfo.ProductVersion) FileVersion=$($bridgeInfo.FileVersion)"
    $script:Details["version-$Label"] = @{
        displayVersion = $state.DisplayVersion
        tauterm = @{ productVersion = $versionInfo.ProductVersion; fileVersion = $versionInfo.FileVersion }
        trdpBridge = @{ productVersion = $bridgeInfo.ProductVersion; fileVersion = $bridgeInfo.FileVersion }
    }
}

function Assert-TauTermService {
    param([string]$Label, [string]$InstallDir)
    $service = Wait-Until {
        $snapshot = Get-ServiceSnapshot 'TauTermService'
        if ($snapshot.Exists -and $snapshot.Status -eq 'RUNNING') { $snapshot } else { $null }
    } -TimeoutSeconds 60
    Assert-That ($null -ne $service) "TauTermService is registered and running ($Label)"
    $expectedBinary = Normalize-PathText (Join-Path $InstallDir 'tauterm-service.exe')
    Assert-That ((Normalize-PathText $service.BinaryPath) -ieq $expectedBinary) "TauTermService binPath points at the installed service binary ($Label)" $service.BinaryPath
    Assert-That ($service.StartType -match 'AUTO_START' -and $service.StartType -match 'DELAYED') "TauTermService is delayed-auto start ($Label)" $service.StartType
    $reportedPid = [int]$service.ProcessId
    $processId = $reportedPid
    $processPath = Get-TauTermServiceProcessPath -ProcessId $reportedPid
    $runningServices = @(Get-Process -Name 'tauterm-service' -ErrorAction SilentlyContinue)
    if ((Normalize-PathText $processPath) -ine $expectedBinary) {
        $match = $runningServices | Where-Object { $_.Path -and (Normalize-PathText $_.Path) -ieq $expectedBinary } | Select-Object -First 1
        if ($null -ne $match) {
            $processId = $match.Id
            $processPath = $match.Path
        }
    }
    Add-Check 'info' "TauTermService process snapshot ($Label)" "scPid=$reportedPid resolvedPid=$processId path=$processPath"
    Assert-That ($processId -gt 0 -and (Normalize-PathText $processPath) -ieq $expectedBinary) "running TauTermService process is the installed tauterm-service.exe ($Label)" "pid=$processId path=$processPath (scPid=$reportedPid)"
    $script:Details["service-$Label"] = @{
        binaryPath = $service.BinaryPath
        startType = $service.StartType
        processId = $processId
        processPath = $processPath
    }
}

function Assert-Com0comOwned {
    param([string]$Label, [string]$InstallDir)
    $state = Get-Com0comState -InstalledDir $InstallDir
    Assert-That ($state.ServiceExists) "com0com driver service exists after install ($Label)"
    Assert-That ($state.ServiceStatus -eq 'RUNNING' -or $state.ServiceStatus -eq 'STOPPED') "com0com driver service is queryable ($Label)" $state.ServiceStatus
    Assert-That ($state.OwnerValue -eq 1) "com0com is marked TauTerm-owned (TauTermInstalled=1) ($Label)" "TauTermInstalled=$($state.OwnerValue)"
    Assert-That ($null -ne $state.ListExitCode -and $state.ListExitCode -eq 0 -and -not $state.ListTimedOut) "setupc list succeeds ($Label)" "exit=$($state.ListExitCode) timedOut=$($state.ListTimedOut)"
    Assert-That ($state.Pairs.Count -eq 0) "installer left no com0com port pairs behind ($Label)" ($state.Pairs -join ' | ')
    $script:Details["com0com-$Label"] = @{
        owner = $state.OwnerValue
        pairs = @($state.Pairs)
        setupc = $state.SetupcUsed
        listExitCode = $state.ListExitCode
    }
}

function Assert-PostUninstallCom0com {
    <# Shared by hosted and full modes. Ownership is always attributed by the journal; this assertion
       only records whether the product's uninstaller was expected to remove the driver. #>
    param([string]$Label, [bool]$OwnedBefore)
    $after = Get-Com0comState
    if ($after.ServiceExists) {
        if ($OwnedBefore) {
            Assert-That ($false) "TauTerm-owned com0com driver is removed on uninstall when no port pairs remain ($Label)" "service=$($after.ServiceStatus)"
        }
        Add-Check 'info' "uninstall kept a com0com driver whose ownership TauTerm never recorded ($Label)" "service=$($after.ServiceStatus); the ownership journal attributes the driver to this run's install and cleanup handles it under the shared ownership rules"
    }
    else {
        Assert-That ($null -eq $after.OwnerValue) "com0com ownership marker is gone after the driver is removed ($Label)" "TauTermInstalled=$($after.OwnerValue)"
        Add-Check 'info' "TauTerm-owned com0com driver is removed on uninstall when no port pairs remain ($Label)" 'driver service absent'
    }
}

function Copy-AppLogs {
    param([string]$Label, [string[]]$LogDirs, [long]$LaunchEpoch)
    $target = Join-Path $script:EvidenceDir "app-logs-$Label"
    New-Item -ItemType Directory -Force -Path $target | Out-Null
    $copied = 0
    foreach ($dir in $LogDirs) {
        if (-not (Test-Path -LiteralPath $dir)) { continue }
        foreach ($file in @(Get-ChildItem -LiteralPath $dir -File -Filter 'TauTerm_*.log' -ErrorAction SilentlyContinue)) {
            $mtime = ([DateTimeOffset]$file.LastWriteTimeUtc).ToUnixTimeMilliseconds()
            if ($mtime -ge ($LaunchEpoch - 2000)) {
                Copy-Item -LiteralPath $file.FullName -Destination (Join-Path $target $file.Name) -Force
                $copied += 1
            }
        }
    }
    return $copied
}

function Get-ProcessWindows {
    <# Enumerate top-level windows owned by a process. Process.MainWindowHandle is not usable for
       TauTerm: the single-instance plugin owns a visible layered helper window named
       `<identifier>-siw`, which .NET reports as the process main window even though it is a
       transparent tool window. The real application window is the visible top-level window
       titled `TauTerm`. #>
    param([int]$ProcessId)
    if (-not ('TauTermVerify.WindowProbe' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

namespace TauTermVerify {
    public sealed class WindowInfo {
        public long Handle;
        public string Title;
        public string ClassName;
        public bool Visible;
        public bool Responding;
    }

    public static class WindowProbe {
        private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
        [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
        [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowTextW(IntPtr hWnd, StringBuilder text, int maxCount);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassNameW(IntPtr hWnd, StringBuilder text, int maxCount);
        [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hWnd);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern bool PostMessageW(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")] private static extern IntPtr SendMessageTimeoutW(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out IntPtr result);

        public static List<WindowInfo> ForProcess(int processId) {
            var windows = new List<WindowInfo>();
            EnumWindows((hWnd, lParam) => {
                uint owner;
                GetWindowThreadProcessId(hWnd, out owner);
                if (owner == (uint)processId) {
                    var title = new StringBuilder(512);
                    GetWindowTextW(hWnd, title, title.Capacity);
                    var className = new StringBuilder(256);
                    GetClassNameW(hWnd, className, className.Capacity);
                    IntPtr result;
                    bool responding = SendMessageTimeoutW(hWnd, 0, IntPtr.Zero, IntPtr.Zero, 2, 1000, out result) != IntPtr.Zero;
                    windows.Add(new WindowInfo {
                        Handle = hWnd.ToInt64(),
                        Title = title.ToString(),
                        ClassName = className.ToString(),
                        Visible = IsWindowVisible(hWnd),
                        Responding = responding,
                    });
                }
                return true;
            }, IntPtr.Zero);
            return windows;
        }

        /// <summary>Post WM_CLOSE to one specific top-level window (0x0010).</summary>
        public static bool PostClose(long handle) {
            return PostMessageW(new IntPtr(handle), 0x0010, IntPtr.Zero, IntPtr.Zero);
        }
    }
}
'@
    }
    return @([TauTermVerify.WindowProbe]::ForProcess($ProcessId) | ForEach-Object {
        [pscustomobject]@{
            Handle = ('0x{0:X}' -f $_.Handle)
            HandleValue = [long]$_.Handle
            Title = $_.Title
            ClassName = $_.ClassName
            Visible = [bool]$_.Visible
            Responding = [bool]$_.Responding
        }
    })
}

function Get-VerifyLaunchedProcessIdentity {
    <# Capture PID + start time + image path right after Start-Process; this is the only identity a
       later cleanup may use to stop the process. #>
    param([Parameter(Mandatory = $true)]$Process, [string]$Executable)
    $processId = [int]$Process.Id
    $startTicks = [long]0
    try {
        $Process.Refresh()
        if (-not $Process.HasExited) { $startTicks = [long]$Process.StartTime.ToUniversalTime().Ticks }
    }
    catch { }
    if ($startTicks -le 0) {
        try { $startTicks = [long](Get-Process -Id $processId -ErrorAction Stop).StartTime.ToUniversalTime().Ticks } catch { }
    }
    if ($startTicks -le 0) {
        try {
            $cim = Get-CimInstance Win32_Process -Filter "ProcessId=$processId" -ErrorAction Stop
            if ($null -ne $cim) { $startTicks = [long]([DateTime]$cim.CreationDate).ToUniversalTime().Ticks }
        }
        catch { }
    }
    $path = ''
    try { $path = [string](Get-Process -Id $processId -ErrorAction Stop).Path } catch { }
    if (-not $path) { $path = $Executable }
    if ($startTicks -le 0) { throw "could not read the start time of launched process PID $processId; refusing to own an unidentifiable process" }
    return @{ Id = $processId; StartTimeUtcTicks = $startTicks; Path = $path; Name = 'tauterm' }
}

function Invoke-AppLaunchChecks {
    param([string]$Label, [string]$ExpectedVersion)
    $state = Get-InstalledState
    Assert-That ($null -ne $state) "launch ($Label): installation metadata is present"
    $installDir = $state.InstallDir
    $exe = Join-Path $installDir 'tauterm.exe'
    $logDirs = @(
        (Join-Path $installDir 'logs'),
        (Join-Path $env:APPDATA 'com.tauterm.desktop\logs'),
        (Join-Path $env:TEMP 'TauTerm\logs')
    )
    $crashDir = Join-Path $env:LOCALAPPDATA 'TauTerm\crash'
    $stdoutPath = Join-Path $script:EvidenceDir "app-$Label.stdout.txt"
    $stderrPath = Join-Path $script:EvidenceDir "app-$Label.stderr.txt"
    $beforeLaunch = Get-VerifyInventory -Purpose Observe
    $launchEpoch = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $process = Start-Process -FilePath $exe -WorkingDirectory $installDir -PassThru -RedirectStandardOutput $stdoutPath -RedirectStandardError $stderrPath
    $launchActionId = ''
    try {
        $identity = Get-VerifyLaunchedProcessIdentity -Process $process -Executable $exe
        $launchActionId = Add-OwnershipAction -Journal $script:Journal -Kind 'launch' -Label ("launch ({0})" -f $Label) -Outcome 'started' `
            -Detail @{ pid = $identity.Id; startTimeUtcTicks = $identity.StartTimeUtcTicks; exe = $exe } -Scenario $script:CurrentScenario -NowUtc (Get-UtcNowText)
        [void](Add-OwnedProcessResource -Journal $script:Journal -Process $identity -ActionId $launchActionId -Scenario $script:CurrentScenario -NowUtc (Get-UtcNowText))
    }
    catch {
        # The process was created by this run but could not be given an ownership identity. Stop
        # this exact Process object (never by name) before failing closed.
        try { if (-not $process.HasExited) { $process.Kill() } } catch { }
        throw
    }
    Update-VerifyJournalEvidence
    Write-Log "Launched $exe as PID $($process.Id) at epoch $launchEpoch ms (label $Label)."

    # Data roots created during launch are registered against the launch action as soon as they are
    # observable (baseline-absent + launch action + observation).
    [void](Sync-VerifyDataOwnership -ActionId $launchActionId -Scenario $script:CurrentScenario -BeforeInventory $beforeLaunch)
    $window = $null
    $deadline = [DateTime]::UtcNow.AddSeconds(60)
    while ([DateTime]::UtcNow -lt $deadline) {
        if ($process.HasExited) {
            [void](Sync-VerifyDataOwnership -ActionId $launchActionId -Scenario $script:CurrentScenario -BeforeInventory $beforeLaunch)
            $earlyStderr = ''
            if (Test-Path -LiteralPath $stderrPath) { $earlyStderr = (Get-Content -LiteralPath $stderrPath -Raw -ErrorAction SilentlyContinue) ?? '' }
            Stop-Gate "TauTerm process stays alive until its main window appears ($Label)" "exited early with code $($process.ExitCode); stderr: $($earlyStderr.Trim())"
        }
        $process.Refresh()
        $candidates = @(Get-ProcessWindows -ProcessId $process.Id)
        $main = $candidates | Where-Object { $_.Visible -and $_.Title -eq 'TauTerm' } | Select-Object -First 1
        if ($null -ne $main) {
            $window = [pscustomobject]@{
                Handle = $main.Handle
                HandleValue = $main.HandleValue
                Title = $main.Title
                Responding = $main.Responding
            }
            Add-Check 'info' "top-level windows for installed TauTerm ($Label)" (($candidates | ForEach-Object { "$($_.Title) [$($_.ClassName)] visible=$($_.Visible) responding=$($_.Responding)" }) -join '; ')
            [void](Sync-VerifyDataOwnership -ActionId $launchActionId -Scenario $script:CurrentScenario -BeforeInventory $beforeLaunch)
            break
        }
        Start-Sleep -Milliseconds 500
    }
    if ($null -eq $window) {
        [void](Sync-VerifyDataOwnership -ActionId $launchActionId -Scenario $script:CurrentScenario -BeforeInventory $beforeLaunch)
    }
    Assert-That ($null -ne $window) "main window appears for the installed TauTerm ($Label)" 'no main window with a title appeared within 60s'
    Assert-That ($window.Title -eq 'TauTerm') "main window title is TauTerm ($Label)" "title=$($window.Title) handle=$($window.Handle)"
    Assert-That (-not $process.HasExited -and $window.Responding) "TauTerm process is alive and responding after the main window appears ($Label)" "pid=$($process.Id) windowResponding=$($window.Responding) processResponding=$($process.Responding)"

    $nodeArguments = @(
        $script:NodeScript, 'verify-logs',
        '--expected-version', $ExpectedVersion,
        '--wait-seconds', '45',
        '--settle-seconds', '3',
        '--newer-than', "$launchEpoch",
        '--crash-dir', $crashDir,
        '--json-out', (Join-Path $script:EvidenceDir "logs-$Label.json"),
        '--label', $Label,
        '--extra-file', $stdoutPath,
        '--extra-file', $stderrPath
    )
    foreach ($dir in $logDirs) { $nodeArguments += @('--log-dir', $dir) }
    $logCheck = Invoke-Captured -FilePath $script:NodeExe -Arguments $nodeArguments -WorkingDirectory $script:RepoRoot -TimeoutSeconds 180
    foreach ($line in (($logCheck.StdOut + "`n" + $logCheck.StdErr) -split "`r?`n")) {
        if ($line.Trim()) { Write-Log "  $line" }
    }
    Assert-That ($logCheck.ExitCode -eq 0 -and -not $logCheck.TimedOut) "application logs report version $ExpectedVersion with no crash/fatal/panic markers or crash artifacts ($Label)" "verify-logs exit=$($logCheck.ExitCode)"
    $copied = Copy-AppLogs -Label $Label -LogDirs $logDirs -LaunchEpoch $launchEpoch
    Assert-That ($copied -gt 0) "captured application log file(s) for evidence ($Label)" "copied=$copied"

    [void](Sync-VerifyDataOwnership -ActionId $launchActionId -Scenario $script:CurrentScenario -BeforeInventory $beforeLaunch)
    Assert-That (-not $process.HasExited -and $window.Responding) "TauTerm process remains alive and responding after log verification ($Label)" "pid=$($process.Id) windowResponding=$($window.Responding)"
    $details = @{
        pid = $process.Id
        launchEpoch = $launchEpoch
        mainWindowHandle = $window.Handle
        mainWindowTitle = $window.Title
        logFilesCopied = $copied
    }
    $script:Details["launch-$Label"] = $details

    # Process.CloseMainWindow targets Process.MainWindowHandle, which is the single-instance helper
    # window, so post WM_CLOSE to the verified TauTerm window handle instead.
    $closed = [TauTermVerify.WindowProbe]::PostClose([long]$window.HandleValue)
    Assert-That ($closed -or $process.HasExited) "TauTerm main window accepts WM_CLOSE ($Label)" "PostMessage=$closed"
    $exited = $process.WaitForExit(30000)
    Assert-That ($exited) "TauTerm exits within 30s of closing its main window ($Label)" 'process still running 30s after WM_CLOSE'
    $noApp = Wait-Until {
        $remaining = @(Get-Process -Name 'tauterm' -ErrorAction SilentlyContinue)
        if ($remaining.Count -eq 0) { $true } else { $null }
    } -TimeoutSeconds 20
    Assert-That ([bool]$noApp) "no tauterm.exe process (including the crash helper) remains after quit ($Label)" ((@(Get-Process -Name 'tauterm' -ErrorAction SilentlyContinue) | ForEach-Object { $_.Id }) -join ',')
}

function Assert-UninstallCleanup {
    param([string]$Label, [string]$InstallDir, [switch]$ExpectProgramDataLedgerRetained)
    # The uninstaller copies itself to %TEMP% and the original process can exit before the real
    # cleanup finishes; the tree walk over WebView2 profile data also takes time on Server images.
    $installDirGone = Wait-Until { if (Test-Path -LiteralPath $InstallDir) { $null } else { $true } } -TimeoutSeconds 300
    if (-not $installDirGone) {
        $leftovers = @(Get-ChildItem -LiteralPath $InstallDir -Recurse -Force -ErrorAction SilentlyContinue |
            Select-Object -First 25 | ForEach-Object { $_.FullName.Substring($InstallDir.Length).TrimStart('\') })
        Write-Log ("install dir leftovers after 300s: " + ($leftovers -join ', '))
        $processes = @(Get-Process -Name 'tauterm', 'tauterm-service', 'setupc', 'tauterm-setupc', 'uninst' -ErrorAction SilentlyContinue |
            ForEach-Object { "$($_.ProcessName):$($_.Id)" })
        Write-Log ("processes at install-dir timeout: " + ($processes -join ', '))
    }
    Assert-That ([bool]$installDirGone) "install directory is removed after uninstall ($Label)" $InstallDir
    $registrationGone = Wait-Until {
        if ($null -eq (Get-InstalledState)) { $true } else { $null }
    } -TimeoutSeconds 90
    Assert-That ([bool]$registrationGone) "HKLM uninstall registration is removed after uninstall ($Label)"
    $serviceGone = Wait-Until {
        $snapshot = Get-ServiceSnapshot 'TauTermService'
        if ($snapshot.Exists) { $null } else { $true }
    } -TimeoutSeconds 60
    Assert-That ([bool]$serviceGone) "TauTermService is removed after uninstall ($Label)"
    $serviceProcesses = @(Get-Process -Name 'tauterm-service' -ErrorAction SilentlyContinue)
    Assert-That ($serviceProcesses.Count -eq 0) "no tauterm-service.exe process remains after uninstall ($Label)" (($serviceProcesses | ForEach-Object { $_.Id }) -join ',')
    $appProcesses = @(Get-Process -Name 'tauterm' -ErrorAction SilentlyContinue)
    Assert-That ($appProcesses.Count -eq 0) "no tauterm.exe process remains after uninstall ($Label)" (($appProcesses | ForEach-Object { $_.Id }) -join ',')
    $vaultGone = Wait-Until { if (Test-Path -LiteralPath (Join-Path $env:LOCALAPPDATA 'TauTerm')) { $null } else { $true } } -TimeoutSeconds 30
    Assert-That ([bool]$vaultGone) "%LOCALAPPDATA%\TauTerm (credential vault and crash artifacts) is removed by uninstall ($Label)" (Join-Path $env:LOCALAPPDATA 'TauTerm')
    $pathProbes = @(
        @{ Path = $script:DesktopShortcut; TimeoutSeconds = 60; Message = "desktop shortcut is removed after uninstall ($Label)" },
        @{ Path = (Join-Path $env:APPDATA 'com.tauterm.desktop'); TimeoutSeconds = 120; Message = "bundle-id application data is removed by silent uninstall ($Label)" },
        @{ Path = (Join-Path $env:LOCALAPPDATA 'com.tauterm.desktop'); TimeoutSeconds = 120; Message = "bundle-id application data is removed by silent uninstall ($Label)" },
        @{ Path = $script:InstallLocationKey; TimeoutSeconds = 90; Message = "HKLM\Software\TauTerm install-location key is removed by silent uninstall ($Label)" }
    )
    if ($ExpectProgramDataLedgerRetained) {
        # Scenario 2 retains the driver/marker because a port pair remains; the endpoint ledger is
        # part of that ownership evidence and must survive until ownership-driven cleanup runs.
        $retainedLedger = Join-Path $env:ProgramData 'TauTerm\virtual-port\com0com_state.json'
        Assert-That (Test-Path -LiteralPath $retainedLedger) "uninstall keeps the endpoint ownership ledger while the owned driver and pair remain ($Label)" $retainedLedger
    } else {
        $pathProbes = @(
            @{ Path = (Join-Path $env:ProgramData 'TauTerm'); TimeoutSeconds = 90; Message = "%ProgramData%\TauTerm is removed after the service exited ($Label)" }
        ) + $pathProbes
    }
    foreach ($pathProbe in $pathProbes) {
        $removed = Wait-Until {
            if (Test-Path -LiteralPath $pathProbe.Path) { $null } else { $true }
        } -TimeoutSeconds $pathProbe.TimeoutSeconds
        Assert-That ([bool]$removed) $pathProbe.Message $pathProbe.Path
    }
}

function Invoke-UninstallTauTerm {
    param([string]$Label, [string]$InstallDir)
    $uninstaller = Join-Path $InstallDir 'uninstall.exe'
    Assert-That (Test-Path -LiteralPath $uninstaller) "uninstaller exists before uninstall ($Label)" $uninstaller
    $result = Invoke-InstallerFile -Installer $uninstaller -Label $Label -Arguments @('/S')
    Assert-That ($result.ExitCode -eq 0 -and -not $result.TimedOut) "silent uninstall exits 0 ($Label)" "exit=$($result.ExitCode) timedOut=$($result.TimedOut)"
}

# ── Scenarios (hosted and full modes share preflight, journal, registration and cleanup) ───────

function Invoke-ScenarioThirdParty {
    Write-Log ''
    Write-Log '=== Scenario 1: a pre-existing third-party com0com installation is reused and preserved ==='
    $script:CurrentScenario = 'third-party'
    Assert-CleanEnvironment -Stage 'third-party' -UseStartupSnapshot

    Assert-That (Test-Path -LiteralPath (Join-Path $script:HarnessToolDir 'setupc.exe')) 'staging: a private copy of repository-bundled com0com setupc.exe is available' $script:HarnessToolDir
    $staged = Invoke-Setupc -Directory $script:HarnessToolDir -Arguments @('--silent', 'install', '0', '-', '-') -Name 'third-party-driver'
    $stageOutcome = if ($staged.TimedOut) { 'timeout' } elseif ($staged.ExitCode -eq 0) { 'succeeded' } else { 'failed' }
    $stageActionId = Add-OwnershipAction -Journal $script:Journal -Kind 'com0com-install' -Label 'stage third-party driver and pair' `
        -Outcome $stageOutcome -ExitCode ([int]$staged.ExitCode) -TimedOut ([bool]$staged.TimedOut) -Detail @{ arguments = 'install 0 - -'; toolDir = $script:HarnessToolDir } -Scenario 'third-party' -NowUtc (Get-UtcNowText)
    # Register whatever the staging action actually created even if it failed/timed out partially.
    $observe = Get-VerifyInventory -Purpose Observe
    [void](Register-Com0comResources -Journal $script:Journal -Inventory $observe -BeforeInventory $script:StartupSnapshot.Inventory -ActionId $stageActionId -ToolDir $script:HarnessToolDir -Scenario 'third-party' -NowUtc (Get-UtcNowText))
    Update-VerifyJournalEvidence
    Assert-That ($staged.ExitCode -eq 0 -and -not $staged.TimedOut) 'staging: third-party com0com driver and a port pair are installed' "exit=$($staged.ExitCode) stderr=$($staged.StdErr.Trim())"
    $before = Get-Com0comState
    Assert-That ($before.ServiceExists) 'staging: com0com driver service exists before TauTerm install'
    Assert-That ($null -eq $before.OwnerValue) 'staging: staged com0com is unowned (no TauTermInstalled marker)' "TauTermInstalled=$($before.OwnerValue)"
    Assert-That ($before.Pairs.Count -gt 0) 'staging: staged third-party port pair is listed' ($before.Pairs -join ' | ')
    $beforeEndpoints = Get-Com0comPairEndpoints -Pairs $before.Pairs

    $installed = Install-TauTerm -Installer $CurrentInstaller -Label 'third-party-install' -ExpectedVersion $CurrentVersion
    Assert-InstalledVersion -Label 'third-party-install' -ExpectedVersion $CurrentVersion
    Assert-TauTermService -Label 'third-party-install' -InstallDir $installed.InstallDir
    [void](Sync-VerifyInstallDataOwnership)
    $afterInstall = Get-Com0comState -InstalledDir $installed.InstallDir
    Assert-That ($afterInstall.ServiceExists) 'installer leaves the third-party com0com driver installed'
    Assert-That ($null -eq $afterInstall.OwnerValue) 'installer does not claim ownership of the existing third-party com0com driver' "TauTermInstalled=$($afterInstall.OwnerValue)"
    $afterInstallEndpoints = Get-Com0comPairEndpoints -Pairs $afterInstall.Pairs
    Assert-That (($afterInstallEndpoints -join ',') -eq ($beforeEndpoints -join ',')) 'installer leaves the third-party port pair(ies) untouched' "before=$($beforeEndpoints -join ',') after=$($afterInstallEndpoints -join ',')"

    Invoke-UninstallTauTerm -Label 'third-party-uninstall' -InstallDir $installed.InstallDir
    Assert-UninstallCleanup -Label 'third-party-uninstall' -InstallDir $installed.InstallDir
    $afterUninstall = Get-Com0comState
    Assert-That ($afterUninstall.ServiceExists) 'uninstall preserves the third-party com0com driver'
    Assert-That ($null -eq $afterUninstall.OwnerValue) 'uninstall leaves no TauTerm ownership marker on the third-party driver' "TauTermInstalled=$($afterUninstall.OwnerValue)"
    $afterUninstallEndpoints = Get-Com0comPairEndpoints -Pairs $afterUninstall.Pairs
    Assert-That (($afterUninstallEndpoints -join ',') -eq ($beforeEndpoints -join ',')) 'uninstall preserves the third-party port pair(ies)' "before=$($beforeEndpoints -join ',') after=$($afterUninstallEndpoints -join ',')"

    Write-Log 'Cleaning up the test-staged third-party com0com installation through the ownership journal...'
    $cleanup = Complete-VerifyScenario -Stage 'third-party-cleanup'
    $pairRemovedOp = @($cleanup.Operations | Where-Object { $_.CleanupType -eq 'remove-pair' -and $_.Outcome -eq 'removed' })
    $driverRemovedOp = @($cleanup.Operations | Where-Object { $_.CleanupType -eq 'uninstall-driver' -and $_.Outcome -eq 'removed' })
    Assert-That ($pairRemovedOp.Count -ge 1 -and $driverRemovedOp.Count -eq 1) 'cleanup (third-party): the owned pair and staged driver were removed via ownership-driven cleanup' ("pairOps=$($pairRemovedOp.Count) driverOps=$($driverRemovedOp.Count)")
    Write-Log 'Scenario 1 passed.'
}

function Invoke-ScenarioOwnedPair {
    Write-Log ''
    Write-Log '=== Scenario 2: TauTerm-owned com0com driver with a remaining port pair is preserved on uninstall ==='
    $script:CurrentScenario = 'owned-pair'
    Assert-CleanEnvironment -Stage 'owned-pair'

    $installed = Install-TauTerm -Installer $CurrentInstaller -Label 'owned-pair-install' -ExpectedVersion $CurrentVersion
    Assert-InstalledVersion -Label 'owned-pair-install' -ExpectedVersion $CurrentVersion
    Assert-TauTermService -Label 'owned-pair-install' -InstallDir $installed.InstallDir
    [void](Sync-VerifyInstallDataOwnership)
    Assert-Com0comOwned -Label 'owned-pair-install' -InstallDir $installed.InstallDir

    $beforePairCreate = Get-VerifyInventory -Purpose Observe
    $created = Invoke-Setupc -Directory $installed.InstallDir -Arguments @('--silent', 'install', '0', '-', '-') -Name 'owned-pair-create'
    $pairOutcome = if ($created.TimedOut) { 'timeout' } elseif ($created.ExitCode -eq 0) { 'succeeded' } else { 'failed' }
    $pairActionId = Add-OwnershipAction -Journal $script:Journal -Kind 'com0com-create-pair' -Label 'create port pair through installed setupc' `
        -Outcome $pairOutcome -ExitCode ([int]$created.ExitCode) -TimedOut ([bool]$created.TimedOut) -Detail @{ arguments = 'install 0 - -'; setupc = (Join-Path $installed.InstallDir 'setupc.exe') } -Scenario 'owned-pair' -NowUtc (Get-UtcNowText)
    # Register whatever the pair-creation action actually created even if it failed/timed out partially.
    $pairObservation = Get-VerifyInventory -Purpose Observe
    [void](Register-Com0comResources -Journal $script:Journal -Inventory $pairObservation -BeforeInventory $beforePairCreate -ActionId $pairActionId -ToolDir $script:HarnessToolDir -Scenario 'owned-pair' -NowUtc (Get-UtcNowText))
    Update-VerifyJournalEvidence
    Assert-That ($created.ExitCode -eq 0 -and -not $created.TimedOut) 'staging: a port pair is created through the installed setupc.exe' "exit=$($created.ExitCode) stderr=$($created.StdErr.Trim())"
    $withPair = Get-Com0comState -InstalledDir $installed.InstallDir
    Assert-That ($withPair.Pairs.Count -gt 0) 'staging: setupc list reports the created port pair' ($withPair.Pairs -join ' | ')
    $pairEndpoints = Get-Com0comPairEndpoints -Pairs $withPair.Pairs
    $script:Details['owned-pair'] = @{ endpoints = @($pairEndpoints); pairLines = @($withPair.Pairs) }

    # This scenario creates its pair with setupc directly, so TauTerm never writes the ledger
    # itself. Plant a valid empty-ledger canary so the post-uninstall assertion proves the
    # uninstaller preserved the protected state directory while the driver/pair/marker remain.
    $retainedLedgerPath = Join-Path $env:ProgramData 'TauTerm\virtual-port\com0com_state.json'
    Assert-That (Test-Path -LiteralPath (Split-Path -Parent $retainedLedgerPath)) 'staging: protected virtual-port state directory exists before owned-pair uninstall' $retainedLedgerPath
    Set-Content -LiteralPath $retainedLedgerPath -Value '{"schema_version":2,"owned_endpoints":[]}' -Encoding utf8
    Assert-That (Test-Path -LiteralPath $retainedLedgerPath) 'staging: endpoint ownership ledger canary exists before owned-pair uninstall' $retainedLedgerPath

    # Keep a private copy of the installed com0com toolset: uninstall removes the install directory,
    # but the driver and pair must survive and this harness has to clean them up afterwards.
    Copy-VerifyInstalledCom0comTools -InstallDir $installed.InstallDir

    Invoke-UninstallTauTerm -Label 'owned-pair-uninstall' -InstallDir $installed.InstallDir
    Assert-UninstallCleanup -Label 'owned-pair-uninstall' -InstallDir $installed.InstallDir -ExpectProgramDataLedgerRetained
    $left = Get-Com0comState
    Assert-That ($left.ServiceExists) 'uninstall keeps the TauTerm-owned com0com driver while a port pair remains'
    Assert-That ($left.OwnerValue -eq 1) 'uninstall keeps the TauTermInstalled ownership marker while a port pair keeps the shared driver installed' "TauTermInstalled=$($left.OwnerValue)"
    $leftEndpoints = Get-Com0comPairEndpoints -Pairs $left.Pairs
    Assert-That (($leftEndpoints -join ',') -eq ($pairEndpoints -join ',')) 'uninstall keeps the existing port pair' "before=$($pairEndpoints -join ',') after=$($leftEndpoints -join ',')"

    Write-Log 'Cleaning up the driver and pair kept by the uninstaller through the ownership journal...'
    $cleanup = Complete-VerifyScenario -Stage 'owned-pair-cleanup'
    $pairRemovedOp = @($cleanup.Operations | Where-Object { $_.CleanupType -eq 'remove-pair' -and $_.Outcome -eq 'removed' })
    $driverRemovedOp = @($cleanup.Operations | Where-Object { $_.CleanupType -eq 'uninstall-driver' -and $_.Outcome -eq 'removed' })
    Assert-That ($pairRemovedOp.Count -ge 1 -and $driverRemovedOp.Count -eq 1) 'cleanup (owned-pair): the owned pair and kept driver were removed via ownership-driven cleanup' ("pairOps=$($pairRemovedOp.Count) driverOps=$($driverRemovedOp.Count)")
    Assert-That (-not (Test-Path -LiteralPath (Join-Path $env:ProgramData 'TauTerm'))) 'cleanup (owned-pair): the retained endpoint ledger is removed after the kept pair/driver cleanup'
    Write-Log 'Scenario 2 passed.'
}

function Invoke-ScenarioUpgrade {
    Write-Log ''
    Write-Log "=== Scenario 3: upgrade from published $PreviousVersion to $CurrentVersion, then full uninstall cleanup ==="
    $script:CurrentScenario = 'upgrade'
    Assert-CleanEnvironment -Stage 'upgrade'

    $previous = Install-TauTerm -Installer $PreviousInstaller -Label 'previous-install' -ExpectedVersion $PreviousVersion
    Assert-InstalledVersion -Label 'previous-install' -ExpectedVersion $PreviousVersion
    Assert-TauTermService -Label 'previous-install' -InstallDir $previous.InstallDir
    [void](Sync-VerifyInstallDataOwnership)
    Assert-Com0comOwned -Label 'previous-install' -InstallDir $previous.InstallDir
    Invoke-AppLaunchChecks -Label 'previous' -ExpectedVersion $PreviousVersion

    Write-Log "Upgrading: installing $CurrentVersion over $PreviousVersion..."
    $upgraded = Install-TauTerm -Installer $CurrentInstaller -Label 'upgrade-install' -ExpectedVersion $CurrentVersion
    Assert-InstalledVersion -Label 'upgrade-install' -ExpectedVersion $CurrentVersion
    Assert-That ((Normalize-PathText $previous.InstallDir) -ieq (Normalize-PathText $upgraded.InstallDir)) 'upgrade keeps the same per-machine install directory' $upgraded.InstallDir
    Assert-TauTermService -Label 'upgrade-install' -InstallDir $upgraded.InstallDir
    [void](Sync-VerifyInstallDataOwnership)
    Assert-That ((Get-RegValue $script:Com0comDriverKey 'TauTermInstalled') -eq 1) 'upgrade preserves the com0com ownership marker' "TauTermInstalled=$(Get-RegValue $script:Com0comDriverKey 'TauTermInstalled')"
    Assert-Com0comOwned -Label 'upgrade-install' -InstallDir $upgraded.InstallDir
    Invoke-AppLaunchChecks -Label 'upgraded' -ExpectedVersion $CurrentVersion

    $crashDir = Join-Path $env:LOCALAPPDATA 'TauTerm\crash'
    Assert-That (Test-Path -LiteralPath $crashDir) 'launch created %LOCALAPPDATA%\TauTerm\crash' $crashDir
    $crashFiles = @(Get-ChildItem -LiteralPath $crashDir -Force -File -ErrorAction SilentlyContinue)
    Assert-That ($crashFiles.Count -eq 0) 'crash diagnostics directory is empty after the clean launches' (($crashFiles | ForEach-Object { $_.Name }) -join ', ')

    # Plant canaries for the uninstall cleanup contracts that cannot be produced without driving the
    # release GUI. They are created by this run after a read-only observation, so the ownership
    # journal covers them if the product uninstaller fails to remove them.
    $beforeCanary = Get-VerifyInventory -Purpose Observe
    $canaryActionId = Add-OwnershipAction -Journal $script:Journal -Kind 'canary-plant' -Label 'plant uninstall canaries' -Outcome 'succeeded' -ExitCode 0 -Detail @{ label = 'upgrade' } -Scenario 'upgrade' -NowUtc (Get-UtcNowText)
    $vaultFile = Join-Path $env:LOCALAPPDATA 'TauTerm\TauTerm\data\credentials.vault.json'
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $vaultFile) | Out-Null
    Set-Content -LiteralPath $vaultFile -Value '{"canary":"tauterm-package-verify-vault"}' -Encoding utf8
    Assert-That (Test-Path -LiteralPath $vaultFile) 'canary: vault file exists under %LOCALAPPDATA%\TauTerm before uninstall' $vaultFile
    $ledgerDir = Join-Path $env:ProgramData 'TauTerm\virtual-port'
    Assert-That (Test-Path -LiteralPath $ledgerDir) 'service created %ProgramData%\TauTerm\virtual-port during startup' $ledgerDir
    $ledgerFile = Join-Path $ledgerDir 'com0com_state.json'
    $ledgerBackup = Join-Path $ledgerDir 'com0com_state.json.20260101T000000Z.bak'
    Set-Content -LiteralPath $ledgerFile -Value '{"schema_version":2,"owned_endpoints":[]}' -Encoding utf8
    Set-Content -LiteralPath $ledgerBackup -Value 'canary backup' -Encoding utf8
    Assert-That ((Test-Path -LiteralPath $ledgerFile) -and (Test-Path -LiteralPath $ledgerBackup)) 'canary: endpoint ledger and backup exist before uninstall' $ledgerDir
    $bundleDataCanaries = @()
    foreach ($bundleDataDir in @((Join-Path $env:APPDATA 'com.tauterm.desktop'), (Join-Path $env:LOCALAPPDATA 'com.tauterm.desktop'))) {
        New-Item -ItemType Directory -Force -Path $bundleDataDir | Out-Null
        $canary = Join-Path $bundleDataDir 'package-verify-canary.txt'
        Set-Content -LiteralPath $canary -Value 'tauterm package verification canary' -Encoding utf8
        Assert-That (Test-Path -LiteralPath $canary) 'canary: bundle-id application data exists before uninstall' $canary
        $bundleDataCanaries += $canary
    }
    $script:Details['bundleIdCanaries'] = @($bundleDataCanaries)
    $canaryInventory = Get-VerifyInventory -Purpose Observe
    [void](Register-OwnedDataResources -Journal $script:Journal -Inventory $canaryInventory -BeforeInventory $beforeCanary -ActionId $canaryActionId -Scenario 'upgrade' -NowUtc (Get-UtcNowText))
    Update-VerifyJournalEvidence

    Invoke-UninstallTauTerm -Label 'upgrade-uninstall' -InstallDir $upgraded.InstallDir
    Assert-UninstallCleanup -Label 'upgrade-uninstall' -InstallDir $upgraded.InstallDir
    Assert-PostUninstallCom0com -Label 'upgrade-uninstall' -OwnedBefore $true
    $after = Get-Com0comState
    Assert-That ($null -eq $after.OwnerValue) 'com0com ownership marker is gone after the driver is removed' "TauTermInstalled=$($after.OwnerValue)"
    Assert-That (-not (Test-Path -LiteralPath $ledgerFile)) 'uninstall removes the endpoint ownership ledger' $ledgerFile
    Assert-That (-not (Test-Path -LiteralPath $ledgerBackup)) 'uninstall removes ledger backup files' $ledgerBackup
    Assert-That (-not (Test-Path -LiteralPath $ledgerDir)) 'uninstall removes the emptied virtual-port directory' $ledgerDir
    Assert-That (-not (Test-Path -LiteralPath (Join-Path $env:ProgramData 'TauTerm'))) 'uninstall removes the emptied ProgramData\TauTerm root'
    Assert-That (-not (Test-Path -LiteralPath $vaultFile)) 'uninstall removes the vault canary under %LOCALAPPDATA%\TauTerm' $vaultFile
    Assert-That (-not (Test-Path -LiteralPath (Join-Path $env:LOCALAPPDATA 'TauTerm'))) '%LOCALAPPDATA%\TauTerm (vault and crash artifacts) is removed' (Join-Path $env:LOCALAPPDATA 'TauTerm')

    # Journal cleanup reconciles leftovers the uninstaller does not know about (for example TEMP
    # crash/log directories created during launch) and then asserts a fresh read-only baseline.
    [void](Complete-VerifyScenario -Stage 'upgrade-cleanup')
    Write-Log 'Scenario 3 passed.'
}

function Invoke-ScenarioHostedCurrent {
    <# Install the current package, launch it, plant cleanup canaries, uninstall and assert the
       cleanup contract. Upgrade and third-party-preservation scenarios are excluded because the
       hosted Server image cannot run the published baseline installer or complete setupc; ownership
       rules, preflight and cleanup are identical to full mode. #>
    Write-Log ''
    Write-Log "=== Hosted lifecycle: install current $CurrentVersion, launch, uninstall cleanup ==="
    Write-Log 'Hosted Server image: upgrade from the published baseline and driver-ownership scenarios are not run; see TESTING.md.'
    $script:CurrentScenario = 'hosted'
    Assert-CleanEnvironment -Stage 'hosted'

    $installed = Install-TauTerm -Installer $CurrentInstaller -Label 'hosted-install' -ExpectedVersion $CurrentVersion
    Assert-InstalledVersion -Label 'hosted-install' -ExpectedVersion $CurrentVersion
    Assert-TauTermService -Label 'hosted-install' -InstallDir $installed.InstallDir
    [void](Sync-VerifyInstallDataOwnership)
    Invoke-AppLaunchChecks -Label 'hosted' -ExpectedVersion $CurrentVersion

    $driverBefore = Get-Com0comState -InstalledDir $installed.InstallDir
    Add-Check 'info' 'hosted: com0com state before uninstall' "service=$($driverBefore.ServiceExists) owner=$($driverBefore.OwnerValue) pairs=$($driverBefore.Pairs.Count)"
    $ownedBefore = ($null -ne $driverBefore.OwnerValue) -and ([string]$driverBefore.OwnerValue -eq '1')

    # Plant canaries for the data the uninstaller must remove even when the service never created the
    # files (the Server image may not complete the com0com driver transaction).
    $beforeCanary = Get-VerifyInventory -Purpose Observe
    $canaryActionId = Add-OwnershipAction -Journal $script:Journal -Kind 'canary-plant' -Label 'plant hosted cleanup canaries' -Outcome 'succeeded' -ExitCode 0 -Detail @{ label = 'hosted' } -Scenario 'hosted' -NowUtc (Get-UtcNowText)
    $vaultFile = Join-Path $env:LOCALAPPDATA 'TauTerm\TauTerm\data\credentials.vault.json'
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $vaultFile) | Out-Null
    Set-Content -LiteralPath $vaultFile -Value '{"canary":"tauterm-package-verify-vault"}' -Encoding utf8
    $ledgerDir = Join-Path $env:ProgramData 'TauTerm\virtual-port'
    New-Item -ItemType Directory -Force -Path $ledgerDir | Out-Null
    $ledgerFile = Join-Path $ledgerDir 'com0com_state.json'
    $ledgerBackup = Join-Path $ledgerDir 'com0com_state.json.20260101T000000Z.bak'
    Set-Content -LiteralPath $ledgerFile -Value '{"schema_version":2,"owned_endpoints":[]}' -Encoding utf8
    Set-Content -LiteralPath $ledgerBackup -Value 'canary backup' -Encoding utf8
    $bundleDataCanaries = @()
    foreach ($bundleDataDir in @((Join-Path $env:APPDATA 'com.tauterm.desktop'), (Join-Path $env:LOCALAPPDATA 'com.tauterm.desktop'))) {
        New-Item -ItemType Directory -Force -Path $bundleDataDir | Out-Null
        Set-Content -LiteralPath (Join-Path $bundleDataDir 'package-verification-canary.txt') -Value 'canary' -Encoding utf8
        $bundleDataCanaries += $bundleDataDir
    }
    Assert-That ((Test-Path -LiteralPath $vaultFile) -and (Test-Path -LiteralPath $ledgerFile) -and (Test-Path -LiteralPath $ledgerBackup)) 'hosted: vault and endpoint-ledger canaries exist before uninstall' $ledgerDir
    $canaryInventory = Get-VerifyInventory -Purpose Observe
    [void](Register-OwnedDataResources -Journal $script:Journal -Inventory $canaryInventory -BeforeInventory $beforeCanary -ActionId $canaryActionId -Scenario 'hosted' -NowUtc (Get-UtcNowText))
    Update-VerifyJournalEvidence

    Invoke-UninstallTauTerm -Label 'hosted-uninstall' -InstallDir $installed.InstallDir
    Assert-UninstallCleanup -Label 'hosted-uninstall' -InstallDir $installed.InstallDir
    foreach ($bundleDataDir in $bundleDataCanaries) {
        Assert-That (-not (Test-Path -LiteralPath $bundleDataDir)) "bundle-id canary directory is removed by silent uninstall ($bundleDataDir)"
    }
    Assert-PostUninstallCom0com -Label 'hosted-uninstall' -OwnedBefore $ownedBefore

    [void](Complete-VerifyScenario -Stage 'hosted-cleanup')
    Write-Log 'Hosted lifecycle scenario passed.'
}

# ── Summary and self-test ─────────────────────────────────────────────────────────────────────

function Write-Summary {
    $totals = [ordered]@{ pass = 0; fail = 0; info = 0 }
    foreach ($check in $script:Checks) { $totals[$check.Status] += 1 }
    if ($null -ne $script:Journal) {
        try { $script:Details['ownershipJournal'] = Get-OwnershipJournalSummary -Journal $script:Journal } catch { }
    }
    $script:Details['cleanupRuns'] = @($script:CleanupResults | ForEach-Object {
            [ordered]@{
                scenario = $_.Scenario
                ok = $_.Ok
                attempted = $_.Attempted
                cleaned = $_.Cleaned
                alreadyAbsent = $_.AlreadyAbsent
                retained = $_.Retained
                failed = $_.Failed
                failures = @($_.Failures)
                operations = @($_.Operations)
            }
        })
    $script:Details['cleanup'] = [ordered]@{
        runs = @($script:CleanupResults).Count
        attempted = @($script:CleanupResults | Measure-Object -Property Attempted -Sum).Sum
        failed = @($script:CleanupResults | Measure-Object -Property Failed -Sum).Sum
        retained = @($script:CleanupResults | Measure-Object -Property Retained -Sum).Sum
    }
    $summary = [ordered]@{
        platform = 'windows'
        generatedAt = [DateTime]::UtcNow.ToString('o')
        ok = ($totals.fail -eq 0)
        totals = $totals
        failures = @($script:Failures)
        checks = @($script:Checks)
        details = $script:Details
    }
    $summaryPath = Join-Path $script:EvidenceDir 'summary.json'
    $summary | ConvertTo-Json -Depth 16 | Set-Content -LiteralPath $summaryPath -Encoding utf8
    Write-Log ''
    Write-Log ("Windows package verification {0}: {1} pass, {2} fail, {3} info." -f $(if ($summary.ok) { 'PASSED' } else { 'FAILED' }), $totals.pass, $totals.fail, $totals.info)
    if (-not $summary.ok) {
        foreach ($failure in $script:Failures) { Write-Log "FAILED: $failure" }
    }
}

function Invoke-SelfTest {
    <# Pure helper checks plus the isolated ownership simulation (fake host + temp dirs only).
       No service, registry, package manager, real desktop or real install is touched. #>
    $script:SelfTestFailures = 0
    $script:SelfTestChecks = 0
    function Check-Self {
        param([string]$Name, [bool]$Condition)
        $script:SelfTestChecks += 1
        if ($Condition) { Write-Host "ok - $Name" }
        else {
            $script:SelfTestFailures += 1
            Write-Host "not ok - $Name" -ForegroundColor Red
        }
    }
    Check-Self 'versionsMatch exact' (Test-VersionMatches '0.6.16' '0.6.16')
    Check-Self 'versionsMatch v-prefix' (Test-VersionMatches 'v0.6.16' '0.6.16')
    Check-Self 'versionsMatch four-part zero build' (Test-VersionMatches '0.6.16.0' '0.6.16')
    Check-Self 'versionsMatch prerelease' (Test-VersionMatches '0.6.16-rc.1' '0.6.16-rc.1')
    Check-Self 'versionsMatch rejects non-zero build' (-not (Test-VersionMatches '0.6.16.4' '0.6.16'))
    Check-Self 'versionsMatch rejects different patch' (-not (Test-VersionMatches '0.6.17' '0.6.16'))
    Check-Self 'versionsMatch rejects stable vs prerelease' (-not (Test-VersionMatches '0.6.16-rc.1' '0.6.16'))
    Check-Self 'versionsMatch rejects surrounding text' (-not (Test-VersionMatches 'TauTerm 0.6.16' '0.6.16'))
    Check-Self 'versionsMatch rejects empty' (-not (Test-VersionMatches '' '0.6.16'))
    Check-Self 'Normalize-PathText strips quotes and trailing slash' ((Normalize-PathText '"C:\Program Files\TauTerm\"') -ieq 'C:\Program Files\TauTerm')
    Check-Self 'Get-Prop returns null for a missing property under StrictMode' ($null -eq (Get-Prop ([pscustomobject]@{ a = 1 }) 'missing'))
    Check-Self 'Get-Prop reads an existing property' ((Get-Prop ([pscustomobject]@{ a = 1 }) 'a') -eq 1)
    $pairs = @('CNCA0 PortName=COM#', 'CNCB0 PortName=COM#', 'CNCA1 PortName=COM3')
    Check-Self 'pair endpoints split on whitespace and sort' (((Get-Com0comPairEndpoints -Pairs $pairs) -join ',') -eq 'CNCA0,CNCA1,CNCB0')
    Check-Self 'empty pair list yields no endpoints' (@(Get-Com0comPairEndpoints -Pairs @()).Count -eq 0)

    # Pure ownership state-machine checks (in-memory only; no host probes or mutations).
    $dataProbeIds = @('programdata-tauterm', 'localappdata-tauterm', 'appdata-bundle-id', 'localappdata-bundle-id', 'appdata-tauterm', 'localappdata-com-tauterm', 'temp-tauterm')
    $cleanInventory = @{
        ProbeErrors = @{}
        UninstallRegistration = $null
        InstallDirectoryExists = $false
        InstallLocationKeyExists = $false
        DesktopShortcutExists = $false
        TauTermService = @{ Exists = $false; Name = 'TauTermService'; Status = 'missing'; BinaryPath = ''; StartType = ''; ProcessId = 0 }
        Com0com = @{ ServiceExists = $false; ServiceStatus = 'missing'; BinaryPath = ''; DriverKeyExists = $false; OwnerValue = $null; Pairs = @(); PairsQueryOk = $true; PairsError = '' }
        Processes = @()
        DataPaths = @($dataProbeIds | ForEach-Object { @{ Id = $_; Path = ('C:\sim\' + $_); Exists = $false } })
        TempCrashDirs = @()
    }
    $cleanSnapshot = ConvertTo-OwnershipSnapshot -Inventory $cleanInventory -Context @{} -NowUtc '2026-01-01T00:00:00Z'
    $cleanDecision = Get-OwnershipPreflightDecision -Snapshot $cleanSnapshot
    Check-Self 'ownership preflight accepts a clean, fully observed inventory' ($cleanDecision.Ok -and $cleanDecision.ProbeCount -eq 18)
    $dirtySnapshot = New-OwnershipSnapshot -Probes @(New-OwnershipProbe -Id 'install-directory' -Label 'install directory' -State 'present' -Detail 'existing directory') -CapturedAtUtc '2026-01-01T00:00:00Z'
    $dirtyDecision = Get-OwnershipPreflightDecision -Snapshot $dirtySnapshot
    Check-Self 'ownership preflight refuses existing state with zero destructive operations' ((-not $dirtyDecision.Ok) -and ($dirtyDecision.Existing -contains 'install-directory') -and $dirtyDecision.DestructiveOperations -eq 0)
    $emptyDecision = Get-OwnershipPreflightDecision -Snapshot (New-OwnershipSnapshot -Probes @())
    Check-Self 'ownership preflight treats uncaptured probes as indeterminate' ((-not $emptyDecision.Ok) -and $emptyDecision.Missing.Count -eq 18)
    $pairIdentities = @(Get-OwnershipPairIdentities -Pairs @('CNCB0 PortName=COM#', 'CNCA0 PortName=COM#', 'CNCA2 PortName=COM7'))
    $bus0 = @($pairIdentities | Where-Object { $_.BusIndex -eq 0 } | Select-Object -First 1)
    Check-Self 'pair identities group CNCA/CNCB lines by bus' ($pairIdentities.Count -eq 2 -and $bus0.Count -eq 1 -and $bus0[0].Lines.Count -eq 2 -and (($bus0[0].Endpoints | Sort-Object) -join ',') -eq 'CNCA0,CNCB0')
    Check-Self 'safe removal path accepts an owned TauTerm directory' (Test-OwnershipRemovalPathSafe -Path 'C:\Program Files\TauTerm')
    Check-Self 'safe removal path rejects drive/system roots' (-not (Test-OwnershipRemovalPathSafe -Path 'C:\Windows') -and -not (Test-OwnershipRemovalPathSafe -Path 'C:\'))
    Check-Self 'safe removal path rejects relative and wildcard paths' (-not (Test-OwnershipRemovalPathSafe -Path 'relative\path') -and -not (Test-OwnershipRemovalPathSafe -Path 'C:\Temp\TauTerm*'))
    Check-Self 'cleanup strategy mapping is explicit for every adapter operation' `
        ((Get-OwnershipCleanupOperationName -CleanupType 'remove-path') -eq 'RemovePath' -and (Get-OwnershipCleanupOperationName -CleanupType 'uninstall-driver') -eq 'UninstallDriver' -and (Get-OwnershipCleanupOperationName -CleanupType 'stop-process') -eq 'StopProcess')

    $simScript = Join-Path $PSScriptRoot 'test-windows-verify-ownership.ps1'
    $simPassed = $false
    if (-not (Test-Path -LiteralPath $simScript)) {
        Write-Host 'not ok - isolated ownership simulation script exists' -ForegroundColor Red
        $script:SelfTestFailures += 1
    }
    else {
        $pwshExe = 'pwsh'
        $localPwsh = Join-Path $PSHOME $(if ([System.IO.Path]::DirectorySeparatorChar -eq '\') { 'pwsh.exe' } else { 'pwsh' })
        if (Test-Path -LiteralPath $localPwsh) { $pwshExe = $localPwsh }
        Write-Host 'Running isolated ownership simulation (in-memory fake host + temp directories)...'
        $simOutput = @(& $pwshExe -NoProfile -File $simScript 2>&1 | ForEach-Object { [string]$_ })
        $simExit = $LASTEXITCODE
        $simSummaryLine = @($simOutput | Where-Object { $_ -match '^Ownership simulation:' }) | Select-Object -Last 1
        if ($simExit -eq 0) {
            $simPassed = $true
            Write-Host ("ok - isolated ownership simulation ({0})" -f $simSummaryLine)
        }
        else {
            Write-Host 'not ok - isolated ownership simulation' -ForegroundColor Red
            $simOutput | Select-Object -Last 30 | ForEach-Object { Write-Host "  $_" }
            $script:SelfTestFailures += 1
        }
    }
    if ($script:SelfTestFailures -gt 0) {
        Write-Host "PowerShell self-test FAILED ($($script:SelfTestFailures) failure(s))." -ForegroundColor Red
        exit 1
    }
    Write-Host ("PowerShell self-test passed ({0} pure checks + isolated ownership simulation)." -f $script:SelfTestChecks)
    exit 0
}

# ── Main ──────────────────────────────────────────────────────────────────────────────────────
if ($SelfTest) { Invoke-SelfTest }

New-Item -ItemType Directory -Force -Path $script:EvidenceDir | Out-Null
[System.IO.File]::WriteAllText($script:TranscriptPath, '', [System.Text.UTF8Encoding]::new($false))

$exitCode = 1
try {
    $versionPattern = '^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$'
    if ($CurrentVersion -notmatch $versionPattern) { throw "CurrentVersion is not a release version: $CurrentVersion" }
    if ($PreviousVersion -notmatch $versionPattern) { throw "PreviousVersion is not a release version: $PreviousVersion" }
    $package = Get-Content -LiteralPath (Join-Path $script:RepoRoot 'package.json') -Raw | ConvertFrom-Json
    if ([string]$package.version -ne $CurrentVersion) { throw "CurrentVersion $CurrentVersion does not match package.json version $($package.version)." }
    if ($PreviousVersion -eq $CurrentVersion) { throw 'The upgrade baseline must be older than the current version.' }

    $nodeCommand = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $nodeCommand) { throw 'node is not available on PATH.' }
    $script:NodeExe = $nodeCommand.Source
    if (-not (Test-Path -LiteralPath $script:NodeScript)) { throw "Verifier helper not found: $($script:NodeScript)" }
    if (-not (Test-Path -LiteralPath (Join-Path $script:RepoCom0comDir 'setupc.exe'))) { throw "Repository com0com payload is missing: $($script:RepoCom0comDir)" }

    $os = Get-CimInstance Win32_OperatingSystem
    $webview = Get-RegValue 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}' 'pv'
    $script:Details['host'] = @{
        osCaption = [string](Get-Prop $os 'Caption')
        osVersion = [string](Get-Prop $os 'Version')
        osBuild = [string](Get-Prop $os 'BuildNumber')
        is64Bit = [Environment]::Is64BitOperatingSystem
        powershell = $PSVersionTable.PSVersion.ToString()
        webview2 = $(if ($webview) { [string]$webview } else { 'unknown' })
        user = [Environment]::UserName
        elevated = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    }

    Write-Log 'TauTerm Windows package verification (read-only preflight + ownership journal)'
    Write-Log ("Current installer: {0} (version {1})" -f $CurrentInstaller, $CurrentVersion)
    Write-Log ("Previous installer: {0} (version {1})" -f $PreviousInstaller, $PreviousVersion)
    Write-Log ("Host: {0} {1} build {2}; PowerShell {3}; WebView2 {4}; elevated={5}" -f $script:Details.host.osCaption, $script:Details.host.osVersion, $script:Details.host.osBuild, $script:Details.host.powershell, $script:Details.host.webview2, $script:Details.host.elevated)
    Assert-That ([bool]$script:Details.host.elevated) 'verifier runs elevated (required to install the per-machine package and driver)' 'not elevated'

    Assert-That (Test-Path -LiteralPath $CurrentInstaller) 'current installer exists' $CurrentInstaller
    Assert-That (Test-Path -LiteralPath $PreviousInstaller) 'previous published installer exists' $PreviousInstaller
    Assert-That ((Split-Path -Leaf $CurrentInstaller) -match [regex]::Escape($CurrentVersion)) 'current installer file name carries the package version' (Split-Path -Leaf $CurrentInstaller)
    Assert-That ((Split-Path -Leaf $PreviousInstaller) -match [regex]::Escape($PreviousVersion)) 'previous installer file name carries its release version' (Split-Path -Leaf $PreviousInstaller)

    # ── Read-only preflight. Nothing below this block runs unless the host was clean and fully
    #    observable. A refusal never creates the work directory and never enters cleanup. ──
    $script:StartupSnapshot = Get-VerifyPreflightSnapshot
    [void](Save-VerifyJson -Name 'startup-snapshot.json' -Object $script:StartupSnapshot)
    $preflight = Get-OwnershipPreflightDecision -Snapshot $script:StartupSnapshot
    [void](Save-VerifyJson -Name 'preflight-decision.json' -Object $preflight)
    $script:Details['preflight'] = [ordered]@{
        ok = $preflight.Ok
        capturedAtUtc = $preflight.SnapshotCapturedAtUtc
        existing = @($preflight.Existing)
        indeterminate = @($preflight.Indeterminate)
        missing = @($preflight.Missing)
        refusalReasons = @($preflight.RefusalReasons)
        destructiveOperations = $preflight.DestructiveOperations
        snapshotFile = 'startup-snapshot.json'
    }
    if (-not $preflight.Ok) {
        $reasonText = ($preflight.RefusalReasons -join '; ')
        Write-Log ("Preflight refused: existing or indeterminate state was observed. The run stops here, preserves the machine state and performs no cleanup. {0}" -f $reasonText)
        Stop-Gate 'preflight: environment is clean and fully observable before installation (read-only)' $reasonText
    }
    $script:PreflightPassed = $true
    $runId = 'windows-verify-' + [Guid]::NewGuid().ToString('N')
    $script:Journal = New-OwnershipJournal -Snapshot $script:StartupSnapshot -RunId $runId -NowUtc (Get-UtcNowText)
    $script:OwnershipAdapter = New-VerifyOwnershipAdapter
    [void](New-VerifyWorkDirectory)
    Update-VerifyJournalEvidence
    Write-Log ("Preflight passed (read-only, {0} probes). Ownership journal {1} initialized; work dir: {2}" -f $preflight.ProbeCount, $runId, $script:WorkDir)

    if ($HostedLifecycleOnly) {
        Invoke-ScenarioHostedCurrent
    }
    else {
        Invoke-ScenarioThirdParty
        Invoke-ScenarioOwnedPair
        Invoke-ScenarioUpgrade
    }

    $exitCode = if ($script:Failures.Count -eq 0) { 0 } else { 1 }
}
catch {
    $caught = $_
    $message = $caught.Exception.Message
    # Preserve the original failure before cleanup runs; cleanup must never replace this record.
    $script:PrimaryFailure = [pscustomobject]@{
        message = $message
        gateStopped = [bool]$script:GateStopped
        capturedAtUtc = Get-UtcNowText
        scriptStackTrace = [string]$caught.ScriptStackTrace
        position = [string]$caught.InvocationInfo.PositionMessage
    }
    $script:Details['primaryFailure'] = $script:PrimaryFailure
    if ($script:GateStopped) {
        Write-Log "Stopped at failed assertion: $message"
    }
    else {
        Add-Check 'fail' 'unexpected verifier error' $message
        Write-Log ($caught | Out-String)
    }
    $exitCode = 1
}
finally {
    # Ownership-driven teardown only. Preflight refusals have no journal, so this block does nothing
    # for them. Cleanup errors are captured as checks without throwing over the original failure.
    if ($script:PreflightPassed -and $null -ne $script:Journal) {
        try {
            [void](Invoke-VerifyOwnershipCleanup -Scenario '' -Reason 'verifier teardown')
        }
        catch {
            $cleanupCrash = $_.Exception.Message
            Write-Log ("Cleanup error (original failure preserved): {0}" -f $cleanupCrash)
            try { Add-Check 'fail' 'cleanup: verifier teardown crashed' $cleanupCrash } catch { }
            try { $script:Details['cleanupCrash'] = @{ message = $cleanupCrash; primaryFailure = $script:PrimaryFailure; stack = [string]$_.ScriptStackTrace } } catch { }
        }
        Update-VerifyJournalEvidence
    }
    if ($script:WorkDir -and (Test-Path -LiteralPath $script:WorkDir)) {
        try { Remove-Item -LiteralPath $script:WorkDir -Recurse -Force -ErrorAction SilentlyContinue } catch { Write-Log ("Work dir cleanup failed: {0}" -f $_.Exception.Message) }
    }
    try { Write-Summary } catch { Write-Host "Failed to write summary: $($_.Exception.Message)" }
}
exit $exitCode
