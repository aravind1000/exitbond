import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { canonicalJson } from '../packages/domain/src/recovery.ts';
import { formPostProviderHeaders } from '../packages/integrations/src/oidc-provider-policy.ts';

const mode = process.argv[2];
if (!['--check-local-exitbond', '--apply-local-exitbond'].includes(mode ?? ''))
  throw new Error('EXPLICIT_LOCAL_REALM_HEADER_MODE_REQUIRED');
const base = 'http://127.0.0.1:8180',
  realmPath = '/admin/realms/exitbond-local';
const runtimeStat = await lstat('.local/identity-runtime.json');
assert(
  runtimeStat.isFile() && !runtimeStat.isSymbolicLink() && runtimeStat.size <= 16384,
  'BOUNDED_LOCAL_IDENTITY_CONFIG_REQUIRED',
);
const secrets = JSON.parse(await readFile('.local/identity-runtime.json', 'utf8')) as {
  adminUsername: string;
  adminPassword: string;
};
assert(
  typeof secrets.adminUsername === 'string' && typeof secrets.adminPassword === 'string',
  'LOCAL_ADMIN_CONFIG_REQUIRED',
);
const response = await fetch(base + '/realms/master/protocol/openid-connect/token', {
  method: 'POST',
  redirect: 'error',
  signal: AbortSignal.timeout(10000),
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    grant_type: 'password',
    client_id: 'admin-cli',
    username: secrets.adminUsername,
    password: secrets.adminPassword,
  }),
});
assert(response.ok, 'LOCAL_ADMIN_UNAVAILABLE');
const tokens = (await response.json()) as { access_token: string };
assert(typeof tokens.access_token === 'string', 'LOCAL_ADMIN_TOKEN_REQUIRED');
const headers = { authorization: 'Bearer ' + tokens.access_token, 'content-type': 'application/json' };
async function readRealm() {
  const r = await fetch(base + realmPath, { headers, redirect: 'error', signal: AbortSignal.timeout(10000) });
  assert(r.ok, 'LOCAL_REALM_READ_FAILED');
  const realm = (await r.json()) as Record<string, unknown>;
  assert.equal(realm.realm, 'exitbond-local', 'EXACT_LOCAL_REALM_REQUIRED');
  return realm;
}
const hash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
function unchangedConfiguration(realm: Record<string, unknown>) {
  const rest = { ...realm };
  delete rest.browserSecurityHeaders;
  return hash(rest);
}
const before = await readRealm();
const merged = formPostProviderHeaders(before.browserSecurityHeaders);
const unchanged = unchangedConfiguration(before);
if (mode === '--apply-local-exitbond') {
  await mkdir('.local/identity-form-post-header-backups', { recursive: true });
  const backupPath = `.local/identity-form-post-header-backups/${new Date().toISOString().replaceAll(':', '-')}.json`;
  await writeFile(
    backupPath,
    JSON.stringify(
      {
        realm: 'exitbond-local',
        browserSecurityHeaders: before.browserSecurityHeaders ?? {},
        unchangedConfigurationSha256: unchanged,
      },
      null,
      2,
    ) + '\n',
    { flag: 'wx', mode: 0o600 },
  );
  const update = await fetch(base + realmPath, {
    method: 'PUT',
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
    body: JSON.stringify({ browserSecurityHeaders: merged }),
  });
  assert(update.ok, 'LOCAL_REALM_HEADER_UPDATE_FAILED');
}
const after = await readRealm();
assert.equal(hash(after.browserSecurityHeaders), hash(merged), 'EXACT_HEADER_READBACK_REQUIRED');
assert.equal(unchangedConfiguration(after), unchanged, 'UNRELATED_REALM_CONFIGURATION_CHANGED');
console.log(
  JSON.stringify({
    status: 'PASSED',
    mode,
    realm: 'exitbond-local',
    referrerPolicy: 'strict-origin',
    headerNames: Object.keys(merged).sort(),
    unchangedConfigurationSha256: unchanged,
    privacy: 'Origin only; no path/query referrer; HTTPS downgrade withheld',
    notProven: ['production HTTPS cookies', 'external identity deployment', 'proxy access-log privacy'],
  }),
);
