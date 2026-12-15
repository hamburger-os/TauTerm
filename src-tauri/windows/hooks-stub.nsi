; Compile-only fixture for hooks.nsh.
;
; The real installer hooks are only compiled during a release bundle build, so a
; syntax error or an unparsed constant would surface after the Windows build has
; already run. `scripts/test-nsis-hooks.mjs` compiles this fixture with makensis to
; fail fast, and asserts that the constants scraped from Rust source are non-empty.
;
; Keep this file compiling the *whole* hooks file: every macro is expanded here.

Unicode true
!include "LogicLib.nsh"

; Mirror the real Tauri NSIS template order: hooks are included after Unicode is selected and
; before PRODUCTNAME/BUNDLEID/Var/Name/OutFile are declared. Uninstaller functions
; (`Function un.*`) are allowed before Name/OutFile; installer Functions and header-affecting
; instructions are not, so this ordering catches that class of error at compile time.
!include "${__FILEDIR__}\hooks.nsh"

!define PRODUCTNAME "TauTerm"
!define BUNDLEID "com.tauterm.desktop"

; Provided by the Tauri NSIS template in a real build.
Var UpdateMode
Var PassiveMode
Var DeleteAppDataCheckbox
Var DeleteAppDataCheckboxState

Name "TauTerm hooks compile check"
OutFile "${TAUTERM_NSIS_OUTFILE}"
InstallDir "$TEMP\TauTermNsisHooksCompile"
RequestExecutionLevel user

; driver-mutation-lock.nsh reads these from src/virtual_port/driver_mutation_lock.rs
; with !searchparse, which fails silently on a formatting change. An empty value
; would make the installer skip the driver transaction while still reporting success.
!if "${TAUTERM_MUTEX_NAME}" == ""
  !error "driver-mutation-lock.nsh could not read MUTATION_LOCK_NAME from Rust source"
!endif
!if "${TAUTERM_MUTEX_SDDL}" == ""
  !error "driver-mutation-lock.nsh could not read MUTATION_LOCK_SDDL from Rust source"
!endif

Section "Install"
  StrCpy $UpdateMode 0
  StrCpy $PassiveMode 0
  !insertmacro NSIS_HOOK_PREINSTALL
  !insertmacro NSIS_HOOK_POSTINSTALL
SectionEnd

Section "un.Uninstall"
  StrCpy $UpdateMode 0
  StrCpy $PassiveMode 0
  !insertmacro NSIS_HOOK_PREUNINSTALL
  !insertmacro NSIS_HOOK_POSTUNINSTALL
SectionEnd
