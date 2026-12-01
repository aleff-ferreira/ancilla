param(
    [Parameter(Mandatory)][string]$Resources,
    [Parameter(Mandatory)][ValidateSet('Save','Retain')][string]$Action,
    [string]$RollbackDirectory = (Join-Path $env:LOCALAPPDATA 'AncillaBackups\frontend-previous')
)
$ErrorActionPreference = 'Stop'
$resourcesPath = (Resolve-Path -LiteralPath $Resources).Path
$assets = (Resolve-Path -LiteralPath (Join-Path $resourcesPath 'frontend\assets')).Path
$manifest = Join-Path $resourcesPath 'frontend-assets.json'
$previous = Join-Path $RollbackDirectory 'frontend-assets.json'
if (-not (Test-Path -LiteralPath $manifest -PathType Leaf)) { return }

function Read-Manifest([string]$Path) {
    $items = @{}
    foreach ($p in (Get-Content -Raw -LiteralPath $Path | ConvertFrom-Json).PSObject.Properties) {
        if ($p.Name -notmatch '^[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8}\.[A-Za-z0-9]+$' -or $p.Value -notmatch '^[a-f0-9]{64}$') {
            throw 'Invalid frontend asset manifest.'
        }
        $items[$p.Name] = $p.Value
    }
    if (-not $items.Count) { throw 'Empty frontend asset manifest.' }
    return $items
}

function Verify([string]$Path, [string]$Digest) {
    if ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ne $Digest) { throw "Asset check failed for $Path." }
}

$current = Read-Manifest $manifest
foreach ($name in $current.Keys) { Verify (Join-Path $assets $name) $current[$name] }
if ($Action -eq 'Save') {
    [void][IO.Directory]::CreateDirectory($RollbackDirectory)
    foreach ($name in $current.Keys) {
        Copy-Item -LiteralPath (Join-Path $assets $name) -Destination (Join-Path $RollbackDirectory $name) -Force
        Verify (Join-Path $RollbackDirectory $name) $current[$name]
    }
    $temp = Join-Path $RollbackDirectory ([guid]::NewGuid().ToString('N') + '.tmp')
    Copy-Item -LiteralPath $manifest -Destination $temp
    if (Test-Path -LiteralPath $previous) { [IO.File]::Replace($temp,$previous,$null) }
    else { [IO.File]::Move($temp,$previous) }
    return
}
if (-not (Test-Path -LiteralPath $previous -PathType Leaf)) { return }
$old = Read-Manifest $previous
foreach ($name in $old.Keys) {
    $target = Join-Path $assets $name
    if (-not (Test-Path -LiteralPath $target)) {
        $copy = Join-Path $RollbackDirectory $name
        Verify $copy $old[$name]
        Copy-Item -LiteralPath $copy -Destination $target
    }
    Verify $target $old[$name]
}
foreach ($file in Get-ChildItem -LiteralPath $assets -File) {
    if (-not $current.ContainsKey($file.Name) -and -not $old.ContainsKey($file.Name) -and
        $file.Name -match '^[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8}\.[A-Za-z0-9]+$' -and
        $file.Directory.FullName -eq $assets -and -not ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        Remove-Item -LiteralPath $file.FullName
    }
}
