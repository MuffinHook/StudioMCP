# dev helper: swap the hub for a fresh standalone one running the code on disk, hidden
<#
    the new hub starts first and polls the port every 100ms, then the old one gets killed. that way it beats
    any long-running forwarder from another session (which has old code loaded) to the port. if one still
    wins, it gets killed too, so the hub always ends up on current code
#>
$port = 44755
$before = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*server.js*--hub*' } | ForEach-Object { $_.ProcessId })

Start-Process -WindowStyle Hidden -FilePath "cmd.exe" -ArgumentList "/c", "node `"$PSScriptRoot\..\server.js`" --hub < NUL > NUL 2>&1" -WorkingDirectory "$PSScriptRoot\.."
$mine = $null
$start = Get-Date
while (-not $mine -and ((Get-Date) - $start).TotalSeconds -lt 10) {
    Start-Sleep -Milliseconds 200
    $mine = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*server.js*--hub*' -and $before -notcontains $_.ProcessId } | Select-Object -First 1 -ExpandProperty ProcessId
}
if (-not $mine) { Write-Output "new hub never started"; exit 1 }
Start-Sleep -Milliseconds 400 # let node finish booting so it's already polling

for ($i = 0; $i -lt 4; $i++) {
    $c = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
    if ($c -and $c.OwningProcess -eq $mine) { Write-Output "hub is pid $mine"; exit 0 }
    if ($c) { Stop-Process -Id $c.OwningProcess -Force -Confirm:$false -ErrorAction SilentlyContinue }
    Start-Sleep -Milliseconds 600
}
$c = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
Write-Output "hub port owner is pid $($c.OwningProcess), expected $mine"
exit 0
