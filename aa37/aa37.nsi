Unicode true
RequestExecutionLevel user
CRCCheck force
SetCompressor /SOLID zlib
SetCompress force
!include "MUI2.nsh"
!include "x64.nsh"
!define APP "Agents Anywhere AA37"
!define DEST "$LOCALAPPDATA\Programs\AgentsAnywhere-AA37"
!define KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\AgentsAnywhere-AA37"
!define SHORT "Agents Anywhere AA37.lnk"
Name "Agents Anywhere AA37 本地修正版"
OutFile "release\AA37-Windows-x64-Setup.exe"
VIProductVersion "3.0.1.37"
VIAddVersionKey "ProductName" "Agents Anywhere AA37"
VIAddVersionKey "FileDescription" "AA37 Windows x64 · 个人本地构建"
VIAddVersionKey "FileVersion" "3.0.1.37"
VIAddVersionKey "LegalCopyright" "Agents Anywhere Contributors · Apache-2.0"
!define MUI_WELCOMEPAGE_TITLE "安装 Agents Anywhere AA37"
!define MUI_WELCOMEPAGE_TEXT "个人本地修正版，仅供 Windows x64 当前用户。$\r$\n$\r$\n请先从托盘退出其他版本。各版本共享此用户的 AA 数据。安装程序不会导入账号或配对。$\r$\n$\r$\n安装位置$\r$\n${DEST}$\r$\n$\r$\n安装后从桌面打开，在新电脑上自行登录和配对。"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_LICENSE "work\app\AA-LICENSE.txt"
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_TEXT "桌面和开始菜单已创建快捷方式。$\r$\n$\r$\n首次启动请登录并配对。安装程序不会自动启动 AA。"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

!macro PlainDirectory PATH
  System::Call 'kernel32::GetFileAttributesW(w "${PATH}") i.r0'
  ${If} $0 != -1
    IntOp $0 $0 & 0x410
    ${If} $0 != 16
      MessageBox MB_ICONSTOP "目录类型异常，已停止操作。$\r$\n${PATH}" /SD IDOK
      SetErrorLevel 3
      Abort
    ${EndIf}
  ${EndIf}
!macroend

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "需要 64 位 Windows。" /SD IDOK
    SetErrorLevel 2
    Abort
  ${EndIf}
  SetShellVarContext current
  SetRegView 64
  StrCpy $INSTDIR "${DEST}"
  !insertmacro PlainDirectory "$LOCALAPPDATA\Programs"
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR") i.r0'
  ReadRegStr $1 HKCU "${KEY}" "InstallLocation"
  ${If} $0 != -1
  ${OrIf} $1 != ""
  ${OrIf} ${FileExists} "$DESKTOP\${SHORT}"
  ${OrIf} ${FileExists} "$SMPROGRAMS\${SHORT}"
    MessageBox MB_ICONSTOP "AA37 的安装位置或快捷方式已存在。请先核对旧安装，程序不会覆盖它。" /SD IDOK
    SetErrorLevel 4
    Abort
  ${EndIf}
FunctionEnd

Section
  ClearErrors
  !include "install.nsh"
  SetOutPath "$INSTDIR"
  WriteUninstaller "$INSTDIR\Uninstall-AA37.exe"
  WriteRegStr HKCU "${KEY}" "DisplayName" "${APP} (本地修正版)"
  WriteRegStr HKCU "${KEY}" "DisplayVersion" "3.0.1-aa37.1"
  WriteRegStr HKCU "${KEY}" "DisplayIcon" "$INSTDIR\Agents Anywhere.exe"
  WriteRegStr HKCU "${KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${KEY}" "UninstallString" '"$INSTDIR\Uninstall-AA37.exe"'
  WriteRegDWORD HKCU "${KEY}" "NoRepair" 1
  WriteRegDWORD HKCU "${KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${KEY}" "EstimatedSize" 487310
  CreateShortcut "$SMPROGRAMS\${SHORT}" "$INSTDIR\Agents Anywhere.exe"
  CreateShortcut "$DESKTOP\${SHORT}" "$INSTDIR\Agents Anywhere.exe"
  IfErrors 0 +4
    MessageBox MB_ICONSTOP "安装不完整，请检查安全软件和磁盘空间。" /SD IDOK
    SetErrorLevel 5
    Abort
SectionEnd

Function un.onInit
  SetShellVarContext current
  SetRegView 64
  ReadRegStr $0 HKCU "${KEY}" "InstallLocation"
  ${If} $INSTDIR != "${DEST}"
  ${OrIf} $0 != "$INSTDIR"
    MessageBox MB_ICONSTOP "无法核实 AA37 的安装位置，已停止卸载。" /SD IDOK
    SetErrorLevel 6
    Abort
  ${EndIf}
  !insertmacro PlainDirectory "$LOCALAPPDATA\Programs"
  !insertmacro PlainDirectory "$INSTDIR"
  !include "checkdirs.nsh"
  System::Call 'kernel32::CreateFileW(w "$INSTDIR\Agents Anywhere.exe", i 0x80000000, i 0, p 0, i 3, i 0, p 0) p.r1'
  ${If} $1 == -1
  ${AndIf} ${FileExists} "$INSTDIR\Agents Anywhere.exe"
    MessageBox MB_ICONSTOP "请从托盘退出 AA37 后再卸载。" /SD IDOK
    SetErrorLevel 7
    Abort
  ${EndIf}
  System::Call 'kernel32::CloseHandle(p r1)'
FunctionEnd
Section "Uninstall"
  SetOutPath "$TEMP"
  ClearErrors
  !include "uninstall.nsh"
  IfErrors 0 +4
    MessageBox MB_ICONSTOP "部分文件未移除。请确认已经退出 AA37 后重试。" /SD IDOK
    SetErrorLevel 8
    Abort
  Delete "$DESKTOP\${SHORT}"
  Delete "$SMPROGRAMS\${SHORT}"
  DeleteRegKey HKCU "${KEY}"
  Delete "$INSTDIR\Uninstall-AA37.exe"
  RMDir "$INSTDIR"
SectionEnd
