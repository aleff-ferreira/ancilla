; Ancilla Windows installer & uninstaller NSIS hooks.
; Cleanly upgrades previous installations without spawning PowerShell or WMI child processes.

!macro AncillaRemoveLegacyTask NAME
  ReadRegStr $1 HKLM "SOFTWARE\Microsoft\Windows NT\CurrentVersion\Schedule\TaskCache\Tree\${NAME}" "Id"
  StrCmp $1 "" +5
  nsExec::Exec '"$SYSDIR\schtasks.exe" /End /TN "${NAME}"'
  Pop $0
  nsExec::Exec '"$SYSDIR\schtasks.exe" /Delete /TN "${NAME}" /F'
  Pop $0
!macroend

!macro AncillaRemoveLegacyStartup
  !insertmacro AncillaRemoveLegacyTask "Ancilla Sentinel"
  !insertmacro AncillaRemoveLegacyTask "Ancilla Local Voice Models"
  !insertmacro AncillaRemoveLegacyTask "AncillaResidentServer"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Ancilla Sentinel"
  IfFileExists "$INSTDIR\resources\sentinel.cjs" 0 +2
  Delete "$INSTDIR\resources\sentinel.cjs"
!macroend

!macro NSIS_HOOK_PREINSTALL
  IfFileExists "$INSTDIR\node.exe" 0 +5
  IfFileExists "$INSTDIR\resources\retain-frontend-assets.cjs" 0 +4
  IfFileExists "$INSTDIR\resources\frontend-assets.json" 0 +3
  nsExec::Exec '"$INSTDIR\node.exe" "$INSTDIR\resources\retain-frontend-assets.cjs" --resources "$INSTDIR\resources" --action save'
  Pop $0
  !insertmacro AncillaRemoveLegacyStartup
!macroend

!macro NSIS_HOOK_POSTINSTALL
  IfFileExists "$INSTDIR\node.exe" 0 +7
  IfFileExists "$INSTDIR\resources\retain-frontend-assets.cjs" 0 +6
  IfFileExists "$LOCALAPPDATA\AncillaBackups\frontend-previous\frontend-assets.json" 0 +3
  nsExec::Exec '"$INSTDIR\node.exe" "$INSTDIR\resources\retain-frontend-assets.cjs" --resources "$INSTDIR\resources" --action retain'
  Pop $0
  IfFileExists "$LOCALAPPDATA\AncillaVoiceModels\model-volume.json" 0 +3
  nsExec::Exec '"$INSTDIR\node.exe" "$INSTDIR\resources\retain-frontend-assets.cjs" --resources "$INSTDIR\resources" --action retire-voice'
  Pop $0
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro AncillaRemoveLegacyStartup
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
!macroend
