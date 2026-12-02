; Older installations registered per-user logon tasks. Remove them on upgrade and uninstall.
!macro AncillaRemoveLegacyTask NAME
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
  ; The old Run entry could leave the standalone process outside a scheduled task.
  System::Call 'kernel32::SetEnvironmentVariable(t "ANCILLA_UPGRADE_NODE", t "$INSTDIR\node.exe") i.r0'
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "Get-CimInstance Win32_Process -Filter $\"Name='node.exe'$\" | Where-Object { $$_.ExecutablePath -eq $$env:ANCILLA_UPGRADE_NODE -and $$_.CommandLine -match '[/\\]sentinel\.cjs\b' } | ForEach-Object { Stop-Process -Id $$_.ProcessId }"`
  Pop $0
  Delete "$INSTDIR\resources\sentinel.cjs"
!macroend

!macro NSIS_HOOK_PREINSTALL
  IfFileExists "$INSTDIR\resources\retain-frontend-assets.ps1" 0 +3
  nsExec::Exec '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\resources\retain-frontend-assets.ps1" -Resources "$INSTDIR\resources" -Action Save'
  Pop $0
  !insertmacro AncillaRemoveLegacyStartup
!macroend

!macro NSIS_HOOK_POSTINSTALL
  nsExec::Exec '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\resources\retain-frontend-assets.ps1" -Resources "$INSTDIR\resources" -Action Retain'
  Pop $0
  IfFileExists "$LOCALAPPDATA\AncillaVoiceModels\model-volume.json" 0 +3
  nsExec::Exec '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\resources\local-voice\start-local-voice-models.ps1" -RetireStartup'
  Pop $0
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro AncillaRemoveLegacyStartup
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
!macroend
