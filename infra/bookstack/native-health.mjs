import { readFile } from 'node:fs/promises';

// Explicit fixed local fixture profiles only; credentials stay inside this process.
const sources = [];
for (const profile of ['legacy', 'lts']) {
  const config = JSON.parse(
    await readFile(`infra/bookstack/generated/${profile === 'lts' ? 'lts/' : ''}export-config.json`, 'utf8'),
  );
  const expected = profile === 'lts' ? 'http://127.0.0.1:6876' : 'http://127.0.0.1:6875';
  if (
    config.baseUrl !== expected ||
    config.privateNetwork.exactOrigin !== expected ||
    config.privateNetwork.addresses.length !== 1 ||
    config.privateNetwork.addresses[0] !== '127.0.0.1'
  )
    throw new Error('EXACT_FIXTURE_ORIGIN_REQUIRED');
  const response = await fetch(`${expected}/api/system`, {
    headers: { Authorization: `Token ${config.token}` },
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error('SOURCE_NOT_HEALTHY');
  const system = await response.json();
  if (system.version !== 'v26.05.5') throw new Error('SOURCE_VERSION_MISMATCH');
  sources.push({ profile, origin: expected, status: response.status, version: system.version });
}
const identity = await fetch('http://127.0.0.1:8180/realms/exitbond-local/.well-known/openid-configuration', {
  signal: AbortSignal.timeout(15000),
});
if (!identity.ok || (await identity.json()).issuer !== 'http://localhost:8180/realms/exitbond-local')
  throw new Error('IDENTITY_NOT_HEALTHY');
console.log(
  JSON.stringify({
    result: 'LOCAL_SOURCE_AND_IDENTITY_HEALTHY',
    sources,
    identityStatus: identity.status,
    runtime: process.version,
    note: 'API/web deliberately left to explicit validated-profile startup; no provider or production health claim',
  }),
);
