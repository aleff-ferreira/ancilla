; Installer hooks for Ancilla (Tauri NSIS, `bundle.windows.nsis.installerHooks`).
;
; When the person switches on "keep running when the window is closed" in Settings, Ancilla registers a scheduled task (or, where
; Windows refuses that to a standard account, a value in the person's own Run key) named "Ancilla Sentinel". It starts a node.exe
; from this install. Two things follow for the installer:
;   - an update replaces node.exe, which must not be running, so the task is stopped and turned off while files are replaced and
;     turned on and started again afterwards;
;   - uninstalling must leave nothing behind, so the task and the Run value are removed.
; Every command below does nothing, and its failure is ignored, when no such task or value exists (Ancilla was never told to keep
; the Sentinel running). Nothing here asks for administrator rights: the task and the Run value belong to the person who installed.

!macro AncillaStopSentinel
  nsExec::Exec `"$SYSDIR\schtasks.exe" /Change /TN "Ancilla Sentinel" /DISABLE`
  Pop $0
  nsExec::Exec `"$SYSDIR\schtasks.exe" /End /TN "Ancilla Sentinel"`
  Pop $0
  ; The Sentinel's node.exe, found by the bundle it runs (the Run key variant has no task to end).
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process | Where-Object { $$_.Name -eq 'node.exe' -and $$_.CommandLine -like '*sentinel.cjs*' } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force }"`
  Pop $0
!macroend

!macro NSIS_HOOK_PREINSTALL
  IfFileExists "$INSTDIR\resources\retain-frontend-assets.ps1" 0 +3
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\resources\retain-frontend-assets.ps1" -Resources "$INSTDIR\resources" -Action Save`
  Pop $0
  !insertmacro AncillaStopSentinel
!macroend

!macro NSIS_HOOK_POSTINSTALL
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\resources\retain-frontend-assets.ps1" -Resources "$INSTDIR\resources" -Action Retain`
  Pop $0
  nsExec::Exec `"$SYSDIR\schtasks.exe" /Change /TN "Ancilla Sentinel" /ENABLE`
  Pop $0
  nsExec::Exec `"$SYSDIR\schtasks.exe" /Run /TN "Ancilla Sentinel"`
  Pop $0
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro AncillaStopSentinel
  nsExec::Exec `"$SYSDIR\schtasks.exe" /Delete /TN "Ancilla Sentinel" /F`
  Pop $0
  nsExec::Exec `"$SYSDIR\reg.exe" delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v "Ancilla Sentinel" /f`
  Pop $0
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
!macroend
