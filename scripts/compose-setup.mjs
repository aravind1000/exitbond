import { randomBytes } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const [imagesPath, through] = process.argv.slice(2);
if (!imagesPath || !through || !/^\d{12}_[a-z0-9_]+$/.test(through))
  throw Error(
    'Usage: node scripts/compose-setup.mjs <reviewed-image-record.json> <exact-migration-directory>',
  );
await access(resolve('packages/db/prisma/migrations', through, 'migration.sql'));
const images = JSON.parse(await readFile(imagesPath, 'utf8'));
const required = [
  'POSTGRES',
  'REDIS',
  'MINIO',
  'MAILPIT',
  'KEYCLOAK',
  'MARIADB',
  'BOOKSTACK',
  'FOUNDRY',
  'API',
  'WEB',
];
for (const name of required) {
  const row = images[name];
  if (
    !row ||
    typeof row.image !== 'string' ||
    !/@sha256:[a-f0-9]{64}$/.test(row.image) ||
    typeof row.source !== 'string' ||
    !row.source.startsWith('https://') ||
    !row.version ||
    !row.verifiedAt ||
    !Number.isFinite(Date.parse(row.verifiedAt))
  )
    throw Error('Reviewed immutable image metadata missing: ' + name);
}
const root = resolve('.local/compose');
await mkdir(root, { recursive: true, mode: 0o700 });
await mkdir(join(root, 'secrets'), { recursive: true, mode: 0o700 });
await mkdir(join(root, 'vault'), { recursive: true, mode: 0o700 });
await mkdir(join(root, 'bookstack-generated'), { recursive: true, mode: 0o700 });
let credentials;
try {
  credentials = JSON.parse(await readFile(join(root, 'credentials.json'), 'utf8'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  credentials = Object.fromEntries(
    [
      'dbAdmin',
      'dbApp',
      'dbWorker',
      'dbIdentity',
      'redis',
      'minio',
      'keycloakAdmin',
      'oidcClient',
      'mariaRoot',
      'mariaApp',
    ].map((name) => [name, randomBytes(32).toString('hex')]),
  );
  credentials.appKey = 'base64:' + randomBytes(32).toString('base64');
  await writeFile(join(root, 'credentials.json'), JSON.stringify(credentials), { mode: 0o600, flag: 'wx' });
}
for (const name of [
  'dbAdmin',
  'dbApp',
  'dbWorker',
  'dbIdentity',
  'redis',
  'minio',
  'keycloakAdmin',
  'oidcClient',
  'mariaRoot',
  'mariaApp',
])
  if (!/^[a-f0-9]{64}$/.test(credentials[name] ?? ''))
    throw Error('Invalid persisted Compose credential; do not regenerate against existing volumes');
const env = async (name, values) =>
  writeFile(
    join(root, name + '.env'),
    Object.entries(values)
      .map(([k, v]) => k + '=' + v)
      .join('\n') + '\n',
    { mode: 0o600 },
  );
const db = (user, password, database = 'exitbond_local') =>
  'postgresql://' + user + ':' + password + '@postgres:5432/' + database;
await env('postgres', {
  POSTGRES_USER: 'exitbond_migrator',
  POSTGRES_PASSWORD: credentials.dbAdmin,
  POSTGRES_DB: 'exitbond_local',
});
await env('migrate', { DATABASE_ADMIN_URL: db('exitbond_migrator', credentials.dbAdmin) });
await env('api', {
  DATABASE_URL: db('exitbond_app', credentials.dbApp),
  OIDC_CLIENT_SECRET: credentials.oidcClient,
});
await env('worker', {
  WORKER_DATABASE_URL: db('exitbond_worker', credentials.dbWorker),
  REDIS_URL: 'redis://:' + credentials.redis + '@redis:6379',
});
await env('minio', { MINIO_ROOT_USER: 'exitbond-local', MINIO_ROOT_PASSWORD: credentials.minio });
await env('keycloak', {
  KC_DB: 'postgres',
  KC_DB_URL: 'jdbc:postgresql://postgres:5432/keycloak',
  KC_DB_USERNAME: 'exitbond_identity',
  KC_DB_PASSWORD: credentials.dbIdentity,
  KC_HOSTNAME: 'http://keycloak.localhost:8180',
  KC_BOOTSTRAP_ADMIN_USERNAME: 'exitbond-local-admin',
  KC_BOOTSTRAP_ADMIN_PASSWORD: credentials.keycloakAdmin,
});
await env('bookstack-db', {
  MARIADB_DATABASE: 'exitbond_bookstack_fixture',
  MARIADB_USER: 'exitbond_fixture',
  MARIADB_PASSWORD: credentials.mariaApp,
  MARIADB_ROOT_PASSWORD: credentials.mariaRoot,
});
await env('bookstack', {
  PUID: '1000',
  PGID: '1000',
  TZ: 'Etc/UTC',
  APP_URL: 'http://bookstack',
  APP_KEY: credentials.appKey,
  DB_HOST: 'bookstack-db',
  DB_PORT: '3306',
  DB_DATABASE: 'exitbond_bookstack_fixture',
  DB_USERNAME: 'exitbond_fixture',
  DB_PASSWORD: credentials.mariaApp,
  STORAGE_TYPE: 'local_secure_restricted',
  API_REQUESTS_PER_MIN: '10000',
  MAIL_DRIVER: 'log',
  EXITBOND_FIXTURE: '1',
});
for (const [name, value] of [
  ['app-password', credentials.dbApp],
  ['worker-password', credentials.dbWorker],
  ['identity-password', credentials.dbIdentity],
])
  await writeFile(join(root, 'secrets', name), value, { mode: 0o600 });
try {
  await writeFile(join(root, 'vault/service-credential-key'), randomBytes(32), { mode: 0o600, flag: 'wx' });
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
}
await writeFile(
  join(root, 'redis.conf'),
  'bind 0.0.0.0\nprotected-mode yes\nappendonly yes\nmaxmemory 192mb\nmaxmemory-policy noeviction\nrequirepass ' +
    credentials.redis +
    '\n',
  { mode: 0o600 },
);
const realm = JSON.parse(await readFile('infra/keycloak/exitbond-realm.json', 'utf8'));
realm.smtpServer = {
  host: 'mailpit',
  port: '1025',
  from: 'identity@exitbond.invalid',
  fromDisplayName: 'ExitBond local identity',
  ssl: 'false',
  starttls: 'false',
  auth: 'false',
};
realm.webAuthnPolicyPasswordlessRpId = 'keycloak.localhost';
for (const client of realm.clients) {
  if (client.clientId !== 'exitbond-web') continue;
  client.enabled = true;
  client.secret = credentials.oidcClient;
  client.attributes['backchannel.logout.url'] = 'http://api:4310/auth/backchannel-logout';
}
await writeFile(join(root, 'exitbond-local-realm.json'), JSON.stringify(realm), { mode: 0o600 });
await writeFile(
  join(root, 'connection-profiles.json'),
  JSON.stringify({
    privateNetworks: { bookstack_compose: { exactOrigin: 'http://bookstack', addresses: ['172.29.50.10'] } },
    localArtifactRoots: { customer_compose: '/work/customer-artifacts' },
  }),
  { mode: 0o600 },
);
await writeFile(
  join(root, 'compose.env'),
  required
    .map((name) => 'EXITBOND_' + name + '_IMAGE=' + images[name].image)
    .concat('EXITBOND_MIGRATE_THROUGH=' + through)
    .join('\n') + '\n',
  { mode: 0o600 },
);
await writeFile(join(root, 'image-record.json'), JSON.stringify(images, null, 2), { mode: 0o600 });
console.log(
  'Configured dedicated local Compose files. Secrets not printed. Existing credentials preserved; no Docker service was started.',
);
