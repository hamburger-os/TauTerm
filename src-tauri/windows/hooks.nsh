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

; Only ERROR_SERVICE_DOES_NOT_EXIST (1060) establishes absence. On upgrade or
; with a third-party installation, leave both the shared bus and ownership alone.
!macro InstallCom0com
  ClearErrors
  ExecWait '"$SYSDIR\sc.exe" query com0com' $R6
  ${If} ${Errors}
    DetailPrint "TauTerm: Could not query the driver; skipping driver installation."
  ${ElseIf} $R6 == 1060
    ExecWait '"$INSTDIR\setupc.exe" --silent install 0 - -' $0
    ${If} ${Errors}
      DetailPrint "TauTerm: Could not start driver installation."
    ${ElseIf} $0 == 0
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
      ClearErrors
      ExecWait '"$INSTDIR\setupc.exe" --silent remove 0' $1
      ${If} ${Errors}
      ${OrIf} $1 != 0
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
  ClearErrors
  ReadRegDWORD $R5 HKLM "${COM0COM_SERVICE_KEY}" "${DRIVER_OWNER_VALUE}"
  ${IfNot} ${Errors}
  ${AndIf} $R5 == 1
  ${AndIf} ${FileExists} "$INSTDIR\setupc.exe"
    SetOutPath "$INSTDIR"
    ; Any output (including an unfamiliar diagnostic) or process failure keeps
    ; the shared driver installed. No shared temporary file or shell pipeline.
    nsExec::ExecToStack '"$INSTDIR\setupc.exe" --silent list'
    Pop $R6
    Pop $R5
    ${If} $R6 == "0"
    ${AndIf} $R5 == ""
      ClearErrors
      ExecWait '"$INSTDIR\setupc.exe" --silent uninstall' $0
      ${If} ${Errors}
      ${OrIf} $0 != 0
        DetailPrint "TauTerm: Driver removal did not complete."
      ${EndIf}
    ${Else}
      DetailPrint "TauTerm: Empty port list not confirmed; keeping shared driver."
    ${EndIf}
    SetOutPath "$TEMP"
  ${EndIf}
  DeleteRegValue HKLM "${COM0COM_SERVICE_KEY}" "${DRIVER_OWNER_VALUE}"
!macroend

; Only remove the ledger and its own backups. Unknown files keep the directory
; alive. Never traverse a junction at either TauTerm-owned path component.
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
      RMDir "$R9"
    ${EndIf}
    RMDir "$R8"
  ${EndIf}
!macroend

; Tauri updater 以 /UPDATE 启动同一个 NSIS 安装器，并在更新模式下原地覆盖
; 文件，而不会先运行旧版本卸载器。因此必须在 Tauri 模板复制新文件之前
; 停掉 TauTermService；否则正在运行的 tauterm-service.exe 可能锁住旧文件，
; 导致在线更新无法覆盖。该 hook 位于 Tauri 的 CheckIfAppIsRunning 和 File
; 指令之前。普通手工安装/重装仍交给 Tauri 默认流程处理，不在这里强杀进程。
!macro NSIS_HOOK_PREINSTALL
  ${If} $UpdateMode = 1
    DetailPrint "TauTerm: Preparing running components for online update..."

    ; updater 通过 ShellExecute 启动安装器后才退出当前 GUI 进程。这里再次
    ; 结束主进程和 TauTerm 专属 WebView2 子进程，消除启动/退出之间的竞态。
    ExecWait '"taskkill.exe" /IM tauterm.exe /F /T' $0
    ExecWait '"taskkill.exe" /F /IM msedgewebview2.exe /FI "COMMANDLINE eq *TauTerm*" /T' $0

    ; 服务是 LocalSystem 常驻进程，必须在复制 tauterm-service.exe 前停止。
    ; 此处只停止进程以释放文件锁，不提前删除 SCM 注册：删除动作留到
    ; POSTINSTALL，避免 service marked-for-deletion 状态横跨文件复制阶段。
    ExecWait 'sc.exe stop TauTermService' $0
    StrCpy $R7 0
    ${Do}
      ExecWait '"taskkill.exe" /F /IM tauterm-service.exe /T' $0
      Sleep 300
      IntOp $R7 $R7 + 1
    ${LoopWhile} $R7 < 5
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
  ExecWait 'sc.exe query TauTermService' $2
  ${If} $2 == 0
    ExecWait 'sc.exe stop TauTermService' $2
    ExecWait 'sc.exe delete TauTermService' $2

    ; sc delete 可能短暂进入 MARKED_FOR_DELETE 状态；在 create 之前等待 SCM
    ; 真正确认旧服务消失，否则紧接着 sc create 会偶发 1072。
    StrCpy $R7 0
    ${Do}
      ExecWait 'sc.exe query TauTermService' $2
      ${If} $2 <> 0
        ${Break}
      ${EndIf}
      Sleep 250
      IntOp $R7 $R7 + 1
    ${LoopWhile} $R7 < 20
  ${EndIf}

  ExecWait 'sc.exe create TauTermService binPath= "$INSTDIR\tauterm-service.exe" start= delayed-auto' $2
  ${If} $2 != 0
    MessageBox MB_ICONEXCLAMATION \
      "Failed to register TauTermService (exit code $2).$\n\
       Virtual serial port feature will not be available."
  ${Else}
    ExecWait 'sc.exe failure TauTermService reset= 86400 actions= restart/5000/restart/5000/restart/5000' $2
    ExecWait 'sc.exe start TauTermService' $2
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

  ; ── 结束仍在运行的 TauTerm 程序 / WebView2 进程 ──
  ; 先结束 GUI，让服务端观察到客户端管道关闭并有机会按 ownership 释放本次
  ; 会话创建的端口；不要在这里同时强杀服务，否则会打断正常资源回收。
  DetailPrint "TauTerm: Terminating running application processes..."
  ExecWait '"taskkill.exe" /IM tauterm.exe /F /T' $0
  ExecWait '"taskkill.exe" /F /IM msedgewebview2.exe /FI "COMMANDLINE eq *TauTerm*" /T' $0
  Sleep 1000

  ; ── 停止并删除特权服务（LocalSystem，binPath 指向安装目录）──
  ; 先请求优雅停止，让服务完成已知 ownership 的回收；随后才强杀作为兜底，
  ; 避免卸载时人为制造 orphan。最后删除 SCM 注册并释放二进制文件锁。
  ExecWait 'sc.exe stop TauTermService' $0
  Sleep 1500
  StrCpy $R7 0
  ${Do}
    ExecWait '"taskkill.exe" /F /IM tauterm-service.exe /T' $0
    Sleep 300
    IntOp $R7 $R7 + 1
  ${LoopWhile} $R7 < 3
  ExecWait 'sc.exe delete TauTermService' $0

  ${If} $UpdateMode <> 1
    !insertmacro WithDriverMutationLock RemoveCom0comState
  ${EndIf}
  ; The generated Tauri uninstaller removes its files and empty directories.
!macroend

!macro RemoveCom0comState
  !insertmacro UninstallOwnedCom0com
  ; CSIDL_COMMON_APPDATA explicitly resolves the machine folder regardless
  ; of the shell context. On failure, leave the ledger in place.
  System::Call 'shell32::SHGetFolderPathW(p 0, i 0x23, p 0, i 0, w .r0) i.r1'
  ${If} $1 == 0
  ${AndIf} $0 != ""
    !insertmacro RemoveEndpointLedger "$0"
  ${EndIf}
!macroend
