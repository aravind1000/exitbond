import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const local = join(root, '.local');
const lts = process.argv.includes('--lts');
if (process.argv.slice(2).some((arg) => arg !== '--lts')) throw new Error('UNKNOWN_FIXTURE_PROFILE');
const mysql = lts
  ? join(local, 'mysql-lts/mysql-8.4.11-winx64/bin')
  : 'C:/Program Files/MySQL/MySQL Server 8.0/bin';
const databasePort = lts ? 33317 : 33316;
const sourcePort = lts ? 6876 : 6875;
const php = join(local, 'php-8.5.10/php.exe');
const sourceParent = join(local, lts ? 'bookstack-lts' : 'bookstack');
const candidates = (await readdir(sourceParent)).filter((name) => name.startsWith('BookStackApp-BookStack-'));
if (candidates.length !== 1) throw new Error('PINNED_SOURCE_DIRECTORY_REQUIRED');
const source = join(sourceParent, candidates[0]);
const database = join(local, lts ? 'bookstack-mysql-lts' : 'bookstack-mysql');
const generated = join(root, 'infra/bookstack/generated', ...(lts ? ['lts'] : []));
await mkdir(database, { recursive: true });
await mkdir(generated, { recursive: true });
const secretFile = join(database, 'fixture-secrets.json');
let secrets;
try {
  secrets = JSON.parse(await readFile(secretFile, 'utf8'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  secrets = {
    app: randomBytes(32).toString('hex'),
    root: randomBytes(32).toString('hex'),
    appKey: randomBytes(32).toString('base64'),
  };
  await writeFile(secretFile, JSON.stringify(secrets), { flag: 'wx', mode: 0o600 });
}
const exists = async (path) => {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
};
const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, { cwd: source, encoding: 'utf8', windowsHide: true, ...options });
  if (result.status !== 0) {
    if (!options.input) process.stderr.write((result.stderr ?? '').slice(-4000));
    throw new Error('FIXTURE_COMMAND_FAILED');
  }
  return result.stdout;
};
const portOpen = (port) =>
  new Promise((resolvePort) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.setTimeout(500);
    socket.once('connect', () => {
      socket.destroy();
      resolvePort(true);
    });
    socket.once('error', () => resolvePort(false));
    socket.once('timeout', () => {
      socket.destroy();
      resolvePort(false);
    });
  });
const phpIni = join(local, 'php-8.5.10/php.ini');
if (!(await exists(phpIni)))
  await writeFile(
    phpIni,
    `extension_dir="${join(local, 'php-8.5.10/ext').replaceAll('\\', '/')}"\nextension=curl\nextension=fileinfo\nextension=gd\nextension=mbstring\nextension=openssl\nextension=pdo_mysql\nextension=zip\nextension=intl\nextension=sodium\nmemory_limit=256M\nupload_max_filesize=20M\npost_max_size=24M\nregister_argc_argv=Off\ndisplay_errors=Off\nlog_errors=On\ndate.timezone=UTC\n`,
    { flag: 'wx' },
  );
const envPath = join(source, '.env');
if (!(await exists(envPath)))
  await writeFile(
    envPath,
    `APP_ENV=local\nAPP_DEBUG=false\nAPP_KEY=base64:${secrets.appKey}\nAPP_URL=http://127.0.0.1:${sourcePort}\nDB_HOST=127.0.0.1\nDB_PORT=${databasePort}\nDB_DATABASE=exitbond_bookstack_fixture\nDB_USERNAME=exitbond_fixture\nDB_PASSWORD=${secrets.app}\nSTORAGE_TYPE=local_secure_restricted\nSTORAGE_IMAGE_TYPE=local_secure_restricted\nAPI_REQUESTS_PER_MIN=10000\nSESSION_SECURE_COOKIE=false\nMAIL_DRIVER=log\n`,
    { flag: 'wx', mode: 0o600 },
  );
else {
  const current = await readFile(envPath, 'utf8');
  if (
    !current.includes('DB_DATABASE=exitbond_bookstack_fixture\n') ||
    !current.includes(`APP_URL=http://127.0.0.1:${sourcePort}\n`)
  )
    throw new Error('REFUSING_NON_FIXTURE_CONFIGURATION');
  const hardened = current
    .replace(/^STORAGE_TYPE=local_secure$/m, 'STORAGE_TYPE=local_secure_restricted')
    .replace(/^STORAGE_IMAGE_TYPE=local_secure$/m, 'STORAGE_IMAGE_TYPE=local_secure_restricted');
  if (hardened !== current) await writeFile(envPath, hardened, { mode: 0o600 });
}
const data = join(database, 'data');
const initialized = join(database, 'initialized.json');
if ((await portOpen(databasePort)) && !(await exists(initialized)))
  throw new Error('UNRECOGNIZED_DATABASE_LISTENER_ON_FIXTURE_PORT');
if (!(await exists(join(data, 'mysql')))) {
  await mkdir(data, { recursive: true });
  run(join(mysql, 'mysqld.exe'), [
    '--no-defaults',
    '--initialize-insecure',
    `--basedir=${resolve(mysql, '..')}`,
    `--datadir=${data}`,
  ]);
}
if (!(await portOpen(databasePort))) {
  const child = spawn(
    join(mysql, 'mysqld.exe'),
    [
      '--no-defaults',
      `--basedir=${resolve(mysql, '..')}`,
      `--datadir=${data}`,
      `--port=${databasePort}`,
      '--bind-address=127.0.0.1',
      '--mysqlx=OFF',
      '--skip-log-bin',
      `--log-error=${join(database, 'mysql.log')}`,
    ],
    { detached: true, windowsHide: true, stdio: 'ignore' },
  );
  child.unref();
  await writeFile(join(database, 'mysql.pid.json'), JSON.stringify({ pid: child.pid, datadir: data }));
  for (let i = 0; i < 100 && !(await portOpen(databasePort)); i++)
    await new Promise((r) => setTimeout(r, 200));
  if (!(await portOpen(databasePort))) throw new Error('ISOLATED_MYSQL_START_FAILED');
}
if (!(await exists(initialized))) {
  run(
    join(mysql, 'mysql.exe'),
    ['--no-defaults', '--protocol=TCP', '--host=127.0.0.1', `--port=${databasePort}`, '--user=root'],
    {
      input: `CREATE DATABASE IF NOT EXISTS exitbond_bookstack_fixture CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci; CREATE USER IF NOT EXISTS 'exitbond_fixture'@'localhost' IDENTIFIED BY '${secrets.app}'; GRANT ALL PRIVILEGES ON exitbond_bookstack_fixture.* TO 'exitbond_fixture'@'localhost'; ALTER USER 'root'@'localhost' IDENTIFIED BY '${secrets.root}';\n`,
    },
  );
  await writeFile(
    initialized,
    JSON.stringify({ initializedAt: new Date().toISOString(), port: databasePort }),
    {
      flag: 'wx',
    },
  );
}
const actualDatabase = run(
  join(mysql, 'mysql.exe'),
  [
    '--no-defaults',
    '--protocol=TCP',
    '--host=127.0.0.1',
    `--port=${databasePort}`,
    '--user=exitbond_fixture',
    '--batch',
    '--raw',
    '--skip-column-names',
    '-e',
    'SELECT @@port,@@datadir,@@version',
  ],
  { env: { ...process.env, MYSQL_PWD: secrets.app } },
)
  .trim()
  .split('\t');
if (
  actualDatabase[0] !== String(databasePort) ||
  resolve(actualDatabase[1] ?? '').toLowerCase() !== resolve(data).toLowerCase() ||
  (lts && actualDatabase[2] !== '8.4.11')
)
  throw new Error('DATABASE_INSTANCE_IDENTITY_MISMATCH');
await writeFile(
  join(generated, 'native-paths.json'),
  JSON.stringify(
    {
      source,
      php,
      database,
      phpIni,
      databasePort,
      sourcePort,
      profile: lts ? 'lts' : 'legacy',
      observedDatabaseVersion: actualDatabase[2],
    },
    null,
    2,
  ),
);
console.log(
  JSON.stringify({
    status: 'NATIVE_FIXTURE_CONFIGURED',
    source,
    php,
    mysqlVersion: run(join(mysql, 'mysqld.exe'), ['--version']).trim(),
    next: 'Install pinned Composer dependencies, migrate, bootstrap and start source.',
  }),
);
