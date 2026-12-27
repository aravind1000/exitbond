import { spawnSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { cp, lstat, mkdir, readdir, readFile, utimes, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { notificationRuntimeSelection } from '../packages/db/src/notification-runtime-schema.ts';
import { runtimeManifest } from '../packages/db/src/runtime-schema.ts';

const directory = resolve('dist/isolated-drill-broker');
await mkdir(directory, { recursive: true });
// Git may check out the PEM with CRLF. Verify and package the pinned LF bytes.
const trustPem = await readFile('infra/certificates/rds.pem', 'utf8');
const trustBytes = Buffer.from(trustPem.replaceAll('\r\n', '\n'), 'utf8');
const trustSha256 = createHash('sha256').update(trustBytes).digest('hex');
if (trustSha256 !== 'e5bb2084ccf45087bda1c9bffdea0eb15ee67f0b91646106e466714f9de3c7e3')
  throw new Error('RDS_TRUST_BUNDLE_PIN_MISMATCH');
const trustRoots =
  trustBytes.toString('utf8').match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
if (trustRoots.length !== 108 || trustBytes.includes('PRIVATE KEY'))
  throw new Error('INVALID_RDS_TRUST_BUNDLE');
for (const pem of trustRoots) {
  const certificate = new X509Certificate(pem);
  if (
    !certificate.ca ||
    certificate.subject !== certificate.issuer ||
    !certificate.verify(certificate.publicKey) ||
    Date.parse(certificate.validFrom) > Date.now() ||
    Date.parse(certificate.validTo) <= Date.now()
  )
    throw new Error('INVALID_OR_EXPIRED_RDS_TRUST_ROOT');
}
await mkdir(resolve(directory, 'certificates'), { recursive: true });
await writeFile(resolve(directory, 'certificates/rds.pem'), trustBytes);
const result = await build({
  entryPoints: ['apps/worker/src/drill-broker-entry.ts'],
  outfile: resolve(directory, 'handler.mjs'),
  platform: 'node',
  target: 'node24',
  format: 'esm',
  bundle: true,
  metafile: true,
  legalComments: 'external',
  external: ['pg-native'],
  banner: {
    js: "import {createRequire as _createRequire} from 'node:module'; const require=_createRequire(import.meta.url);",
  },
});
const runtimeProfile = notificationRuntimeSelection(process.env);
const manifests = await runtimeManifest(runtimeProfile);
const migrations = manifests.map((manifest) => manifest.name);
const boundary = migrations.at(-1);
if (!boundary) throw new Error('EXACT_SCHEMA_BOUNDARY_REQUIRED');
for (const manifest of manifests) {
  await mkdir(resolve(directory, 'migrations', manifest.name), { recursive: true });
  await cp(manifest.file, resolve(directory, 'migrations', manifest.name, 'migration.sql'));
}
const bytes = await readFile(resolve(directory, 'handler.mjs'));
await writeFile(
  resolve(directory, 'distribution.json'),
  JSON.stringify(
    {
      format: 'exitbond-isolated-broker-v1',
      runtime: process.version,
      handler: 'handler.handler',
      sha256: createHash('sha256').update(bytes).digest('hex'),
      schemaBoundary: boundary,
      runtimeProfile,
      rdsTrust: {
        path: 'certificates/rds.pem',
        sha256: trustSha256,
        rootCount: trustRoots.length,
        bytes: trustBytes.length,
      },
      migrations,
      sourceInputs: Object.keys(result.metafile.inputs).sort(),
      cloudExecution: 'NOT_RUN',
      independentReview: 'REQUIRED',
    },
    null,
    2,
  ) + '\n',
);
const archive = resolve('dist/isolated-drill-broker.zip');
const allowed = new Set([
  'handler.mjs',
  'handler.mjs.LEGAL.txt',
  'distribution.json',
  'certificates/rds.pem',
  ...migrations.map((name) => `migrations/${name}/migration.sql`),
]);
async function verifyBuildDirectory(path = directory, prefix = '') {
  for (const name of await readdir(path)) {
    const relative = prefix + name;
    const full = resolve(path, name),
      stat = await lstat(full);
    if (stat.isSymbolicLink()) throw new Error('BROKER_BUILD_SYMLINK_DENIED');
    if (stat.isDirectory()) {
      if (![...allowed].some((entry) => entry.startsWith(relative + '/')))
        throw new Error('UNEXPECTED_BROKER_BUILD_DIRECTORY');
      await verifyBuildDirectory(full, relative + '/');
    } else if (!stat.isFile() || !allowed.has(relative)) throw new Error('UNEXPECTED_BROKER_BUILD_FILE');
    await utimes(full, new Date('1980-01-01T00:00:00Z'), new Date('1980-01-01T00:00:00Z'));
  }
}
await verifyBuildDirectory();
const packed =
  process.platform === 'win32'
    ? spawnSync(
        'powershell',
        ['-NoProfile', '-File', 'scripts/build-zip.ps1', '-Source', directory, '-Output', archive],
        { windowsHide: true, stdio: 'inherit' },
      )
    : spawnSync('zip', ['-X', '-r', archive, '.'], { cwd: directory, stdio: 'inherit' });
if (packed.status !== 0) throw new Error('BROKER_ZIP_BUILD_FAILED');
console.log(
  JSON.stringify({
    brokerBundle: 'dist/isolated-drill-broker.zip',
    sha256: createHash('sha256')
      .update(await readFile(archive))
      .digest('hex'),
    cloudExecution: 'NOT_RUN',
  }),
);
