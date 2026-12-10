# Signs one or more Windows PE binaries or PowerShell scripts with SHA-256 Authenticode and an RFC 3161 timestamp.
# Invoked by Tauri's `bundle.windows.signCommand` and `build.beforeBundleCommand` during release builds so that
# `ancilla.exe`, the NSIS uninstaller stub, bundled `.ps1` scripts, and the outer setup `.exe` are all signed.
#
# Supported modes (auto-selected from environment):
#   1. Azure Artifact Signing (Trusted Signing): AZURE_SIGNING_ENDPOINT, AZURE_SIGNING_ACCOUNT,
#      AZURE_SIGNING_PROFILE, AZURE_SIGNING_DLIB_PATH, plus Azure auth env (AZURE_TENANT_ID,
#      AZURE_CLIENT_ID, AZURE_CLIENT_SECRET).
#   2. PFX code-signing certificate: WINDOWS_CERTIFICATE_PATH (or WINDOWS_CERTIFICATE_BASE64)
#      and WINDOWS_CERTIFICATE_PASSWORD.

param(
  [Parameter(Mandatory = $true, Position = 0, ValueFromRemainingArguments = $true)]
  [string[]]$FilePaths
)

$ErrorActionPreference = 'Stop'

function Find-SignTool {
  # Prefer x64 signtool.exe from the newest Windows SDK so architecture always matches x64 Azure.CodeSigning.Dlib.dll.
  $kitsRoot = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
  if (Test-Path -LiteralPath $kitsRoot) {
    $candidates = Get-ChildItem -Path $kitsRoot -Filter signtool.exe -Recurse -ErrorAction SilentlyContinue |
      Where-Object { $_.FullName -match '\\x64\\signtool\.exe$' } |
      Sort-Object {
        if ($_.FullName -match '\\bin\\(\d+\.\d+\.\d+\.\d+)\\') { [version]$Matches[1] } else { [version]'0.0.0.0' }
      } -Descending
    $best = $candidates | Select-Object -First 1
    if ($best) { return $best.FullName }
  }

  $fromPath = Get-Command signtool.exe -All -ErrorAction SilentlyContinue
  if ($fromPath) {
    $x64Path = $fromPath | Where-Object { $_.Source -match '\\x64\\' } | Select-Object -First 1
    if ($x64Path) { return $x64Path.Source }
    return ($fromPath | Select-Object -First 1).Source
  }
  throw 'signtool.exe was not found in Windows Kits (x64) or on PATH.'
}

function Should-PreserveThirdPartySignature([string]$Path) {
  $leaf = [IO.Path]::GetFileName($Path)
  if ($leaf -notmatch '^node(-.*)?\.exe$') { return $false }
  $existing = Get-AuthenticodeSignature -FilePath $Path
  if ($existing.Status -ne 'Valid' -or -not $existing.SignerCertificate) { return $false }
  $subject = [string]$existing.SignerCertificate.Subject
  return ($subject -match 'OpenJS Foundation|Node\.js Foundation|Microsoft Corporation')
}

$signTool = Find-SignTool
$timestampUrl = if ($env:WINDOWS_TIMESTAMP_URL) { $env:WINDOWS_TIMESTAMP_URL } else { 'http://timestamp.acs.microsoft.com' }

$useAzure = [bool]($env:AZURE_SIGNING_ENDPOINT -and $env:AZURE_SIGNING_ACCOUNT -and $env:AZURE_SIGNING_PROFILE)
$usePfx = [bool](-not $useAzure -and ($env:WINDOWS_CERTIFICATE_PATH -or $env:WINDOWS_CERTIFICATE_BASE64))
if (-not $useAzure -and -not $usePfx) {
  throw 'No Windows Authenticode signing credentials configured (set AZURE_SIGNING_* or WINDOWS_CERTIFICATE_*).'
}

$metaFile = $null
$tempPfx = $null
$pfxPath = $env:WINDOWS_CERTIFICATE_PATH
$dlib = $env:AZURE_SIGNING_DLIB_PATH

try {
  if ($useAzure) {
    if (-not $dlib -or -not (Test-Path -LiteralPath $dlib -PathType Leaf)) {
      throw "AZURE_SIGNING_DLIB_PATH is missing or invalid: $dlib"
    }
    $metaFile = Join-Path ([IO.Path]::GetTempPath()) ("ancilla-ts-meta-" + [guid]::NewGuid().ToString('N') + ".json")
    $metadata = @{
      Endpoint               = $env:AZURE_SIGNING_ENDPOINT
      CodeSigningAccountName = $env:AZURE_SIGNING_ACCOUNT
      CertificateProfileName = $env:AZURE_SIGNING_PROFILE
    } | ConvertTo-Json -Compress
    [IO.File]::WriteAllText($metaFile, $metadata, [Text.UTF8Encoding]::new($false))
  } elseif (-not $pfxPath) {
    $tempPfx = Join-Path ([IO.Path]::GetTempPath()) ("ancilla-cert-" + [guid]::NewGuid().ToString('N') + ".pfx")
    [IO.File]::WriteAllBytes($tempPfx, [Convert]::FromBase64String($env:WINDOWS_CERTIFICATE_BASE64))
    $pfxPath = $tempPfx
  }

  foreach ($FilePath in $FilePaths) {
    if (-not (Test-Path -LiteralPath $FilePath -PathType Leaf)) {
      throw "Signing target does not exist: $FilePath"
    }

    if (Should-PreserveThirdPartySignature $FilePath) {
      Write-Host "Preserving existing verified vendor signature on $FilePath"
      continue
    }

    if ($useAzure) {
      & $signTool sign /v /fd SHA256 /tr $timestampUrl /td SHA256 /dlib $dlib /dmdf $metaFile $FilePath
      if ($LASTEXITCODE -ne 0) {
        throw "signtool (Azure Artifact Signing) failed with exit code $LASTEXITCODE on $FilePath"
      }
    } else {
      $args = @('sign', '/v', '/fd', 'SHA256', '/tr', $timestampUrl, '/td', 'SHA256', '/f', $pfxPath)
      if ($env:WINDOWS_CERTIFICATE_PASSWORD) {
        $args += @('/p', $env:WINDOWS_CERTIFICATE_PASSWORD)
      }
      $args += $FilePath
      & $signTool @args
      if ($LASTEXITCODE -ne 0) {
        throw "signtool (PFX) failed with exit code $LASTEXITCODE on $FilePath"
      }
    }

    $sig = Get-AuthenticodeSignature -FilePath $FilePath
    if ($sig.Status -ne 'Valid') {
      throw "Authenticode signature verification failed for $FilePath ($($sig.Status)): $($sig.StatusMessage)"
    }
  }
} finally {
  if ($metaFile) {
    Remove-Item -Force -ErrorAction SilentlyContinue $metaFile
  }
  if ($tempPfx) {
    Remove-Item -Force -ErrorAction SilentlyContinue $tempPfx
  }
}
