import { spawn, spawnSync } from 'node:child_process';
import { access, open, readFile, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const lts = process.argv.includes('--lts');
if (process.argv.slice(2).some((arg) => arg !== '--lts')) throw new Error('UNKNOWN_FIXTURE_PROFILE');
const generated = join(root, 'infra/bookstack/generated', ...(lts ? ['lts'] : []));
const paths = JSON.parse(await readFile(join(generated, 'native-paths.json'), 'utf8'));
const databasePort = lts ? 33317 : 33316;
const sourcePort = lts ? 6876 : 6875;
const sourceOrigin = `http://127.0.0.1:${sourcePort}`;
const databaseReachable = await new Promise((resolvePort) => {
  const socket = net.connect({ host: '127.0.0.1', port: databasePort });
  socket.setTimeout(1000);
  socket.once('connect', () => {
    socket.destroy();
    resolvePort(true);
  });
  socket.once('error', () => {
    socket.destroy();
    resolvePort(false);
  });
  socket.once('timeout', () => {
    socket.destroy();
    resolvePort(false);
  });
});
if (!databaseReachable) throw new Error('BOOKSTACK_DATABASE_UNAVAILABLE_RUN_NATIVE_CONFIG_FIRST');
let sourceAlreadyReachable = false;
try {
  await fetch(`${sourceOrigin}/login`, { signal: AbortSignal.timeout(1000) });
  sourceAlreadyReachable = true;
} catch {}
if (sourceAlreadyReachable) throw new Error('SOURCE_PORT_IN_USE_STOP_EXACT_FIXTURE_FIRST');
if (
  !paths.source.startsWith(`${join(root, lts ? '.local/bookstack-lts' : '.local/bookstack')}\\`) ||
  !paths.php.startsWith(`${join(root, '.local')}\\`)
)
  throw new Error('FIXTURE_PATH_REQUIRED');
const run = (args, env = {}) => {
  const result = spawnSync(paths.php, args, {
    cwd: paths.source,
    windowsHide: true,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  process.stdout.write(result.stdout ?? '');
  process.stderr.write(result.stderr ?? '');
  if (result.status !== 0) throw new Error('BOOKSTACK_COMMAND_FAILED');
};
run(['-v']);
run(['artisan', 'migrate', '--force']);
const credentials = join(generated, 'credentials.json');
let bootstrapped = false;
try {
  await access(credentials);
  bootstrapped = true;
} catch {}
if (!bootstrapped)
  run([join(root, 'infra/bookstack/bootstrap.php')], {
    EXITBOND_FIXTURE: '1',
    DB_DATABASE: 'exitbond_bookstack_fixture',
    EXITBOND_BOOKSTACK_ROOT: paths.source,
    EXITBOND_FIXTURE_CREDENTIALS: credentials,
  });
const stdout = await open(join(generated, 'source.stdout.log'), 'a');
const stderr = await open(join(generated, 'source.stderr.log'), 'a');
const child = spawn(
  paths.php,
  [
    '-S',
    `127.0.0.1:${sourcePort}`,
    '-t',
    join(paths.source, 'public'),
    join(paths.source, 'public/index.php'),
  ],
  { cwd: paths.source, detached: true, windowsHide: true, stdio: ['ignore', stdout.fd, stderr.fd] },
);
child.unref();
await writeFile(
  join(generated, 'source.pid.json'),
  JSON.stringify({ pid: child.pid, path: paths.php, source: paths.source }),
);
await stdout.close();
await stderr.close();
let reachable = false;
for (let i = 0; i < 50; i++) {
  try {
    const response = await fetch(`${sourceOrigin}/login`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(500),
    });
    if (response.status === 200) {
      reachable = true;
      break;
    }
  } catch {}
  await new Promise((r) => setTimeout(r, 200));
}
if (!reachable) throw new Error('BOOKSTACK_FIXTURE_NOT_READY');
console.log(
  JSON.stringify({
    status: 'REAL_BOOKSTACK_FIXTURE_RUNNING',
    source: 'v26.05.5',
    origin: sourceOrigin,
    databasePort,
    pid: child.pid,
  }),
);
