; TauTerm NSIS Installer Hooks
; Installs the com0com kernel driver during setup. On uninstall, the shared
; system driver is removed only when TauTerm installed it and no port pairs
; remain; third-party com0com installations and endpoints are never removed.
; Requires Tauri v2 bundle.windows.nsis.installerHooks configuration.
;
; With installMode: "perMachine" in tauri.conf.json, the NSIS installer
; uses RequestExecutionLevel highestAvailable. If the user accepts the UAC
; prompt, this driver installation will succeed.
;
; com0com v3 没有独立的"仅安装驱动"命令。驱动通过创建第一个端口对
; 自动安装。此 hook 使用默认端口名 (CNCA0/CNCB0) 创建临时端口对
; 触发驱动安装，然后立即删除，只保留驱动程序。
; CNCA0/CNCB0 是驱动内部名称，用户不会在设备管理器中看到 COM99 编号。

!include "LogicLib.nsh"
!include "${__FILEDIR__}\driver-mutation-lock.nsh"

!pragma warning error 6000 ; Unknown variables/constants in privileged hooks must fail packaging.
!define COM0COM_SERVICE_KEY "SYSTEM\CurrentControlSet\Services\com0com"
!define DRIVER_OWNER_VALUE "TauTermInstalled"

; Installer/uninstaller state that must not be kept in scratch registers: the setupc runner
; and the driver-lock macro use $0-$4 / $R0-$R9 freely.
Var TauTermServiceStillAlive ; 1 = service did not stop within the bounded wait
Var TauTermDeleteAppData    ; 1 = remove Tauri app data, done with the reparse-safe walker
Var TauTermGuiRunning       ; 1 = a running GUI must be closed before stopping/updating the service
Var TauTermKeepEndpointLedger ; 1 = driver ownership was retained; keep the ledger for later cleanup

; Run setupc with a bounded timeout plus a fixed termination/drain grace, and no user-writable
; temporary result files.
;
; NSIS `ExecWait` has no timeout: a driver install that waits for a reboot would hang the
; installer forever. The previous wrapper started cmd.exe and polled an exit-code/output file in
; $PLUGINSDIR, which lives in the invoking user's %TEMP%: a medium-integrity process of the same
; user could forge "exit 0" and an empty `list` output (authorizing removal of a shared driver
; that still has port pairs). `tauterm-setupc.exe`, bundled next to setupc.exe, accepts only the
; fixed command set below, uses a 90 s completion deadline plus a fixed bounded termination/drain
; grace, forwards stdout/stderr, and exits with setupc's code (124 on timeout, 127 when setupc is
; missing, 2 on a rejected command).
; `nsExec::ExecToStack` captures output and exit code without any temporary file; it waits for
; the helper, whose total runtime is the timeout plus a bounded termination grace (it never
; waits indefinitely on pipe readers).
;
; Set TAUTERM_SETUPC_ARGS (without the leading --silent) before inserting.
; The exit code is stored in OUT and the captured output in $R4 (see ReadSetupcOutput).
!macro RunSetupcTimed OUT
  nsExec::ExecToStack '"$INSTDIR\tauterm-setupc.exe" ${TAUTERM_SETUPC_ARGS}'
  Pop ${OUT}
  Pop $R4
!macroend

; Captured setupc output (empty when the command printed nothing; for `list`, whitespace-only
; output is normalised to empty by the helper).
!macro ReadSetupcOutput OUT
  StrCpy ${OUT} $R4
!macroend

; Only ERROR_SERVICE_DOES_NOT_EXIST (1060) establishes absence. On upgrade or
; with a third-party installation, leave both the shared bus and ownership alone.
!macro InstallCom0com
  ClearErrors
  ExecWait '"$SYSDIR\sc.exe" query com0com' $R6
  ${If} ${Errors}
    DetailPrint "TauTerm: Could not query the driver; skipping driver installation."
  ${ElseIf} $R6 == 1060
    !define TAUTERM_SETUPC_ARGS "install 0 - -"
    !insertmacro RunSetupcTimed $0
    !undef TAUTERM_SETUPC_ARGS
    ${If} $0 == 0
      ; Bind proof to this service registration. Open the existing key with
      ; KEY_SET_VALUE; a concurrent removal must never recreate the key.
      System::Call 'advapi32::RegOpenKeyExW(p 0x80000002, w "${COM0COM_SERVICE_KEY}", i 0, i 2, *p .r4) i.r3'
      ${If} $3 == 0
        System::Call 'advapi32::RegSetValueExW(p r4, w "${DRIVER_OWNER_VALUE}", i 0, i 4, *i 1, i 4) i.r3'
        System::Call 'advapi32::RegCloseKey(p r4)'
      ${EndIf}
      ${If} $3 != 0
        DetailPrint "TauTerm: Driver ownership could not be saved."
      ${EndIf}
      !define TAUTERM_SETUPC_ARGS "remove 0"
      !insertmacro RunSetupcTimed $1
      !undef TAUTERM_SETUPC_ARGS
      ${If} $1 != 0
        MessageBox MB_ICONEXCLAMATION "The temporary com0com installation pair could not be removed." /SD IDOK
      ${EndIf}
    ${Else}
      MessageBox MB_ICONEXCLAMATION "com0com installation returned code $0." /SD IDOK
    ${EndIf}
  ${ElseIf} $R6 == 0
    DetailPrint "TauTerm: Reusing installed com0com driver."
  ${Else}
    DetailPrint "TauTerm: Unknown com0com service status ($R6); leaving driver untouched."
  ${EndIf}
!macroend

!macro UninstallOwnedCom0com
  StrCpy $TauTermKeepEndpointLedger 0
  ClearErrors
  ReadRegDWORD $R5 HKLM "${COM0COM_SERVICE_KEY}" "${DRIVER_OWNER_VALUE}"
  ${IfNot} ${Errors}
    ${If} $R5 == 1
      ${If} ${FileExists} "$INSTDIR\setupc.exe"
        SetOutPath "$INSTDIR"
        ; Any output (including an unfamiliar diagnostic) or process failure keeps
        ; the shared driver installed. `list` goes through the same timed runner so a
        ; hung setupc cannot block the uninstaller either.
        !define TAUTERM_SETUPC_ARGS "list"
        !insertmacro RunSetupcTimed $R6
        !undef TAUTERM_SETUPC_ARGS
        !insertmacro ReadSetupcOutput $R5
        ${If} $R6 == 0
        ${AndIf} $R5 == ""
          !define TAUTERM_SETUPC_ARGS "uninstall"
          !insertmacro RunSetupcTimed $0
          !undef TAUTERM_SETUPC_ARGS
          ${If} $0 == 0
            ; Only a confirmed successful driver uninstall gives up TauTerm's ownership proof.
            ; A timeout, non-empty list or failed uninstall keeps the marker so a later
            ; uninstall can still remove the driver that TauTerm itself installed.
            DeleteRegValue HKLM "${COM0COM_SERVICE_KEY}" "${DRIVER_OWNER_VALUE}"
          ${Else}
            DetailPrint "TauTerm: Driver removal did not complete."
            DetailPrint "TauTerm: Keeping driver ownership marker and endpoint ledger for a later uninstall attempt."
            StrCpy $TauTermKeepEndpointLedger 1
          ${EndIf}
        ${Else}
          DetailPrint "TauTerm: Empty port list not confirmed; keeping shared driver, ownership marker and endpoint ledger."
          StrCpy $TauTermKeepEndpointLedger 1
        ${EndIf}
        SetOutPath "$TEMP"
      ${Else}
        ; The marker says TauTerm owns the driver, but the installed setupc toolset is missing.
        ; Keep both the marker and ledger so a later repair/uninstall still has the evidence.
        DetailPrint "TauTerm: setupc.exe is unavailable; keeping driver ownership marker and endpoint ledger."
        StrCpy $TauTermKeepEndpointLedger 1
      ${EndIf}
    ${Else}
      ; No ownership marker: this is a shared/third-party driver, so the uninstaller does not
      ; run setupc uninstall. The caller still removes the ledger unless the service failed to stop.
    ${EndIf}
  ${EndIf}
!macroend

; Only remove the ledger, its own backups and atomic-write temp files, the pending temporary-pair
; marker and its temp files, and the service log/rotated log. Unknown files (including any
; quarantined untrusted entry) keep the directory alive. Never traverse a junction at either
; TauTerm-owned path component.
!macro RemoveEndpointLedger ROOT
  StrCpy $R8 "${ROOT}\TauTerm"
  System::Call 'kernel32::GetFileAttributesW(w R8) i.r1'
  IntOp $1 $1 & 0x410 ; DIRECTORY | REPARSE_POINT
  ${If} $1 = 0x10
    StrCpy $R9 "$R8\virtual-port"
    System::Call 'kernel32::GetFileAttributesW(w R9) i.r1'
    IntOp $1 $1 & 0x410
    ${If} $1 = 0x10
      Delete "$R9\com0com_state.json"
      Delete "$R9\com0com_state.json.*.bak"
      Delete "$R9\.com0com_state.json.*"
      Delete "$R9\temporary-driver-pair.json"
      Delete "$R9\.temporary-driver-pair.json.*"
      Delete "$R9\tauterm-service.log"
      Delete "$R9\tauterm-service.log.1"
      RMDir "$R9"
    ${EndIf}
    RMDir "$R8"
  ${EndIf}
!macroend

; Tauri 的 GUI 进程检查只覆盖 tauterm.exe，不管理 LocalSystem 的 TauTermService，而且
; 它在本 hook 之后才运行。因此安装前必须先关闭运行中的 GUI（在线更新由 updater 发起，
; 手工安装/静默安装在此确认或强制关闭）并轮询确认 GUI 真正退出；只有 GUI 已退出才停止
; 并确认服务进程真正退出，最后才允许模板复制文件。否则：先停服务而用户随后取消 Tauri 的
; 关闭提示会留下失去后端的运行中 GUI；GUI 或服务未退出就开始复制则会成功退出却留下旧
; 二进制（服务场景已真机复现）。POSTINSTALL 会重新注册并启动服务。若 GUI 无法关闭则在
; 触碰服务前中止；若服务无法确认停止，安装中止而不是假装成功。
!macro NSIS_HOOK_PREINSTALL
  StrCpy $TauTermGuiRunning 0
  ${If} $UpdateMode = 1
    StrCpy $TauTermGuiRunning 1
  ${Else}
    ; A failed probe is treated as "may be running" so the install never stops the service
    ; while an unconfirmed GUI can remain alive.
    nsExec::ExecToStack '"$SYSDIR\tasklist.exe" /FI "IMAGENAME eq tauterm.exe" /NH /FO CSV'
    Pop $R6
    Pop $R5
    ${If} $R6 != "0"
      StrCpy $TauTermGuiRunning 1
    ${Else}
      StrCpy $R4 $R5 13
      ${If} $R4 == '"tauterm.exe"'
        StrCpy $TauTermGuiRunning 1
      ${EndIf}
    ${EndIf}
  ${EndIf}

  ${If} $TauTermGuiRunning == 1
    ${If} $UpdateMode != 1
      IfSilent TauTermGuiReadyToClose
      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "TauTerm is running. Click OK to close it and continue the installation, or Cancel to exit and close TauTerm yourself." IDOK TauTermGuiReadyToClose
      Abort
    ${EndIf}
TauTermGuiReadyToClose:
    DetailPrint "TauTerm: Closing running application before updating the service..."
    ExecWait '"$SYSDIR\taskkill.exe" /IM tauterm.exe /F /T' $0
    ExecWait '"$SYSDIR\taskkill.exe" /F /IM msedgewebview2.exe /FI "COMMANDLINE eq *TauTerm*" /T' $0
    Sleep 500
    ; The service must never be stopped while a GUI can still survive: Tauri's own app check
    ; runs after this hook and a later Cancel would then strand that live GUI without its
    ; privileged backend. Poll for actual exit and abort before touching the service.
    StrCpy $R7 0
    ${Do}
      nsExec::ExecToStack '"$SYSDIR\tasklist.exe" /FI "IMAGENAME eq tauterm.exe" /NH /FO CSV'
      Pop $R6
      Pop $R5
      ${If} $R6 != "0"
        StrCpy $TauTermGuiRunning 1
        ${Break}
      ${EndIf}
      StrCpy $R4 $R5 13
      ${If} $R4 != '"tauterm.exe"'
        StrCpy $TauTermGuiRunning 0
        ${Break}
      ${EndIf}
      Sleep 500
      IntOp $R7 $R7 + 1
    ${LoopWhile} $R7 < 20
    ${If} $TauTermGuiRunning == 1
      MessageBox MB_ICONSTOP "TauTerm could not be closed. Close it manually, then run the installer again. The TauTermService has not been stopped." /SD IDOK
      Abort
    ${EndIf}
  ${EndIf}

  ; Service is a LocalSystem daemon that must be gone before copying tauterm-service.exe.
  ; Do not stop it before the GUI step above: a cancelled app-close prompt would otherwise
  ; leave the running app without its privileged backend.
  ExecWait '"$SYSDIR\sc.exe" stop TauTermService' $0
  StrCpy $TauTermServiceStillAlive 1
  StrCpy $R7 0
  ${Do}
    nsExec::ExecToStack '"$SYSDIR\tasklist.exe" /FI "IMAGENAME eq tauterm-service.exe" /NH /FO CSV'
    Pop $R6
    Pop $R5
    ${If} $R6 != "0"
      ; Cannot confirm exit; go to bounded force-kill, then verify.
      ${Break}
    ${EndIf}
    StrCpy $R4 $R5 21
    ${If} $R4 != '"tauterm-service.exe"'
      StrCpy $TauTermServiceStillAlive 0
      ${Break}
    ${EndIf}
    Sleep 1000
    IntOp $R7 $R7 + 1
  ${LoopWhile} $R7 < 60
  ${If} $TauTermServiceStillAlive == 1
    StrCpy $R7 0
    ${Do}
      ExecWait '"$SYSDIR\taskkill.exe" /F /IM tauterm-service.exe /T' $0
      Sleep 300
      nsExec::ExecToStack '"$SYSDIR\tasklist.exe" /FI "IMAGENAME eq tauterm-service.exe" /NH /FO CSV'
      Pop $R6
      Pop $R5
      ${If} $R6 == "0"
        StrCpy $R4 $R5 21
        ${If} $R4 != '"tauterm-service.exe"'
          StrCpy $TauTermServiceStillAlive 0
          ${Break}
        ${EndIf}
      ${EndIf}
      IntOp $R7 $R7 + 1
    ${LoopWhile} $R7 < 5
  ${EndIf}
  ${If} $TauTermServiceStillAlive == 1
    MessageBox MB_ICONSTOP "TauTermService could not be stopped. Restart Windows and run the installer again." /SD IDOK
    Abort
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  DetailPrint "TauTerm: Installing com0com virtual serial port driver..."

  ${If} ${FileExists} "$INSTDIR\setupc.exe"
  ${AndIf} ${FileExists} "$INSTDIR\com0com.sys"
    SetOutPath "$INSTDIR"

    !insertmacro WithDriverMutationLock InstallCom0com
  ${Else}
    MessageBox MB_ICONEXCLAMATION \
      "com0com driver files not found in $INSTDIR.$\n\
       Virtual serial port feature will not be available."
  ${EndIf}

  ; ── 注册并启动 TauTerm 特权服务（虚拟串口后端，LocalSystem） ──
  DetailPrint "TauTerm: Registering TauTermService..."
  ; 若服务已存在（升级中断/残留注册），其 binPath 可能指向旧版本或已删除的
  ; 二进制。先 stop + delete 重建，确保指向当前安装目录。
  ExecWait '"$SYSDIR\sc.exe" query TauTermService' $2
  ${If} $2 == 0
    ExecWait '"$SYSDIR\sc.exe" stop TauTermService' $2
    ExecWait '"$SYSDIR\sc.exe" delete TauTermService' $2

    ; sc delete 可能短暂进入 MARKED_FOR_DELETE 状态；在 create 之前等待 SCM
    ; 真正确认旧服务消失，否则紧接着 sc create 会偶发 1072。
    StrCpy $R7 0
    ${Do}
      ExecWait '"$SYSDIR\sc.exe" query TauTermService' $2
      ${If} $2 <> 0
        ${Break}
      ${EndIf}
      Sleep 250
      IntOp $R7 $R7 + 1
    ${LoopWhile} $R7 < 20
  ${EndIf}

  ExecWait '"$SYSDIR\sc.exe" create TauTermService binPath= "$INSTDIR\tauterm-service.exe" start= delayed-auto' $2
  ${If} $2 != 0
    MessageBox MB_ICONEXCLAMATION \
      "Failed to register TauTermService (exit code $2).$\n\
       Virtual serial port feature will not be available."
  ${Else}
    ExecWait '"$SYSDIR\sc.exe" failure TauTermService reset= 86400 actions= restart/5000/restart/5000/restart/5000' $2
    ExecWait '"$SYSDIR\sc.exe" start TauTermService' $2
    ${If} $2 != 0
      MessageBox MB_ICONEXCLAMATION \
        "Failed to start TauTermService (exit code $2).$\n\
         Virtual serial port feature will not be available."
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ; 关键：卸载器进程的 CWD 绝不能停留在 $INSTDIR。SetOutPath "$INSTDIR" 会
  ; 让当前目录指向安装目录，Windows 拒绝删除"正被当作工作目录"的目录，
  ; 从而产生空目录残留（此前用 /REBOOTOK + 异步 cmd 补偿的根因）。
  ; 这里先把 CWD 移到临时目录释放该锁。
  SetOutPath "$TEMP"

  ; Remember whether the user asked to remove application data and take that deletion away from
  ; the generated template: its `RmDir /r` follows junctions/symlinks inside user-writable
  ; %APPDATA% / %LOCALAPPDATA%, which an elevated uninstaller must never do. The same decision
  ; is carried out with RemoveTreeNoFollow in POSTUNINSTALL. A silent uninstall has no checkbox;
  ; application data is removed by default there.
  StrCpy $TauTermDeleteAppData $DeleteAppDataCheckboxState
  ${If} $TauTermDeleteAppData == ""
    StrCpy $TauTermDeleteAppData 1
  ${EndIf}
  StrCpy $DeleteAppDataCheckboxState 0

  ; ── 结束仍在运行的 TauTerm 程序 / WebView2 进程 ──
  ; 先结束 GUI，让服务端观察到客户端管道关闭并有机会按 ownership 释放本次
  ; 会话创建的端口；不要在这里同时强杀服务，否则会打断正常资源回收。
  DetailPrint "TauTerm: Terminating running application processes..."
  ExecWait '"$SYSDIR\taskkill.exe" /IM tauterm.exe /F /T' $0
  ExecWait '"$SYSDIR\taskkill.exe" /F /IM msedgewebview2.exe /FI "COMMANDLINE eq *TauTerm*" /T' $0
  Sleep 1000

  ; ── 停止并删除特权服务（LocalSystem，binPath 指向安装目录）──
  ; 先请求优雅停止，让服务完成已知 ownership 的回收；随后才强杀作为兜底，
  ; 避免卸载时人为制造 orphan。最后删除 SCM 注册并释放二进制文件锁。
  ;
  ; 回收一对端口最多要 3 次 30 s 的驱动重试，过去固定等待 1.5 s 后删账本会在
  ; 端口仍存在时抹掉唯一的归属证据，重装后再也无法认领这些端口。因此这里
  ; 轮询服务进程是否真正退出，而不是采样一个固定时间窗。
  ExecWait '"$SYSDIR\sc.exe" stop TauTermService' $0
  StrCpy $TauTermServiceStillAlive 0
  StrCpy $R7 0
  ${Do}
    nsExec::ExecToStack '"$SYSDIR\tasklist.exe" /FI "IMAGENAME eq tauterm-service.exe" /NH /FO CSV'
    Pop $R6
    Pop $R5
    ${If} $R6 != "0"
      ; tasklist itself failed: never infer that the service exited.
      StrCpy $TauTermServiceStillAlive 1
      ${Break}
    ${EndIf}
    StrCpy $R4 $R5 21
    ${If} $R4 != '"tauterm-service.exe"'
      ${Break}
    ${EndIf}
    Sleep 1000
    IntOp $R7 $R7 + 1
  ${LoopWhile} $R7 < 120

  StrCpy $R4 $R5 21
  ${If} $R4 == '"tauterm-service.exe"'
    StrCpy $TauTermServiceStillAlive 1
    DetailPrint "TauTerm: TauTermService did not stop within 120 s; preserving endpoint ledger."
  ${EndIf}

  ; 兜底：仍未退出则强制结束，避免卸载器无法删除被占用的二进制。
  StrCpy $R7 0
  ${Do}
    ExecWait '"$SYSDIR\taskkill.exe" /F /IM tauterm-service.exe /T' $0
    Sleep 300
    IntOp $R7 $R7 + 1
  ${LoopWhile} $R7 < 3
  ExecWait '"$SYSDIR\sc.exe" delete TauTermService' $0

  ${If} $UpdateMode <> 1
    !insertmacro WithDriverMutationLock RemoveCom0comState
  ${EndIf}
  ; The generated Tauri uninstaller removes its files and empty directories.
!macroend

; The Tauri template deletes "%APPDATA%\<bundle id>" and "%LOCALAPPDATA%\<bundle id>"
; when the user asks to delete application data, but the credential vault and crash
; artifacts live under "%LOCALAPPDATA%\TauTerm" (see security/credential_store.rs and
; crash_diagnostics.rs). Uninstalling must never leave secrets or process dumps behind,
; so those two locations are removed unconditionally on a real uninstall.
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    ; The template's un.onInit runs SetContext, which selects the all-users shell context for a
    ; perMachine install. Its own data-deletion block switches back to `current` right before
    ; using $APPDATA/$LOCALAPPDATA — but we disable that block (DeleteAppDataCheckboxState=0) and
    ; do the deletion here. Without this switch $LOCALAPPDATA/$APPDATA resolve to the all-users
    ; profile: the real user's vault/crash/WebView data would survive, and the walker could touch
    ; a same-named directory under the all-users profile instead. Restore `all` afterwards so
    ; any template code after this hook keeps its original context.
    SetShellVarContext current
    DetailPrint "TauTerm: Removing local credentials and crash artifacts..."
    !insertmacro RemoveUserDataTree "$LOCALAPPDATA\TauTerm"
    ${If} $TauTermDeleteAppData == 1
      DetailPrint "TauTerm: Removing application data..."
      !insertmacro RemoveUserDataTree "$APPDATA\${BUNDLEID}"
      !insertmacro RemoveUserDataTree "$LOCALAPPDATA\${BUNDLEID}"
      ; The template performs this registry cleanup only inside its own RmDir /r block.
      ; Only perMachine is configured for TauTerm; HKCU holds the installer language.
      !ifdef MANUPRODUCTKEY
        DeleteRegKey HKLM "${MANUPRODUCTKEY}"
        DeleteRegKey /ifempty HKLM "${MANUKEY}"
        DeleteRegValue HKCU "${MANUPRODUCTKEY}" "Installer Language"
        DeleteRegKey /ifempty HKCU "${MANUPRODUCTKEY}"
        DeleteRegKey /ifempty HKCU "${MANUKEY}"
      !endif
    ${EndIf}
    ; Locked files can survive the template's plain Delete/RMDir. A stuck com0com helper
    ; keeps setupc.exe/setup.dll mapped past its own process lifetime; scheduling only the
    ; directory for reboot deletion is not enough when files inside still exist at boot
    ; (observed by real uninstall + reboot: both files survived). Schedule the files too.
    Delete /REBOOTOK "$INSTDIR\setupc.exe"
    Delete /REBOOTOK "$INSTDIR\setup.dll"
    RMDir /REBOOTOK "$INSTDIR"
    SetShellVarContext all
  ${EndIf}
!macroend

!macro RemoveCom0comState
  ${If} $TauTermServiceStillAlive != 1
    ; Driver mutation runs only after the service is confirmed stopped. A still-running
    ; service may be about to reclaim endpoints; changing the driver or deleting ownership
    ; state first would strand them with no evidence.
    !insertmacro UninstallOwnedCom0com
    ${If} $TauTermKeepEndpointLedger != 1
      ; CSIDL_COMMON_APPDATA explicitly resolves the machine folder regardless
      ; of the shell context. On failure, leave the ledger in place.
      System::Call 'shell32::SHGetFolderPathW(p 0, i 0x23, p 0, i 0, w .r0) i.r1'
      ${If} $1 == 0
      ${AndIf} $0 != ""
        !insertmacro RemoveEndpointLedger "$0"
      ${EndIf}
    ${Else}
      ; Marker/driver/pair survived, so the ledger is still the only proof of which
      ; endpoints TauTerm owns. Keep it for the next uninstall/cleanup attempt.
      DetailPrint "TauTerm: Keeping endpoint ledger while driver ownership is retained."
    ${EndIf}
  ${Else}
    DetailPrint "TauTerm: Service did not stop; keeping driver ownership and endpoint ledger."
  ${EndIf}
!macroend

; Remove a user-writable data tree with an explicit walk that never enters a reparse point
; (junction or directory symlink). The uninstaller runs elevated, and `RMDir /r` follows those
; links, so a link planted under %LOCALAPPDATA% could redirect deletion to an arbitrary target.
; A reparse point itself is removed as a link; its target is left untouched. Unknown files keep
; the directory alive and removal failures are not hidden (the generated template also retries
; the install directory with /REBOOTOK).
!macro RemoveUserDataTree ROOT
  Push "${ROOT}"
  Call un.RemoveTreeNoFollow
!macroend

Function un.RemoveTreeNoFollow
  Exch $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  Push $R5
  Push $1
  Push $2
  ; System::Call writes `.rN` into `$N` (not `$RN`); keep the two register banks distinct.
  System::Call 'kernel32::GetFileAttributesW(w "$R0") i.r1'
  ${If} $1 != -1
    IntOp $R2 $1 & 0x400
    ${If} $R2 != 0
      ; Root is itself a link: remove the link, never recurse into its target.
      IntOp $R2 $1 & 0x10
      ${If} $R2 != 0
        RMDir "$R0"
      ${Else}
        Delete "$R0"
      ${EndIf}
    ${Else}
      FindFirst $R1 $R2 "$R0\*.*"
      ${Do}
        ${If} $R2 == ""
          ${Break}
        ${EndIf}
        ${If} $R2 != "."
        ${AndIf} $R2 != ".."
          StrCpy $R3 "$R0\$R2"
          System::Call 'kernel32::GetFileAttributesW(w "$R3") i.r1'
          ${If} $1 != -1
            IntOp $R4 $1 & 0x400
            ${If} $R4 != 0
              IntOp $R4 $1 & 0x10
              ${If} $R4 != 0
                RMDir "$R3"
              ${Else}
                Delete "$R3"
              ${EndIf}
            ${Else}
              IntOp $R4 $1 & 0x10
              ${If} $R4 != 0
                Push $R3
                Call un.RemoveTreeNoFollow
              ${Else}
                Delete "$R3"
              ${EndIf}
            ${EndIf}
          ${EndIf}
        ${EndIf}
        FindNext $R1 $R2
      ${Loop}
      FindClose $R1
      RMDir "$R0"
    ${EndIf}
  ${EndIf}
  Pop $2
  Pop $1
  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
FunctionEnd
