param([string]$Config = (Join-Path $PSScriptRoot 'model-volume.json'))
$ErrorActionPreference = 'Stop'
$site = Get-Content -Raw -LiteralPath $Config | ConvertFrom-Json
$wsl = Join-Path $env:SystemRoot 'System32\wsl.exe'
$uuid = [guid]::Parse($site.uuid).ToString()
$distro = [string]$site.distro
$mount = [string]$site.mount
$expected = '--mount ' + $site.disk + ' --vhd --bare'
if (-not $distro -or -not $mount.StartsWith('/') -or -not [IO.Path]::IsPathRooted($site.disk)) { throw 'Invalid model-volume configuration.' }
$device = "/dev/disk/by-uuid/$uuid"

# Start on the first use of the desktop in this Windows session.
while (-not (Get-Process -Name 'ancilla' -ErrorAction SilentlyContinue)) {
    Start-Sleep -Seconds 10
}
$mounted = & $wsl -d $distro --exec /usr/bin/findmnt -n --mountpoint $mount -o UUID
if ($LASTEXITCODE -eq 0) {
    if ($mounted.Trim() -ne $uuid) { throw 'Another volume is mounted in the model folder.' }
} else {
    $source = & $wsl -d $distro --exec /usr/bin/findmnt --fstab -n --mountpoint $mount -o SOURCE
    if ($LASTEXITCODE -ne 0 -or $source.Trim() -ne "UUID=$uuid") { throw 'The registered model volume changed.' }
    & $wsl -d $distro --exec /usr/bin/test -e $device
    if ($LASTEXITCODE -ne 0) {
        $attach = Get-ScheduledTask -TaskName $site.attachTask
        if ($attach.Actions.Count -ne 1 -or [IO.Path]::GetFileName($attach.Actions[0].Execute) -ne 'wsl.exe' -or
            $attach.Actions[0].Arguments -ne $expected) {
            throw 'The model-volume attachment command changed.'
        }
        Start-ScheduledTask -InputObject $attach
        for ($attempt = 0; $attempt -lt 30; $attempt++) {
            Start-Sleep -Seconds 2
            & $wsl -d $distro --exec /usr/bin/test -e $device
            if ($LASTEXITCODE -eq 0) { break }
        }
        if ($LASTEXITCODE -ne 0) { throw 'The model volume is unavailable.' }
    }
    & $wsl -d $distro -u root --exec /usr/bin/mount -- $mount
    if ($LASTEXITCODE -ne 0) { throw 'The configured model volume could not be mounted.' }
    $mounted = & $wsl -d $distro --exec /usr/bin/findmnt -n --mountpoint $mount -o UUID
    if ($LASTEXITCODE -ne 0 -or $mounted.Trim() -ne $uuid) { throw 'Unexpected model volume.' }
}
& $wsl -d $distro --exec /usr/bin/systemctl --user --wait start ancilla-voice-models.service ancilla-local-talker.service
exit $LASTEXITCODE
