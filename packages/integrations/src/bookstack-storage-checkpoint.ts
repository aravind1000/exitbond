import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { sha256 } from '../../crypto/src/recovery-package.js';
import { canonicalJson } from '../../domain/src/recovery.js';
import type { RecoveryUploadCheckpointStore } from './bookstack-storage.js';
import type { UploadCheckpoint } from './customer-storage.js';

const recordSchema = z.strictObject({
  key: z.string().min(1),
  checkpoint: z
    .object({
      uploadId: z.string().min(1),
      key: z.string().min(1),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
      size: z.number().int().nonnegative(),
      parts: z
        .array(
          z.object({
            PartNumber: z.number().int().positive(),
            ETag: z.string().min(1),
            ChecksumSHA256: z.string().optional(),
          }),
        )
        .max(1000),
      state: z.enum(['UPLOADING', 'COMPLETING', 'RESTARTING']),
      storageBinding: z.string().regex(/^[a-f0-9]{64}$/),
      restartCount: z.number().int().min(0).max(3),
      completion: z.enum(['CONFLICT_409', 'PRECONDITION_412']).optional(),
    })
    .optional(),
  completedVersion: z.string().min(1).optional(),
});

/** Customer/operator CLI store. Production workers must use their transactional DB-backed store. */
export class FileRecoveryUploadCheckpointStore implements RecoveryUploadCheckpointStore {
  private readonly directory: string;
  constructor(directory: string) {
    this.directory = resolve(directory);
  }
  async assertAuthority(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const info = await lstat(this.directory);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('UNSAFE_CHECKPOINT_DIRECTORY');
  }
  private async locked<T>(key: string, operation: () => Promise<T>): Promise<T> {
    await this.assertAuthority();
    const lockPath = join(this.directory, `${sha256(key)}.mutation.lock`);
    const lock = await open(lockPath, 'wx', 0o600);
    try {
      return await operation();
    } finally {
      await lock.close();
      await unlink(lockPath);
    }
  }
  private async read(key: string) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const directoryInfo = await lstat(this.directory);
    if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink())
      throw new Error('UNSAFE_CHECKPOINT_DIRECTORY');
    const path = join(this.directory, `${sha256(key)}.json`);
    try {
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > 1024 * 1024)
        throw new Error('UNSAFE_CHECKPOINT_FILE');
      const record = recordSchema.parse(JSON.parse(await readFile(path, 'utf8')));
      if (record.key !== key) throw new Error('CHECKPOINT_KEY_MISMATCH');
      return record;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }
  private async write(record: z.infer<typeof recordSchema>) {
    recordSchema.parse(record);
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const path = join(this.directory, `${sha256(record.key)}.json`),
      pending = `${path}.${randomUUID()}.pending`;
    const file = await open(pending, 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify(record));
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(pending, path);
  }
  async get(key: string): Promise<UploadCheckpoint | undefined> {
    return (await this.read(key))?.checkpoint;
  }
  async compareAndSet(expected: UploadCheckpoint | undefined, next: UploadCheckpoint): Promise<boolean> {
    const checkpoint = recordSchema.shape.checkpoint.parse(next);
    if (!checkpoint || (expected && expected.key !== next.key)) throw new Error('CHECKPOINT_KEY_MISMATCH');
    return this.locked(next.key, async () => {
      const previous = await this.read(next.key);
      if (
        previous?.completedVersion ||
        canonicalJson(previous?.checkpoint ?? null) !== canonicalJson(expected ?? null)
      )
        return false;
      await this.write({ key: next.key, checkpoint });
      return true;
    });
  }
  async complete(key: string, versionId: string, expected: UploadCheckpoint): Promise<void> {
    await this.locked(key, async () => {
      const previous = await this.read(key);
      if (previous?.completedVersion === versionId) return;
      if (
        !versionId ||
        expected.key !== key ||
        expected.state !== 'COMPLETING' ||
        previous?.completedVersion ||
        canonicalJson(previous?.checkpoint ?? null) !== canonicalJson(expected)
      )
        throw new Error('UPLOAD_CHECKPOINT_RACE');
      await this.write({ key, completedVersion: versionId });
    });
  }
  async getCompletedVersion(key: string): Promise<string | undefined> {
    return (await this.read(key))?.completedVersion;
  }
}
