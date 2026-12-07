; Ancilla Windows installer & uninstaller NSIS hooks.
; Cleanly upgrades previous installations without relative label jumps or PowerShell child processes.

!include LogicLib.nsh

!ifndef MUI_CUSTOMFUNCTION_GUIINIT
  !define MUI_CUSTOMFUNCTION_GUIINIT AncillaOnGuiInit
!endif

Function AncillaOnGuiInit
  Push $0
  Push $1
  Push $2

  ; Tauri bundler <= 2.13.0 reads HKCU "Software\<publisher>\<product>" for `_?=<dir>`
  ; in PageLeaveReinstall. Pre-0.38.0 installs used publisher "ancilla" while 0.38.0 and newer
  ; use "AMAZONIA WORKS", so seed the new key before PageReinstall runs.
  ReadRegStr $0 HKCU "Software\AMAZONIA WORKS\Ancilla" ""
  ${If} $0 == ""
    ReadRegStr $0 HKCU "Software\ancilla\Ancilla" ""

    ${If} $0 == ""
      ReadRegStr $1 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Ancilla" "UninstallString"
      ${If} $1 != ""
        StrCpy $2 $1 1
        ${If} $2 == "$\""
          StrCpy $1 $1 "" 1
        ${EndIf}
        StrCpy $2 $1 1 -1
        ${If} $2 == "$\""
          StrCpy $1 $1 -1
        ${EndIf}
        ${GetParent} "$1" $0
      ${EndIf}
    ${EndIf}

    ${If} $0 == ""
      ReadRegStr $1 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Ancilla" "InstallLocation"
      ${If} $1 != ""
        StrCpy $2 $1 1
        ${If} $2 == "$\""
          StrCpy $1 $1 "" 1
        ${EndIf}
        StrCpy $2 $1 1 -1
        ${If} $2 == "$\""
          StrCpy $1 $1 -1
        ${EndIf}
        StrCpy $2 $1 1 -1
        ${If} $2 == "\"
          StrCpy $1 $1 -1
        ${EndIf}
        StrCpy $0 $1
      ${EndIf}
    ${EndIf}

    ${If} $0 != ""
      WriteRegStr HKCU "Software\AMAZONIA WORKS\Ancilla" "" "$0"
      ${If} $INSTDIR == "$LOCALAPPDATA\Ancilla"
        StrCpy $INSTDIR "$0"
      ${EndIf}
    ${EndIf}
  ${EndIf}

  Pop $2
  Pop $1
  Pop $0
FunctionEnd

!macro AncillaRemoveLegacyTask NAME
  ReadRegStr $1 HKLM "SOFTWARE\Microsoft\Windows NT\CurrentVersion\Schedule\TaskCache\Tree\${NAME}" "Id"
  ${If} $1 != ""
    nsExec::Exec '"$SYSDIR\schtasks.exe" /End /TN "${NAME}"'
    Pop $0
    nsExec::Exec '"$SYSDIR\schtasks.exe" /Delete /TN "${NAME}" /F'
    Pop $0
  ${EndIf}
!macroend

!macro AncillaRemoveLegacyStartup
  !insertmacro AncillaRemoveLegacyTask "Ancilla Sentinel"
  !insertmacro AncillaRemoveLegacyTask "Ancilla Local Voice Models"
  !insertmacro AncillaRemoveLegacyTask "AncillaResidentServer"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Ancilla Sentinel"
  ${If} ${FileExists} "$INSTDIR\resources\sentinel.cjs"
    Delete "$INSTDIR\resources\sentinel.cjs"
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  ${If} ${FileExists} "$INSTDIR\node.exe"
    ${AndIf} ${FileExists} "$INSTDIR\resources\retain-frontend-assets.cjs"
    ${AndIf} ${FileExists} "$INSTDIR\resources\frontend-assets.json"
    nsExec::Exec '"$INSTDIR\node.exe" "$INSTDIR\resources\retain-frontend-assets.cjs" --resources "$INSTDIR\resources" --action save'
    Pop $0
  ${EndIf}
  !insertmacro AncillaRemoveLegacyStartup
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ${If} ${FileExists} "$INSTDIR\node.exe"
    ${AndIf} ${FileExists} "$INSTDIR\resources\retain-frontend-assets.cjs"
    ${If} ${FileExists} "$LOCALAPPDATA\AncillaBackups\frontend-previous\frontend-assets.json"
      nsExec::Exec '"$INSTDIR\node.exe" "$INSTDIR\resources\retain-frontend-assets.cjs" --resources "$INSTDIR\resources" --action retain'
      Pop $0
    ${EndIf}
    ${If} ${FileExists} "$LOCALAPPDATA\AncillaVoiceModels\model-volume.json"
      nsExec::Exec '"$INSTDIR\node.exe" "$INSTDIR\resources\retain-frontend-assets.cjs" --resources "$INSTDIR\resources" --action retire-voice'
      Pop $0
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro AncillaRemoveLegacyStartup
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
!macroend
