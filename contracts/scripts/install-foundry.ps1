$ErrorActionPreference = 'Stop'
$projectRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$target = Join-Path $projectRoot '.local/foundry'
New-Item -ItemType Directory -Path $target -Force | Out-Null
$release = Invoke-RestMethod 'https://api.github.com/repos/foundry-rs/foundry/releases/tags/v1.8.3'
$asset = $release.assets | Where-Object { $_.name -eq 'foundry_v1.8.3_win32_amd64.zip' }
if (-not $asset -or -not $asset.digest.StartsWith('sha256:')) { throw 'No release digest metadata' }
$archive = Join-Path $target 'foundry-v1.8.3.zip'
Invoke-WebRequest -UseBasicParsing $asset.browser_download_url -OutFile $archive
$actual = (Get-FileHash $archive -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actual -ne $asset.digest.Substring(7)) { throw 'Foundry archive checksum mismatch' }
Expand-Archive -LiteralPath $archive -DestinationPath $target -Force
Write-Output "Foundry v1.8.3 archive SHA256 $actual"
& (Join-Path $target 'forge.exe') --version
if ($LASTEXITCODE -ne 0) { throw 'Foundry verification failed' }
