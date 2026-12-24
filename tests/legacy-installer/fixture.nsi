; Compile the pinned builder's real process check for both x86 passes.
; Exercise our hooks in a separate x64, single-section Wine fixture.
!ifdef RUNTIME
Target amd64-unicode
!define GETPROCESSINFO_INCLUDED
!else
Target x86-unicode
!endif
Name "Neko installer test"
OutFile "probe.exe"
RequestExecutionLevel user
SilentInstall silent
!include LogicLib.nsh
!include FileFunc.nsh
!define INSTALL_REGISTRY_KEY "Software\NekoProbe"
!define UNINSTALL_REGISTRY_KEY "Software\NekoProbe\Uninstall"
!define UNINSTALL_FILENAME "Uninstall NekoProbe.exe"
!define APP_EXECUTABLE_FILENAME "NekoProbe.exe"
!define PRODUCT_NAME "NekoProbe"
!define isUpdated '$updated == "yes"'
!define UAC_IsInnerInstance '$inner == "yes"'
!ifdef BUILD_UNINSTALLER
Var installMode
!endif
Var updated
!ifndef BUILD_UNINSTALLER
Var inner
!else ifdef RUNTIME
Var inner
!endif
!include "${SOURCE}"

!ifndef RUNTIME
!include "allowOnlyOneInstallerInstance.nsh"
LangString appRunning 1033 "busy"
LangString appCannotBeClosed 1033 "close"
!ifdef BUILD_UNINSTALLER
Section
  WriteUninstaller "$TEMP\probe-un.exe"
SectionEnd
Section "Uninstall"
  StrCpy $installMode "CurrentUser"
  StrCpy $updated ""
  !insertmacro customUnInit
  !insertmacro CHECK_APP_RUNNING
  !insertmacro customUnInstall
!else
Function .onInit
  StrCpy $inner ""
  StrCpy $updated ""
  !insertmacro customInit
FunctionEnd
Section
  !insertmacro CHECK_APP_RUNNING
!endif
SectionEnd
!else

Var scenario
Var blocker
Var command
!define RUN "Software\Microsoft\Windows\CurrentVersion\Run"
!define VALUE "NekoStatusPresenceAgent"

!macro checkRawSize code
  StrLen $4 $command
  IntOp $4 $4 * 2
  System::Call 'advapi32::RegOpenKeyExW(p -2147483647,w "${RUN}",i 0,i 0x101,*p .r0) i.r1'
  StrCmp $1 0 0 failed
  System::Call 'advapi32::RegQueryValueExW(p r0,w "${VALUE}",p 0,p 0,p 0,*i .r3) i.r1'
  System::Call 'advapi32::RegCloseKey(p r0)'
  ${If} $1 != 0
  ${OrIf} $3 != $4
    SetErrorLevel ${code}
    Quit
  ${EndIf}
!macroend

!macro _CHECK_APP_RUNNING
  StrCpy $pid "checked"
  ${If} $scenario == "main-exits"
    System::Call 'kernel32::CloseHandle(p $blocker)'
  ${EndIf}
!macroend

Function elevatedCheck
  !insertmacro customInit
FunctionEnd

Section
  ; Refuse native Windows even if the executable escapes the temporary lab.
  System::Call 'kernel32::GetModuleHandleW(w "ntdll.dll") p.r0'
  System::Call 'kernel32::GetProcAddress(p r0,m "wine_get_version") p.r1'
  StrCmp $1 0 failed
  IfFileExists "C:\neko-synthetic-installer-probe" 0 failed
  ReadEnvStr $scenario "NEKO_TEST_CASE"
  StrCmp $scenario "" failed
  SetRegView 64
  StrCpy $INSTDIR "C:\Neko 试用"
  StrCpy $installMode "CurrentUser"
  ${GetParameters} $0
  ${GetOptions} $0 "--updated" $1
  ${IfNot} ${Errors}
    StrCpy $updated "yes"
  ${EndIf}
  ClearErrors
  ${If} $scenario == "wrong-object"
    System::Call 'kernel32::CreateEventW(p 0,i 0,i 0,w "Local\NekoStatusPresenceAgent-v1") p.s'
    Pop $blocker
  ${ElseIf} $scenario == "agent-busy"
  ${OrIf} $scenario == "inner-busy"
  ${OrIf} $scenario == "main-exits"
    System::Call 'kernel32::CreateMutexW(p 0,i 0,w "Local\NekoStatusPresenceAgent-v1") p.s'
    Pop $blocker
  ${EndIf}
  ${If} $scenario == "inner-busy"
    StrCpy $inner "yes"
    Call elevatedCheck
    Goto failed
  ${EndIf}
  !insertmacro customCheckAppRunning
  StrCmp $pid "checked" 0 failed

  CreateDirectory "$INSTDIR\resources"
  FileOpen $0 "$INSTDIR\${APP_EXECUTABLE_FILENAME}" w
  FileClose $0
  FileOpen $0 "$INSTDIR\resources\NekoPresenceAgent.exe" w
  FileClose $0
  WriteRegStr HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_REGISTRY_KEY}" "UninstallString" '"$INSTDIR\${UNINSTALL_FILENAME}" /currentuser'
  StrCpy $command '"$INSTDIR\resources\NekoPresenceAgent.exe" --background'
  ${If} $scenario == "new"
    StrCpy $command "$command --autostart"
  ${ElseIf} $scenario == "other"
    StrCpy $command '"D:\other\resources\NekoPresenceAgent.exe" --background'
  ${ElseIf} $scenario == "extra"
    StrCpy $command "$command --channel=dev"
  ${ElseIf} $scenario == "same-size"
    StrCpy $command '"$INSTDIR\resources\NekoPresenceAgent.exe" --backgrounD'
  ${ElseIf} $scenario == "missing"
    Delete "$INSTDIR\resources\NekoPresenceAgent.exe"
  ${ElseIf} $scenario == "unregistered"
    DeleteRegValue HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"
  ${ElseIf} $scenario == "bad-record"
    WriteRegStr HKCU "${UNINSTALL_REGISTRY_KEY}" "UninstallString" "foreign"
  ${EndIf}
  WriteRegStr HKCU "${RUN}" "NekoStatusPresenceAgentDev" "synthetic-development-entry"
  ${If} $scenario == "expand"
    WriteRegExpandStr HKCU "${RUN}" "${VALUE}" "$command"
  ${ElseIf} $scenario == "unterminated"
    StrLen $0 $command
    IntOp $0 $0 * 2
    ; A following NUL may make RegSetValueExW repair a short buffer.
    StrCpy $1 "$command!"
    System::Call 'advapi32::RegSetKeyValueW(p -2147483647,w "${RUN}",w "${VALUE}",i 1,w r1,i r0) i.r2'
    StrCmp $2 0 0 failed
  ${Else}
    WriteRegStr HKCU "${RUN}" "${VALUE}" "$command"
  ${EndIf}
  IfErrors failed
  ${If} $scenario == "unterminated"
    !insertmacro checkRawSize 58
  ${EndIf}
  !insertmacro customUnInit
  ${If} $scenario == "machine"
    StrCpy $installMode "all"
  ${ElseIf} $scenario == "moved"
    StrCpy $INSTDIR "C:\Neko other"
  ${EndIf}
  DeleteRegKey HKCU "${INSTALL_REGISTRY_KEY}"
  ${If} $scenario != "cancel"
    !insertmacro customUnInstall
  ${EndIf}
  ${If} $scenario == "unterminated"
    !insertmacro checkRawSize 59
    DeleteRegValue HKCU "${RUN}" "${VALUE}"
    Goto done
  ${EndIf}
  ClearErrors
  ReadRegStr $0 HKCU "${RUN}" "${VALUE}"
  ${If} $scenario == "old"
  ${OrIf} $scenario == "new"
  ${OrIf} $scenario == "main-exits"
    IfErrors done failed
  ${EndIf}
  IfErrors failed
  StrCmpS $0 "$command" 0 failed
  DeleteRegValue HKCU "${RUN}" "${VALUE}"
  done:
  ReadRegStr $0 HKCU "${RUN}" "NekoStatusPresenceAgentDev"
  StrCmpS $0 "synthetic-development-entry" 0 failed
  DeleteRegValue HKCU "${RUN}" "NekoStatusPresenceAgentDev"
  SetErrorLevel 0
  Quit
  failed:
  SetErrorLevel 57
  Quit
SectionEnd
!endif
