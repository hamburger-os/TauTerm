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
    port pair is created with the installed setupc.exe. Uninstall must keep the shared driver and
    the pair, and clear only the ownership marker.

  Scenario 3 - upgrade from the previous published release + full uninstall cleanup
    Install the previous release, launch it and assert its startup banner; install the current
    installer over it; launch the upgraded app; assert version metadata, window, logs and absence
    of crash artifacts; plant vault and endpoint-ledger canaries; uninstall; assert the install
    directory, service, owned driver (no pairs), ledger files, %ProgramData%\TauTerm,
    %LOCALAPPDATA%\TauTerm (vault/crash), desktop shortcut and uninstall registration are gone.

Every assertion fails closed. The script refuses to run unless TAUTERM_PACKAGE_VERIFY=1 AND
GITHUB_ACTIONS=true are set by the hosted workflow: it installs and uninstalls TauTerm and may
install/uninstall the com0com driver. NEVER run it on a developer machine.

.NOTES
Requires: administrator (GitHub-hosted runners run elevated), Node.js on PATH, 7-Zip not required.
The process is intentionally self-contained: log/marker parsing is delegated to
`node scripts/verify-installed-package.mjs verify-logs` so the same rules are unit-tested locally.

`-SelfTest` runs the pure PowerShell helpers (version matching, path normalisation, com0com pair
parsing) without installing anything and exits. It is safe to run on any machine; the lifecycle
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
$script:RunningApp = $null
$script:RunningAppLabel = ''
$script:RepoRoot = (Resolve-Path -LiteralPath $RepoRoot).Path
$script:EvidenceDir = if ($EvidenceDir) { [System.IO.Path]::GetFullPath($EvidenceDir) } else { '' }
$script:TranscriptPath = if ($script:EvidenceDir) { Join-Path $script:EvidenceDir 'verify.log' } else { '' }
$script:WorkDir = ''
$script:NodeExe = ''
$script:NodeScript = Join-Path $script:RepoRoot 'scripts/verify-installed-package.mjs'
$script:RepoCom0comDir = Join-Path $script:RepoRoot 'resources/com0com/x64'
$script:InstallDirDefault = Join-Path $env:ProgramFiles 'TauTerm'

$script:Scenarios = @()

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

function Get-InstalledState {
    $key = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\TauTerm'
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

function Get-ServiceSnapshot {
    param([string]$Name)
    $query = Invoke-Captured -FilePath 'sc.exe' -Arguments @('query', $Name) -TimeoutSeconds 30
    if ($query.ExitCode -ne 0) {
        return [pscustomobject]@{ Name = $Name; Exists = $false; Status = 'missing'; BinaryPath = ''; StartType = ''; ProcessId = 0 }
    }
    $status = 'unknown'
    if ($query.StdOut -match 'STATE\s*:\s*\d+\s+(\w+)') { $status = $Matches[1] }
    $processId = 0
    if ($query.StdOut -match 'PID\s*:\s*(\d+)') { $processId = [int]$Matches[1] }
    $qc = Invoke-Captured -FilePath 'sc.exe' -Arguments @('qc', $Name) -TimeoutSeconds 30
    $binaryPath = ''
    if ($qc.StdOut -match 'BINARY_PATH_NAME\s*:\s*(.+)') { $binaryPath = $Matches[1].Trim() }
    $startType = ''
    if ($qc.StdOut -match 'START_TYPE\s*:\s*(.+)') { $startType = $Matches[1].Trim() }
    return [pscustomobject]@{
        Name = $Name
        Exists = $true
        Status = $status
        BinaryPath = $binaryPath
        StartType = $startType
        ProcessId = $processId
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
        $ownerValue = Get-RegValue 'HKLM:\SYSTEM\CurrentControlSet\Services\com0com' 'TauTermInstalled'
    }
    $pairs = @()
    $listExit = $null
    $listError = ''
    $setupcUsed = ''
    if ($service.Exists) {
        $listing = Get-SetupcState -PreferredDir $InstalledDir
        $pairs = $listing.Pairs
        $listExit = $listing.ExitCode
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

function Get-TauTermUserDataPaths {
    $paths = @(
        (Join-Path $env:LOCALAPPDATA 'TauTerm'),
        (Join-Path $env:APPDATA 'com.tauterm.desktop'),
        (Join-Path $env:LOCALAPPDATA 'com.tauterm.desktop'),
        (Join-Path $env:APPDATA 'TauTerm'),
        (Join-Path $env:LOCALAPPDATA 'com.TauTerm.TauTerm'),
        (Join-Path $env:TEMP 'TauTerm')
    )
    $paths += @(Get-ChildItem -Path $env:TEMP -Directory -Filter 'TauTerm-crash-*' -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })
    return $paths
}

function Remove-TestPath {
    param([string]$Path)
    if (Test-Path -LiteralPath $Path) {
        Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Reset-TestState {
    <# Remove only TauTerm-owned leftovers created by earlier verification scenarios. #>
    param([string]$Stage)
    foreach ($path in Get-TauTermUserDataPaths) {
        if (Test-Path -LiteralPath $path) {
            Write-Log "Cleaning test-owned user data: $path"
            Remove-TestPath $path
        }
    }
    if (Test-Path -LiteralPath 'HKLM:\Software\TauTerm') {
        Write-Log 'Cleaning test-owned HKLM:\Software\TauTerm key'
        Remove-Item -LiteralPath 'HKLM:\Software\TauTerm' -Recurse -Force -ErrorAction SilentlyContinue
    }
    $desktopShortcut = Join-Path ([Environment]::GetFolderPath('CommonDesktopDirectory')) 'TauTerm.lnk'
    if (Test-Path -LiteralPath $desktopShortcut) { Remove-TestPath $desktopShortcut }
    if (Test-Path -LiteralPath (Join-Path $env:ProgramData 'TauTerm')) {
        Write-Log "Cleaning test-owned $(Join-Path $env:ProgramData 'TauTerm')"
        Remove-TestPath (Join-Path $env:ProgramData 'TauTerm')
    }
    $script:Details["reset-$Stage"] = @{ cleaned = $true }
}

function Assert-CleanBaseline {
    param([string]$Stage)
    $state = Get-InstalledState
    Assert-That ($null -eq $state) "baseline ($Stage): no TauTerm uninstall registration exists"
    Assert-That (-not (Test-Path -LiteralPath $script:InstallDirDefault)) "baseline ($Stage): $($script:InstallDirDefault) is absent" $script:InstallDirDefault
    Assert-That (-not (Get-ServiceSnapshot 'TauTermService').Exists) "baseline ($Stage): TauTermService is absent"
    Assert-That (-not (Get-ServiceSnapshot 'com0com').Exists) "baseline ($Stage): com0com driver service is absent"
    Assert-That (-not (Test-Path -LiteralPath (Join-Path $env:ProgramData 'TauTerm'))) "baseline ($Stage): ProgramData\TauTerm is absent"
    Assert-That (-not (Test-Path -LiteralPath (Join-Path $env:LOCALAPPDATA 'TauTerm'))) "baseline ($Stage): LOCALAPPDATA\TauTerm is absent"
    $desktopShortcut = Join-Path ([Environment]::GetFolderPath('CommonDesktopDirectory')) 'TauTerm.lnk'
    Assert-That (-not (Test-Path -LiteralPath $desktopShortcut)) "baseline ($Stage): desktop shortcut is absent"
    Reset-TestState -Stage $Stage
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
    $result = Invoke-InstallerFile -Installer $Installer -Label $Label -Arguments @('/S')
    Assert-That ($result.ExitCode -eq 0 -and -not $result.TimedOut) "silent install exits 0 ($Label)" "exit=$($result.ExitCode) timedOut=$($result.TimedOut)"
    $state = Wait-Until { Get-InstalledState } -TimeoutSeconds 30
    Assert-That ($null -ne $state) "install writes the HKLM uninstall registration ($Label)"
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
    $desktopShortcut = Join-Path ([Environment]::GetFolderPath('CommonDesktopDirectory')) 'TauTerm.lnk'
    Assert-That (Test-Path -LiteralPath $desktopShortcut) "silent install creates the desktop shortcut ($Label)" $desktopShortcut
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
    # The native TRDP helper is a separate CMake-built executable with no Tauri version resource;
    # its metadata is recorded for evidence but is not expected to carry the app version.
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
    # The PID printed by `sc query` is advisory: Server images were observed reporting RUNNING
    # with PID 0 while the real tauterm-service.exe process was alive. Verify the live process
    # by image path (preferring the reported PID, otherwise the unique running service image).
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
    Assert-That ($null -ne $state.ListExitCode -and $state.ListExitCode -eq 0 -and -not $state.TimedOut) "setupc list succeeds ($Label)" "exit=$($state.ListExitCode)"
    Assert-That ($state.Pairs.Count -eq 0) "installer left no com0com port pairs behind ($Label)" ($state.Pairs -join ' | ')
    $script:Details["com0com-$Label"] = @{
        owner = $state.OwnerValue
        pairs = @($state.Pairs)
        setupc = $state.SetupcUsed
        listExitCode = $state.ListExitCode
    }
}

function Assert-NoDriver {
    param([string]$Label)
    $state = Get-Com0comState
    Assert-That (-not $state.ServiceExists) "com0com driver service is absent ($Label)" $state.ServiceStatus
    Assert-That ($null -eq $state.OwnerValue) "com0com TauTermInstalled ownership marker is absent ($Label)" "TauTermInstalled=$($state.OwnerValue)"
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
    $launchEpoch = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $process = Start-Process -FilePath $exe -WorkingDirectory $installDir -PassThru -RedirectStandardOutput $stdoutPath -RedirectStandardError $stderrPath
    $script:RunningApp = $process
    $script:RunningAppLabel = $Label
    Write-Log "Launched $exe as PID $($process.Id) at epoch $launchEpoch ms (label $Label)."

    $window = $null
    $deadline = [DateTime]::UtcNow.AddSeconds(60)
    while ([DateTime]::UtcNow -lt $deadline) {
        if ($process.HasExited) {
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
            break
        }
        Start-Sleep -Milliseconds 500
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
    $script:RunningApp = $null
    $script:RunningAppLabel = ''
}

function Assert-UninstallCleanup {
    param([string]$Label, [string]$InstallDir)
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
    # The generated template can remove $INSTDIR just before it deletes the HKLM uninstall key,
    # and the real cleanup continues asynchronously in the %TEMP% copy after the launcher exits.
    # Do not treat "install dir gone" as proof that the registry cleanup has finished.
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
    foreach ($pathProbe in @(
        @{ Path = (Join-Path $env:ProgramData 'TauTerm'); TimeoutSeconds = 90; Message = "%ProgramData%\TauTerm is removed after the service exited ($Label)" },
        @{ Path = (Join-Path ([Environment]::GetFolderPath('CommonDesktopDirectory')) 'TauTerm.lnk'); TimeoutSeconds = 60; Message = "desktop shortcut is removed after uninstall ($Label)" },
        @{ Path = (Join-Path $env:APPDATA 'com.tauterm.desktop'); TimeoutSeconds = 120; Message = "bundle-id application data is removed by silent uninstall ($Label)" },
        @{ Path = (Join-Path $env:LOCALAPPDATA 'com.tauterm.desktop'); TimeoutSeconds = 120; Message = "bundle-id application data is removed by silent uninstall ($Label)" },
        @{ Path = 'HKLM:\Software\TauTerm'; TimeoutSeconds = 90; Message = "HKLM\Software\TauTerm install-location key is removed by silent uninstall ($Label)" }
    )) {
        # The real uninstaller keeps running in its %TEMP% copy after the launcher returns.
        # POSTUNINSTALL removes the vault, ProgramData ledger, bundle-id data and the install
        # location key in sequence after the registry uninstall entry, so each observation must
        # wait for the asynchronous cleanup rather than sampling one instant.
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

function Invoke-ScenarioThirdParty {
    Write-Log ''
    Write-Log '=== Scenario 1: a pre-existing third-party com0com installation is reused and preserved ==='
    Assert-CleanBaseline -Stage 'third-party'

    $stageDir = Join-Path $script:WorkDir 'third-party-com0com'
    New-Item -ItemType Directory -Force -Path $stageDir | Out-Null
    Assert-That (Test-Path -LiteralPath (Join-Path $script:RepoCom0comDir 'setupc.exe')) 'staging: repository-bundled com0com setupc.exe is available' $script:RepoCom0comDir
    Copy-Item -Path (Join-Path $script:RepoCom0comDir '*') -Destination $stageDir -Recurse -Force

    $staged = Invoke-Setupc -Directory $stageDir -Arguments @('--silent', 'install', '0', '-', '-') -Name 'third-party-driver'
    Assert-That ($staged.ExitCode -eq 0 -and -not $staged.TimedOut) 'staging: third-party com0com driver and a port pair are installed' "exit=$($staged.ExitCode) stderr=$($staged.StdErr.Trim())"
    $before = Get-Com0comState
    Assert-That ($before.ServiceExists) 'staging: com0com driver service exists before TauTerm install'
    Assert-That ($null -eq $before.OwnerValue) 'staging: staged com0com is unowned (no TauTermInstalled marker)' "TauTermInstalled=$($before.OwnerValue)"
    Assert-That ($before.Pairs.Count -gt 0) 'staging: staged third-party port pair is listed' ($before.Pairs -join ' | ')
    $beforeEndpoints = Get-Com0comPairEndpoints -Pairs $before.Pairs

    $installed = Install-TauTerm -Installer $CurrentInstaller -Label 'third-party-install' -ExpectedVersion $CurrentVersion
    Assert-InstalledVersion -Label 'third-party-install' -ExpectedVersion $CurrentVersion
    Assert-TauTermService -Label 'third-party-install' -InstallDir $installed.InstallDir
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

    Write-Log 'Cleaning up the test-staged third-party com0com installation...'
    $removedPair = Invoke-Setupc -Directory $stageDir -Arguments @('--silent', 'remove', '0') -Name 'third-party-remove-pair'
    Assert-That ($removedPair.ExitCode -eq 0 -and -not $removedPair.TimedOut) 'cleanup: staged third-party port pair is removed' "exit=$($removedPair.ExitCode)"
    $removedDriver = Invoke-Setupc -Directory $stageDir -Arguments @('--silent', 'uninstall') -Name 'third-party-remove-driver'
    Assert-That ($removedDriver.ExitCode -eq 0 -and -not $removedDriver.TimedOut) 'cleanup: staged third-party com0com driver is removed' "exit=$($removedDriver.ExitCode)"
    $driverGone = Wait-Until { if ((Get-ServiceSnapshot 'com0com').Exists) { $null } else { $true } } -TimeoutSeconds 60
    Assert-That ([bool]$driverGone) 'cleanup: com0com driver service is gone after the test cleanup'
    Write-Log 'Scenario 1 passed.'
}

function Invoke-ScenarioOwnedPair {
    Write-Log ''
    Write-Log '=== Scenario 2: TauTerm-owned com0com driver with a remaining port pair is preserved on uninstall ==='
    Reset-TestState -Stage 'owned-pair'
    Assert-CleanBaseline -Stage 'owned-pair'

    $installed = Install-TauTerm -Installer $CurrentInstaller -Label 'owned-pair-install' -ExpectedVersion $CurrentVersion
    Assert-InstalledVersion -Label 'owned-pair-install' -ExpectedVersion $CurrentVersion
    Assert-TauTermService -Label 'owned-pair-install' -InstallDir $installed.InstallDir
    Assert-Com0comOwned -Label 'owned-pair-install' -InstallDir $installed.InstallDir

    $created = Invoke-Setupc -Directory $installed.InstallDir -Arguments @('--silent', 'install', '0', '-', '-') -Name 'owned-pair-create'
    Assert-That ($created.ExitCode -eq 0 -and -not $created.TimedOut) 'staging: a port pair is created through the installed setupc.exe' "exit=$($created.ExitCode) stderr=$($created.StdErr.Trim())"
    $withPair = Get-Com0comState -InstalledDir $installed.InstallDir
    Assert-That ($withPair.Pairs.Count -gt 0) 'staging: setupc list reports the created port pair' ($withPair.Pairs -join ' | ')
    $pairEndpoints = Get-Com0comPairEndpoints -Pairs $withPair.Pairs
    $script:Details['owned-pair'] = @{ endpoints = @($pairEndpoints); pairLines = @($withPair.Pairs) }

    # Keep a copy of the com0com toolset: uninstall removes the install directory, but the driver
    # and pair must survive and this harness has to clean them up afterwards.
    $toolDir = Join-Path $script:WorkDir 'com0com-tools'
    New-Item -ItemType Directory -Force -Path $toolDir | Out-Null
    foreach ($name in @('setupc.exe', 'setup.dll', 'com0com.sys', 'com0com.inf', 'com0com.cat', 'cncport.inf', 'comport.inf')) {
        Copy-Item -LiteralPath (Join-Path $installed.InstallDir $name) -Destination (Join-Path $toolDir $name) -Force
    }

    Invoke-UninstallTauTerm -Label 'owned-pair-uninstall' -InstallDir $installed.InstallDir
    Assert-UninstallCleanup -Label 'owned-pair-uninstall' -InstallDir $installed.InstallDir
    $left = Get-Com0comState
    Assert-That ($left.ServiceExists) 'uninstall keeps the TauTerm-owned com0com driver while a port pair remains'
    Assert-That ($null -eq $left.OwnerValue) 'uninstall clears the TauTermInstalled ownership marker when keeping the driver' "TauTermInstalled=$($left.OwnerValue)"
    $leftEndpoints = Get-Com0comPairEndpoints -Pairs $left.Pairs
    Assert-That (($leftEndpoints -join ',') -eq ($pairEndpoints -join ',')) 'uninstall keeps the existing port pair' "before=$($pairEndpoints -join ',') after=$($leftEndpoints -join ',')"

    Write-Log 'Cleaning up the driver and pair kept by the uninstaller...'
    $removedPair = Invoke-Setupc -Directory $toolDir -Arguments @('--silent', 'remove', '0') -Name 'owned-pair-remove-pair'
    Assert-That ($removedPair.ExitCode -eq 0 -and -not $removedPair.TimedOut) 'cleanup: kept port pair is removed by the harness' "exit=$($removedPair.ExitCode)"
    $removedDriver = Invoke-Setupc -Directory $toolDir -Arguments @('--silent', 'uninstall') -Name 'owned-pair-remove-driver'
    Assert-That ($removedDriver.ExitCode -eq 0 -and -not $removedDriver.TimedOut) 'cleanup: kept com0com driver is removed by the harness' "exit=$($removedDriver.ExitCode)"
    $driverGone = Wait-Until { if ((Get-ServiceSnapshot 'com0com').Exists) { $null } else { $true } } -TimeoutSeconds 60
    Assert-That ([bool]$driverGone) 'cleanup: com0com driver service is gone after the test cleanup'
    Assert-CleanBaseline -Stage 'owned-pair-cleanup'
    Write-Log 'Scenario 2 passed.'
}

function Invoke-ScenarioUpgrade {
    Write-Log ''
    Write-Log "=== Scenario 3: upgrade from published $PreviousVersion to $CurrentVersion, then full uninstall cleanup ==="
    Reset-TestState -Stage 'upgrade'
    Assert-CleanBaseline -Stage 'upgrade'

    $previous = Install-TauTerm -Installer $PreviousInstaller -Label 'previous-install' -ExpectedVersion $PreviousVersion
    Assert-InstalledVersion -Label 'previous-install' -ExpectedVersion $PreviousVersion
    Assert-TauTermService -Label 'previous-install' -InstallDir $previous.InstallDir
    Assert-Com0comOwned -Label 'previous-install' -InstallDir $previous.InstallDir
    Invoke-AppLaunchChecks -Label 'previous' -ExpectedVersion $PreviousVersion

    Write-Log "Upgrading: installing $CurrentVersion over $PreviousVersion..."
    $upgraded = Install-TauTerm -Installer $CurrentInstaller -Label 'upgrade-install' -ExpectedVersion $CurrentVersion
    Assert-InstalledVersion -Label 'upgrade-install' -ExpectedVersion $CurrentVersion
    Assert-That ((Normalize-PathText $previous.InstallDir) -ieq (Normalize-PathText $upgraded.InstallDir)) 'upgrade keeps the same per-machine install directory' $upgraded.InstallDir
    Assert-TauTermService -Label 'upgrade-install' -InstallDir $upgraded.InstallDir
    Assert-That ((Get-RegValue 'HKLM:\SYSTEM\CurrentControlSet\Services\com0com' 'TauTermInstalled') -eq 1) 'upgrade preserves the com0com ownership marker' "TauTermInstalled=$(Get-RegValue 'HKLM:\SYSTEM\CurrentControlSet\Services\com0com' 'TauTermInstalled')"
    Assert-Com0comOwned -Label 'upgrade-install' -InstallDir $upgraded.InstallDir
    Invoke-AppLaunchChecks -Label 'upgraded' -ExpectedVersion $CurrentVersion

    $crashDir = Join-Path $env:LOCALAPPDATA 'TauTerm\crash'
    Assert-That (Test-Path -LiteralPath $crashDir) 'launch created %LOCALAPPDATA%\TauTerm\crash' $crashDir
    $crashFiles = @(Get-ChildItem -LiteralPath $crashDir -Force -File -ErrorAction SilentlyContinue)
    Assert-That ($crashFiles.Count -eq 0) 'crash diagnostics directory is empty after the clean launches' (($crashFiles | ForEach-Object { $_.Name }) -join ', ')

    # Plant canaries for the two uninstall cleanup contracts that cannot be produced without
    # driving the release GUI: the encrypted vault under %LOCALAPPDATA%\TauTerm and the endpoint
    # ownership ledger (plus a backup) under %ProgramData%\TauTerm\virtual-port.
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

    # Silent uninstall has no "delete app data" checkbox and the hooks default it to "delete".
    # Seed both bundle-id data directories with canaries so their removal is actually observed.
    $bundleDataCanaries = @()
    foreach ($bundleDataDir in @((Join-Path $env:APPDATA 'com.tauterm.desktop'), (Join-Path $env:LOCALAPPDATA 'com.tauterm.desktop'))) {
        New-Item -ItemType Directory -Force -Path $bundleDataDir | Out-Null
        $canary = Join-Path $bundleDataDir 'package-verify-canary.txt'
        Set-Content -LiteralPath $canary -Value 'tauterm package verification canary' -Encoding utf8
        Assert-That (Test-Path -LiteralPath $canary) 'canary: bundle-id application data exists before uninstall' $canary
        $bundleDataCanaries += $canary
    }
    $script:Details['bundleIdCanaries'] = @($bundleDataCanaries)

    Invoke-UninstallTauTerm -Label 'upgrade-uninstall' -InstallDir $upgraded.InstallDir
    Assert-UninstallCleanup -Label 'upgrade-uninstall' -InstallDir $upgraded.InstallDir

    $after = Get-Com0comState
    Assert-That (-not $after.ServiceExists) 'TauTerm-owned com0com driver is removed on uninstall when no port pairs remain' "service=$($after.ServiceStatus)"
    Assert-That ($null -eq $after.OwnerValue) 'com0com ownership marker is gone after the driver is removed' "TauTermInstalled=$($after.OwnerValue)"
    Assert-That (-not (Test-Path -LiteralPath $ledgerFile)) 'uninstall removes the endpoint ownership ledger' $ledgerFile
    Assert-That (-not (Test-Path -LiteralPath $ledgerBackup)) 'uninstall removes ledger backup files' $ledgerBackup
    Assert-That (-not (Test-Path -LiteralPath $ledgerDir)) 'uninstall removes the emptied virtual-port directory' $ledgerDir
    Assert-That (-not (Test-Path -LiteralPath (Join-Path $env:ProgramData 'TauTerm'))) 'uninstall removes the emptied ProgramData\TauTerm root'
    Assert-That (-not (Test-Path -LiteralPath $vaultFile)) 'uninstall removes the vault canary under %LOCALAPPDATA%\TauTerm' $vaultFile
    Assert-That (-not (Test-Path -LiteralPath (Join-Path $env:LOCALAPPDATA 'TauTerm'))) '%LOCALAPPDATA%\TauTerm (vault and crash artifacts) is removed' (Join-Path $env:LOCALAPPDATA 'TauTerm')
    Reset-TestState -Stage 'upgrade-cleanup'
    Assert-CleanBaseline -Stage 'upgrade-cleanup'
    Write-Log 'Scenario 3 passed.'
}

function Invoke-BestEffortCleanup {
    if ($script:RunningApp -and -not $script:RunningApp.HasExited) {
        try { Stop-Process -Id $script:RunningApp.Id -Force -ErrorAction SilentlyContinue } catch { }
        Write-Log "Cleanup: stopped leftover TauTerm process $($script:RunningApp.Id) ($($script:RunningAppLabel))."
    }
    foreach ($name in @('tauterm', 'tauterm-service')) {
        foreach ($process in @(Get-Process -Name $name -ErrorAction SilentlyContinue)) {
            try { Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue } catch { }
            Write-Log "Cleanup: stopped leftover $name process $($process.Id)."
        }
    }
    $state = Get-InstalledState
    if ($null -ne $state -and (Test-Path -LiteralPath (Join-Path $state.InstallDir 'uninstall.exe'))) {
        Write-Log 'Cleanup: a failed scenario left TauTerm installed; running the silent uninstaller.'
        try {
            [void](Invoke-Captured -FilePath (Join-Path $state.InstallDir 'uninstall.exe') -Arguments @('/S') -TimeoutSeconds 300)
            [void](Wait-Until { if (Test-Path -LiteralPath $state.InstallDir) { $null } else { $true } } -TimeoutSeconds 60)
        }
        catch { Write-Log "Cleanup: best-effort uninstall failed: $($_.Exception.Message)" }
    }
    if (Test-Path -LiteralPath $script:InstallDirDefault) {
        Write-Log 'Cleanup: install directory remains after uninstall; removing test-owned leftovers.'
        try {
            Remove-Item -LiteralPath $script:InstallDirDefault -Recurse -Force -ErrorAction SilentlyContinue
        }
        catch { Write-Log "Cleanup: removing leftover install directory failed: $($_.Exception.Message)" }
    }
    if ((Get-ServiceSnapshot 'com0com').Exists) {
        # The baseline assertion guarantees this driver was created by this verification run.
        Write-Log 'Cleanup: removing the test-created com0com driver and any test port pair.'
        $dirs = @()
        if ($null -ne $state) { $dirs += $state.InstallDir }
        $dirs += (Join-Path $script:WorkDir 'com0com-tools')
        $dirs += $script:RepoCom0comDir
        $cleanupDir = $null
        foreach ($dir in $dirs) {
            if ($dir -and (Test-Path -LiteralPath (Join-Path $dir 'setupc.exe'))) { $cleanupDir = $dir; break }
        }
        if ($cleanupDir) {
            try {
                [void](Invoke-Captured -FilePath (Join-Path $cleanupDir 'setupc.exe') -Arguments @('--silent', 'remove', '0') -WorkingDirectory $cleanupDir -TimeoutSeconds 120)
                [void](Invoke-Captured -FilePath (Join-Path $cleanupDir 'setupc.exe') -Arguments @('--silent', 'uninstall') -WorkingDirectory $cleanupDir -TimeoutSeconds 180)
            }
            catch { Write-Log "Cleanup: best-effort com0com removal failed: $($_.Exception.Message)" }
        }
        else { Write-Log 'Cleanup: no setupc.exe available to remove the test-created com0com driver.' }
    }
    try { Reset-TestState -Stage 'final-cleanup' } catch { Write-Log "Cleanup: best-effort user data cleanup failed: $($_.Exception.Message)" }
}

function Invoke-ScenarioHostedCurrent {
    <# Install the current package, launch it, plant cleanup canaries, uninstall and assert the
       cleanup contract. Driver-ownership and baseline-upgrade scenarios are excluded because the
       hosted Server image cannot run the published baseline installer or complete setupc. #>
    Write-Log ''
    Write-Log "=== Hosted lifecycle: install current $CurrentVersion, launch, uninstall cleanup ==="
    Write-Log 'Hosted Server image: upgrade from the published baseline and driver-ownership scenarios are not run; see TESTING.md.'
    Reset-TestState -Stage 'hosted'
    Assert-CleanBaseline -Stage 'hosted'

    $installed = Install-TauTerm -Installer $CurrentInstaller -Label 'hosted-install' -ExpectedVersion $CurrentVersion
    Assert-InstalledVersion -Label 'hosted-install' -ExpectedVersion $CurrentVersion
    Assert-TauTermService -Label 'hosted-install' -InstallDir $installed.InstallDir
    Invoke-AppLaunchChecks -Label 'hosted' -ExpectedVersion $CurrentVersion

    $driverBefore = Get-Com0comState -InstalledDir $installed.InstallDir
    Add-Check 'info' 'hosted: com0com state before uninstall' "service=$($driverBefore.ServiceExists) owner=$($driverBefore.OwnerValue) pairs=$($driverBefore.Pairs.Count)"
    $ownedBefore = ($null -ne $driverBefore.OwnerValue) -and ([string]$driverBefore.OwnerValue -eq '1')

    # Plant canaries for the data the uninstaller must remove even when the service never created
    # the files (the Server image may not complete the com0com driver transaction).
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

    Invoke-UninstallTauTerm -Label 'hosted-uninstall' -InstallDir $installed.InstallDir
    Assert-UninstallCleanup -Label 'hosted-uninstall' -InstallDir $installed.InstallDir
    foreach ($bundleDataDir in $bundleDataCanaries) {
        Assert-That (-not (Test-Path -LiteralPath $bundleDataDir)) "bundle-id canary directory is removed by silent uninstall ($bundleDataDir)"
    }

    if ((Get-ServiceSnapshot 'com0com').Exists) {
        if ($ownedBefore) {
            Assert-That $false 'hosted: owned com0com driver is removed by uninstall' 'driver service still exists after uninstall'
        }
        else {
            Add-Check 'info' 'hosted: uninstall preserved an unowned com0com driver' 'the installed driver transaction timed out on the Server image, so TauTerm never recorded ownership; the harness removes it before the final baseline check'
            $tools = Join-Path $script:WorkDir 'com0com-tools'
            if (-not (Test-Path -LiteralPath (Join-Path $tools 'setupc.exe'))) {
                New-Item -ItemType Directory -Force -Path $tools | Out-Null
                Copy-Item -Path (Join-Path $script:RepoCom0comDir '*') -Destination $tools -Recurse -Force
            }
            [void](Invoke-Setupc -Directory $tools -Arguments @('--silent', 'remove', '0') -Name 'hosted-cleanup-remove-pair' -TimeoutSeconds 120)
            [void](Invoke-Setupc -Directory $tools -Arguments @('--silent', 'uninstall') -Name 'hosted-cleanup-uninstall' -TimeoutSeconds 180)
            $gone = Wait-Until { if ((Get-ServiceSnapshot 'com0com').Exists) { $null } else { $true } } -TimeoutSeconds 90
            Assert-That ([bool]$gone) 'hosted: harness removed the unowned com0com driver left by the timed-out install'
        }
    }
    Reset-TestState -Stage 'hosted-cleanup'
    Assert-CleanBaseline -Stage 'hosted-cleanup'
    Write-Log 'Hosted lifecycle scenario passed.'
}

function Write-Summary {
    $totals = [ordered]@{ pass = 0; fail = 0; info = 0 }
    foreach ($check in $script:Checks) { $totals[$check.Status] += 1 }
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
    $summary | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $summaryPath -Encoding utf8
    Write-Log ''
    Write-Log ("Windows package verification {0}: {1} pass, {2} fail, {3} info." -f $(if ($summary.ok) { 'PASSED' } else { 'FAILED' }), $totals.pass, $totals.fail, $totals.info)
    if (-not $summary.ok) {
        foreach ($failure in $script:Failures) { Write-Log "FAILED: $failure" }
    }
}

function Invoke-SelfTest {
    <# Pure helpers only: no services, registry, package manager or file system mutation. #>
    $failures = 0
    function Check-Self {
        param([string]$Name, [bool]$Condition)
        if ($Condition) { Write-Host "ok - $Name" }
        else {
            $script:SelfTestFailures += 1
            Write-Host "not ok - $Name" -ForegroundColor Red
        }
    }
    $script:SelfTestFailures = 0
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
    if ($script:SelfTestFailures -gt 0) {
        Write-Host "PowerShell self-test FAILED ($($script:SelfTestFailures) failure(s))." -ForegroundColor Red
        exit 1
    }
    Write-Host 'PowerShell self-test passed (14 checks).'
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

    $installerRoot = Join-Path $script:RepoRoot 'resources/com0com/x64'
    if (-not (Test-Path -LiteralPath (Join-Path $installerRoot 'setupc.exe'))) { throw "Repository com0com payload is missing: $installerRoot" }

    $script:WorkDir = Join-Path ([System.IO.Path]::GetTempPath()) ("tauterm-windows-verify-{0}" -f [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $script:WorkDir | Out-Null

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

    Write-Log 'TauTerm Windows package verification'
    Write-Log ("Current installer: {0} (version {1})" -f $CurrentInstaller, $CurrentVersion)
    Write-Log ("Previous installer: {0} (version {1})" -f $PreviousInstaller, $PreviousVersion)
    Write-Log ("Host: {0} {1} build {2}; PowerShell {3}; WebView2 {4}; elevated={5}" -f $script:Details.host.osCaption, $script:Details.host.osVersion, $script:Details.host.osBuild, $script:Details.host.powershell, $script:Details.host.webview2, $script:Details.host.elevated)
    Assert-That ([bool]$script:Details.host.elevated) 'verifier runs elevated (required to install the per-machine package and driver)' 'not elevated'

    Assert-That (Test-Path -LiteralPath $CurrentInstaller) 'current installer exists' $CurrentInstaller
    Assert-That (Test-Path -LiteralPath $PreviousInstaller) 'previous published installer exists' $PreviousInstaller
    Assert-That ((Split-Path -Leaf $CurrentInstaller) -match [regex]::Escape($CurrentVersion)) 'current installer file name carries the package version' (Split-Path -Leaf $CurrentInstaller)
    Assert-That ((Split-Path -Leaf $PreviousInstaller) -match [regex]::Escape($PreviousVersion)) 'previous installer file name carries its release version' (Split-Path -Leaf $PreviousInstaller)

    # The Windows runner is expected to start clean. User data left by an earlier rerun is
    # test-owned and may be removed; an existing installation, service or com0com driver is a
    # hard failure because installing over unknown state would invalidate every assertion below.
    Reset-TestState -Stage 'startup'
    Assert-CleanBaseline -Stage 'startup'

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
    if ($script:GateStopped) {
        Write-Log "Stopped at failed assertion: $($_.Exception.Message)"
    }
    else {
        Add-Check 'fail' 'unexpected verifier error' $_.Exception.Message
        Write-Log ($_ | Out-String)
    }
    $exitCode = 1
}
finally {
    try { Invoke-BestEffortCleanup } catch { Write-Log "Cleanup error: $($_.Exception.Message)" }
    if ($script:WorkDir -and (Test-Path -LiteralPath $script:WorkDir)) {
        Remove-Item -LiteralPath $script:WorkDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    try { Write-Summary } catch { Write-Host "Failed to write summary: $($_.Exception.Message)" }
}
exit $exitCode
