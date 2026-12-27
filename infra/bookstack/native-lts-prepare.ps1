$ErrorActionPreference='Stop'
$TaskRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$TaskLocal=Join-Path $TaskRoot '.local'
$TaskArchive=Join-Path $TaskLocal 'bookstack-771a2d04927dab0ce07edc5874aeb18896f830c4.zip'
$TaskVendorArchive=Join-Path $TaskLocal 'bookstack-v26.05.5-vendor.zip'
$TaskDestination=Join-Path $TaskLocal 'bookstack-lts'
if((Get-FileHash -LiteralPath $TaskArchive -Algorithm SHA256).Hash.ToLowerInvariant() -ne 'd217ef2f7f1f1eb89a9ad9b4fc290f6096f9aae247539f7aaf2763c4864b2063'){throw 'Pinned official BookStack source archive changed'}
if((Get-FileHash -LiteralPath $TaskVendorArchive -Algorithm SHA256).Hash.ToLowerInvariant() -ne '46abe0b6a444f6e32879b7d7487668d966d78e475f376627db311c19ecd57f43'){throw 'Pinned official BookStack dependency archive changed'}
if(-not(Test-Path -LiteralPath $TaskDestination)){Expand-Archive -LiteralPath $TaskArchive -DestinationPath $TaskDestination}
$TaskSource=Join-Path $TaskDestination 'BookStackApp-BookStack-771a2d0'
if(-not(Test-Path -LiteralPath (Join-Path $TaskSource 'artisan'))){throw 'Unexpected source archive layout'}
$TaskVendor=Join-Path $TaskSource 'vendor'
if(-not(Test-Path -LiteralPath (Join-Path $TaskVendor 'autoload.php'))){
  if(Test-Path -LiteralPath $TaskVendor){throw 'Partial vendor extraction requires inspection; no overwrite'}
  Expand-Archive -LiteralPath $TaskVendorArchive -DestinationPath $TaskSource
}
Write-Output 'Separate pinned BookStack source and dependencies prepared. Existing source, data, credentials and running ports remain untouched.'
