[CmdletBinding(DefaultParameterSetName='Session')]
param(
    [Parameter(Mandatory=$true, ParameterSetName='Session')][int]$DesktopProcessId,
    [Parameter(Mandatory=$true, ParameterSetName='Retire')][switch]$RetireStartup,
    [string]$Config = (Join-Path $env:LOCALAPPDATA 'AncillaVoiceModels\model-volume.json')
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath $Config -PathType Leaf)) { return }

# Open the desktop process handle before touching WSL. A stale PID cannot own a new session.
if (-not $RetireStartup) {
    $desktop = Get-Process -Id $DesktopProcessId -ErrorAction SilentlyContinue
    if (-not $desktop) { return }
    $expectedApp = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\ancilla.exe'))
    if ($desktop.Path -ne $expectedApp -or $desktop.StartTime -gt (Get-Process -Id $PID).StartTime) { return }
    [void]$desktop.Handle
}
$site = Get-Content -Raw -LiteralPath $Config | ConvertFrom-Json
# The Windows installer can launch this helper from a 32-bit PowerShell process.
$systemBin = if ([Environment]::Is64BitOperatingSystem -and -not [Environment]::Is64BitProcess) { 'Sysnative' } else { 'System32' }
$wsl = Join-Path (Join-Path $env:SystemRoot $systemBin) 'wsl.exe'
$uuid = [guid]::Parse($site.uuid).ToString()
$distro = [string]$site.distro
$mount = [string]$site.mount
$expected = '--mount ' + $site.disk + ' --vhd --bare'
if ($distro -notmatch '^[A-Za-z0-9][A-Za-z0-9 ._-]*$' -or -not $mount.StartsWith('/') -or -not [IO.Path]::IsPathRooted($site.disk)) {
    throw 'Invalid model-volume configuration.'
}
$device = "/dev/disk/by-uuid/$uuid"
$linuxScript = & $wsl -d $distro --exec /usr/bin/wslpath -u (Join-Path $PSScriptRoot 'desktop-session.py')
if ($LASTEXITCODE -ne 0 -or -not $linuxScript -or $linuxScript -match '["\r\n]') { throw 'Could not locate the voice session helper.' }
if ($RetireStartup) {
    & $wsl -d $distro --exec /usr/bin/python3 $linuxScript retire
    exit $LASTEXITCODE
}

$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$mutex = [Threading.Mutex]::new($false, "Local\AncillaVoiceSession-$sid")
$locked = $false
$session = $null
try {
    while (-not $desktop.HasExited -and -not $locked) {
        try { $locked = $mutex.WaitOne(250) }
        catch [Threading.AbandonedMutexException] { $locked = $true }
    }
    if ($desktop.HasExited) { return }
    $mounted = & $wsl -d $distro --exec /usr/bin/findmnt -n --mountpoint $mount -o UUID
    if ($LASTEXITCODE -eq 0) {
        if ($mounted.Trim() -ne $uuid) { throw 'Another volume is mounted in the model folder.' }
    } else {
        $source = & $wsl -d $distro --exec /usr/bin/findmnt --fstab -n --mountpoint $mount -o SOURCE
        if ($LASTEXITCODE -ne 0 -or $source.Trim() -ne "UUID=$uuid") { throw 'The registered model volume changed.' }
        & $wsl -d $distro --exec /usr/bin/test -e $device
        if ($LASTEXITCODE -ne 0) {
            $attach = Get-ScheduledTask -TaskPath '\' -TaskName $site.attachTask
            if ($attach.Actions.Count -ne 1 -or [IO.Path]::GetFileName($attach.Actions[0].Execute) -ne 'wsl.exe' -or
                $attach.Actions[0].Arguments -ne $expected) {
                throw 'The model-volume attachment command changed.'
            }
            if ($desktop.HasExited) { return }
            Start-ScheduledTask -InputObject $attach
            for ($attempt = 0; $attempt -lt 60; $attempt++) {
                if ($desktop.WaitForExit(1000)) { return }
                & $wsl -d $distro --exec /usr/bin/test -e $device
                if ($LASTEXITCODE -eq 0) { break }
            }
            if ($LASTEXITCODE -ne 0) { throw 'The model volume is unavailable.' }
        }
        if ($desktop.HasExited) { return }
        & $wsl -d $distro -u root --exec /usr/bin/mount -- $mount
        if ($LASTEXITCODE -ne 0) { throw 'The configured model volume could not be mounted.' }
        $mounted = & $wsl -d $distro --exec /usr/bin/findmnt -n --mountpoint $mount -o UUID
        if ($LASTEXITCODE -ne 0 -or $mounted.Trim() -ne $uuid) { throw 'Unexpected model volume.' }
    }

    if ($desktop.HasExited) { return }
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $wsl
    # WSL takes redundant quotes around a single-word distro name literally.
    $distroArg = if ($distro.Contains(' ')) { '"' + $distro + '"' } else { $distro }
    $info.Arguments = '-d ' + $distroArg + ' --exec /usr/bin/python3 "' + $linuxScript + '"'
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardInput = $true
    $session = [Diagnostics.Process]::Start($info)
    while (-not $desktop.WaitForExit(500)) {
        if ($session.HasExited) { throw "The voice session stopped (exit $($session.ExitCode))." }
    }
} finally {
    if ($session) {
        try {
            $session.StandardInput.Close()
            $session.WaitForExit()
        } finally { $session.Dispose() }
    }
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
    $desktop.Dispose()
}
