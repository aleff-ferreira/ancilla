param(
  [ValidateSet("probe", "list-avds", "list-devices", "boot-avd", "status")]
  [string]$Action = "probe",
  [string]$AvdName = "sentinel_check"
)

$ErrorActionPreference = "Stop"

$env:ANDROID_HOME = "D:\android-dev\sdk"
$env:ANDROID_SDK_ROOT = "D:\android-dev\sdk"
$env:ANDROID_USER_HOME = "D:\android-dev\android-user"
$env:ANDROID_AVD_HOME = "D:\android-dev\android-user\avd"
$env:JAVA_HOME = "D:\android-dev\jdk\jdk-21.0.13.1+2"
$env:PATH = "D:\android-dev\android-user\bin;D:\android-dev\sdk\platform-tools;D:\android-dev\sdk\emulator;$env:JAVA_HOME\bin;D:\android-dev\gradle\gradle-9.9.2\bin;$env:PATH"

$adb = Join-Path $env:ANDROID_HOME "platform-tools\adb.exe"
$emulator = Join-Path $env:ANDROID_HOME "emulator\emulator.exe"
$androidCli = Join-Path $env:ANDROID_USER_HOME "bin\android-cli.exe"

switch ($Action) {
  "probe" {
    @{
      androidHome = Test-Path $env:ANDROID_HOME
      adb = Test-Path $adb
      emulator = Test-Path $emulator
      androidCli = Test-Path $androidCli
      avds = @(& $emulator -list-avds | Where-Object { $_ -and $_.Trim() -ne "" })
      cliVersion = (& $androidCli --version | Out-String).Trim()
    } | ConvertTo-Json -Depth 3
  }
  "list-avds" {
    & $emulator -list-avds
  }
  "list-devices" {
    & $adb devices -l
  }
  "status" {
    & $adb devices -l
    & $adb shell getprop sys.boot_completed 2>$null
  }
  "boot-avd" {
    Start-Process -FilePath $emulator -ArgumentList @("-avd", $AvdName, "-no-snapshot-load", "-no-boot-anim", "-gpu", "swiftshader_indirect") -WindowStyle Minimized
    & $adb wait-for-device
    $deadline = (Get-Date).AddSeconds(120)
    while ((Get-Date) -lt $deadline) {
      $boot = (& $adb shell getprop sys.boot_completed 2>$null | Out-String).Trim()
      if ($boot -eq "1") {
        Write-Output "AVD $AvdName booted."
        exit 0
      }
      Start-Sleep -Seconds 2
    }
    throw "Timed out waiting for AVD $AvdName boot completion."
  }
}
