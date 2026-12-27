param([ValidateSet('initialize','status')][string]$Action = 'status')
$ErrorActionPreference = 'Stop'
$TaskRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$TaskData = Join-Path $TaskRoot '.local\postgres-ordered034035'
$PgBin = 'C:\Program Files\PostgreSQL\17\bin'
if (-not (Test-Path -LiteralPath (Join-Path $PgBin 'initdb.exe'))) { throw 'PostgreSQL17 binaries required' }
if ($Action -eq 'status') { & "$PgBin\pg_ctl.exe" -D $TaskData status; exit $LASTEXITCODE }
# One-shot fresh bootstrap. Never overwrite/reinitialize an existing cluster or take over a listening port.
if (Test-Path -LiteralPath $TaskData) { throw 'Ordered validation directory already exists; retained data requires explicit inspection, not reinitialization' }
if (Get-NetTCPConnection -State Listen -LocalPort 55442 -ErrorAction SilentlyContinue) { throw 'Ordered validation port is occupied; existing service left untouched' }
New-Item -ItemType Directory -Path $TaskData | Out-Null
& "$PgBin\initdb.exe" -D $TaskData -U exitbond_migrator --encoding=UTF8 --locale=C --auth=trust
if ($LASTEXITCODE -ne 0) { throw 'Fresh isolated initialization failed; directory retained for diagnosis' }
& "$PgBin\pg_ctl.exe" -D $TaskData -l (Join-Path $TaskRoot '.local\postgres-ordered034035.log') -o '-p 55442 -h 127.0.0.1' -w start
if ($LASTEXITCODE -ne 0) { throw 'Fresh isolated startup failed; no existing cluster was changed' }
$ObservedDirectory = & "$PgBin\psql.exe" -h 127.0.0.1 -p 55442 -U exitbond_migrator -d postgres -tA -v ON_ERROR_STOP=1 -c 'SHOW data_directory'
if ($LASTEXITCODE -ne 0 -or [System.IO.Path]::GetFullPath($ObservedDirectory.Trim()) -ne $TaskData) { throw 'Exact new cluster data-directory check failed' }
& "$PgBin\psql.exe" -h 127.0.0.1 -p 55442 -U exitbond_migrator -d postgres -v ON_ERROR_STOP=1 -c 'CREATE ROLE exitbond_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS; CREATE ROLE exitbond_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;'
if ($LASTEXITCODE -ne 0) { throw 'Fresh runtime role creation failed' }
& "$PgBin\createdb.exe" -h 127.0.0.1 -p 55442 -U exitbond_migrator exitbond_ordered034035_validation
if ($LASTEXITCODE -ne 0) { throw 'Fresh ordered database creation failed' }
Write-Output 'New retained loopback-only validation cluster:127.0.0.1:55442/exitbond_ordered034035_validation. Existing55438/55440 clusters and roles untouched. Not a production authentication configuration.'
