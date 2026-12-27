param([ValidateSet('initialize','start','status')][string]$Action = 'status')
$ErrorActionPreference = 'Stop'
$TaskRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$TaskData = Join-Path $TaskRoot '.local\postgres-release035'
$PgBin = 'C:\Program Files\PostgreSQL\17\bin'
if (-not (Test-Path -LiteralPath (Join-Path $PgBin 'initdb.exe'))) { throw 'PostgreSQL17 binaries required' }
if ($Action -eq 'status') { & "$PgBin\pg_ctl.exe" -D $TaskData status; exit $LASTEXITCODE }
if ($Action -eq 'initialize' -and (Test-Path -LiteralPath $TaskData)) { throw 'Release035 directory already exists; retained data is never recreated or truncated' }
if ($Action -eq 'start' -and (-not (Test-Path -LiteralPath (Join-Path $TaskData 'PG_VERSION')) -or (Get-Content -LiteralPath (Join-Path $TaskData 'PG_VERSION') -Raw).Trim() -ne '17')) { throw 'Exact retained PostgreSQL17 release directory required' }
if (Get-NetTCPConnection -State Listen -LocalPort 55444 -ErrorAction SilentlyContinue) { throw 'Release035 port is occupied; existing service left untouched' }
if ($Action -eq 'initialize') {
New-Item -ItemType Directory -Path $TaskData | Out-Null
& "$PgBin\initdb.exe" -D $TaskData -U exitbond_migrator --encoding=UTF8 --locale=C --auth=trust
if ($LASTEXITCODE -ne 0) { throw 'Fresh isolated initialization failed; directory retained for diagnosis' }
}
$TaskNode = Join-Path $TaskRoot '.local\node-lts\node-v24.21.0-win-x64\node.exe'
if (-not (Test-Path -LiteralPath $TaskNode)) { throw 'Verified project-local Node24.21.0 required' }
& $TaskNode (Join-Path $TaskRoot 'scripts\start-release035-postgres.mjs')
if ($LASTEXITCODE -ne 0) { throw 'Isolated startup failed or timed out; retained directory requires inspection' }
$ObservedDirectory = & "$PgBin\psql.exe" -h 127.0.0.1 -p 55444 -U exitbond_migrator -d postgres -tA -v ON_ERROR_STOP=1 -c 'SHOW data_directory'
if ($LASTEXITCODE -ne 0 -or [System.IO.Path]::GetFullPath($ObservedDirectory.Trim()) -ne $TaskData) { throw 'Exact release cluster data-directory check failed before role creation' }
if ($Action -eq 'initialize') {
  & "$PgBin\psql.exe" -h 127.0.0.1 -p 55444 -U exitbond_migrator -d postgres -v ON_ERROR_STOP=1 -c 'CREATE ROLE exitbond_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS; CREATE ROLE exitbond_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;'
  if ($LASTEXITCODE -ne 0) { throw 'Fresh isolated runtime role creation failed' }
}
Write-Output ('Loopback-only release cluster55444 '+$Action+' completed. Existing55438/55440/55442 data and roles untouched. Local trust authentication is not production configuration.')
