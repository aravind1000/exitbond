import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const root = resolve('.local');
await mkdir(root, { recursive: true });
const keycloak = join(root, 'keycloak-26.7.4');
const mailpit = join(root, 'mailpit-v1.31.2', 'mailpit.exe');
const runtimePath = join(root, 'identity-runtime.json');
let secrets;
try {
  secrets = JSON.parse(await readFile(runtimePath, 'utf8'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  secrets = { adminUsername: 'exitbond-local-admin', adminPassword: randomBytes(32).toString('base64url') };
  await writeFile(runtimePath, JSON.stringify(secrets), { mode: 0o600, flag: 'wx' });
}
const realm = JSON.parse(await readFile('infra/keycloak/exitbond-realm.json', 'utf8'));
if (!secrets.clientSecret) {
  secrets.clientSecret = randomBytes(32).toString('base64url');
  await writeFile(runtimePath, JSON.stringify(secrets), { mode: 0o600 });
}
realm.clients[0].secret = secrets.clientSecret;
realm.clients[0].enabled = true;
realm.smtpServer.host = '127.0.0.1';
realm.clients[0].attributes['backchannel.logout.url'] = 'http://127.0.0.1:4310/auth/backchannel-logout';
const imports = join(keycloak, 'data', 'import');
await mkdir(imports, { recursive: true });
await writeFile(join(imports, 'exitbond-local-realm.json'), JSON.stringify(realm, null, 2));
const mailLog = await open(join(root, 'mailpit.log'), 'a');
const mailAlreadyRunning = await fetch('http://127.0.0.1:8025/api/v1/info', {
  signal: AbortSignal.timeout(1000),
})
  .then((response) => response.ok)
  .catch(() => false);
const mail = mailAlreadyRunning
  ? undefined
  : spawn(
      mailpit,
      ['--listen', '127.0.0.1:8025', '--smtp', '127.0.0.1:1025', '--database', join(root, 'mailpit.db')],
      { windowsHide: true, detached: true, stdio: ['ignore', mailLog.fd, mailLog.fd] },
    );
mail?.on('error', (error) => {
  console.error('Mail capture startup failed:', error.message);
  process.exitCode = 1;
});
mail?.unref();
const keycloakLog = await open(join(root, 'keycloak.log'), 'a');
const identityAlreadyRunning = await fetch(
  'http://127.0.0.1:8180/realms/exitbond-local/.well-known/openid-configuration',
  { signal: AbortSignal.timeout(1000) },
)
  .then((response) => response.ok)
  .catch(() => false);
const child = identityAlreadyRunning
  ? undefined
  : spawn(process.execPath, [resolve('scripts/identity-keycloak.mjs')], {
      cwd: resolve('.'),
      windowsHide: true,
      detached: true,
      stdio: ['ignore', keycloakLog.fd, keycloakLog.fd],
    });
child?.on('error', (error) => {
  console.error('Identity startup failed:', error.message);
  process.exitCode = 1;
});
child?.unref();
await writeFile(
  join(root, 'identity-processes.json'),
  JSON.stringify(
    {
      keycloakPid: child?.pid,
      identityAlreadyRunning,
      mailpitPid: mail?.pid,
      mailAlreadyRunning,
      startedAt: new Date().toISOString(),
    },
    null,
    2,
  ),
);
await mailLog.close();
await keycloakLog.close();
console.log(
  'Local Keycloak starting at http://localhost:8180; captured email at http://127.0.0.1:8025. Credentials remain in ignored .local/identity-runtime.json. Inspect .local/keycloak.log for readiness.',
);
