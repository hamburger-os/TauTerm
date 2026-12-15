!include "LogicLib.nsh"
!searchparse /file "${__FILEDIR__}\..\src\virtual_port\driver_mutation_lock.rs" 'const MUTATION_LOCK_NAME: &str = r"' TAUTERM_MUTEX_NAME '";'
!searchparse /file "${__FILEDIR__}\..\src\virtual_port\driver_mutation_lock.rs" 'const MUTATION_LOCK_SDDL: &str = "' TAUTERM_MUTEX_SDDL '";'

; !searchparse yields an empty define (without error) when the Rust source no longer matches.
; An empty SDDL would make ConvertStringSecurityDescriptor fail and the whole driver
; transaction below would be skipped while the installer still reports success. Fail the
; build instead.
!if "${TAUTERM_MUTEX_NAME}" == ""
  !error "TauTerm: could not read MUTATION_LOCK_NAME from src/virtual_port/driver_mutation_lock.rs"
!endif
!if "${TAUTERM_MUTEX_SDDL}" == ""
  !error "TauTerm: could not read MUTATION_LOCK_SDDL from src/virtual_port/driver_mutation_lock.rs"
!endif

!define /math TAUTERM_SA_SIZE 3 * ${NSIS_PTR_SIZE}

; Perform a complete driver transaction only while the service/helper mutex is
; held. Re-probe inside the operation. A concurrent mutation may take minutes:
; leave the driver and ledger alone if it is busy or access is denied.
!macro WithDriverMutationLock OPERATION
  StrCpy $4 0
  System::Call 'advapi32::ConvertStringSecurityDescriptorToSecurityDescriptorW(w "${TAUTERM_MUTEX_SDDL}", i 1, *p .r0, p 0) i.r1'
  ${If} $1 != 0
    ; SECURITY_ATTRIBUTES: pointer-sized storage supplies the padding after its
    ; DWORD length and BOOL inheritance flag on a 64-bit installer.
    System::Call '*(p ${TAUTERM_SA_SIZE}, p r0, p 0) p.r1'
    ${If} $1 != 0
      System::Call 'kernel32::CreateMutexW(p r1, i 0, w "${TAUTERM_MUTEX_NAME}") p.r4'
      System::Free $1
    ${EndIf}
    System::Call 'kernel32::LocalFree(p r0)'
  ${EndIf}
  ${If} $4 != 0
    System::Call 'kernel32::WaitForSingleObject(p r4, i 0) i.r1'
    ${If} $1 = 0 ; WAIT_OBJECT_0
    ${OrIf} $1 = 128 ; WAIT_ABANDONED also grants ownership.
      Push $4
      !insertmacro ${OPERATION}
      Pop $4
      System::Call 'kernel32::ReleaseMutex(p r4)'
    ${Else}
      DetailPrint "TauTerm: Driver transaction busy; preserving driver and endpoint state."
    ${EndIf}
    System::Call 'kernel32::CloseHandle(p r4)'
  ${Else}
    DetailPrint "TauTerm: Driver lock unavailable; preserving driver and endpoint state."
  ${EndIf}
!macroend
