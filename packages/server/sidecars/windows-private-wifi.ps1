param([Parameter(Mandatory)][ValidateSet('status', 'start', 'stop', 'join')][string]$Action)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$network = [Windows.Networking.Connectivity.NetworkInformation,Windows.Networking.Connectivity,ContentType=WindowsRuntime]
$tethering = [Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager,Windows.Networking.NetworkOperators,ContentType=WindowsRuntime]
$profile = $network::GetInternetConnectionProfile()
if (!$profile) {
    if ($Action -ne 'status') { throw 'Windows has no internet connection to share.' }
    [Console]::WriteLine('{"state":"unavailable","reason":"Windows has no internet connection to share."}')
    return
}
$capability = $tethering::GetTetheringCapabilityFromConnectionProfile($profile)
if ($capability.ToString() -ne 'Enabled') {
    if ($Action -ne 'status') { throw "Windows hotspot is unavailable ($capability)." }
    [Console]::WriteLine((@{ state='unavailable'; reason="Windows hotspot is unavailable ($capability)." } | ConvertTo-Json -Compress))
    return
}
$manager = $tethering::CreateFromConnectionProfile($profile)
$before = $manager.TetheringOperationalState.ToString()
if (($Action -eq 'start' -and $before -ne 'On') -or ($Action -eq 'stop' -and $before -ne 'Off')) {
    if ($before -eq 'InTransition') { throw 'Windows is changing the hotspot. Try again in a moment.' }
    $operation = if ($Action -eq 'start') { $manager.StartTetheringAsync() } else { $manager.StopTetheringAsync() }
    $resultType = [Windows.Networking.NetworkOperators.NetworkOperatorTetheringOperationResult,Windows.Networking.NetworkOperators,ContentType=WindowsRuntime]
    $asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and
        $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation' + [char]96 + '1'
    } | Select-Object -First 1
    $task = $asTask.MakeGenericMethod($resultType).Invoke($null, @($operation))
    if (!$task.Wait(20000)) { throw 'Windows has not finished changing the hotspot. Refresh its status.' }
    if ($task.Result.Status.ToString() -ne 'Success') { throw "Windows hotspot returned $($task.Result.Status)." }
}
$state = $manager.TetheringOperationalState.ToString().ToLowerInvariant()
$status = @{ state=$state; clients=[int]$manager.ClientCount }
if ($state -eq 'on') {
    $config = $manager.GetCurrentAccessPointConfiguration()
    $status.ssid = $config.Ssid
    if ($Action -eq 'join') {
        if (!$config.Passphrase) { throw 'No protected hotspot credentials are available.' }
        $status.passphrase = $config.Passphrase
        $status.authentication = if ([string]$config.AuthenticationKind -eq 'Wpa3') { 'SAE' } else { 'WPA' }
    }
} elseif ($Action -eq 'join') { throw 'Turn on the private Wi-Fi network first.' }
[Console]::WriteLine(($status | ConvertTo-Json -Compress))
