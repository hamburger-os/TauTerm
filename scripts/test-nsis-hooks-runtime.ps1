# Windows-only runtime contract for the installer hooks that the compile-only stub cannot prove.
#
#   1. RemoveTreeNoFollow (POSTUNINSTALL data cleanup) removes normal trees, removes a junction
#      root as a link and never deletes files inside the junction target. The generated Tauri
#      template's RmDir /r used to follow those links.
#   2. RunSetupcTimed -> tauterm-setupc.exe -> nsExec::ExecToStack preserves setupc's real exit
#      code and output through a path that contains spaces, treats an empty `list` as empty, and
#      keeps diagnostic output (and non-zero exit codes) intact.
#
# The old hooks failed both: ExecShell was called with the show mode in the parameter slot, and
# a System::Call result was read from the wrong register bank. This runs a throwaway installer
# in %TEMP%; it never touches the installed TauTerm or the real com0com driver.
param(
    [string]$Helper = "src-tauri/target/debug/tauterm-setupc.exe",
    [string]$Makensis = "makensis"
)

$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
$helperPath = Resolve-Path (Join-Path $repo $Helper) -ErrorAction Stop
$hooks = (Resolve-Path (Join-Path $repo "src-tauri/windows/hooks.nsh")).Path
$makensisPath = (Get-Command $Makensis -ErrorAction Stop).Source
$rustcPath = (Get-Command rustc -ErrorAction Stop).Source

$work = Join-Path $env:TEMP ("tauterm-nsis-runtime-" + [guid]::NewGuid().ToString("N"))
$inst = Join-Path $work "app dir"
$root = Join-Path $work "root"
$rootLink = Join-Path $work "rootlink"
$target = Join-Path $work "target"
$resultFile = Join-Path $work "result.txt"
$fakeSetupc = Join-Path $inst "setupc.exe"

try {
    New-Item -ItemType Directory -Force -Path $inst, (Join-Path $root "sub"), $target | Out-Null
    Set-Content -Path (Join-Path $root "a.txt") -Value "a" -NoNewline
    Set-Content -Path (Join-Path $root "sub\b.txt") -Value "b" -NoNewline
    Set-Content -Path (Join-Path $target "keep.txt") -Value "keep" -NoNewline
    New-Item -ItemType Junction -Path (Join-Path $root "link") -Target $target | Out-Null
    New-Item -ItemType Junction -Path $rootLink -Target $target | Out-Null

    # Fake setupc.exe: `list` exits 0 (prints only when FAKE_SETUPC_PRINT is set); `remove 0`
    # exits 3 with a diagnostic.
    $fakeSource = @'
use std::process::exit;
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args == ["--silent", "list"] {
        if std::env::var_os("FAKE_SETUPC_PRINT").is_some() {
            println!("CNCA0");
        }
        exit(0);
    }
    if args == ["--silent", "remove", "0"] {
        eprintln!("fake setupc: port pair is busy");
        exit(3);
    }
    eprintln!("fake setupc: unexpected arguments {args:?}");
    exit(9);
}
'@
    $fakeSourcePath = Join-Path $work "fake-setupc.rs"
    Set-Content -Path $fakeSourcePath -Value $fakeSource -Encoding utf8
    & $rustcPath $fakeSourcePath -o $fakeSetupc
    if ($LASTEXITCODE -ne 0) { throw "rustc failed to build the fake setupc.exe" }
    Copy-Item -Force $helperPath (Join-Path $inst "tauterm-setupc.exe")

    $nsiTemplate = @'
Unicode true
Name "TauTerm hooks runtime probe"
OutFile "__WORK__\probe.exe"
InstallDir "__INST__"
RequestExecutionLevel user
Var UpdateMode
Var PassiveMode
Var DeleteAppDataCheckbox
Var DeleteAppDataCheckboxState
!define PRODUCTNAME "TauTerm"
!define BUNDLEID "com.tauterm.desktop"
!include "__HOOKS__"
Section "Install"
  SetOutPath "$INSTDIR"
  File /oname=tauterm-setupc.exe "__HELPER__"
  File /oname=setupc.exe "__FAKE__"
  WriteUninstaller "$INSTDIR\uninstall.exe"
SectionEnd
Section "un.Uninstall"
  !insertmacro RemoveUserDataTree "__ROOT__"
  !insertmacro RemoveUserDataTree "__ROOTLINK__"
  FileOpen $1 "__RESULT__" w
  !define TAUTERM_SETUPC_ARGS "list"
  !insertmacro RunSetupcTimed $0
  !undef TAUTERM_SETUPC_ARGS
  !insertmacro ReadSetupcOutput $R5
  FileWrite $1 "list_exit=$0$\r$\n"
  FileWrite $1 "list_out=$R5$\r$\n"
  !define TAUTERM_SETUPC_ARGS "remove 0"
  !insertmacro RunSetupcTimed $0
  !undef TAUTERM_SETUPC_ARGS
  !insertmacro ReadSetupcOutput $R5
  FileWrite $1 "remove_exit=$0$\r$\n"
  FileWrite $1 "remove_out=$R5$\r$\n"
  FileClose $1
SectionEnd
'@
    $nsi = $nsiTemplate.
        Replace("__WORK__", $work).
        Replace("__INST__", $inst).
        Replace("__HOOKS__", $hooks).
        Replace("__HELPER__", (Join-Path $inst "tauterm-setupc.exe")).
        Replace("__FAKE__", $fakeSetupc).
        Replace("__ROOT__", $root).
        Replace("__ROOTLINK__", $rootLink).
        Replace("__RESULT__", $resultFile)
    $probeNsi = Join-Path $work "probe.nsi"
    Set-Content -Path $probeNsi -Value $nsi -Encoding utf8
    & $makensisPath /V2 /NOCD $probeNsi
    if ($LASTEXITCODE -ne 0) { throw "makensis failed to compile the runtime probe" }

    $installer = Join-Path $work "probe.exe"
    $start = Start-Process -FilePath $installer -ArgumentList "/S" -Wait -PassThru
    if ($start.ExitCode -ne 0) { throw "probe installer exited with $($start.ExitCode)" }
    $uninstaller = Join-Path $inst "uninstall.exe"
    $start = Start-Process -FilePath $uninstaller -ArgumentList "/S" -Wait -PassThru
    if ($start.ExitCode -ne 0) { throw "probe uninstaller exited with $($start.ExitCode)" }
    Start-Sleep -Milliseconds 300

    function Read-Result {
        $map = @{}
        foreach ($line in Get-Content -Path $resultFile) {
            if ($line -match '^(list_exit|list_out|remove_exit|remove_out)=(.*)$') {
                $map[$Matches[1]] = $Matches[2]
            }
        }
        return $map
    }

    $first = Read-Result
    if ($first["list_exit"] -ne "0") { throw "empty list exit was '$($first["list_exit"])', expected 0" }
    if ($first["list_out"] -ne "") { throw "empty list output was '$($first["list_out"])', expected empty" }
    if ($first["remove_exit"] -ne "3") { throw "remove exit was '$($first["remove_exit"])', expected 3" }
    if ($first["remove_out"] -notmatch "port pair is busy") {
        throw "remove diagnostic was '$($first["remove_out"])', expected the setupc stderr text"
    }
    if (Test-Path $root) { throw "RemoveTreeNoFollow left the normal data tree behind" }
    if (Test-Path $rootLink) { throw "RemoveTreeNoFollow left the junction root behind" }
    if (-not (Test-Path (Join-Path $target "keep.txt"))) {
        throw "RemoveTreeNoFollow followed a junction and deleted its target"
    }

    # Non-empty list output must survive the helper + nsExec path.
    $env:FAKE_SETUPC_PRINT = "1"
    try {
        $start = Start-Process -FilePath $uninstaller -ArgumentList "/S" -Wait -PassThru
        if ($start.ExitCode -ne 0) { throw "probe uninstaller (print run) exited with $($start.ExitCode)" }
    } finally {
        Remove-Item Env:FAKE_SETUPC_PRINT -ErrorAction SilentlyContinue
    }
    Start-Sleep -Milliseconds 300
    $second = Read-Result
    if ($second["list_exit"] -ne "0") { throw "non-empty list exit was '$($second["list_exit"])'" }
    if ($second["list_out"] -notmatch "CNCA0") { throw "non-empty list output was '$($second["list_out"])', expected CNCA0" }

    Write-Output "NSIS hooks runtime contract passed: reparse-safe data deletion, setupc exit code/output capture, list empty/non-empty."
}
finally {
    Remove-Item -Recurse -Force -Path $work -ErrorAction SilentlyContinue
}
