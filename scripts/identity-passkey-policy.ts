import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { canonicalJson } from '../packages/domain/src/recovery.ts';

const mode = process.argv[2];
assert(
  ['--check-local-exitbond', '--apply-local-exitbond'].includes(mode ?? ''),
  'EXPLICIT_LOCAL_PASSKEY_MODE_REQUIRED',
);
const base = 'http://127.0.0.1:8180';
const path = '/admin/realms/exitbond-local';
const local = JSON.parse(await readFile('.local/identity-runtime.json', 'utf8')) as {
  adminUsername: string;
  adminPassword: string;
};
const response = await fetch(base + '/realms/master/protocol/openid-connect/token', {
  method: 'POST',
  redirect: 'error',
  signal: AbortSignal.timeout(10000),
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    grant_type: 'password',
    client_id: 'admin-cli',
    username: local.adminUsername,
    password: local.adminPassword,
  }),
});
assert(response.ok, 'LOCAL_ADMIN_UNAVAILABLE');
const token = (await response.json()) as { access_token: string };
const headers = { authorization: 'Bearer ' + token.access_token, 'content-type': 'application/json' };
async function get(suffix = '') {
  const result = await fetch(base + path + suffix, {
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  });
  assert(result.ok, 'LOCAL_POLICY_READ_FAILED');
  return result.json();
}
const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
const policy = {
  webAuthnPolicyPasswordlessPasskeysEnabled: true,
  webAuthnPolicyPasswordlessMediation: 'none',
};
function otherConfiguration(value: Record<string, unknown>) {
  const rest = { ...value };
  for (const name of Object.keys(policy)) delete rest[name];
  return digest(rest);
}
const before = await get();
const infoResponse = await fetch(base + '/admin/serverinfo', {
  headers,
  redirect: 'error',
  signal: AbortSignal.timeout(10000),
});
assert(infoResponse.ok, 'LOCAL_IDP_VERSION_READ_REQUIRED');
const info = (await infoResponse.json()) as { systemInfo: { version: string } };
console.log(
  JSON.stringify({
    observedProviderVersion: info.systemInfo.version,
    returnedPasskeyPolicyFields: Object.keys(before)
      .filter((name) => name.startsWith('webAuthnPolicyPasswordless'))
      .sort(),
  }),
);
assert.equal(info.systemInfo.version, '26.7.4', 'PINNED_REAL_PROVIDER_VERSION_REQUIRED');
assert.equal(before.realm, 'exitbond-local');
assert.equal(before.browserFlow, 'exitbond-browser');
assert.equal(before.webAuthnPolicyPasswordlessRpId, 'localhost');
assert.equal(before.webAuthnPolicyPasswordlessUserVerificationRequirement, 'required');
assert.equal(before.webAuthnPolicyPasswordlessRequireResidentKey, 'Yes');
const flowNames = ['exitbond-browser', 'exitbond-auth', 'exitbond-level-1', 'exitbond-level-2'];
const flows = await Promise.all(
  flowNames.map((name) => get('/authentication/flows/' + name + '/executions')),
);
const secondFactor = flows[3] as { providerId: string; requirement: string }[];
assert(
  secondFactor.some((step) => step.providerId === 'auth-otp-form' && step.requirement === 'REQUIRED'),
  'EXISTING_REQUIRED_OTP_MUST_REMAIN',
);
assert(
  secondFactor.some(
    (step) => step.providerId === 'conditional-level-of-authentication' && step.requirement === 'REQUIRED',
  ),
  'EXISTING_ASSURANCE_CONDITION_MUST_REMAIN',
);
if (mode === '--apply-local-exitbond') {
  // Keycloak26.7.4 applies this policy only when RpEntityName is supplied, then
  // rebuilds the complete passwordless policy. Preserve every existing policy
  // field rather than silently replacing omitted values with provider defaults.
  const mergedPolicy = {
    ...Object.fromEntries(
      Object.entries(before).filter(([name]) => name.startsWith('webAuthnPolicyPasswordless')),
    ),
    ...policy,
  };
  const updated = await fetch(base + path, {
    method: 'PUT',
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
    body: JSON.stringify(mergedPolicy),
  });
  assert(updated.ok, 'LOCAL_PASSKEY_POLICY_UPDATE_FAILED');
}
const after = await get();
for (const [name, value] of Object.entries(policy))
  assert.equal(after[name], value, 'EXACT_PASSKEY_POLICY_READBACK_REQUIRED');
assert.equal(otherConfiguration(after), otherConfiguration(before), 'UNRELATED_REALM_CONFIGURATION_CHANGED');
assert.equal(
  digest(await Promise.all(flowNames.map((name) => get('/authentication/flows/' + name + '/executions')))),
  digest(flows),
  'AUTHENTICATION_FLOW_CHANGED',
);
console.log(
  JSON.stringify({
    status: 'PASSED',
    mode,
    realm: 'exitbond-local',
    policy,
    unchangedRealmSha256: otherConfiguration(after),
    unchangedFlowsSha256: digest(flows),
    assurance:
      'Existing mandatory fresh OTP level2 unchanged; passkey is a first-factor alternative in the pinned provider username/password form',
    notVerified: [
      'actual passkey browser authentication',
      'physical authenticator',
      'production HTTPS/RP deployment',
    ],
  }),
);
