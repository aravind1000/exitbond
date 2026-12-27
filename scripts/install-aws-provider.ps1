$ErrorActionPreference = 'Stop'
$providerVersion = '6.65.0'
$taskRoot = Split-Path -Parent $PSScriptRoot
$mirror = Join-Path $taskRoot '.local\terraform-providers'
$destination = Join-Path $mirror "registry.terraform.io\hashicorp\aws\$providerVersion\windows_amd64"
New-Item -ItemType Directory -Force -Path $destination | Out-Null
$archiveName = "terraform-provider-aws_${providerVersion}_windows_amd64.zip"
$archivePath = Join-Path $taskRoot ".local\$archiveName"
$baseUrl = "https://releases.hashicorp.com/terraform-provider-aws/$providerVersion"
Invoke-WebRequest -UseBasicParsing -Uri "$baseUrl/$archiveName" -OutFile $archivePath -TimeoutSec 60
$checksums = (Invoke-WebRequest -UseBasicParsing -Uri "$baseUrl/terraform-provider-aws_${providerVersion}_SHA256SUMS" -TimeoutSec 30).Content
$line = $checksums -split "`n" | Where-Object { $_ -match "\s+$([regex]::Escape($archiveName))\s*$" }
if (-not $line) { throw 'Official checksum not found' }
$expected = $line.Split(' ', [StringSplitOptions]::RemoveEmptyEntries)[0]
$actual = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actual -ne $expected.ToLowerInvariant()) { throw 'AWS provider checksum mismatch' }
Expand-Archive -LiteralPath $archivePath -DestinationPath $destination -Force
Write-Output "Verified provider SHA256: $actual"
Write-Output "Local provider mirror: $mirror"
