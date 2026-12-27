param([Parameter(Mandatory=$true)][string]$Source,[Parameter(Mandatory=$true)][string]$Output)
$ErrorActionPreference='Stop'
$ArtifactRoot=(Resolve-Path -LiteralPath 'dist').Path
$ArchiveSource=(Resolve-Path -LiteralPath $Source).Path
$ArchiveOutput=[IO.Path]::GetFullPath($Output)
if(-not $ArchiveSource.StartsWith($ArtifactRoot+[IO.Path]::DirectorySeparatorChar,[StringComparison]::OrdinalIgnoreCase) -or $ArchiveOutput -ne [IO.Path]::Combine($ArtifactRoot,'isolated-drill-broker.zip')){throw 'Only the generated isolated broker archive is permitted'}
Add-Type -AssemblyName System.IO.Compression
$ArchiveStream=[IO.File]::Open($ArchiveOutput,[IO.FileMode]::Create,[IO.FileAccess]::Write)
try {
  $Archive=[IO.Compression.ZipArchive]::new($ArchiveStream,[IO.Compression.ZipArchiveMode]::Create,$false)
  try {
    foreach($Artifact in (Get-ChildItem -LiteralPath $ArchiveSource -File -Recurse | Sort-Object FullName)){
      if($Artifact.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Symlink artifact denied'}
      $EntryName=$Artifact.FullName.Substring($ArchiveSource.Length+1).Replace('\','/')
      $Entry=$Archive.CreateEntry($EntryName,[IO.Compression.CompressionLevel]::Optimal)
      $Entry.LastWriteTime=[DateTimeOffset]::Parse('1980-01-01T00:00:00+00:00')
      $InputStream=[IO.File]::OpenRead($Artifact.FullName)
      $OutputStream=$Entry.Open()
      try {$InputStream.CopyTo($OutputStream)} finally {$InputStream.Dispose();$OutputStream.Dispose()}
    }
  }finally{$Archive.Dispose()}
}finally{$ArchiveStream.Dispose()}
