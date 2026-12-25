; electron-builder 25 supplies the 7z payload, checksums, MUI translations,
; plugins and a generated list of literal paths. Its stock install section
; can run an arbitrary registered uninstaller and terminate other clients.
; Keep this product per-user, including during upgrades and quiet removal.
!include "MUI2.nsh"
!include "x64.nsh"
!include "LogicLib.nsh"
!define TARGET "$LOCALAPPDATA\Programs\Neko Next Electron"
!define APPLICATION "NekoNextElectron.exe"
!define UNINSTALL "Uninstall Neko Next.exe"
!define STAMP "neko-electron.install"
!define STAMP_SHA "5db43aaf72c77892d73f00e01e9b9c437d901bb3409cf57b8bbda9a656963d87"
!define INVENTORY "neko-electron.files"
!define REGISTER "Software\Microsoft\Windows\CurrentVersion\Uninstall\com.koirin.neko.next.electron"
!define RUN "Software\Microsoft\Windows\CurrentVersion\Run"
!define LINK "$SMPROGRAMS\Neko Next.lnk"

Name "Neko Next"
BrandingText "Neko Next  ${VERSION}"
RequestExecutionLevel user
InstallDir "${TARGET}"
CRCCheck force
ManifestDPIAware true
ShowInstDetails nevershow
ShowUninstDetails nevershow
!define MUI_WELCOMEPAGE_TEXT "$(intro)"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_TEXT "$(installed)"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_UNPAGE_FINISH
!insertmacro addLangs

LangString intro ${LANG_SIMPCHINESE} "为当前 Windows 账户安装 Neko Next。不会打开分享或更改登录启动项。$\r$\n$\r$\n安装位置$\r$\n${TARGET}$\r$\n$\r$\n请先从托盘退出 Neko Next。旧版设置会保留。"
LangString intro ${LANG_ENGLISH} "Install Neko Next for this Windows account. Sharing and login settings will stay unchanged.$\r$\n$\r$\n${TARGET}$\r$\n$\r$\nQuit Neko Next from the tray before continuing. Existing preferences will be kept."
LangString installed ${LANG_SIMPCHINESE} "Neko Next 已安装。请先查看开始菜单。如果没有新快捷方式，直接打开以下程序。$\r$\n$\r$\n${TARGET}\${APPLICATION}$\r$\n$\r$\n安装程序会保留同名的已有快捷方式。"
LangString installed ${LANG_ENGLISH} "Neko Next is installed. Check the Start menu or launch it here.$\r$\n$\r$\n${TARGET}\${APPLICATION}$\r$\n$\r$\nExisting shortcuts with the same name are preserved."
LangString busy ${LANG_SIMPCHINESE} "请先从托盘退出 Neko Next，再重试。如果正在安装或卸载，请等操作结束。"
LangString busy ${LANG_ENGLISH} "Quit Neko Next from the tray and wait for any other setup to finish, then retry."
LangString blocked ${LANG_SIMPCHINESE} "无法确认程序文件归属。请使用原 Windows 账户，检查下列目录是否被占用、修改或重定向。$\r$\n$\r$\n${TARGET}$\r$\n$\r$\n如果已卸载，仅剩个人文件，请完整备份后将原目录改名，再重新安装。"
LangString blocked ${LANG_ENGLISH} "Cannot verify this installation. Use the original Windows account and check for a busy, modified or redirected folder.$\r$\n$\r$\n${TARGET}$\r$\n$\r$\nIf you already uninstalled and only personal files remain, back them up in full, rename the folder and run setup again."
LangString pending ${LANG_SIMPCHINESE} "发现保留的安装或卸载暂存目录。$\r$\n$\r$\n${TARGET}.setup$\r$\n$\r$\n请先检查安装目录和暂存目录，完整备份后再将暂存目录改名保留。其中可能有尚未恢复的原文件，请勿直接删除。"
LangString pending ${LANG_ENGLISH} "A setup folder remains.$\r$\n$\r$\n${TARGET}.setup$\r$\n$\r$\nInspect both the installation and this folder. Back them up before renaming the setup folder. It may contain files awaiting recovery. Do not delete it."
LangString changed ${LANG_SIMPCHINESE} "新版本的程序文件列表有变化。请先在 Windows 设置的「已安装的应用」中卸载原来的 Neko Next，再安装此版本。卸载会保留个人设置，登录启动项需重新开启。"
LangString changed ${LANG_ENGLISH} "The package layout has changed. Uninstall the existing Neko Next in Windows Settings, then run setup again. Your preferences will be kept. Re-enable launch at login if needed."
LangString interrupted ${LANG_SIMPCHINESE} "安装未完成。请检查磁盘空间与文件权限。如果安装目录旁保留了 .setup 文件夹，请先备份并检查其中的文件。"
LangString interrupted ${LANG_ENGLISH} "Setup could not finish. Check disk space and permissions. If a .setup folder remains next to the installation, save and inspect its contents before retrying."

Var lease
Var staging
Var previous
Var priorVersion
Var priorDigest
Var currentDigest
Var book
Var staged

!macro deny error
  MessageBox MB_OK|MB_ICONEXCLAMATION "$(${error})" /SD IDOK
  SetErrorLevel 2
  Quit
!macroend

; Refuse an occupied or inaccessible mutex. Retain ownership through every
; change so a new instance cannot start in between validation and removal.
!macro customCheckAppRunning
  System::Call 'kernel32::CreateMutexW(p 0, i 1, w "Local\NekoDesktopNext-v2") p.r0 ?e'
  Pop $1
  ${If} $0 == 0
  ${OrIf} $1 == 183
    !insertmacro deny busy
  ${EndIf}
  StrCpy $lease $0
!macroend

!macro releaseApp
  StrCpy $0 $lease
  System::Call 'kernel32::ReleaseMutex(p r0)'
  System::Call 'kernel32::CloseHandle(p r0)'
!macroend

!macro begin
  SetShellVarContext current
  SetRegView 64
  ${IfNot} ${RunningX64}
  ${OrIf} $LOCALAPPDATA == ""
  ${OrIf} $INSTDIR S!= "${TARGET}"
    Goto unsafe
  ${EndIf}
  !insertmacro customCheckAppRunning
  SetOutPath "$TEMP"
  StrCpy $staging "$INSTDIR.setup"
!macroend

!macro directory path
  System::Call 'kernel32::GetFileAttributesW(w "${path}") i.r0'
  IntOp $0 $0 & 0x410
  StrCmp $0 16 0 unsafe ; directory present and not a junction or symlink
!macroend

!macro checkStaging
  System::Call 'kernel32::GetFileAttributesW(w "$staging") i.r0 ?e'
  Pop $1
  ${If} $0 != -1
    !insertmacro deny pending
  ${ElseIf} $1 != 2
  ${AndIf} $1 != 3
    Goto unsafe
  ${EndIf}
!macroend

!macro finishStaging
  ClearErrors
  RMDir "$staging"
  ${If} ${Errors}
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(pending)" /SD IDOK
    SetErrorLevel 3
  ${EndIf}
  !insertmacro releaseApp
!macroend

!macro knownDirectory name
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR\${name}") i.r0 ?e'
  Pop $1
  ${If} $0 == -1
    ${If} $1 != 2
    ${AndIf} $1 != 3
      Goto unsafe
    ${EndIf}
  ${Else}
    IntOp $0 $0 & 0x410
    StrCmp $0 16 0 unsafe
  ${EndIf}
!macroend

!macro verifyMember name unused
  ; A previous version can lack a new member. Never replace a file that
  ; wasn't recorded, or now has different contents, even at a known name.
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR\${name}") i.r0 ?e'
  Pop $1
  ${If} $0 == -1
    ${If} $1 != 2
    ${AndIf} $1 != 3
      Goto unsafe
    ${EndIf}
  ${Else}
    IntOp $0 $0 & 0x410
    StrCmp $0 0 0 unsafe
    ReadINIStr $1 "$INSTDIR\${INVENTORY}" "files" "${name}"
    StrLen $0 $1
    StrCmp $0 64 0 unsafe
    ${StdUtils.HashFile} $0 "SHA2-256" "$INSTDIR\${name}"
    StrCmp $0 $1 0 unsafe
  ${EndIf}
!macroend

!macro verifyPrevious layoutError
  !insertmacro directory "$INSTDIR"
  ReadRegStr $0 HKCU "${REGISTER}" "InstallLocation"
  StrCmpS $0 $INSTDIR 0 unsafe
  ReadRegStr $0 HKCU "${REGISTER}" "UninstallString"
  StrCmpS $0 '"$INSTDIR\${UNINSTALL}"' 0 unsafe
  ReadRegStr $priorVersion HKCU "${REGISTER}" "DisplayVersion"
  ReadRegStr $priorDigest HKCU "${REGISTER}" "InventorySHA256"
  StrLen $0 $priorDigest
  StrCmp $0 64 0 unsafe
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR\${INVENTORY}") i.r0'
  IntOp $0 $0 & 0x410
  StrCmp $0 0 0 unsafe
  ${StdUtils.HashFile} $0 "SHA2-256" "$INSTDIR\${INVENTORY}"
  StrCmp $0 $priorDigest 0 unsafe
  !insertmacro verifyMember "${STAMP}" ""
  !insertmacro verifyMember "${UNINSTALL}" ""
  IfFileExists "$INSTDIR\${UNINSTALL}" 0 unsafe
  ${StdUtils.HashFile} $0 "SHA2-256" "$INSTDIR\${STAMP}"
  StrCmp $0 "${STAMP_SHA}" 0 unsafe
  ; The uninstaller embedded in the old package is the only component
  ; that can safely retire its complete set of hard-coded file names.
  ReadINIStr $0 "$INSTDIR\${INVENTORY}" "layout" "SHA256"
  StrCmpS $0 "${NEKO_LAYOUT_SHA256}" 0 ${layoutError}
  !insertmacro payloadFolders knownDirectory
!macroend

!macro allMembers action
  !insertmacro payloadFiles ${action}
  !insertmacro ${action} "${UNINSTALL}" ""
  !insertmacro ${action} "${STAMP}" ""
  !insertmacro ${action} "${INVENTORY}" ""
!macroend

!macro checkExtracted name digest
  ${StdUtils.HashFile} $0 "SHA2-256" "$staging\new\${name}"
  StrCmp $0 "${digest}" 0 stageFailed
  FileWrite $book "${name}=$0$\r$\n"
  IfErrors stageFailed
!macroend

!macro backupFolder name
  CreateDirectory "$staging\old\${name}"
  IfErrors fail
!macroend

!macro prepareFolder name
  !insertmacro backupFolder "${name}"
  CreateDirectory "$INSTDIR\${name}"
  IfErrors fail
!macroend

!macro movePrevious name unused
  ${If} ${FileExists} "$INSTDIR\${name}"
    Rename "$INSTDIR\${name}" "$staging\old\${name}"
    IfErrors restorePrevious
  ${EndIf}
!macroend

!macro moveNew name unused
  Rename "$staging\new\${name}" "$INSTDIR\${name}"
  IfErrors undoNew
!macroend

!macro undoMember name unused
  ${IfNot} ${FileExists} "$staging\new\${name}"
    Rename "$INSTDIR\${name}" "$staging\new\${name}"
  ${EndIf}
!macroend

!macro restoreMember name unused
  ${If} ${FileExists} "$staging\old\${name}"
    Rename "$staging\old\${name}" "$INSTDIR\${name}"
  ${EndIf}
!macroend

!macro deleteMember name unused
  Delete "$9\${name}"
!macroend

!macro clean root
  StrCpy $9 "${root}"
  !insertmacro allMembers deleteMember
  !insertmacro removeEmptyFolders "$9"
  RMDir "$9"
!macroend

!macro unregister
  DeleteRegValue HKCU "${REGISTER}" "DisplayName"
  DeleteRegValue HKCU "${REGISTER}" "DisplayVersion"
  DeleteRegValue HKCU "${REGISTER}" "DisplayIcon"
  DeleteRegValue HKCU "${REGISTER}" "Publisher"
  DeleteRegValue HKCU "${REGISTER}" "InstallLocation"
  DeleteRegValue HKCU "${REGISTER}" "UninstallString"
  DeleteRegValue HKCU "${REGISTER}" "QuietUninstallString"
  DeleteRegValue HKCU "${REGISTER}" "NoModify"
  DeleteRegValue HKCU "${REGISTER}" "NoRepair"
  DeleteRegValue HKCU "${REGISTER}" "InventorySHA256"
  DeleteRegValue HKCU "${REGISTER}" "ShortcutSHA256"
  DeleteRegKey /ifempty HKCU "${REGISTER}"
!macroend

Section "Neko Next"
  !insertmacro begin
  !insertmacro directory "$LOCALAPPDATA"
  CreateDirectory "$LOCALAPPDATA\Programs"
  !insertmacro directory "$LOCALAPPDATA\Programs"
  !insertmacro checkStaging
  StrCpy $previous 0
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR") i.r0 ?e'
  Pop $1
  ${If} $0 != -1
    !insertmacro verifyPrevious incompatible
    StrCpy $previous 1
  ${Else}
    StrCmp $1 2 0 unsafe
    ; A pre-existing registration may belong to a different installation.
    System::Call 'advapi32::RegOpenKeyExW(p -2147483647,w "${REGISTER}",i 8,i 0x101,*p .r0) i.r1'
    ${If} $1 != 2
    ${AndIf} $1 != 3
      Goto unsafe
    ${EndIf}
  ${EndIf}

  ; Only a freshly created staging folder may receive files. Never reuse a
  ; pre-existing directory, including debris from a power loss.
  System::Call 'kernel32::CreateDirectoryW(w "$staging",p 0) i.r0'
  StrCmp $0 1 0 unsafe
  InitPluginsDir
  ClearErrors
  SetCompress off
  File "/oname=$PLUGINSDIR\payload.7z" "${APP_64}"
  SetCompress auto
  IfErrors fail
  ${StdUtils.HashFile} $0 "SHA2-512" "$PLUGINSDIR\payload.7z"
  StrCmp $0 "${APP_64_HASH}" 0 fail
  SetOutPath "$staging\new"
  IfErrors fail
  Nsis7z::Extract "$PLUGINSDIR\payload.7z"
  SetOutPath "$TEMP"
  ClearErrors
  WriteUninstaller "$staging\new\${UNINSTALL}"
  FileOpen $0 "$staging\new\${STAMP}" w
  IfErrors fail
  FileWrite $0 "com.koirin.neko.next.electron/1"
  FileClose $0
  FileOpen $book "$staging\new\${INVENTORY}" w
  IfErrors fail
  FileWrite $book "[layout]$\r$\nSHA256=${NEKO_LAYOUT_SHA256}$\r$\n[files]$\r$\n"
  !insertmacro payloadFiles checkExtracted
  !insertmacro checkExtracted "${STAMP}" "${STAMP_SHA}"
  ${StdUtils.HashFile} $0 "SHA2-256" "$staging\new\${UNINSTALL}"
  StrLen $1 $0
  StrCmp $1 64 0 stageFailed
  FileWrite $book "${UNINSTALL}=$0$\r$\n"
  FileClose $book
  IfErrors fail
  ${StdUtils.HashFile} $currentDigest "SHA2-256" "$staging\new\${INVENTORY}"
  StrLen $1 $currentDigest
  StrCmp $1 64 0 fail

  ClearErrors
  !insertmacro directory "$LOCALAPPDATA"
  !insertmacro directory "$LOCALAPPDATA\Programs"
  !insertmacro directory "$staging"
  !insertmacro directory "$staging\new"
  ${If} $previous == 1
    ; Leave unrelated files exactly where they are. Locked members cause
    ; the previous files to be restored before any registration changes.
    ; Re-check ownership after extraction, close to the actual replacement.
    StrCpy $staged 1
    !insertmacro verifyPrevious incompatible
    !insertmacro payloadFiles verifyMember
    ClearErrors
    CreateDirectory "$staging\old"
    !insertmacro payloadFolders prepareFolder
    !insertmacro allMembers movePrevious
    !insertmacro allMembers moveNew
  ${Else}
    Rename "$staging\new" "$INSTDIR"
    IfErrors fail
  ${EndIf}

  ClearErrors
  WriteRegStr HKCU "${REGISTER}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${REGISTER}" "DisplayName" "Neko Next"
  WriteRegStr HKCU "${REGISTER}" "DisplayIcon" "$INSTDIR\${APPLICATION},0"
  WriteRegStr HKCU "${REGISTER}" "Publisher" "NF Team"
  WriteRegStr HKCU "${REGISTER}" "UninstallString" '"$INSTDIR\${UNINSTALL}"'
  WriteRegStr HKCU "${REGISTER}" "QuietUninstallString" '"$INSTDIR\${UNINSTALL}" /S'
  WriteRegDWORD HKCU "${REGISTER}" "NoModify" 1
  WriteRegDWORD HKCU "${REGISTER}" "NoRepair" 1
  WriteRegStr HKCU "${REGISTER}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${REGISTER}" "InventorySHA256" "$currentDigest"
  IfErrors regFailed

  ; A dangling link still owns its name. Skip optional shortcut creation
  ; unless the menu is a local directory and the name is really absent.
  System::Call 'kernel32::GetFileAttributesW(w "$SMPROGRAMS") i.r2'
  IntOp $2 $2 & 0x410
  System::Call 'kernel32::GetFileAttributesW(w "${LINK}") i.r0 ?e'
  Pop $1
  ${If} $previous == 0
  ${AndIf} $2 == 16
  ${AndIf} $0 == -1
  ${AndIf} $1 == 2
    SetOutPath "$INSTDIR"
    CreateShortcut "${LINK}" "$INSTDIR\${APPLICATION}"
    ${IfNot} ${Errors}
      WinShell::SetLnkAUMI "${LINK}" "${APP_ID}"
      ${StdUtils.HashFile} $0 "SHA2-256" "${LINK}"
      WriteRegStr HKCU "${REGISTER}" "ShortcutSHA256" "$0"
    ${EndIf}
    SetOutPath "$TEMP"
  ${EndIf}
  !insertmacro clean "$staging\old"
  !insertmacro removeEmptyFolders "$staging\new"
  RMDir "$staging\new"
  !insertmacro finishStaging
  Goto done

  regFailed:
    ${If} $previous == 0
      !insertmacro unregister
      Rename "$INSTDIR" "$staging\new"
      Goto fail
    ${EndIf}
    WriteRegStr HKCU "${REGISTER}" "DisplayVersion" "$priorVersion"
    WriteRegStr HKCU "${REGISTER}" "InventorySHA256" "$priorDigest"
  undoNew:
    !insertmacro allMembers undoMember
  restorePrevious:
    !insertmacro allMembers restoreMember
    Goto fail
  stageFailed:
    FileClose $book
  fail:
    !insertmacro clean "$staging\new"
    ; Never delete the old copy when a rollback could not finish.
    !insertmacro removeEmptyFolders "$staging\old"
    RMDir "$staging\old"
    RMDir "$staging"
    !insertmacro deny interrupted
  incompatible:
    StrCmp $staged 1 fail
    !insertmacro deny changed
  unsafe:
    StrCmp $staged 1 fail
    !insertmacro deny blocked
  done:
SectionEnd

; Match the same UTF-16 REG_SZ bytes, including the final NUL, that
; client/host/startup.ts registers. Extra arguments and other types survive.
Function un.loginItem
  ; A read-only Run key is common on managed systems. Request write access
  ; only for a match, then recheck the bytes on the same handle used to delete.
  StrCpy $9 257 ; KEY_QUERY_VALUE | KEY_WOW64_64KEY
  inspect:
  System::Call 'advapi32::RegOpenKeyExW(p -2147483647,w "${RUN}",i 8,i r9,*p .r0) i.r1'
  StrCmp $1 2 done
  StrCmp $1 3 done
  StrCmp $1 0 0 unsafe
  StrCpy $3 520
  System::Alloc $3
  Pop $2
  StrCmp $2 0 close
  System::Call 'advapi32::RegQueryValueExW(p r0,w "NekoNextElectron",p 0,*i .r4,p r2,*i r3r3) i.r1'
  StrCmp $1 0 0 free
  StrCmp $4 1 0 free
  StrCpy $5 '"$INSTDIR\${APPLICATION}" --background'
  StrLen $6 $5
  IntOp $6 $6 + 1
  IntOp $7 $6 * 2
  StrCmp $3 $7 0 free
  System::Call 'kernel32::CompareStringOrdinal(p r2,i r6,w r5,i r6,i 0) i.r8'
  StrCmp $8 2 0 free
  StrCmp $9 259 remove
  System::Free $2
  System::Call 'advapi32::RegCloseKey(p r0)'
  StrCpy $9 259 ; also KEY_SET_VALUE
  Goto inspect
  remove:
  System::Call 'advapi32::RegDeleteValueW(p r0,w "NekoNextElectron") i.r1'
  free:
    System::Free $2
  close:
    System::Call 'advapi32::RegCloseKey(p r0)'
    StrCmp $2 0 unsafe
    StrCmp $1 0 done
    StrCmp $1 2 done
    StrCmp $1 234 done
  unsafe:
    SetErrors
    Return
  done:
    ClearErrors
FunctionEnd

Section "Uninstall"
  !insertmacro begin
  !insertmacro directory "$LOCALAPPDATA"
  !insertmacro directory "$LOCALAPPDATA\Programs"
  !insertmacro checkStaging
  !insertmacro verifyPrevious unsafe
  !insertmacro payloadFiles verifyMember
  ; First reserve the installed members. A sharing violation must leave
  ; both the current application and its login item intact.
  System::Call 'kernel32::CreateDirectoryW(w "$staging",p 0) i.r0'
  StrCmp $0 1 0 unsafe
  ClearErrors
  CreateDirectory "$staging\old"
  !insertmacro payloadFolders backupFolder
  !insertmacro allMembers movePrevious
  Call un.loginItem
  IfErrors restorePrevious
  ReadRegStr $1 HKCU "${REGISTER}" "ShortcutSHA256"
  StrLen $0 $1
  System::Call 'kernel32::GetFileAttributesW(w "$SMPROGRAMS") i.r2'
  IntOp $2 $2 & 0x410
  System::Call 'kernel32::GetFileAttributesW(w "${LINK}") i.r3'
  IntOp $3 $3 & 0x410
  ${If} $0 == 64
  ${AndIf} $2 == 16
  ${AndIf} $3 == 0
    ${StdUtils.HashFile} $0 "SHA2-256" "${LINK}"
    ${If} $0 == $1
      Delete "${LINK}"
    ${EndIf}
  ${EndIf}
  !insertmacro clean "$staging\old"
  !insertmacro removeEmptyFolders "$INSTDIR"
  RMDir "$INSTDIR"
  !insertmacro unregister
  !insertmacro finishStaging
  Goto done
  restorePrevious:
    !insertmacro allMembers restoreMember
  fail:
    !insertmacro removeEmptyFolders "$staging\old"
    RMDir "$staging\old"
    RMDir "$staging"
  unsafe:
    !insertmacro deny blocked
  done:
SectionEnd
