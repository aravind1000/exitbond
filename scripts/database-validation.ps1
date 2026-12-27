param([ValidateSet('start','status')][string]$Action = 'start')
$ErrorActionPreference = 'Stop'
$TaskRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$TaskData = Join-Path $TaskRoot '.local\postgres-validation'
$PgBin = 'C:\Program Files\PostgreSQL\17\bin'
if (-not (Test-Path (Join-Path $PgBin 'initdb.exe'))) { throw 'PostgreSQL17 binaries required' }
if ($Action -eq 'status') { & "$PgBin\pg_ctl.exe" -D $TaskData status; exit $LASTEXITCODE }
if (-not (Test-Path (Join-Path $TaskData 'PG_VERSION'))) {
  New-Item -ItemType Directory -Force -Path (Join-Path $TaskRoot '.local') | Out-Null
  & "$PgBin\initdb.exe" -D $TaskData -U exitbond_migrator --encoding=UTF8 --locale=C --auth=trust
  if ($LASTEXITCODE -ne 0) { throw 'Validation cluster initialization failed' }
}
& "$PgBin\pg_ctl.exe" -D $TaskData status 2>$null
if ($LASTEXITCODE -ne 0) {
  & "$PgBin\pg_ctl.exe" -D $TaskData -l (Join-Path $TaskRoot '.local\postgres-validation.log') -o '-p 55440 -h 127.0.0.1' -w start
  if ($LASTEXITCODE -ne 0) { throw 'Validation cluster startup failed; existing services untouched' }
}
& "$PgBin\psql.exe" -h 127.0.0.1 -p 55440 -U exitbond_migrator -d postgres -v ON_ERROR_STOP=1 -c "SELECT 'CREATE ROLE exitbond_app LOGIN NOSUPERUSER NOBYPASSRLS' WHERE NOT EXISTS(SELECT FROM pg_roles WHERE rolname='exitbond_app')" -tA | & "$PgBin\psql.exe" -h 127.0.0.1 -p 55440 -U exitbond_migrator -d postgres -v ON_ERROR_STOP=1
& "$PgBin\psql.exe" -h 127.0.0.1 -p 55440 -U exitbond_migrator -d postgres -v ON_ERROR_STOP=1 -c "SELECT 'CREATE ROLE exitbond_worker LOGIN NOSUPERUSER NOBYPASSRLS' WHERE NOT EXISTS(SELECT FROM pg_roles WHERE rolname='exitbond_worker')" -tA | & "$PgBin\psql.exe" -h 127.0.0.1 -p 55440 -U exitbond_migrator -d postgres -v ON_ERROR_STOP=1
$ValidationDatabaseExists = & "$PgBin\psql.exe" -h 127.0.0.1 -p 55440 -U exitbond_migrator -d postgres -tA -c "SELECT 1 FROM pg_database WHERE datname='exitbond_validation'"
if ($ValidationDatabaseExists -ne '1') { & "$PgBin\createdb.exe" -h 127.0.0.1 -p 55440 -U exitbond_migrator exitbond_validation }
Write-Output 'Separate disposable validation cluster:127.0.0.1:55440/exitbond_validation. Existing55438 database and history were not modified. Local loopback trust only.'
