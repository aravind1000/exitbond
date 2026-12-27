param([ValidateSet('legacy','lts')][string]$Profile='legacy')
$ErrorActionPreference='Stop'
$TaskPort=if($Profile -eq 'lts'){6876}else{6875}
$TaskRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$TaskPidFile=Join-Path $PSScriptRoot $(if($Profile -eq 'lts'){'generated/lts/source.pid.json'}else{'generated/source.pid.json'})
$TaskRecord=Get-Content -LiteralPath $TaskPidFile -Raw | ConvertFrom-Json
$TaskProcess=Get-CimInstance Win32_Process -Filter "ProcessId=$($TaskRecord.pid)"
if($TaskProcess){
  if($TaskProcess.ExecutablePath -ne $TaskRecord.path -or -not $TaskProcess.CommandLine.Contains($TaskRecord.source)){throw 'Refusing to stop a process not matching the exact isolated BookStack source'}
  Stop-Process -Id $TaskRecord.pid
}
if(Get-NetTCPConnection -LocalPort $TaskPort -State Listen -ErrorAction SilentlyContinue){throw 'BookStack port still listening'}
Write-Output "Isolated BookStack source stopped; port $TaskPort has no listener. Database and customer artifacts preserved."
