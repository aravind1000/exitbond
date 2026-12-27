$ErrorActionPreference='Stop'
$TaskRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$TaskLocal=Join-Path $TaskRoot '.local'
$TaskCommit='771a2d04927dab0ce07edc5874aeb18896f830c4'
New-Item -ItemType Directory -Force -Path $TaskLocal | Out-Null
$TaskTag=Invoke-RestMethod 'https://api.github.com/repos/BookStackApp/BookStack/git/tags/eb394d9a33e73e86c5573a6590e7fee37e64c91c' -Headers @{'User-Agent'='ExitBond-local-fixture'}
if($TaskTag.object.sha -ne $TaskCommit -or -not $TaskTag.verification.verified){throw 'Pinned BookStack tag verification mismatch'}
$TaskArtifacts=@(
  @{Name='php-8.5.10-nts-Win32-vs17-x64.zip';Url='https://downloads.php.net/~windows/releases/archives/php-8.5.10-nts-Win32-vs17-x64.zip';Sha='22ec430195984d233eb9e62c637a945bbcda06efca2f392d9d96d62c6acd34f8'},
  @{Name='composer-2.10.3.phar';Url='https://getcomposer.org/download/2.10.3/composer.phar';Sha='7a2d379d5b8ffdaa028580ef26494c36d2feef4b178d3dd1473a4dbc5e17c8d6'},
  @{Name="bookstack-$TaskCommit.zip";Url="https://api.github.com/repos/BookStackApp/BookStack/zipball/$TaskCommit";Sha=$null}
)
foreach($TaskArtifact in $TaskArtifacts){
  $TaskPath=Join-Path $TaskLocal $TaskArtifact.Name
  if(-not(Test-Path -LiteralPath $TaskPath)){Invoke-WebRequest -UseBasicParsing -Uri $TaskArtifact.Url -OutFile $TaskPath -Headers @{'User-Agent'='ExitBond-local-fixture'}}
  $TaskDigest=(Get-FileHash -LiteralPath $TaskPath -Algorithm SHA256).Hash.ToLowerInvariant()
  if($TaskArtifact.Sha -and $TaskDigest -ne $TaskArtifact.Sha){throw 'Official artifact checksum mismatch'}
  Write-Output "$($TaskArtifact.Name) SHA256 $TaskDigest"
}
$TaskPhp=Join-Path $TaskLocal 'php-8.5.10'
if(-not(Test-Path (Join-Path $TaskPhp 'php.exe'))){Expand-Archive -LiteralPath (Join-Path $TaskLocal $TaskArtifacts[0].Name) -DestinationPath $TaskPhp}
$TaskSource=Join-Path $TaskLocal 'bookstack'
if(-not(Test-Path $TaskSource)){Expand-Archive -LiteralPath (Join-Path $TaskLocal $TaskArtifacts[2].Name) -DestinationPath $TaskSource}
Write-Output 'Local fixture runtime download finished; no global installation or service changes.'
