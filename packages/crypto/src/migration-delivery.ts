import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Decrypter, Encrypter, identityToRecipient } from 'age-encryption';
import {
  type MigrationPackageManifest,
  MigrationPackageManifestSchema,
  migrationDigest,
  parseMigrationGrant,
} from '../../domain/src/migration-delivery.ts';
import { assertManifestStructure, canonicalJson, RECOVERY_LIMITS } from '../../domain/src/recovery.ts';
import { type OpenRecoveryPackage, sha256 } from './recovery-package.ts';

const overhead = 1024 * 1024;
async function ordinary(path: string, limit: number) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > limit) throw new Error('UNSAFE_MIGRATION_FILE');
}
async function encrypt(path: string, bytes: Uint8Array, recipient: string) {
  const encrypter = new Encrypter();
  encrypter.addRecipient(recipient);
  const encrypted = await encrypter.encrypt(
    Readable.toWeb(Readable.from([bytes])) as ReadableStream<Uint8Array>,
  );
  await pipeline(Readable.fromWeb(encrypted as never), createWriteStream(path, { flags: 'wx', mode: 0o600 }));
}
async function decrypt(path: string, identity: string, limit: number): Promise<Buffer> {
  await ordinary(path, limit + overhead);
  const decrypter = new Decrypter();
  decrypter.addIdentity(identity);
  const stream = await decrypter.decrypt(
    Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array>,
  );
  let total = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of Readable.fromWeb(stream as never)) {
    total += chunk.length;
    if (total > limit) throw new Error('MIGRATION_SIZE_LIMIT');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}
/** New-only output. Only the final digest file publishes a complete package; interrupted output is never reused. */
export async function prepareMigrationPackage(options: {
  recovery: OpenRecoveryPackage;
  grant: unknown;
  destination: string;
  now: number;
}): Promise<{ directory: string; packageDigest: string; grantDigest: string; objectCount: number }> {
  const grant = parseMigrationGrant(options.grant, options.now);
  const source = assertManifestStructure(options.recovery.manifest);
  if (
    grant.sourceManifestDigest !== options.recovery.manifestDigest ||
    sha256(canonicalJson(source)) !== grant.sourceManifestDigest ||
    grant.snapshotId !== source.snapshotId ||
    grant.agreementId !== source.agreementId ||
    grant.customerId !== source.customerOrganizationId
  ) {
    throw new Error('MIGRATION_SOURCE_MISMATCH');
  }
  if (
    sha256(grant.providerRecipient) !== grant.providerRecipientFingerprint ||
    source.encryption.recipientFingerprints.includes(grant.providerRecipientFingerprint)
  ) {
    throw new Error('DISTINCT_MIGRATION_RECIPIENT_REQUIRED');
  }
  if (options.now >= Date.parse(source.expiresAt)) throw new Error('MIGRATION_SOURCE_EXPIRED');
  const recipientCheck = new Encrypter();
  recipientCheck.addRecipient(grant.providerRecipient);
  const selected = new Set(grant.objectIds),
    sourceObjects = new Map(source.objects.map((object) => [object.id, object]));
  if (grant.objectIds.some((id) => !sourceObjects.has(id) || !source.scope.requiredObjectIds.includes(id)))
    throw new Error('MIGRATION_OBJECT_NOT_IN_SOURCE_SCOPE');
  const objects = [...selected].sort().map((id) => {
    const object = sourceObjects.get(id)!;
    const parentIncluded = object.parentId === null || selected.has(object.parentId);
    return {
      id: object.id,
      type: object.type,
      title: object.title,
      sha256: object.sha256,
      bytes: object.bytes,
      contentType: object.contentType,
      parentId: parentIncluded ? object.parentId : null,
      relationship: parentIncluded ? ('PRESERVED' as const) : ('PARENT_NOT_GRANTED' as const),
      sourceObjectDigest: sha256(canonicalJson(object)),
    };
  });
  const manifest = MigrationPackageManifestSchema.parse({
    format: 'exitbond-migration-package-v1',
    grant,
    grantDigest: sha256(canonicalJson(grant)),
    sourceManifestDigest: options.recovery.manifestDigest,
    sourceScopeDigest: sha256(canonicalJson(source.scope)),
    sourceObservedStart: source.observedStart,
    sourceObservedEnd: source.observedEnd,
    createdAt: new Date(options.now).toISOString(),
    accessBasis: 'CUSTOMER_MIGRATION_GRANT_NOT_SOURCE_ACL',
    objects,
  });
  const serialized = canonicalJson(manifest);
  if (Buffer.byteLength(serialized) > RECOVERY_LIMITS.manifestBytes)
    throw new Error('MIGRATION_MANIFEST_SIZE_LIMIT');
  const directory = resolve(options.destination);
  try {
    await mkdir(directory, { recursive: false, mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('DESTINATION_EXISTS');
    throw error;
  }
  const written = new Set<string>();
  for (const object of objects) {
    const bytes = await options.recovery.readObject(object.id);
    if (bytes.length !== object.bytes || sha256(bytes) !== object.sha256)
      throw new Error('MIGRATION_OBJECT_INTEGRITY');
    if (!written.has(object.sha256)) {
      await encrypt(join(directory, `${object.sha256}.age`), bytes, grant.providerRecipient);
      written.add(object.sha256);
    }
  }
  await encrypt(join(directory, 'manifest.json.age'), Buffer.from(serialized), grant.providerRecipient);
  const packageDigest = sha256(serialized);
  await writeFile(join(directory, 'package.sha256'), `${packageDigest}\n`, { flag: 'wx', mode: 0o600 });
  return { directory, packageDigest, grantDigest: manifest.grantDigest, objectCount: objects.length };
}

/** Both digest and grant are independently supplied trust inputs, never auto-trusted from this package. */
export async function openMigrationPackage(options: {
  directory: string;
  identity: string;
  expectedPackageDigest: string;
  expectedGrant: unknown;
  now: number;
}): Promise<{ manifest: MigrationPackageManifest; readObject(id: string): Promise<Buffer> }> {
  const grant = parseMigrationGrant(options.expectedGrant, options.now);
  if (!migrationDigest.safeParse(options.expectedPackageDigest).success)
    throw new Error('MIGRATION_PACKAGE_DIGEST_REQUIRED');
  if (sha256(await identityToRecipient(options.identity)) !== grant.providerRecipientFingerprint)
    throw new Error('MIGRATION_RECIPIENT_MISMATCH');
  const directory = resolve(options.directory),
    stat = await lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('UNSAFE_MIGRATION_DIRECTORY');
  await ordinary(join(directory, 'package.sha256'), 65);
  if ((await readFile(join(directory, 'package.sha256'), 'utf8')) !== `${options.expectedPackageDigest}\n`)
    throw new Error('MIGRATION_PACKAGE_DIGEST_MISMATCH');
  const bytes = await decrypt(
    join(directory, 'manifest.json.age'),
    options.identity,
    RECOVERY_LIMITS.manifestBytes,
  );
  if (sha256(bytes) !== options.expectedPackageDigest) throw new Error('MIGRATION_PACKAGE_DIGEST_MISMATCH');
  const manifest = MigrationPackageManifestSchema.parse(
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
  );
  if (canonicalJson(manifest) !== bytes.toString('utf8')) throw new Error('NON_CANONICAL_MIGRATION_MANIFEST');
  const grantDigest = sha256(canonicalJson(grant));
  if (
    manifest.grantDigest !== grantDigest ||
    canonicalJson(manifest.grant) !== canonicalJson(grant) ||
    manifest.sourceManifestDigest !== grant.sourceManifestDigest
  )
    throw new Error('MIGRATION_GRANT_MISMATCH');
  const selected = new Set(grant.objectIds),
    objectMap = new Map(manifest.objects.map((object) => [object.id, object]));
  if (
    objectMap.size !== manifest.objects.length ||
    objectMap.size !== selected.size ||
    [...objectMap.keys()].some((id) => !selected.has(id))
  )
    throw new Error('MIGRATION_OBJECT_SET_MISMATCH');
  if (manifest.objects.reduce((sum, object) => sum + object.bytes, 0) > RECOVERY_LIMITS.totalBytes)
    throw new Error('MIGRATION_SIZE_LIMIT');
  const files = new Set([
    'manifest.json.age',
    'package.sha256',
    ...manifest.objects.map((object) => `${object.sha256}.age`),
  ]);
  const actual = await readdir(directory);
  if (actual.length !== files.size || actual.some((name) => !files.has(name)))
    throw new Error('MIGRATION_UNDECLARED_FILE');
  for (const object of manifest.objects) {
    if (object.parentId !== null && !selected.has(object.parentId))
      throw new Error('MIGRATION_RELATIONSHIP_SCOPE');
  }
  const readObject = async (id: string) => {
    const object = objectMap.get(id);
    if (!object) throw new Error('MIGRATION_OBJECT_DENIED');
    const content = await decrypt(join(directory, `${object.sha256}.age`), options.identity, object.bytes);
    if (content.length !== object.bytes || sha256(content) !== object.sha256)
      throw new Error('MIGRATION_OBJECT_INTEGRITY');
    return content;
  };
  for (const object of manifest.objects) await readObject(object.id);
  return { manifest, readObject };
}
