import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  openMigrationPackage,
  prepareMigrationPackage,
} from '../../../packages/crypto/src/migration-delivery.ts';
import { openEncryptedPackage, readCustomerIdentity } from '../../../packages/crypto/src/recovery-package.ts';
import { canonicalJson } from '../../../packages/domain/src/recovery.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    grant: { type: 'string' },
    source: { type: 'string' },
    'source-digest': { type: 'string' },
    'customer-identity-file': { type: 'string' },
    'provider-identity-file': { type: 'string' },
    package: { type: 'string' },
    'package-digest': { type: 'string' },
    out: { type: 'string' },
  },
});
const required = (name: keyof typeof values) => {
  const value = values[name];
  if (!value) throw new Error('MIGRATION_ARGUMENT_REQUIRED');
  return value;
};
async function main() {
  const path = resolve(required('grant')),
    stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024)
    throw new Error('UNSAFE_MIGRATION_GRANT_FILE');
  const grant: unknown = JSON.parse(await readFile(path, 'utf8'));
  if (positionals[0] === 'prepare') {
    const recovery = await openEncryptedPackage({
      directory: required('source'),
      expectedManifestDigest: required('source-digest'),
      identity: await readCustomerIdentity(required('customer-identity-file')),
    });
    const result = await prepareMigrationPackage({
      recovery,
      grant,
      destination: required('out'),
      now: Date.now(),
    });
    process.stdout.write(
      JSON.stringify({
        format: 'exitbond-migration-local-result-v1',
        state: 'LOCAL_PACKAGE_PREPARED_NOT_DELIVERED',
        packageDigest: result.packageDigest,
        grantDigest: result.grantDigest,
        objectCount: result.objectCount,
      }) + '\n',
    );
    return;
  }
  if (positionals[0] !== 'verify' && positionals[0] !== 'extract')
    throw new Error('MIGRATION_COMMAND_REQUIRED');
  const opened = await openMigrationPackage({
    directory: required('package'),
    identity: await readCustomerIdentity(required('provider-identity-file')),
    expectedGrant: grant,
    expectedPackageDigest: required('package-digest'),
    now: Date.now(),
  });
  if (positionals[0] === 'extract') {
    const destination = resolve(required('out'));
    await mkdir(destination, { recursive: false, mode: 0o700 });
    const index = [];
    for (const object of opened.manifest.objects) {
      // Always binary .bin files; never interpret HTML, execute scripts or trust source filenames.
      const name = `${object.type}-${object.id.split(':')[1]}-${object.sha256}.bin`;
      await writeFile(join(destination, name), await opened.readObject(object.id), {
        flag: 'wx',
        mode: 0o600,
      });
      index.push({
        id: object.id,
        title: object.title,
        file: name,
        contentType: object.contentType,
        sha256: object.sha256,
        parentId: object.parentId,
        relationship: object.relationship,
      });
    }
    await writeFile(join(destination, 'objects-index.json'), canonicalJson(index), {
      flag: 'wx',
      mode: 0o600,
    });
  }
  process.stdout.write(
    JSON.stringify({
      format: 'exitbond-migration-local-result-v1',
      state: positionals[0] === 'verify' ? 'LOCAL_SOURCE_PACKAGE_VERIFIED' : 'LOCAL_SOURCE_PACKAGE_EXTRACTED',
      packageDigest: required('package-digest'),
      grantDigest: opened.manifest.grantDigest,
      objectCount: opened.manifest.objects.length,
      migrationWorkCompleted: false,
    }) + '\n',
  );
}
await main().catch(() => {
  // Error values may contain filesystem paths, imported data or key material. Do not reflect them.
  process.stderr.write(
    'MIGRATION_HANDOFF_FAILED: check grant validity, independently pinned digests, key files and new output destination.\n',
  );
  process.exitCode = 1;
});
