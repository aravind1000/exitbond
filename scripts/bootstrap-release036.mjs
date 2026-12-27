import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';

if (process.env.EXITBOND_CREATE_LOCAL_RELEASE036 !== '55446')
  throw Error('EXPLICIT_FRESH_LOCAL_RELEASE036_REQUIRED');
const root = path.resolve(import.meta.dirname, '..'),
  directory = path.join(root, '.local', 'postgres-release036');
assert.equal(directory.toLowerCase(), 'd:\\exitbond\\.local\\postgres-release036');
await new Promise((accept, reject) => {
  const probe = net.createServer();
  probe.once('error', reject);
  probe.listen(55446, '127.0.0.1', () => probe.close((error) => (error ? reject(error) : accept())));
});
// Atomic absence check. Existing directory, including failed initialization, is always retained.
await mkdir(directory, { recursive: false });
const bin = 'C:/Program Files/PostgreSQL/17/bin';
function run(name, args, timeout = 20000) {
  const result = spawnSync(path.join(bin, name + '.exe'), args, {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout,
  });
  if (result.error || result.status !== 0)
    throw Error(`${name}_FAILED_RETAINED_DIRECTORY:${String(result.stderr).slice(0, 400)}`);
  return result.stdout.trim();
}
run('initdb', ['-D', directory, '-U', 'exitbond_migrator', '--encoding=UTF8', '--locale=C', '--auth=trust']);
assert.equal((await readFile(path.join(directory, 'PG_VERSION'), 'utf8')).trim(), '17');
// A detached server must not retain the evidence runner pipe handles.
const start = spawnSync(
  path.join(bin, 'pg_ctl.exe'),
  [
    '-D',
    directory,
    '-l',
    path.join(root, '.local', 'postgres-release036.log'),
    '-o',
    '-p 55446 -h 127.0.0.1',
    '-w',
    'start',
  ],
  { windowsHide: true, stdio: 'ignore', timeout: 20000 },
);
if (start.error || start.status !== 0) throw Error('RELEASE036_START_FAILED_RETAINED_DIRECTORY');
const args = [
  '-h',
  '127.0.0.1',
  '-p',
  '55446',
  '-U',
  'exitbond_migrator',
  '-d',
  'postgres',
  '-tA',
  '-v',
  'ON_ERROR_STOP=1',
];
assert.equal(
  path.resolve(run('psql', [...args, '-c', 'SHOW data_directory'])).toLowerCase(),
  directory.toLowerCase(),
);
run('psql', [
  ...args,
  '-c',
  'CREATE ROLE exitbond_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS; CREATE ROLE exitbond_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;',
]);
console.log(
  JSON.stringify({
    status: 'FRESH_LOCAL_RELEASE036_BOOTSTRAPPED',
    port: 55446,
    directoryVerified: true,
    loopbackOnly: true,
    existingDirectoriesReused: false,
    otherClustersTouched: false,
    roles: 'MIGRATOR_APP_WORKER_ONLY_IN_NEW_CLUSTER',
    productionConfiguration: false,
  }),
);
