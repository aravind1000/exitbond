param([ValidateSet('start','stop','status')][string]$Action = 'start')
$ErrorActionPreference = 'Stop'
$TaskRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$TaskData = Join-Path $TaskRoot '.local\postgres'
$PgBin = 'C:\Program Files\PostgreSQL\17\bin'
if (-not (Test-Path (Join-Path $PgBin 'initdb.exe'))) { throw 'PostgreSQL 17 binaries are required; existing services will not be used.' }
if ($Action -eq 'stop') { & "$PgBin\pg_ctl.exe" -D $TaskData -m fast stop; exit $LASTEXITCODE }
if ($Action -eq 'status') { & "$PgBin\pg_ctl.exe" -D $TaskData status; exit $LASTEXITCODE }
if (-not (Test-Path (Join-Path $TaskData 'PG_VERSION'))) {
  New-Item -ItemType Directory -Force -Path (Join-Path $TaskRoot '.local') | Out-Null
  & "$PgBin\initdb.exe" -D $TaskData -U exitbond_migrator --encoding=UTF8 --locale=C --auth=trust
  if ($LASTEXITCODE -ne 0) { throw 'Isolated cluster initialization failed' }
}
& "$PgBin\pg_ctl.exe" -D $TaskData status 2>$null
if ($LASTEXITCODE -ne 0) {
  & "$PgBin\pg_ctl.exe" -D $TaskData -l (Join-Path $TaskRoot '.local\postgres.log') -o '-p 55438 -h 127.0.0.1' -w start
  if ($LASTEXITCODE -ne 0) { throw 'Isolated cluster startup failed' }
}
& "$PgBin\psql.exe" -h 127.0.0.1 -p 55438 -U exitbond_migrator -d postgres -v ON_ERROR_STOP=1 -c "SELECT 'CREATE ROLE exitbond_app LOGIN NOSUPERUSER NOBYPASSRLS' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname='exitbond_app')" -tA | & "$PgBin\psql.exe" -h 127.0.0.1 -p 55438 -U exitbond_migrator -d postgres -v ON_ERROR_STOP=1
& "$PgBin\psql.exe" -h 127.0.0.1 -p 55438 -U exitbond_migrator -d postgres -v ON_ERROR_STOP=1 -c "SELECT 'CREATE ROLE exitbond_worker LOGIN NOSUPERUSER NOBYPASSRLS' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname='exitbond_worker')" -tA | & "$PgBin\psql.exe" -h 127.0.0.1 -p 55438 -U exitbond_migrator -d postgres -v ON_ERROR_STOP=1
$DatabaseExists = & "$PgBin\psql.exe" -h 127.0.0.1 -p 55438 -U exitbond_migrator -d postgres -tA -c "SELECT 1 FROM pg_database WHERE datname='exitbond_local'"
if ($DatabaseExists -ne '1') { & "$PgBin\createdb.exe" -h 127.0.0.1 -p 55438 -U exitbond_migrator exitbond_local }
Write-Output 'Isolated development database: 127.0.0.1:55438/exitbond_local. Loopback trust only; never use this configuration in staging/production.'
