; electron-builder omits these when customCheckAppRunning is defined.
; Keep its existing main-process exit flow before looking for the agent.
!include "getProcessInfo.nsh"
Var pid

!macro nekoWaitForAgent
  ; The application updater already uses --shutdown-for-update. Never run a
  ; program from a user-selected directory, even when Setup is elevated.
  neko_retry:
  StrCpy $2 30
  neko_wait:
  System::Call 'kernel32::OpenMutexW(i 0x100000, i 0, w "Local\NekoStatusPresenceAgent-v1") p.r0 ?e'
  Pop $1
  StrCmp $0 0 0 neko_busy
  StrCmp $1 2 neko_done neko_blocked ; only ERROR_FILE_NOT_FOUND proves absence
  neko_busy:
  System::Call 'kernel32::CloseHandle(p r0)'
  Sleep 100
  IntOp $2 $2 - 1
  StrCmp $2 0 0 neko_wait
  neko_blocked:
  MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "无法确认 Neko Status 活动提醒已退出。请从托盘选择“退出全部（本次）”或“退出后台功能（本次）”，然后重试。若看不到托盘图标，请在任务管理器确认 NekoPresenceAgent.exe 已退出。" /SD IDCANCEL IDRETRY neko_retry
  SetErrorLevel 2
  Quit
  neko_done:
!macroend

!macro customCheckAppRunning
  !insertmacro _CHECK_APP_RUNNING
  !insertmacro nekoWaitForAgent
!macroend

!macro customInit
  ; The elevated inner installer skips CHECK_APP_RUNNING in installSection.
  ${If} ${UAC_IsInnerInstance}
    !insertmacro nekoWaitForAgent
  ${EndIf}
!macroend

!ifdef BUILD_UNINSTALLER
Var nekoAgentDirectory

!macro customUnInit
  ; The uninstall section removes both product records and files before
  ; customUnInstall. Capture ownership here, but do nothing on cancellation.
  StrCpy $nekoAgentDirectory ""
  ${If} $installMode == "CurrentUser"
  ${AndIfNot} ${isUpdated}
    ; installUtil also passes /KEEP_APP_DATA when --delete-app-data replaces
    ; --updated. Neither kind of replacement may remove a login item.
    ${GetParameters} $0
    ClearErrors
    ${GetOptions} $0 "/KEEP_APP_DATA" $1
    ${If} ${Errors}
      ClearErrors
      ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"
      ReadRegStr $1 HKCU "${UNINSTALL_REGISTRY_KEY}" "UninstallString"
      StrCpy $2 $INSTDIR 2 1
      StrLen $3 $INSTDIR
      ${IfNot} ${Errors}
      ${AndIf} $2 S== ":\"
      ${AndIf} $3 < 260
      ${AndIf} $0 S== $INSTDIR
      ${AndIf} $1 S== '"$INSTDIR\${UNINSTALL_FILENAME}" /currentuser'
      ${AndIf} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      ${AndIf} ${FileExists} "$INSTDIR\resources\NekoPresenceAgent.exe"
        StrCpy $nekoAgentDirectory $INSTDIR
      ${EndIf}
    ${EndIf}
    ClearErrors
  ${EndIf}
!macroend

!macro customUnInstall
  ; Mode can change on the assisted uninstall page. Use the 64-bit HKCU
  ; view and compare the exact UTF-16 bytes, including the terminator.
  StrCmp $installMode "CurrentUser" 0 neko_keep
  StrCmp $nekoAgentDirectory "" neko_keep
  StrCmpS $nekoAgentDirectory $INSTDIR 0 neko_keep
  System::Call 'advapi32::RegOpenKeyExW(p -2147483647, w "Software\Microsoft\Windows\CurrentVersion\Run", i 0, i 0x103, *p .r0) i.r1'
  StrCmp $1 2 neko_keep
  StrCmp $1 0 0 neko_failed
  StrCpy $3 1024
  System::Alloc $3
  Pop $2
  StrCmp $2 0 neko_close
  System::Call 'advapi32::RegQueryValueExW(p r0, w "NekoStatusPresenceAgent", p 0, *i .r4, p r2, *i r3r3) i.r1'
  StrCmp $1 0 0 neko_free
  StrCmp $4 1 0 neko_free ; REG_SZ only
  StrCpy $5 '"$INSTDIR\resources\NekoPresenceAgent.exe" --background'
  StrLen $6 $5
  IntOp $6 $6 + 1
  IntOp $7 $6 * 2
  ${If} $3 != $7
    StrCpy $5 "$5 --autostart"
    StrLen $6 $5
    IntOp $6 $6 + 1
    IntOp $7 $6 * 2
  ${EndIf}
  StrCmp $3 $7 0 neko_free
  System::Call 'kernel32::CompareStringOrdinal(p r2, i r6, w r5, i r6, i 0) i.r8'
  ${If} $8 == 0
    StrCpy $1 "compare failed"
  ${EndIf}
  StrCmp $8 2 0 neko_free ; CSTR_EQUAL
  System::Call 'advapi32::RegDeleteValueW(p r0, w "NekoStatusPresenceAgent") i.r1'
  neko_free:
  System::Free $2
  neko_close:
  System::Call 'advapi32::RegCloseKey(p r0)'
  StrCmp $2 0 neko_failed
  StrCmp $1 0 neko_keep
  StrCmp $1 2 neko_keep
  StrCmp $1 234 neko_keep ; ERROR_MORE_DATA cannot be our bounded command
  neko_failed:
  MessageBox MB_OK|MB_ICONEXCLAMATION "已移除应用文件，但无法确认活动提醒的登录启动项已清理。请检查 Windows 启动应用。" /SD IDOK
  SetErrorLevel 2
  Quit
  neko_keep:
!macroend
!endif
