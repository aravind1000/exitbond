$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$BrokerArchive=(Resolve-Path -LiteralPath 'dist/isolated-drill-broker.zip').Path
$BrokerZip=[IO.Compression.ZipFile]::OpenRead($BrokerArchive)
function Read-PublicEntry([string]$Name) {
  $Entry=$BrokerZip.GetEntry($Name)
  if($null -eq $Entry -or $Entry.Length -gt 33554432){throw 'Missing or oversized broker artifact entry'}
  $Stream=$Entry.Open()
  $Buffer=[IO.MemoryStream]::new()
  try {$Stream.CopyTo($Buffer); return ,$Buffer.ToArray()} finally {$Stream.Dispose();$Buffer.Dispose()}
}
function Hash-PublicBytes([byte[]]$Bytes) {
  $Digest=[Security.Cryptography.SHA256]::Create()
  try {return ([BitConverter]::ToString($Digest.ComputeHash($Bytes))).Replace('-','').ToLowerInvariant()} finally {$Digest.Dispose()}
}
try {
  $Manifest=([Text.Encoding]::UTF8.GetString((Read-PublicEntry 'distribution.json'))) | ConvertFrom-Json
  if($Manifest.format -ne 'exitbond-isolated-broker-v1' -or $Manifest.handler -ne 'handler.handler'){throw 'Unexpected broker distribution format'}
  $Allowed=@('handler.mjs','handler.mjs.LEGAL.txt','distribution.json','certificates/rds.pem')
  foreach($Migration in $Manifest.migrations) {
    if($Migration -notmatch '^\d{12}_[a-z0-9_]+$'){throw 'Invalid migration artifact path'}
    $Name="migrations/$Migration/migration.sql"
    $Allowed+=$Name
    $Expected=(Get-FileHash -LiteralPath "packages/db/prisma/$Name" -Algorithm SHA256).Hash.ToLowerInvariant()
    if((Hash-PublicBytes (Read-PublicEntry $Name)) -ne $Expected){throw 'Packaged migration checksum mismatch'}
  }
  $Names=@($BrokerZip.Entries | ForEach-Object {$_.FullName})
  if(@($Names | Select-Object -Unique).Count -ne $Names.Count){throw 'Duplicate ZIP entries denied'}
  foreach($Name in $Names){if($Name -notin $Allowed){throw "Unexpected broker ZIP member: $Name"}}
  if((Hash-PublicBytes (Read-PublicEntry 'handler.mjs')) -ne $Manifest.sha256){throw 'Handler checksum mismatch'}
  $Trust=Read-PublicEntry 'certificates/rds.pem'
  if((Hash-PublicBytes $Trust) -ne 'e5bb2084ccf45087bda1c9bffdea0eb15ee67f0b91646106e466714f9de3c7e3' -or $Trust.Length -ne 165408 -or $Manifest.rdsTrust.rootCount -ne 108){throw 'Packaged public RDS CA mismatch'}
  [ordered]@{result='VERIFIED_LOCAL_ARTIFACT';entries=$Names.Count;migrations=$Manifest.migrations.Count;handlerSha256=$Manifest.sha256;rdsSha256=$Manifest.rdsTrust.sha256;cloudTLS='NOT_RUN';cloudExecution='NOT_RUN'} | ConvertTo-Json -Compress
} finally {$BrokerZip.Dispose()}
