$ErrorActionPreference='Stop'
if($env:EXITBOND_FIXTURE -ne '1'){throw 'Explicit local fixture mode required'}
$TaskListeners=Get-NetTCPConnection -LocalPort 4311 -State Listen -ErrorAction SilentlyContinue
foreach($TaskListener in $TaskListeners){
  $TaskProcess=Get-CimInstance Win32_Process -Filter "ProcessId=$($TaskListener.OwningProcess)"
  $TaskExpected='apps/web/node_modules/next/dist/bin/next start apps/web --port 4311 --hostname 127.0.0.1'
  $TaskStandalone='apps/web/.next/standalone/apps/web/server.js'
  $TaskParent=if($TaskProcess){Get-CimInstance Win32_Process -Filter "ProcessId=$($TaskProcess.ParentProcessId)"}else{$null}
  $TaskStandaloneMatch=$TaskProcess -and $TaskProcess.CommandLine.EndsWith($TaskStandalone) -and $TaskParent -and $TaskParent.CommandLine.Contains("`$env:PORT='4311'") -and $TaskParent.CommandLine.Contains('http://127.0.0.1:4310')
  if(-not $TaskProcess -or (-not $TaskProcess.CommandLine.Contains($TaskExpected) -and -not $TaskStandaloneMatch) -or -not $TaskProcess.ExecutablePath.EndsWith('\nodejs\node.exe')){throw 'Refusing to stop a process not matching the coordinated local web entry point'}
  Stop-Process -Id $TaskProcess.ProcessId
  Write-Output "Stopped exact local ExitBond web PID $($TaskProcess.ProcessId) for coordinated offline drill."
}
if(Get-NetTCPConnection -LocalPort 4311 -State Listen -ErrorAction SilentlyContinue){throw 'Platform web port still listening'}
Write-Output 'Local platform web4311 has no listener; source and API must be separately stopped.'
