$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$TaskRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$TaskLocal=Join-Path $TaskRoot '.local/node-lts-install'
$TaskInstall=Join-Path $TaskRoot '.local/node-lts'
$TaskGpg='C:/Program Files/Git/usr/bin/gpg.exe'
$TaskGpgv='C:/Program Files/Git/usr/bin/gpgv.exe'
$TaskFingerprint='5BE8A3F6C8A5C01D106C0AD820B1A390B168D356'
$TaskKeyring=Join-Path $TaskLocal 'gnupg'
$TaskKey=Join-Path $TaskLocal ($TaskFingerprint+'.asc')
$TaskBinaryKey=Join-Path $TaskLocal 'public-keyring.gpg'
$TaskSums=Join-Path $TaskLocal 'SHASUMS256.txt'
$TaskSignature=Join-Path $TaskLocal 'SHASUMS256.txt.sig'
$TaskArchiveName='node-v24.21.0-win-x64.zip'
$TaskArchive=Join-Path $TaskLocal $TaskArchiveName
if(-not(Test-Path -LiteralPath $TaskGpg) -or -not(Test-Path -LiteralPath $TaskGpgv)){throw 'Existing GnuPG public verification executables required; no global installation attempted'}
New-Item -ItemType Directory -Force -Path $TaskLocal,$TaskKeyring | Out-Null
$TaskReleasers=(Invoke-WebRequest -UseBasicParsing 'https://raw.githubusercontent.com/nodejs/release-keys/main/README.md').Content
$TaskActive=$TaskReleasers.Split(@('Other keys used to sign some previous releases:'),[StringSplitOptions]::None)[0]
if(-not $TaskActive.Contains($TaskFingerprint)){throw 'Pinned signer no longer in official active Node release-key list; review required'}
Invoke-WebRequest -UseBasicParsing ('https://raw.githubusercontent.com/nodejs/release-keys/main/keys/'+$TaskFingerprint+'.asc') -OutFile $TaskKey
Invoke-WebRequest -UseBasicParsing 'https://nodejs.org/dist/v24.21.0/SHASUMS256.txt' -OutFile $TaskSums
Invoke-WebRequest -UseBasicParsing 'https://nodejs.org/dist/v24.21.0/SHASUMS256.txt.sig' -OutFile $TaskSignature
# Native diagnostic stderr is not an exit status in PowerShell5. Capture status explicitly.
$ErrorActionPreference='Continue'
$TaskDetails=& $TaskGpg --no-options --no-autostart --homedir $TaskKeyring --batch --with-colons --show-keys $TaskKey 2>&1
$TaskInspectExit=$LASTEXITCODE
$ErrorActionPreference='Stop'
if($TaskInspectExit -ne 0){throw 'Cannot inspect Node release public key'}
$TaskPrimary=($TaskDetails | Where-Object {$_ -match '^fpr:'} | Select-Object -First 1).ToString().Split(':')[9]
if($TaskPrimary -ne $TaskFingerprint){throw 'Node release key primary fingerprint mismatch'}
$ErrorActionPreference='Continue'
& $TaskGpg --no-options --no-autostart --homedir $TaskKeyring --batch --yes --output $TaskBinaryKey --dearmor $TaskKey
$TaskKeyringExit=$LASTEXITCODE
# gpgv uses only this fingerprint-checked public keyring, not a signing agent or user trust database.
$TaskVerification=& $TaskGpgv --homedir $TaskKeyring --keyring $TaskBinaryKey --status-fd 1 $TaskSignature $TaskSums 2>&1
$TaskVerifyExit=$LASTEXITCODE
$ErrorActionPreference='Stop'
$TaskVerification | ForEach-Object {Write-Output $_.ToString()}
$TaskValid=@($TaskVerification | Where-Object {$_.ToString() -match '^\[GNUPG:\] VALIDSIG '})
if($TaskKeyringExit -ne 0 -or $TaskVerifyExit -ne 0 -or $TaskValid.Count -ne 1 -or -not ($TaskValid[0].ToString() -match (' '+$TaskFingerprint+'$'))){throw 'Node signed checksum authentication failed; archive will not execute'}
$TaskEntries=@(Get-Content -LiteralPath $TaskSums | Where-Object {$_ -match ('^[a-f0-9]{64}  '+[regex]::Escape($TaskArchiveName)+'$')})
if($TaskEntries.Count -ne 1){throw 'Exact Windows archive missing from authenticated checksum manifest'}
$TaskExpected=$TaskEntries[0].Substring(0,64)
if($TaskExpected -ne '158f7685b44de51f6c0df1d153526cbcd3e1bc739a8dfc607721cef75de9e541'){throw 'Signed checksum differs from independently observed official24.21.0 release page'}
if(-not(Test-Path -LiteralPath $TaskArchive)){Invoke-WebRequest -UseBasicParsing ('https://nodejs.org/dist/v24.21.0/'+$TaskArchiveName) -OutFile $TaskArchive}
$TaskActual=(Get-FileHash -LiteralPath $TaskArchive -Algorithm SHA256).Hash.ToLowerInvariant()
if($TaskActual -ne $TaskExpected){throw 'Node archive differs from authenticated checksum'}
$TaskNode=Join-Path $TaskInstall 'node-v24.21.0-win-x64/node.exe'
if(-not(Test-Path -LiteralPath $TaskNode)){
  if(Test-Path -LiteralPath $TaskInstall){throw 'Partial Node extraction requires inspection, not overwrite'}
  Expand-Archive -LiteralPath $TaskArchive -DestinationPath $TaskInstall
}
$TaskExeSha=(Get-FileHash -LiteralPath $TaskNode -Algorithm SHA256).Hash.ToLowerInvariant()
$TaskExeEntries=@(Get-Content -LiteralPath $TaskSums | Where-Object {$_ -match '^[a-f0-9]{64}  win-x64/node\.exe$'})
if($TaskExeEntries.Count -ne 1 -or $TaskExeSha -ne $TaskExeEntries[0].Substring(0,64)){throw 'Extracted Node executable checksum mismatch'}
$TaskVersion=& $TaskNode --version
if($LASTEXITCODE -ne 0 -or $TaskVersion -ne 'v24.21.0'){throw 'Verified Node executable version mismatch'}
Write-Output (@{status='VERIFIED_LOCAL_NODE_LTS_BINARY';version=$TaskVersion;executable=$TaskNode;archiveSha256=$TaskActual;executableSha256=$TaskExeSha;primaryFingerprint=$TaskFingerprint;scope='No global install, PATH change, service restart, project pin change or claim that old evidence ran on this version'} | ConvertTo-Json -Compress)
