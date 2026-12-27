import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { sha256 } from '../../crypto/src/recovery-package.js';
import { canonicalJson, RECOVERY_LIMITS } from '../../domain/src/recovery.js';
import {
  type CheckpointStore,
  CustomerStorage,
  type CustomerStorageConfig,
  CustomerStorageConfigSchema,
  objectKey,
  type StorageInspection,
} from './customer-storage.js';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const RemoteRecoveryDescriptorSchema = z
  .strictObject({
    format: z.literal('exitbond-customer-storage-v1'),
    snapshotId: z.uuid(),
    manifestDigest: digest,
    files: z
      .array(
        z.strictObject({
          name: z.string().regex(/^(?:manifest\.json|[a-f0-9]{64})\.age$/),
          sha256: digest,
          size: z
            .number()
            .int()
            .positive()
            .max(RECOVERY_LIMITS.objectBytes + 1024 * 1024),
          versionId: z.string().min(1).max(1024),
        }),
      )
      .min(2)
      .max(RECOVERY_LIMITS.objects + 1),
  })
  .superRefine((value, context) => {
    if (
      new Set(value.files.map((file) => file.name)).size !== value.files.length ||
      value.files.filter((file) => file.name === 'manifest.json.age').length !== 1 ||
      value.files.reduce((sum, file) => sum + file.size, 0) > RECOVERY_LIMITS.totalBytes + 8 * 1024 * 1024
    )
      context.addIssue({ code: 'custom', message: 'Invalid encrypted package file set' });
  });
export type RemoteRecoveryDescriptor = z.infer<typeof RemoteRecoveryDescriptorSchema>;
export interface RecoveryUploadCheckpointStore extends CheckpointStore {
  getCompletedVersion(key: string): Promise<string | undefined>;
}
export type RecoveryPublisherStorage = Pick<
  CustomerStorage,
  'uploadFile' | 'publishManifest' | 'readPublishedManifest' | 'verifyConfiguration'
>;

/** Files are already customer age-encrypted. SSE-KMS adds customer-controlled storage encryption. */
export async function publishRecoveryPackageToCustomerStorage(options: {
  directory: string;
  manifestDigest: string;
  snapshotId: string;
  storageConfig: CustomerStorageConfig;
  checkpointStore: RecoveryUploadCheckpointStore;
  signal?: AbortSignal;
  storage?: RecoveryPublisherStorage;
  inspection?: StorageInspection;
}): Promise<{
  status: 'EXPORTED';
  publicationId: string;
  descriptorSha256: string;
  descriptorVersionId: string;
  manifestDigest: string;
  encryptedObjectCount: number;
}> {
  digest.parse(options.manifestDigest);
  z.uuid().parse(options.snapshotId);
  const config = CustomerStorageConfigSchema.parse(options.storageConfig);
  const storage =
    options.storage ?? new CustomerStorage(config, { purpose: 'export', inspection: options.inspection });
  const directory = resolve(options.directory);
  const directoryInfo = await lstat(directory);
  if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink())
    throw new Error('UNSAFE_PACKAGE_DIRECTORY');
  const digestPath = join(directory, 'manifest.sha256');
  const digestInfo = await lstat(digestPath);
  if (!digestInfo.isFile() || digestInfo.isSymbolicLink() || digestInfo.size > 128)
    throw new Error('UNSAFE_MANIFEST_DIGEST_FILE');
  if ((await readFile(digestPath, 'utf8')).trim() !== options.manifestDigest)
    throw new Error('LOCAL_MANIFEST_DIGEST_MISMATCH');
  const names = (await readdir(directory)).filter((name) => name.endsWith('.age')).sort();
  if (names.length < 2 || names.length > RECOVERY_LIMITS.objects + 1 || !names.includes('manifest.json.age'))
    throw new Error('INVALID_PACKAGE_FILE_SET');
  const files: { name: string; sha256: string; size: number }[] = [];
  let total = 0;
  for (const name of names) {
    if (!/^(?:manifest\.json|[a-f0-9]{64})\.age$/.test(name)) throw new Error('UNSAFE_PACKAGE_FILENAME');
    const path = join(directory, name),
      info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size > RECOVERY_LIMITS.objectBytes + 1024 * 1024)
      throw new Error('UNSAFE_OR_OVERSIZED_FILE');
    total += info.size;
    if (total > RECOVERY_LIMITS.totalBytes + 8 * 1024 * 1024) throw new Error('PACKAGE_SIZE_LIMIT');
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path, { signal: options.signal })) hash.update(chunk);
    files.push({ name, sha256: hash.digest('hex'), size: info.size });
  }
  const result = (descriptor: RemoteRecoveryDescriptor, versionId: string, body: string) => ({
    status: 'EXPORTED' as const,
    publicationId: descriptor.snapshotId,
    descriptorSha256: sha256(body),
    descriptorVersionId: versionId,
    manifestDigest: descriptor.manifestDigest,
    encryptedObjectCount: descriptor.files.length - 1,
  });
  const existing = await storage.readPublishedManifest(options.snapshotId);
  if (existing) {
    const descriptor = RemoteRecoveryDescriptorSchema.parse(JSON.parse(existing.body));
    if (
      canonicalJson(descriptor) !== existing.body ||
      descriptor.snapshotId !== options.snapshotId ||
      descriptor.manifestDigest !== options.manifestDigest ||
      canonicalJson(descriptor.files.map(({ versionId: _version, ...file }) => file)) !== canonicalJson(files)
    )
      throw new Error('PUBLICATION_CONFLICT');
    return result(descriptor, existing.versionId, existing.body);
  }
  await storage.verifyConfiguration('export');
  const uploaded: RemoteRecoveryDescriptor['files'] = [];
  for (const file of files) {
    options.signal?.throwIfAborted();
    const key = objectKey(config, file.sha256);
    let versionId = await options.checkpointStore.getCompletedVersion(key);
    if (!versionId) {
      const upload = await storage.uploadFile(
        join(directory, file.name),
        file.sha256,
        options.checkpointStore,
        options.signal,
      );
      if (upload.key !== key) throw new Error('STORAGE_UPLOAD_KEY_MISMATCH');
      versionId = upload.versionId;
    }
    uploaded.push({ ...file, versionId });
  }
  const descriptor = RemoteRecoveryDescriptorSchema.parse({
    format: 'exitbond-customer-storage-v1',
    snapshotId: options.snapshotId,
    manifestDigest: options.manifestDigest,
    files: uploaded,
  });
  const body = canonicalJson(descriptor);
  try {
    const published = await storage.publishManifest(options.snapshotId, body, uploaded);
    if (published.sha256 !== sha256(body)) throw new Error('PUBLICATION_DIGEST_MISMATCH');
    return result(descriptor, published.versionId, body);
  } catch (error) {
    // A timeout is not proof of failure: reconcile immutable publication before retry.
    const reconciled = await storage.readPublishedManifest(options.snapshotId, true);
    if (reconciled?.body === body) return result(descriptor, reconciled.versionId, body);
    if (reconciled) throw new Error('PUBLICATION_CONFLICT', { cause: error });
    throw error;
  }
}
