import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const directory = path.join(root, '.local', 'postgres-release035');
assert.equal(readFileSync(path.join(directory, 'PG_VERSION'), 'utf8').trim(), '17');
await new Promise((accept, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(55444, '127.0.0.1', () => server.close((error) => (error ? reject(error) : accept())));
});
const bin = 'C:/Program Files/PostgreSQL/17/bin';
// No inherited evidence pipes: the long-lived server must not keep the caller's
// command receipt open after pg_ctl exits. This does not install an OS service.
const started = spawnSync(
  path.join(bin, 'pg_ctl.exe'),
  [
    '-D',
    directory,
    '-l',
    path.join(root, '.local', 'postgres-release035.log'),
    '-o',
    '-p 55444 -h 127.0.0.1',
    '-w',
    'start',
  ],
  { windowsHide: true, stdio: 'ignore', timeout: 20000 },
);
if (started.error || started.status !== 0) throw Error('RETAINED_RELEASE035_START_FAILED_OR_TIMED_OUT');
const checked = spawnSync(
  path.join(bin, 'psql.exe'),
  [
    '-h',
    '127.0.0.1',
    '-p',
    '55444',
    '-U',
    'exitbond_migrator',
    '-d',
    'postgres',
    '-tA',
    '-v',
    'ON_ERROR_STOP=1',
    '-c',
    'SHOW data_directory',
  ],
  { windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 },
);
assert.equal(checked.status, 0);
assert.equal(path.resolve(checked.stdout.trim()).toLowerCase(), directory.toLowerCase());
console.log(
  JSON.stringify({
    status: 'STARTED_RETAINED_LOCAL_CLUSTER',
    port: 55444,
    dataDirectoryVerified: true,
    roleOrDatabaseMutations: false,
    osService: false,
  }),
);
