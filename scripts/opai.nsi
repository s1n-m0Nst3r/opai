Unicode true
RequestExecutionLevel user
ManifestSupportedOS all
SetCompressor /SOLID lzma
AllowSkipFiles off
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "WinVer.nsh"
!include "x64.nsh"

!define PRODUCT "opai 工具箱"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\opai-toolbox"
!define RUNTIME_KEY "Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
!define MUI_ICON "${APP_ICON}"
!define MUI_UNICON "${APP_ICON}"

Name "${PRODUCT}"
OutFile "${SETUP_PATH}"
; Keep legacy Electron uninstallers and user data separate from the Rust binaries.
InstallDir "$LOCALAPPDATA\Programs\opai-toolbox"
VIProductVersion "${APP_VERSION}.0"
VIAddVersionKey /LANG=2052 "ProductName" "${PRODUCT}"
VIAddVersionKey /LANG=2052 "FileDescription" "${PRODUCT} 安装程序 (${APP_ARCH})"
VIAddVersionKey /LANG=2052 "FileVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=2052 "ProductVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=2052 "LegalCopyright" "opai contributors (MIT)"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Function .onInit
  ${If} ${AtMostWin7}
    ${IfNot} ${IsWin7}
    ${OrIfNot} ${AtLeastServicePack} 1
      MessageBox MB_OK|MB_ICONSTOP "opai 需要 Windows 7 SP1 或更高版本。" /SD IDOK
      Abort
    ${EndIf}
  ${EndIf}
  !if "${APP_ARCH}" == "x64"
    ${IfNot} ${RunningX64}
      MessageBox MB_OK|MB_ICONSTOP "此安装包适用于 64 位 Windows。请改用 ia32 安装包。" /SD IDOK
      Abort
    ${EndIf}
  !endif

  ; EdgeUpdate writes its machine registration to the 32-bit registry view.
  SetRegView 32
  ReadRegStr $0 HKLM "${RUNTIME_KEY}" "pv"
  ${If} $0 == ""
  ${OrIf} $0 == "0.0.0.0"
    ReadRegStr $0 HKCU "${RUNTIME_KEY}" "pv"
  ${EndIf}
  ${If} $0 == ""
  ${OrIf} $0 == "0.0.0.0"
    MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON2 "未检测到 Microsoft Edge WebView2 运行时。$\r$\n$\r$\n请从微软官网下载并安装与当前 Windows 版本兼容的 WebView2 运行时。离线电脑可使用独立安装程序。$\r$\n$\r$\n是否先安装 opai？安装运行时后才能启动 opai。" /SD IDNO IDYES ready
    Abort
  ${EndIf}
  ready:
  ClearErrors
FunctionEnd

Section
  SetShellVarContext current
  SetOutPath "$INSTDIR"
  File "${SOURCE_DIR}\opai.exe"
  !ifdef HAS_LOADER
    File "${SOURCE_DIR}\WebView2Loader.dll"
    WriteRegDWORD HKCU "${UNINSTALL_KEY}" "HasLoader" 1
  !else
    ReadRegDWORD $0 HKCU "${UNINSTALL_KEY}" "HasLoader"
    ${If} $0 == 1
      Delete "$INSTDIR\WebView2Loader.dll"
    ${EndIf}
    WriteRegDWORD HKCU "${UNINSTALL_KEY}" "HasLoader" 0
  !endif
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$SMPROGRAMS\${PRODUCT}.lnk" "$INSTDIR\opai.exe"
  CreateShortcut "$DESKTOP\${PRODUCT}.lnk" "$INSTDIR\opai.exe"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "${PRODUCT}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" '"$INSTDIR\opai.exe",0'
  WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  ReadRegStr $0 HKCU "${UNINSTALL_KEY}" "InstallLocation"
  ${If} $0 != "$INSTDIR"
    Abort "安装位置已变更，请从系统的应用列表中卸载 opai。"
  ${EndIf}
  ReadRegDWORD $0 HKCU "${UNINSTALL_KEY}" "HasLoader"
  ClearErrors
  Delete "$INSTDIR\opai.exe"
  ${If} $0 == 1
    Delete "$INSTDIR\WebView2Loader.dll"
  ${EndIf}
  ${If} ${Errors}
    MessageBox MB_ICONSTOP|MB_OK "部分文件无法删除，请退出 opai 后重新卸载。" /SD IDOK
    Abort
  ${EndIf}
  Delete "$DESKTOP\${PRODUCT}.lnk"
  Delete "$SMPROGRAMS\${PRODUCT}.lnk"
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
