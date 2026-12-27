$ErrorActionPreference = 'Stop'
$terraformVersion = '1.16.3'
$projectRoot = Split-Path -Parent $PSScriptRoot
$destination = Join-Path $projectRoot '.local\terraform'
New-Item -ItemType Directory -Force -Path $destination | Out-Null
$archiveName = "terraform_${terraformVersion}_windows_amd64.zip"
$archivePath = Join-Path $destination $archiveName
$baseUrl = "https://releases.hashicorp.com/terraform/$terraformVersion"
Invoke-WebRequest -UseBasicParsing -Uri "$baseUrl/$archiveName" -OutFile $archivePath -TimeoutSec 45
$checksums = (Invoke-WebRequest -UseBasicParsing -Uri "$baseUrl/terraform_${terraformVersion}_SHA256SUMS" -TimeoutSec 30).Content
$expected = ($checksums -split "`n" | Where-Object { $_ -match "\s+$([regex]::Escape($archiveName))\s*$" }).Split(' ', [StringSplitOptions]::RemoveEmptyEntries)[0]
$actual = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actual -ne $expected.ToLowerInvariant()) { throw 'Terraform checksum mismatch' }
Expand-Archive -LiteralPath $archivePath -DestinationPath $destination -Force
& (Join-Path $destination 'terraform.exe') version
if ($LASTEXITCODE -ne 0) { throw 'Terraform version check failed' }
Write-Output "Verified SHA256: $actual"
