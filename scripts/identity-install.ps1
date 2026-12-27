$ErrorActionPreference='Stop'
$TaskRoot=[System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$TaskLocal=Join-Path $TaskRoot '.local'
$TaskVersion='26.7.4'
New-Item -ItemType Directory -Force -Path $TaskLocal | Out-Null
$TaskRelease=Invoke-RestMethod -Uri "https://api.github.com/repos/keycloak/keycloak/releases/tags/$TaskVersion" -Headers @{'User-Agent'='ExitBond-local-setup'}
$TaskAsset=$TaskRelease.assets | Where-Object { $_.name -eq "keycloak-$TaskVersion.zip" } | Select-Object -First 1
if(-not $TaskAsset -or -not $TaskAsset.digest.StartsWith('sha256:')){throw 'Official release asset with SHA256 digest required'}
if(-not $TaskAsset.browser_download_url.StartsWith("https://github.com/keycloak/keycloak/releases/download/$TaskVersion/")){throw 'Unexpected release asset origin'}
$TaskArchive=Join-Path $TaskLocal $TaskAsset.name
if(-not(Test-Path -LiteralPath $TaskArchive)){Invoke-WebRequest -UseBasicParsing -Uri $TaskAsset.browser_download_url -OutFile $TaskArchive}
$TaskDigest=(Get-FileHash -LiteralPath $TaskArchive -Algorithm SHA256).Hash.ToLowerInvariant()
if($TaskDigest -ne $TaskAsset.digest.Substring(7)){throw 'Official Keycloak asset checksum mismatch'}
if(-not(Test-Path -LiteralPath (Join-Path $TaskLocal "keycloak-$TaskVersion\bin\kc.bat"))){Expand-Archive -LiteralPath $TaskArchive -DestinationPath $TaskLocal}
Write-Output "Keycloak $TaskVersion portable ZIP verified SHA256 $TaskDigest; extracted only inside $TaskLocal"
