; Ancilla Windows installer & uninstaller NSIS hooks.
; Cleanly upgrades previous installations without relative label jumps or PowerShell child processes.

!include LogicLib.nsh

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
