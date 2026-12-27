$ErrorActionPreference='Stop'
$TaskRoot=[System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$TaskLocal=Join-Path $TaskRoot '.local'
$TaskVersion='v1.31.2'
$TaskExpected='42c20e5c3254125ea7489847811f10d70e39de573fe41d03a61412c87913e995'
New-Item -ItemType Directory -Force -Path $TaskLocal | Out-Null
$TaskRelease=Invoke-RestMethod -Uri "https://api.github.com/repos/axllent/mailpit/releases/tags/$TaskVersion" -Headers @{'User-Agent'='ExitBond-local-setup'}
$TaskAsset=$TaskRelease.assets | Where-Object { $_.name -eq 'mailpit-windows-amd64.zip' } | Select-Object -First 1
if(-not $TaskAsset -or $TaskAsset.digest -ne "sha256:$TaskExpected"){throw 'Pinned Mailpit release digest does not match'}
$TaskArchive=Join-Path $TaskLocal "mailpit-$TaskVersion-windows-amd64.zip"
if(-not(Test-Path -LiteralPath $TaskArchive)){Invoke-WebRequest -UseBasicParsing -Uri $TaskAsset.browser_download_url -OutFile $TaskArchive}
if((Get-FileHash -LiteralPath $TaskArchive -Algorithm SHA256).Hash.ToLowerInvariant() -ne $TaskExpected){throw 'Mailpit asset SHA256 mismatch'}
$TaskDestination=Join-Path $TaskLocal "mailpit-$TaskVersion"
if(-not(Test-Path -LiteralPath (Join-Path $TaskDestination 'mailpit.exe'))){Expand-Archive -LiteralPath $TaskArchive -DestinationPath $TaskDestination}
Write-Output "Mailpit $TaskVersion pinned SHA256 verified; extracted only inside $TaskDestination"
