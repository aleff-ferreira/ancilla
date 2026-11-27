param(
    [string[]]$Tasks = @("testDebugUnitTest", "assembleDebug"),
    [switch]$Install,
    [switch]$Launch,
    [switch]$Offline,
    [string]$Serial = ""
)

$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).ProviderPath
$AndroidSrc = Join-Path $RepoRoot "apps\android"
if (-not (Test-Path $AndroidSrc)) {
    throw "Android project directory not found at $AndroidSrc"
}

$ToolchainRoot = "D:\android-dev"
$JdkHome = Join-Path $ToolchainRoot "jdk\jdk-21.0.13.1+2"
$SdkRoot = Join-Path $ToolchainRoot "sdk"
$AndroidUserHome = Join-Path $ToolchainRoot "android-user"
$AndroidAvdHome = Join-Path $AndroidUserHome "avd"
$GradleUserHome = Join-Path $ToolchainRoot "gradle-home"
$GradleBat = Join-Path $ToolchainRoot "gradle\gradle-9.9.2\bin\gradle.bat"
$AdbExe = Join-Path $SdkRoot "platform-tools\adb.exe"
$StageRoot = Join-Path $ToolchainRoot "build-staging\ancilla-android"

foreach ($required in @($JdkHome, $SdkRoot, $GradleBat)) {
    if (-not (Test-Path $required)) {
        throw "Required Android toolchain path missing: $required"
    }
}

$env:JAVA_HOME = $JdkHome
$env:ANDROID_SDK_ROOT = $SdkRoot
$env:ANDROID_HOME = $SdkRoot
$env:ANDROID_USER_HOME = $AndroidUserHome
$env:ANDROID_AVD_HOME = $AndroidAvdHome
$env:GRADLE_USER_HOME = $GradleUserHome

$aarName = "sherpa-onnx-static-link-onnxruntime-2.0.3.aar"
$aarRepoPath = Join-Path $AndroidSrc "app\libs\$aarName"
if (-not (Test-Path $aarRepoPath)) {
    $aarCachedPath = Join-Path $ToolchainRoot "downloads\ancilla-models\$aarName"
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $aarRepoPath) | Out-Null
    if (Test-Path $aarCachedPath) {
        Write-Host "==> Staging $aarName from cache"
        Copy-Item -Force $aarCachedPath $aarRepoPath
    } else {
        $provisionScript = Join-Path $PSScriptRoot "provision-android-models.ps1"
        if (Test-Path $provisionScript) {
            Write-Host "==> Ensuring $aarName via provision-android-models.ps1 -NoPush -AarOnly"
            & $provisionScript -NoPush -AarOnly
            if ($LASTEXITCODE -ne 0) {
                throw "Failed to provision $aarName (exit $LASTEXITCODE)"
            }
        } else {
            throw "Missing $aarRepoPath and provision-android-models.ps1 not found"
        }
    }
}

$expandedTasks = @()
foreach ($t in $Tasks) {
    foreach ($part in ($t -split ",")) {
        $trimmed = $part.Trim()
        if ($trimmed) { $expandedTasks += $trimmed }
    }
}
if ($expandedTasks.Count -eq 0) {
    $expandedTasks = @("testDebugUnitTest", "assembleDebug")
}

New-Item -ItemType Directory -Force -Path $StageRoot | Out-Null

Write-Host "==> Mirroring apps/android to $StageRoot"
$robocopyArgs = @(
    $AndroidSrc,
    $StageRoot,
    "/MIR",
    "/FFT",
    "/R:2",
    "/W:1",
    "/NFL",
    "/NDL",
    "/NJH",
    "/NJS",
    "/XD", ".gradle", "build", ".idea", ".git", ".kotlin", ".cxx",
    "/XF", "local.properties", "*.apk", "*.aab"
)
& robocopy @robocopyArgs | Out-Null
$rc = $LASTEXITCODE
if ($rc -ge 8) {
    throw "robocopy failed with exit code $rc"
}

$escapedSdk = $SdkRoot.Replace("\", "\\").Replace(":", "\:")
Set-Content -Encoding ASCII -Path (Join-Path $StageRoot "local.properties") -Value "sdk.dir=$escapedSdk"

$wantsApkClean = @($expandedTasks | Where-Object { $_ -match "^(assemble|bundle|build)" }).Count -gt 0
$wantsAssembleApk = @($expandedTasks | Where-Object { $_ -like "assemble*" }).Count -gt 0
$stageApkDir = Join-Path $StageRoot "app\build\outputs\apk"
if ($wantsApkClean -and (Test-Path $stageApkDir)) {
    Remove-Item -Recurse -Force $stageApkDir
}

$gradleArgs = @("--no-daemon") + $expandedTasks
if ($Offline) {
    $gradleArgs += "--offline"
}

Write-Host "==> Running Gradle: $($gradleArgs -join ' ')"
Push-Location $StageRoot
try {
    & $GradleBat @gradleArgs
    if ($LASTEXITCODE -ne 0) {
        throw "Gradle failed with exit code $LASTEXITCODE"
    }
} finally {
    Pop-Location
}

$stageBuildApp = Join-Path $StageRoot "app\build"
$repoBuildApp = Join-Path $AndroidSrc "app\build"

$apkSrc = Join-Path $stageBuildApp "outputs\apk"
if (($wantsAssembleApk -or (Test-Path (Join-Path $apkSrc "androidTest"))) -and (Test-Path $apkSrc)) {
    $apkDst = Join-Path $repoBuildApp "outputs\apk"
    New-Item -ItemType Directory -Force -Path $apkDst | Out-Null
    & robocopy $apkSrc $apkDst /MIR /FFT /R:2 /W:1 /NFL /NDL /NJH /NJS | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "Failed copying APKs back to repo (exit $LASTEXITCODE)" }
}

foreach ($sub in @("test-results", "reports\tests", "outputs\androidTest-results", "reports\androidTests")) {
    $srcSub = Join-Path $stageBuildApp $sub
    if (Test-Path $srcSub) {
        $dstSub = Join-Path $repoBuildApp $sub
        New-Item -ItemType Directory -Force -Path $dstSub | Out-Null
        & robocopy $srcSub $dstSub /MIR /FFT /R:2 /W:1 /NFL /NDL /NJH /NJS | Out-Null
        if ($LASTEXITCODE -ge 8) { throw "Failed copying $sub back to repo (exit $LASTEXITCODE)" }
    }
}

$debugApk = Join-Path $repoBuildApp "outputs\apk\debug\app-debug.apk"
if ($wantsAssembleApk -and (Test-Path $debugApk)) {
    $sizeMb = [math]::Round((Get-Item $debugApk).Length / 1MB, 2)
    Write-Host "==> Debug APK ready: $debugApk ($sizeMb MB)"
}

if ($Install -or $Launch) {
    if (-not (Test-Path $AdbExe)) {
        throw "adb.exe not found at $AdbExe"
    }
    $adbPrefix = @()
    if ($Serial) {
        $adbPrefix = @("-s", $Serial)
    }
    if ($Install) {
        if (-not (Test-Path $debugApk)) {
            throw "Cannot install: $debugApk does not exist"
        }
        Write-Host "==> Installing APK via adb"
        & $AdbExe @adbPrefix install -r $debugApk
        if ($LASTEXITCODE -ne 0) { throw "adb install failed ($LASTEXITCODE)" }
    }
    if ($Launch) {
        Write-Host "==> Launching com.ancilla.companion/.MainActivity"
        & $AdbExe @adbPrefix shell am start -n "com.ancilla.companion/.MainActivity"
        if ($LASTEXITCODE -ne 0) { throw "adb launch failed ($LASTEXITCODE)" }
    }
}
