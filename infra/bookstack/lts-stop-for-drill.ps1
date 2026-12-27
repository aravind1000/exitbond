$ErrorActionPreference='Stop'
if($env:EXITBOND_FIXTURE -ne '1'){throw 'Explicit coordinated local fixture mode required'}
$TaskRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
# The team must approve the window before invocation. Never stop unknown jobs or databases.
$TaskProcesses=Get-CimInstance Win32_Process
$TaskWorkers=$TaskProcesses | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -like ('*'+$TaskRoot+'*') -and $_.CommandLine -match 'apps[/\\]worker[/\\]src[/\\](index|recovery-drill-entry|storage-verification-entry)\.' }
if($TaskWorkers){throw 'Active worker requires a separately coordinated drain; refusing broad process termination'}
$TaskNodeListeners=@()
foreach($TaskListener in (Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue)){
  $TaskOwner=$TaskProcesses | Where-Object {$_.ProcessId -eq $TaskListener.OwningProcess} | Select-Object -First 1
  if($TaskOwner -and $TaskOwner.Name -eq 'node.exe'){
    $TaskProjectOwned=$TaskOwner.CommandLine -like ('*'+$TaskRoot+'*') -or $TaskOwner.CommandLine -match 'apps[/\\](api|web|worker)[/\\]|scripts[/\\].*-ui-drill'
    $TaskNodeListeners+=@{port=$TaskListener.LocalPort;pid=$TaskOwner.ProcessId;projectEntryPoint=$TaskProjectOwned}
    if($TaskProjectOwned -and $TaskListener.LocalPort -notin @(4310,4311,4312)){throw 'Additional project HTTP/worker listener requires coordinated exact stop'}
  }
}
Write-Output (@{observedNodeListeners=$TaskNodeListeners;scope='Read-only actual listener/process inventory before offline window; no credentials or command lines recorded'} | ConvertTo-Json -Compress -Depth 4)
if(Get-NetTCPConnection -LocalPort 4313,4314 -State Listen -ErrorAction SilentlyContinue){throw 'Additional validation HTTP services require exact scoped stop coordination'}
& (Join-Path $PSScriptRoot 'native-stop.ps1') -Profile legacy
& (Join-Path $PSScriptRoot 'native-stop.ps1') -Profile lts
& (Join-Path $PSScriptRoot 'platform-stop-for-drill.ps1')
& (Join-Path $PSScriptRoot 'web-stop-for-drill.ps1')
foreach($TaskListener in (Get-NetTCPConnection -LocalPort 8180 -State Listen -ErrorAction SilentlyContinue)){
  $TaskProcess=Get-CimInstance Win32_Process -Filter "ProcessId=$($TaskListener.OwningProcess)"
  $TaskExpected='-Dkc.home.dir='+[IO.Path]::GetFullPath((Join-Path $TaskRoot '.local/keycloak-26.7.4'))
  if(-not $TaskProcess -or $TaskProcess.Name -ne 'java.exe' -or -not $TaskProcess.CommandLine.Contains($TaskExpected) -or -not $TaskProcess.CommandLine.Contains('--http-port=8180')){throw 'Refusing to stop a non-fixture identity provider'}
  Stop-Process -Id $TaskProcess.ProcessId
  Write-Output "Stopped exact project-local Keycloak PID $($TaskProcess.ProcessId); realm data preserved."
}
Start-Sleep -Milliseconds 500
if(Get-NetTCPConnection -LocalPort 4310,4311,4313,4314,6875,6876,8180 -State Listen -ErrorAction SilentlyContinue){throw 'Required offline endpoint still has a listener'}
Write-Output (@{status='COORDINATED_LTS_OFFLINE_WINDOW';offlinePorts=@(4310,4311,4313,4314,6875,6876,8180);preserved='PostgreSQL clusters, MySQL data, finance local EVM, email capture and independent status; none supplied to customer reader'} | ConvertTo-Json -Compress)
