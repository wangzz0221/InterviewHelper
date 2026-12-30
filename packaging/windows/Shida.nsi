Unicode true
!define MUI_ICON "Shida.ico"
!define MUI_UNICON "Shida.ico"
!include "MUI2.nsh"
!include "x64.nsh"
!include "LogicLib.nsh"
!define KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Shida"
!define NAME "拾答 Shida"
Name "${NAME}"
OutFile "..\..\release\Shida-Setup-v1.1-x64.exe"
InstallDir "$LOCALAPPDATA\Programs\Shida"
InstallDirRegKey HKCU "${KEY}" "InstallLocation"
RequestExecutionLevel user
SetCompressor zlib
VIProductVersion "1.1.0.0"
VIAddVersionKey "ProductName" "${NAME}"
VIAddVersionKey "ProductVersion" "v1.1"
VIAddVersionKey "FileDescription" "拾答 Windows 安装程序"
VIAddVersionKey "FileVersion" "1.1.0.0"
VIAddVersionKey "LegalCopyright" "Shida"

!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TITLE "安装拾答 Shida v1.1"
!define MUI_WELCOMEPAGE_TEXT "此安装程序将为当前 Windows 用户安装拾答及本地运行环境。$\r$\n$\r$\n请先从系统托盘退出旧版拾答。安装和卸载均保留已有的面试记录、资料和设置。"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\Shida.exe"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_UNPAGE_FINISH
!insertmacro MUI_LANGUAGE "SimpChinese"

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "请使用 64 位 Windows。" /SD IDOK
    Abort
  ${EndIf}
FunctionEnd

; 运行时拒绝覆盖和卸载，不强行终止应用或打断写库。
!macro CheckClosed
  IfFileExists "$INSTDIR\Shida.exe" 0 closed
  ClearErrors
  FileOpen $0 "$INSTDIR\Shida.exe" a
  IfErrors locked
  FileClose $0
  Goto closed
  locked:
    MessageBox MB_ICONSTOP "无法修改程序文件。请先从托盘退出拾答，并检查目录权限。" /SD IDOK
    Abort
  closed:
!macroend

Section "拾答"
  SetShellVarContext current
  ReadRegStr $0 HKCU "${KEY}" "InstallLocation"
  StrCmp $0 "" fresh
  StrCmp $0 "$INSTDIR" ready conflict
  fresh:
    IfFileExists "$INSTDIR\*.*" 0 ready
    FindFirst $1 $2 "$INSTDIR\*.*"
    loop:
      StrCmp $2 "" empty
      StrCmp $2 "." next
      StrCmp $2 ".." next
      FindClose $1
      Goto conflict
    next:
      FindNext $1 $2
      Goto loop
    empty:
      FindClose $1
      Goto ready
  conflict:
    MessageBox MB_ICONSTOP "请选择空文件夹。已安装拾答时，请使用原安装目录。" /SD IDOK
    Abort
  ready:
  !insertmacro CheckClosed
  SetOutPath "$INSTDIR"
  SetOverwrite on
  !include "..\..\.smoke\install-files.nsh"
  SetOutPath "$INSTDIR"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$SMPROGRAMS\拾答 Shida.lnk" "$INSTDIR\Shida.exe"
  CreateShortcut "$DESKTOP\拾答 Shida.lnk" "$INSTDIR\Shida.exe"
  WriteRegStr HKCU "${KEY}" "DisplayName" "${NAME}"
  WriteRegStr HKCU "${KEY}" "DisplayVersion" "v1.1"
  WriteRegStr HKCU "${KEY}" "DisplayIcon" "$INSTDIR\Shida.exe"
  WriteRegStr HKCU "${KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${KEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  ReadRegStr $0 HKCU "${KEY}" "InstallLocation"
  StrCmp $0 "$INSTDIR" +2
  Abort
  !insertmacro CheckClosed
  Delete "$SMPROGRAMS\拾答 Shida.lnk"
  Delete "$DESKTOP\拾答 Shida.lnk"
  ; 清单之外的文件由用户持有。只删空目录，不递归删除安装目录。
  !include "..\..\.smoke\uninstall-files.nsh"
  Delete "$INSTDIR\Uninstall.exe"
  DeleteRegKey HKCU "${KEY}"
  RMDir "$INSTDIR"
SectionEnd
