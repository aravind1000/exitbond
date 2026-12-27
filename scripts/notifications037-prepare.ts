import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import pg from 'pg';
import { roles, schema } from './upgrade-catalog.ts';

const targetName = process.argv[2];
if (
  process.env.EXITBOND_NOTIFICATION_CANDIDATE !== '037' ||
  !/^exitbond_notifications037_20260923_\d{2}$/.test(targetName ?? '')
)
  throw Error('EXPLICIT_NEW_NOTIFICATION_CANDIDATE_REQUIRED');
const sourceUrl = 'postgresql://exitbond_migrator@127.0.0.1:55444/exitbond_release035_validation';
const targetUrl = `postgresql://exitbond_migrator@127.0.0.1:55444/${targetName}`;
const source = new pg.Client({ connectionString: sourceUrl }),
  control = new pg.Client({
    connectionString: sourceUrl.replace('exitbond_release035_validation', 'postgres'),
  });
let target: pg.Client | undefined;
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
async function command(executable: string, args: string[]) {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(executable, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let error = '';
    child.stderr.on('data', (chunk) => {
      error += String(chunk);
    });
    child.on('error', reject);
    child.on('exit', (code) =>
      code === 0 ? resolve() : reject(Error('SCHEMA_CLONE_FAILED:' + error.slice(0, 500))),
    );
  });
}
try {
  await source.connect();
  await control.connect();
  const priorRoles = hash(await roles(source)),
    priorSchema = hash(await schema(source));
  assert.equal(
    (await control.query('SELECT count(*)::int AS n FROM pg_database WHERE datname=$1', [targetName])).rows[0]
      .n,
    0,
    'Existing retained candidate must not be overwritten',
  );
  const directory = `.local/${targetName}`;
  await mkdir(directory, { recursive: false });
  await command('C:/Program Files/PostgreSQL/17/bin/pg_dump.exe', [
    '--dbname=' + sourceUrl,
    '--schema-only',
    '--format=custom',
    '--file=' + directory + '/schema035.dump',
  ]);
  // Validated identifier above; no source tenant rows or global roles are copied.
  await control.query(`CREATE DATABASE "${targetName}"`);
  await command('C:/Program Files/PostgreSQL/17/bin/pg_restore.exe', [
    '--dbname=' + targetUrl,
    '--exit-on-error',
    directory + '/schema035.dump',
  ]);
  target = new pg.Client({ connectionString: targetUrl });
  await target.connect();
  const migration = await readFile('packages/db/candidates/037_notifications/migration.sql', 'utf8');
  await target.query('BEGIN');
  await target.query(migration);
  await target.query('COMMIT');
  assert.equal(hash(await roles(source)), priorRoles);
  assert.equal(hash(await schema(source)), priorSchema);
  assert.equal((await target.query('SELECT count(*)::int AS n FROM users')).rows[0].n, 0);
  console.log(
    JSON.stringify({
      result: 'CANDIDATE_APPLIED',
      database: targetName,
      source: 'release035/55444 schema only',
      candidateSha256: createHash('sha256').update(migration).digest('hex'),
      sourceSchemaUnchanged: true,
      globalRolesUnchanged: true,
      noTenantRowsCopied: true,
      activeMigration: false,
      retained: true,
    }),
  );
} finally {
  await target?.end();
  await source.end();
  await control.end();
}
