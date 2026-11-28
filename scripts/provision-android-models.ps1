param(
    [string]$Serial = "",
    [string]$DownloadDir = "D:\android-dev\downloads\ancilla-models",
    [switch]$IncludeGemma4,
    [switch]$IncludeNemotron,
    [switch]$IncludeZipformer20m,
    [switch]$NoPush,
    [switch]$AarOnly
)

$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).ProviderPath
$AndroidLibsDir = Join-Path $RepoRoot "apps\android\app\libs"
$SdkRoot = "D:\android-dev\sdk"
$AdbExe = Join-Path $SdkRoot "platform-tools\adb.exe"
$RemoteModelsRoot = "/sdcard/Android/data/com.ancilla.companion/files/models"

New-Item -ItemType Directory -Force -Path $DownloadDir | Out-Null
New-Item -ItemType Directory -Force -Path $AndroidLibsDir | Out-Null

function Get-FileSha256([string]$Path) {
    return (Get-FileHash -Algorithm SHA256 -Path $Path).Hash.ToLowerInvariant()
}

function Ensure-Download {
    param(
        [Parameter(Mandatory = $true)][string]$Url,
        [Parameter(Mandatory = $true)][string]$DestPath,
        [Parameter(Mandatory = $true)][string]$ExpectedSha256,
        [long]$ExpectedBytes = 0
    )

    $expected = $ExpectedSha256.ToLowerInvariant()
    $parent = Split-Path -Parent $DestPath
    New-Item -ItemType Directory -Force -Path $parent | Out-Null

    if (Test-Path $DestPath) {
        $actual = Get-FileSha256 $DestPath
        $actualLen = (Get-Item $DestPath).Length
        if ($actual -eq $expected -and ($ExpectedBytes -le 0 -or $actualLen -eq $ExpectedBytes)) {
            Write-Host "[ok] Verified cached $(Split-Path -Leaf $DestPath) ($actualLen bytes)"
            return
        }
        Write-Warning "Checksum mismatch for $DestPath (got $actual, expected $expected). Re-downloading."
        Remove-Item -Force $DestPath
    }

    $partPath = "$DestPath.part"
    Write-Host "[dl] Downloading $(Split-Path -Leaf $DestPath) from $Url"
    $curlArgs = @("-fL", "--retry", "3", "--retry-delay", "2", "-C", "-", "-o", $partPath, $Url)
    & curl.exe @curlArgs
    if ($LASTEXITCODE -ne 0) {
        if (Test-Path $partPath) {
            Write-Warning "Resumed curl failed ($LASTEXITCODE); retrying clean download..."
            Remove-Item -Force $partPath
            & curl.exe -fL --retry 3 --retry-delay 2 -o $partPath $Url
            if ($LASTEXITCODE -ne 0) {
                throw "Download failed for $Url (curl exit $LASTEXITCODE)"
            }
        } else {
            throw "Download failed for $Url (curl exit $LASTEXITCODE)"
        }
    }

    $dlSha = Get-FileSha256 $partPath
    $dlLen = (Get-Item $partPath).Length
    if ($dlSha -ne $expected) {
        Remove-Item -Force $partPath
        throw "SHA-256 verification failed for $DestPath (got $dlSha, expected $expected)"
    }
    if ($ExpectedBytes -gt 0 -and $dlLen -ne $ExpectedBytes) {
        Remove-Item -Force $partPath
        throw "Byte size mismatch for $DestPath (got $dlLen, expected $ExpectedBytes)"
    }
    Move-Item -Force $partPath $DestPath
    Write-Host "[ok] Downloaded & verified $(Split-Path -Leaf $DestPath) ($dlLen bytes)"
}

function Expand-TarBz2Safe {
    param(
        [Parameter(Mandatory = $true)][string]$ArchivePath,
        [Parameter(Mandatory = $true)][string]$InnerFolderName,
        [Parameter(Mandatory = $true)][string]$TargetDir
    )

    $marker = Join-Path $TargetDir ".complete"
    if (Test-Path $marker) {
        Write-Host "[ok] Already unpacked $TargetDir"
        return
    }

    $tmpExtract = Join-Path $DownloadDir ("_extract_" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Force -Path $tmpExtract | Out-Null
    try {
        & tar.exe -xjf $ArchivePath -C $tmpExtract
        if ($LASTEXITCODE -ne 0) {
            throw "tar.exe failed extracting $ArchivePath (exit $LASTEXITCODE)"
        }
        $inner = Join-Path $tmpExtract $InnerFolderName
        $sourceDir = if (Test-Path $inner) { $inner } else { $tmpExtract }
        if (Test-Path $TargetDir) {
            Remove-Item -Recurse -Force $TargetDir
        }
        New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
        Copy-Item -Path (Join-Path $sourceDir "*") -Destination $TargetDir -Recurse -Force
        Set-Content -Encoding ASCII -Path $marker -Value "ok"
        Write-Host "[ok] Unpacked $(Split-Path -Leaf $ArchivePath) -> $TargetDir"
    } finally {
        if (Test-Path $tmpExtract) {
            Remove-Item -Recurse -Force $tmpExtract
        }
    }
}

# 1. Stage sherpa-onnx static-link AAR into apps/android/app/libs/
$aarName = "sherpa-onnx-static-link-onnxruntime-2.0.3.aar"
$aarCachePath = Join-Path $DownloadDir $aarName
$aarSha = "7744a3a8f08f017d59c2d8ed8d9b700345561f5abe9f4e06dc6eaef3a0b977b4"
Ensure-Download `
    -Url "https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.3/$aarName" `
    -DestPath $aarCachePath `
    -ExpectedSha256 $aarSha `
    -ExpectedBytes 39999115

$aarTargetPath = Join-Path $AndroidLibsDir $aarName
$needsCopy = $true
if (Test-Path $aarTargetPath) {
    if ((Get-FileSha256 $aarTargetPath) -eq $aarSha) {
        $needsCopy = $false
        Write-Host "[ok] AAR already staged at $aarTargetPath"
    }
}
if ($needsCopy) {
    Copy-Item -Force $aarCachePath $aarTargetPath
    Write-Host "[ok] Staged $aarName -> $aarTargetPath"
}

if ($AarOnly) {
    exit 0
}

$StagedRoot = Join-Path $DownloadDir "staged"
New-Item -ItemType Directory -Force -Path $StagedRoot | Out-Null

# 2. Silero VAD
$vadDir = Join-Path $StagedRoot "silero-vad"
Ensure-Download `
    -Url "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx" `
    -DestPath (Join-Path $vadDir "silero_vad.onnx") `
    -ExpectedSha256 "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6" `
    -ExpectedBytes 643854
Set-Content -Encoding ASCII -Path (Join-Path $vadDir ".complete") -Value "ok"

# 3. Streaming English ASR (zipformer-en-2023-06-26 int8, 4 HF files)
$zipformerDir = Join-Path $StagedRoot "zipformer-en-2023-06-26"
$zipformerBase = "https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-en-2023-06-26/resolve/main"
$zipformerFiles = @(
    @{ Name = "encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx"; Bytes = 71083163; Sha = "563fde436d16cf7607cf408cd6b30909819d03162652ef389c2450ced3f45ac1" },
    @{ Name = "decoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx"; Bytes = 1307236; Sha = "98da299f471e38bb4e1a8df579b8cc9122d6039576a77e357b3c60f17dd83b02" },
    @{ Name = "joiner-epoch-99-avg-1-chunk-16-left-128.int8.onnx"; Bytes = 259335; Sha = "d944208d660d67c8d72cd2acaeac971fa5ceb8c80e76c1968148846fedd6e297" },
    @{ Name = "tokens.txt"; Bytes = 5048; Sha = "49e3c2646595fd907228b3c6787069658f67b17377c60aeb8619c4551b2316fb" }
)
foreach ($f in $zipformerFiles) {
    Ensure-Download `
        -Url "$zipformerBase/$($f.Name)" `
        -DestPath (Join-Path $zipformerDir $f.Name) `
        -ExpectedSha256 $f.Sha `
        -ExpectedBytes $f.Bytes
}
Set-Content -Encoding ASCII -Path (Join-Path $zipformerDir ".complete") -Value "ok"

if ($IncludeZipformer20m) {
    $zip20mDir = Join-Path $StagedRoot "zipformer-en-20m"
    $zip20mBase = "https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17/resolve/main"
    $zip20mFiles = @(
        @{ Name = "encoder-epoch-99-avg-1.int8.onnx"; Bytes = 42845182; Sha = "3810755ce7c3ab26b42a8bcf39d191308fa27fb0f53358823ba46141d03b7eb3" },
        @{ Name = "decoder-epoch-99-avg-1.int8.onnx"; Bytes = 539499; Sha = "21e2a2acd961b3ac72f55be2f10f1a285e1b0b0ba010d7c0b6eab141411b163c" },
        @{ Name = "joiner-epoch-99-avg-1.int8.onnx"; Bytes = 259572; Sha = "e085d73b593cf9b0707f370dbd656d58327d3fe36d80d849202ef81df02cb01e" },
        @{ Name = "tokens.txt"; Bytes = 5048; Sha = "49e3c2646595fd907228b3c6787069658f67b17377c60aeb8619c4551b2316fb" }
    )
    foreach ($f in $zip20mFiles) {
        Ensure-Download `
            -Url "$zip20mBase/$($f.Name)" `
            -DestPath (Join-Path $zip20mDir $f.Name) `
            -ExpectedSha256 $f.Sha `
            -ExpectedBytes $f.Bytes
    }
    Set-Content -Encoding ASCII -Path (Join-Path $zip20mDir ".complete") -Value "ok"
}

# 4. Supertonic 3 Offline EN TTS
$supertonicArchive = Join-Path $DownloadDir "sherpa-onnx-supertonic-3-tts-int8-2026-05-11.tar.bz2"
Ensure-Download `
    -Url "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/sherpa-onnx-supertonic-3-tts-int8-2026-05-11.tar.bz2" `
    -DestPath $supertonicArchive `
    -ExpectedSha256 "82fa96f91c4ef8abaae3a14a3f4153facf88bed821d1f7331cec2700f432c427" `
    -ExpectedBytes 128774318
$supertonicDir = Join-Path $StagedRoot "supertonic-3-tts"
Expand-TarBz2Safe `
    -ArchivePath $supertonicArchive `
    -InnerFolderName "sherpa-onnx-supertonic-3-tts-int8-2026-05-11" `
    -TargetDir $supertonicDir

# 5. Default On-Device LLM (Qwen3-0.6B.litertlm)
$qwenDir = Join-Path $StagedRoot "qwen3-0.6b-litertlm"
Ensure-Download `
    -Url "https://huggingface.co/litert-community/Qwen3-0.6B/resolve/main/Qwen3-0.6B.litertlm" `
    -DestPath (Join-Path $qwenDir "Qwen3-0.6B.litertlm") `
    -ExpectedSha256 "c5f39b4191926786c3e6668b62af4d6eb15248dfc7a5348252a9b406f33f2108" `
    -ExpectedBytes 613722264
Set-Content -Encoding ASCII -Path (Join-Path $qwenDir ".complete") -Value "ok"

# 6. Optional Higher-Accuracy Nemotron ASR
if ($IncludeNemotron) {
    $nemotronArchive = Join-Path $DownloadDir "sherpa-onnx-nemotron-3.5-asr-streaming-0.6b-160ms-int8-2026-06-11.tar.bz2"
    Ensure-Download `
        -Url "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-nemotron-3.5-asr-streaming-0.6b-160ms-int8-2026-06-11.tar.bz2" `
        -DestPath $nemotronArchive `
        -ExpectedSha256 "a81909a1780d84cff16d73c15e13e67d9d81d8839faf14870d507d8499f7a61a" `
        -ExpectedBytes 475273363
    $nemotronDir = Join-Path $StagedRoot "nemotron-3.5-asr-streaming"
    Expand-TarBz2Safe `
        -ArchivePath $nemotronArchive `
        -InnerFolderName "sherpa-onnx-nemotron-3.5-asr-streaming-0.6b-160ms-int8-2026-06-11" `
        -TargetDir $nemotronDir
}

# 7. Optional Gemma 4 E2B LLM
if ($IncludeGemma4) {
    $gemmaDir = Join-Path $StagedRoot "gemma-4-e2b-it-litertlm"
    Ensure-Download `
        -Url "https://huggingface.co/litert-community/gemma-4-E2B-it-litert-lm/resolve/main/gemma-4-E2B-it.litertlm" `
        -DestPath (Join-Path $gemmaDir "gemma-4-E2B-it.litertlm") `
        -ExpectedSha256 "181938105e0eefd105961417e8da75903eacda102c4fce9ce90f50b97139a63c" `
        -ExpectedBytes 2588147712
    Set-Content -Encoding ASCII -Path (Join-Path $gemmaDir ".complete") -Value "ok"
}

if ($NoPush) {
    Write-Host "==> Staging complete under $StagedRoot (skipping adb push because -NoPush was set)"
    exit 0
}

if (-not (Test-Path $AdbExe)) {
    throw "adb.exe not found at $AdbExe"
}

$adbPrefix = @()
if ($Serial) {
    $adbPrefix = @("-s", $Serial)
}

$devices = & $AdbExe devices
if (-not ($devices | Select-String -Pattern "\tdevice$")) {
    throw "No online ADB device/emulator detected. Connect a device or boot an emulator first, or pass -NoPush."
}

Write-Host "==> Preparing $RemoteModelsRoot on device..."
& $AdbExe @adbPrefix shell "mkdir -p $RemoteModelsRoot"
if ($LASTEXITCODE -ne 0) {
    throw "adb mkdir failed for $RemoteModelsRoot"
}

$adoptProbeDir = "$RemoteModelsRoot/_adopt_probe"
$probeOut = & $AdbExe @adbPrefix shell "sh -c 'run-as com.ancilla.companion mkdir -p $adoptProbeDir 2>&1 && run-as com.ancilla.companion rmdir $adoptProbeDir 2>&1 && echo ADOPT_OK'"
$hasRunAs = ($LASTEXITCODE -eq 0 -and (($probeOut -join "`n") -match "\bADOPT_OK\b"))
if (-not $hasRunAs) {
    & $AdbExe @adbPrefix shell "rm -rf $adoptProbeDir" | Out-Null
}

$dirsToPush = @("silero-vad", "zipformer-en-2023-06-26", "supertonic-3-tts", "qwen3-0.6b-litertlm")
if ($IncludeZipformer20m) {
    $dirsToPush += "zipformer-en-20m"
} else {
    & $AdbExe @adbPrefix shell "rm -rf $RemoteModelsRoot/zipformer-en-20m"
}
if ($IncludeNemotron) { $dirsToPush += "nemotron-3.5-asr-streaming" }
if ($IncludeGemma4) { $dirsToPush += "gemma-4-e2b-it-litertlm" }

$stageRemoteRoot = "$RemoteModelsRoot/_adb_stage"
if ($hasRunAs) {
    & $AdbExe @adbPrefix shell "rm -rf $stageRemoteRoot && mkdir -p $stageRemoteRoot"
    if ($LASTEXITCODE -ne 0) { throw "Failed creating $stageRemoteRoot" }
}

foreach ($dirName in $dirsToPush) {
    $localSub = Join-Path $StagedRoot $dirName
    $remoteSub = "$RemoteModelsRoot/$dirName"
    Write-Host "==> Pushing $dirName -> $remoteSub"
    if ($hasRunAs) {
        $stageSub = "$stageRemoteRoot/$dirName"
        & $AdbExe @adbPrefix shell "mkdir -p $stageSub"
        if ($LASTEXITCODE -ne 0) { throw "Failed creating $stageSub" }
        & $AdbExe @adbPrefix push "$localSub/." "$stageSub/"
        if ($LASTEXITCODE -ne 0) { throw "adb push failed for $dirName" }
        & $AdbExe @adbPrefix shell "rm -rf $remoteSub && run-as com.ancilla.companion mkdir -p $remoteSub && run-as com.ancilla.companion cp -r $stageSub/. $remoteSub/"
        if ($LASTEXITCODE -ne 0) { throw "Failed adopting $dirName under app UID" }
    } else {
        & $AdbExe @adbPrefix shell "mkdir -p $remoteSub"
        if ($LASTEXITCODE -ne 0) { throw "Failed creating $remoteSub" }
        & $AdbExe @adbPrefix push "$localSub/." "$remoteSub/"
        if ($LASTEXITCODE -ne 0) { throw "adb push failed for $dirName" }
    }
}
if ($hasRunAs) {
    & $AdbExe @adbPrefix shell "rm -rf $stageRemoteRoot"
}
& $AdbExe @adbPrefix shell "sync"

Write-Host "==> Model provisioning complete."
