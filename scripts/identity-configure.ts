import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { formPostProviderHeaders } from '../packages/integrations/src/oidc-provider-policy.ts';

const secrets = JSON.parse(await readFile('.local/identity-runtime.json', 'utf8')) as {
  adminUsername: string;
  adminPassword: string;
  clientSecret?: string;
};
if (!secrets.clientSecret) {
  secrets.clientSecret = randomBytes(32).toString('base64url');
  await writeFile('.local/identity-runtime.json', JSON.stringify(secrets), { mode: 0o600 });
}
const base = 'http://127.0.0.1:8180';
const response = await fetch(base + '/realms/master/protocol/openid-connect/token', {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    grant_type: 'password',
    client_id: 'admin-cli',
    username: secrets.adminUsername,
    password: secrets.adminPassword,
  }),
});
if (!response.ok) throw new Error('Local IdP admin bootstrap unavailable');
const tokens = (await response.json()) as { access_token: string };
const headers = { authorization: 'Bearer ' + tokens.access_token, 'content-type': 'application/json' };
const existingResponse = await fetch(base + '/admin/realms/exitbond-local', { headers });
if (!existingResponse.ok) throw new Error('Local realm header read failed');
const existingRealm = (await existingResponse.json()) as { browserSecurityHeaders?: unknown };
const configured = await fetch(base + '/admin/realms/exitbond-local', {
  method: 'PUT',
  headers,
  body: JSON.stringify({
    requiredCredentials: ['password'],
    browserSecurityHeaders: formPostProviderHeaders(existingRealm.browserSecurityHeaders),
  }),
});
if (!configured.ok) throw new Error('Local required-credential update failed');
const actions = (await (
  await fetch(base + '/admin/realms/exitbond-local/authentication/required-actions', { headers })
).json()) as Array<{ alias: string }>;
if (!actions.some((action) => action.alias === 'UPDATE_PASSWORD')) {
  const register = await fetch(
    base + '/admin/realms/exitbond-local/authentication/register-required-action',
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ providerId: 'UPDATE_PASSWORD', name: 'Update Password' }),
    },
  );
  if (!register.ok) throw new Error('Password action registration failed');
}
const action = await fetch(
  base + '/admin/realms/exitbond-local/authentication/required-actions/UPDATE_PASSWORD',
  {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      alias: 'UPDATE_PASSWORD',
      name: 'Update Password',
      providerId: 'UPDATE_PASSWORD',
      enabled: true,
      defaultAction: true,
      priority: 5,
    }),
  },
);
if (!action.ok) throw new Error('Password action configuration failed');
const clients = (await (
  await fetch(base + '/admin/realms/exitbond-local/clients?clientId=exitbond-web', { headers })
).json()) as Array<{ id: string }>;
if (!clients[0]) throw new Error('Local web client not imported');
const clientUpdated = await fetch(base + '/admin/realms/exitbond-local/clients/' + clients[0].id, {
  method: 'PUT',
  headers,
  body: JSON.stringify({ secret: secrets.clientSecret, enabled: true }),
});
if (!clientUpdated.ok) throw new Error('Local generated client secret configuration failed');
const scopes = (await (
  await fetch(base + '/admin/realms/exitbond-local/client-scopes', { headers })
).json()) as Array<{ id: string; name: string }>;
const basic = scopes.find((scope) => scope.name === 'basic');
if (!basic || !clients[0]) throw new Error('Basic OIDC claim scope absent');
const assigned = await fetch(
  base + '/admin/realms/exitbond-local/clients/' + clients[0].id + '/default-client-scopes/' + basic.id,
  { method: 'PUT', headers },
);
if (!assigned.ok) throw new Error('Basic claim scope assignment failed');
console.log(
  'Local realm required password configuration applied through actual Keycloak admin API. No external IdP or user account modified.',
);
