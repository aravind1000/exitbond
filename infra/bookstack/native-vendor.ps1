$ErrorActionPreference='Stop'
$TaskRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$TaskSource=Join-Path $TaskRoot '.local/bookstack/BookStackApp-BookStack-771a2d0'
$TaskArchive=Join-Path $TaskRoot '.local/bookstack-v26.05.5-vendor.zip'
$TaskDigest='46abe0b6a444f6e32879b7d7487668d966d78e475f376627db311c19ecd57f43'
if((Get-Content -LiteralPath (Join-Path $TaskSource 'dev/checksums/vendor') -Raw).Trim() -ne $TaskDigest){throw 'Pinned dependency digest differs from pinned source'}
if(-not(Test-Path -LiteralPath $TaskArchive)){Invoke-WebRequest -UseBasicParsing 'https://files.bookstackapp.com/vendor/v26.05.5.zip' -OutFile $TaskArchive}
if((Get-FileHash -LiteralPath $TaskArchive -Algorithm SHA256).Hash.ToLowerInvariant() -ne $TaskDigest){throw 'Official BookStack vendor bundle checksum mismatch'}
# The Composer attempt may have made empty directories. Extract into a new sibling,
# then move the preserved failed attempt aside. Never touch any user/source data.
$TaskExtract=Join-Path $TaskRoot '.local/bookstack-vendor-verified'
if(-not(Test-Path -LiteralPath $TaskExtract)){Expand-Archive -LiteralPath $TaskArchive -DestinationPath $TaskExtract}
$TaskVendor=Join-Path $TaskSource 'vendor'
if(-not(Test-Path -LiteralPath (Join-Path $TaskVendor 'autoload.php'))){
  if(Test-Path -LiteralPath $TaskVendor){
    $TaskResolved=[IO.Path]::GetFullPath($TaskVendor)
    if($TaskResolved -ne [IO.Path]::GetFullPath((Join-Path $TaskRoot '.local/bookstack/BookStackApp-BookStack-771a2d0/vendor'))){throw 'Unexpected vendor path'}
    Move-Item -LiteralPath $TaskResolved -Destination (Join-Path $TaskSource 'vendor-composer-incomplete')
  }
  $TaskExtracted=[IO.Path]::GetFullPath((Join-Path $TaskExtract 'vendor'))
  if(-not $TaskExtracted.StartsWith([IO.Path]::GetFullPath((Join-Path $TaskRoot '.local/bookstack-vendor-verified'))+[IO.Path]::DirectorySeparatorChar)){throw 'Unexpected extracted path'}
  Move-Item -LiteralPath $TaskExtracted -Destination $TaskVendor
}
Write-Output "Official BookStack v26.05.5 vendor bundle validated SHA256 $TaskDigest against pinned source checksum."
