$ErrorActionPreference = 'Stop'
$projectRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$target = Join-Path $projectRoot '.local/solc'
New-Item -ItemType Directory -Path $target -Force | Out-Null
$release = Invoke-RestMethod 'https://api.github.com/repos/argotorg/solidity/releases/tags/v0.8.37'
$asset = $release.assets | Where-Object { $_.name -eq 'solc-windows.exe' }
if (-not $asset -or -not $asset.digest.StartsWith('sha256:')) { throw 'No release digest metadata' }
$binary = Join-Path $target 'solc.exe'
Invoke-WebRequest -UseBasicParsing $asset.browser_download_url -OutFile $binary
$actual = (Get-FileHash $binary -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actual -ne $asset.digest.Substring(7)) { throw 'Solidity binary checksum mismatch' }
Write-Output "Solidity v0.8.37 binary SHA256 $actual"
& $binary --version
if ($LASTEXITCODE -ne 0) { throw 'Compiler verification failed' }
