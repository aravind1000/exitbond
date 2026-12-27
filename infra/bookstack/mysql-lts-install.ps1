$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$TaskRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$TaskLocal = Join-Path $TaskRoot '.local/mysql-lts-install'
$TaskGpg = 'C:/Program Files/Git/usr/bin/gpg.exe'
$TaskGpgv = 'C:/Program Files/Git/usr/bin/gpgv.exe'
$TaskFingerprint = 'BCA43417C3B485DD128EC6D4B7B3B788A8D3785C'
$TaskArchiveName = 'mysql-8.4.11-winx64.zip'
$TaskArchive = Join-Path $TaskLocal $TaskArchiveName
$TaskSignature = Join-Path $TaskLocal ($TaskArchiveName + '.asc')
$TaskKey = Join-Path $TaskLocal 'mysql-public-key.asc'
$TaskBinaryKey = Join-Path $TaskLocal 'public-keyring.gpg'
$TaskKeyring = Join-Path $TaskLocal 'gnupg'
$TaskInstall = Join-Path $TaskRoot '.local/mysql-lts'
if (-not (Test-Path -LiteralPath $TaskGpg) -or -not (Test-Path -LiteralPath $TaskGpgv)) { throw 'Project installer requires existing GnuPG public verification executables; no global install attempted' }
New-Item -ItemType Directory -Force -Path $TaskLocal, $TaskKeyring | Out-Null
$TaskDocumentation = Invoke-WebRequest -UseBasicParsing 'https://dev.mysql.com/doc/refman/8.4/en/checking-gpg-signature.html'
$TaskMatch = [regex]::Match($TaskDocumentation.Content, '(?s)-----BEGIN PGP PUBLIC KEY BLOCK-----.*?-----END PGP PUBLIC KEY BLOCK-----')
if (-not $TaskMatch.Success) { throw 'Official MySQL public key block not found' }
$TaskPublicKey = [Net.WebUtility]::HtmlDecode([regex]::Replace($TaskMatch.Value, '<[^>]+>', ''))
[IO.File]::WriteAllText($TaskKey, $TaskPublicKey, [Text.Encoding]::ASCII)
$ErrorActionPreference = 'Continue' # PowerShell5 treats native diagnostic stderr as ErrorRecord; check native exit explicitly.
$TaskKeyDetails = & $TaskGpg --no-options --no-autostart --homedir $TaskKeyring --batch --with-colons --show-keys $TaskKey 2>&1
$TaskInspectExit = $LASTEXITCODE
$ErrorActionPreference = 'Stop'
if ($TaskInspectExit -ne 0) { throw 'Cannot inspect official public signing key' }
$TaskPrimary = ($TaskKeyDetails | Where-Object { $_ -match '^fpr:' } | Select-Object -First 1).ToString().Split(':')[9]
if ($TaskPrimary -ne $TaskFingerprint) { throw 'Official signing key fingerprint mismatch' }
$ErrorActionPreference = 'Continue'
& $TaskGpg --no-options --no-autostart --homedir $TaskKeyring --batch --yes --output $TaskBinaryKey --dearmor $TaskKey
$TaskKeyringExit = $LASTEXITCODE
$ErrorActionPreference = 'Stop'
if ($TaskKeyringExit -ne 0) { throw 'Project-local public keyring conversion failed' }
if (-not (Test-Path -LiteralPath $TaskSignature)) {
  Invoke-WebRequest -UseBasicParsing 'https://dev.mysql.com/downloads/gpg/?file=mysql-8.4.11-winx64.zip&p=23' -OutFile $TaskSignature
}
if (-not (Test-Path -LiteralPath $TaskArchive)) {
  Invoke-WebRequest -UseBasicParsing 'https://dev.mysql.com/get/Downloads/MySQL-8.4/mysql-8.4.11-winx64.zip' -OutFile $TaskArchive
}
$ErrorActionPreference = 'Continue'
$TaskVerification = & $TaskGpgv --homedir $TaskKeyring --keyring $TaskBinaryKey --status-fd 1 $TaskSignature $TaskArchive 2>&1
$TaskVerifyExit = $LASTEXITCODE
$ErrorActionPreference = 'Stop'
$TaskVerification | ForEach-Object { Write-Output $_.ToString() }
if ($TaskVerifyExit -ne 0 -or -not ($TaskVerification -match ('\[GNUPG:\] VALIDSIG ' + $TaskFingerprint + ' '))) {
  throw 'Pinned MySQL detached signature verification failed; archive will not be extracted'
}
$TaskSha256 = (Get-FileHash -LiteralPath $TaskArchive -Algorithm SHA256).Hash.ToLowerInvariant()
$TaskMd5 = (Get-FileHash -LiteralPath $TaskArchive -Algorithm MD5).Hash.ToLowerInvariant()
if ($TaskMd5 -ne '2e833921898a9a030ea6bfe81bd811bc') { throw 'Official supplemental archive checksum mismatch' }
if (-not (Test-Path -LiteralPath (Join-Path $TaskInstall 'mysql-8.4.11-winx64/bin/mysqld.exe'))) {
  if (Test-Path -LiteralPath $TaskInstall) { throw 'Partial extraction exists; inspect it without overwriting before retry' }
  Expand-Archive -LiteralPath $TaskArchive -DestinationPath $TaskInstall
}
$TaskVersion = & (Join-Path $TaskInstall 'mysql-8.4.11-winx64/bin/mysqld.exe') --no-defaults --version
if ($LASTEXITCODE -ne 0 -or $TaskVersion -notmatch '8\.4\.11') { throw 'Verified MySQL executable version mismatch' }
Write-Output ($TaskVersion)
Write-Output (@{ status='VERIFIED_LOCAL_MYSQL_LTS_BINARY'; version='8.4.11'; sha256=$TaskSha256; primaryFingerprint=$TaskFingerprint; directory=$TaskInstall; scope='No service installation, existing database access, global keyring modification or data migration' } | ConvertTo-Json -Compress)
