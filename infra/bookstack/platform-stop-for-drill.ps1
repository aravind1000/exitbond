$ErrorActionPreference='Stop'
# Run only in the coordinated local acceptance window. Never stop a process
# merely because it owns a port: require the exact project entry point.
$TaskRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$TaskListeners=Get-NetTCPConnection -LocalPort 4310 -State Listen -ErrorAction SilentlyContinue
foreach($TaskListener in $TaskListeners){
  $TaskProcess=Get-CimInstance Win32_Process -Filter "ProcessId=$($TaskListener.OwningProcess)"
  if(-not $TaskProcess -or -not $TaskProcess.CommandLine.Contains('apps/api/src/index.ts') -or -not $TaskProcess.CommandLine.Contains($TaskRoot)){throw 'Refusing to stop a non-fixture API process'}
  Stop-Process -Id $TaskProcess.ProcessId
  Write-Output "Stopped exact local ExitBond API PID $($TaskProcess.ProcessId) for coordinated offline drill."
}
if(Get-NetTCPConnection -LocalPort 4310 -State Listen -ErrorAction SilentlyContinue){throw 'Platform API port still listening'}
Write-Output 'Local platform API4310 has no listener; database, identity and customer artifacts preserved.'
