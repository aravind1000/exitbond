import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  ListPartsCommand,
  PutObjectCommand,
  type S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import type {
  CheckpointStore,
  CustomerStorageConfig,
  StorageObjectInspection,
  UploadCheckpoint,
} from './customer-storage.js';

export const MAX_MULTIPART_RESTARTS = 3;
export function storageUploadBinding(config: CustomerStorageConfig): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        account: config.customerAccountId,
        region: config.region,
        bucket: config.bucket,
        prefix: config.prefix,
        key: config.kmsKeyArn,
        role: config.exportRoleArn,
        externalId: config.externalId,
      }),
    )
    .digest('hex');
}
type UploadOptions = {
  file: string;
  expectedSha256: string;
  store: CheckpointStore;
  signal?: AbortSignal;
  config: CustomerStorageConfig;
  s3: S3Client;
  inspectOutcome: (sha256: string, uploadId: string) => Promise<StorageObjectInspection | undefined>;
};
const conflictKind = (error: unknown) => {
  if (!(error instanceof Error)) return undefined;
  const status = (error as Error & { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
  if (error.name === 'ConditionalRequestConflict' && status === 409) return 'CONFLICT_409' as const;
  if (error.name === 'PreconditionFailed' && status === 412) return 'PRECONDITION_412' as const;
  return undefined;
};

/** Only a known conditional409 plus exact-generation verified absence can restart. */
export async function executeStorageUpload(
  options: UploadOptions,
): Promise<{ key: string; versionId: string }> {
  const { file, expectedSha256, store, signal, config: cfg, s3 } = options;
  if (!/^[a-f0-9]{64}$/.test(expectedSha256)) throw new Error('INVALID_OBJECT_DIGEST');
  const key = `${cfg.prefix}/objects/${expectedSha256}`,
    binding = storageUploadBinding(cfg);
  const authority = async () => {
    signal?.throwIfAborted();
    await store.assertAuthority();
    signal?.throwIfAborted();
  };
  await authority();
  const info = await stat(file);
  if (!info.isFile() || info.size > cfg.maxObjectBytes) throw new Error('OBJECT_LIMIT_EXCEEDED');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, { highWaterMark: 1024 * 1024, signal }))
    hash.update(chunk);
  if (hash.digest('hex') !== expectedSha256) throw new Error('SOURCE_HASH_MISMATCH');
  const base = { Bucket: cfg.bucket, Key: key, ExpectedBucketOwner: cfg.customerAccountId };
  let checkpoint = await store.get(key);
  const advance = async (next: UploadCheckpoint) => {
    await authority();
    if (!(await store.compareAndSet(checkpoint, next))) throw new Error('UPLOAD_CHECKPOINT_RACE');
    checkpoint = structuredClone(next);
  };
  const abortOwned = async (uploadId: string) => {
    await authority();
    try {
      await s3.send(new AbortMultipartUploadCommand({ ...base, UploadId: uploadId }), {
        abortSignal: signal,
      });
    } catch (error) {
      if (!(error instanceof Error && error.name === 'NoSuchUpload')) throw error;
    }
  };
  for (;;) {
    if (
      checkpoint &&
      (checkpoint.key !== key ||
        checkpoint.sha256 !== expectedSha256 ||
        checkpoint.size !== info.size ||
        checkpoint.storageBinding !== binding ||
        !Number.isSafeInteger(checkpoint.restartCount) ||
        checkpoint.restartCount < 0 ||
        checkpoint.restartCount > MAX_MULTIPART_RESTARTS)
    )
      throw new Error('CHECKPOINT_CONFLICT');
    if (checkpoint?.state === 'COMPLETING') {
      const recovered = await options.inspectOutcome(expectedSha256, checkpoint.uploadId);
      await authority();
      if (recovered) {
        if (
          recovered.size !== info.size ||
          recovered.sha256 !== expectedSha256 ||
          recovered.keyArn !== cfg.kmsKeyArn ||
          !recovered.versionId
        )
          throw new Error('UPLOAD_OUTCOME_MISMATCH');
        await store.complete(key, recovered.versionId, checkpoint);
        return { key, versionId: recovered.versionId };
      }
      if (checkpoint.completion !== 'CONFLICT_409' || checkpoint.uploadId.startsWith('put:'))
        throw new Error('UPLOAD_OUTCOME_UNKNOWN');
      if (checkpoint.restartCount >= MAX_MULTIPART_RESTARTS)
        throw new Error('MULTIPART_CONFLICT_RETRY_EXHAUSTED');
      await advance({ ...checkpoint, state: 'RESTARTING', restartCount: checkpoint.restartCount + 1 });
    }
    if (!checkpoint && info.size === 0) {
      await advance({
        uploadId: `put:${randomUUID()}`,
        key,
        sha256: expectedSha256,
        size: 0,
        parts: [],
        state: 'COMPLETING',
        storageBinding: binding,
        restartCount: 0,
      });
      if (!checkpoint) throw new Error('UPLOAD_CHECKPOINT_MISSING');
      await authority();
      const result = await s3.send(
        new PutObjectCommand({
          ...base,
          Body: Buffer.alloc(0),
          ServerSideEncryption: 'aws:kms',
          SSEKMSKeyId: cfg.kmsKeyArn,
          BucketKeyEnabled: false,
          Metadata: { sha256: expectedSha256 },
          IfNoneMatch: '*',
        }),
        { abortSignal: signal },
      );
      if (!result.VersionId) throw new Error('UPLOAD_OUTCOME_UNKNOWN');
      await store.complete(key, result.VersionId, checkpoint);
      return { key, versionId: result.VersionId };
    }
    if (!checkpoint || checkpoint.state === 'RESTARTING') {
      const restartCount = checkpoint?.restartCount ?? 0;
      if (checkpoint) await abortOwned(checkpoint.uploadId); // Only this checkpoint's uncommitted upload, never an object/version.
      await authority();
      const created = await s3.send(
        new CreateMultipartUploadCommand({
          ...base,
          ServerSideEncryption: 'aws:kms',
          SSEKMSKeyId: cfg.kmsKeyArn,
          BucketKeyEnabled: false,
          ContentType: 'application/octet-stream',
          Metadata: { sha256: expectedSha256 },
        }),
        { abortSignal: signal },
      );
      if (!created.UploadId) throw new Error('MULTIPART_ID_MISSING');
      if (checkpoint && created.UploadId === checkpoint.uploadId)
        throw new Error('RESTART_REUSED_INVALID_UPLOAD_ID');
      const next: UploadCheckpoint = {
        uploadId: created.UploadId,
        key,
        sha256: expectedSha256,
        size: info.size,
        parts: [],
        state: 'UPLOADING',
        storageBinding: binding,
        restartCount,
      };
      // A lost lease after creation may leave an orphaned empty upload; never overwrite the winning checkpoint.
      await advance(next);
    } else {
      await authority();
      const remote = await s3.send(
        new ListPartsCommand({ ...base, UploadId: checkpoint.uploadId, MaxParts: 1000 }),
        { abortSignal: signal },
      );
      if (remote.IsTruncated) throw new Error('MULTIPART_RESUME_LIMIT_EXCEEDED');
      for (const part of checkpoint.parts)
        if (!remote.Parts?.some((r) => r.PartNumber === part.PartNumber && r.ETag === part.ETag))
          throw new Error('MULTIPART_CHECKPOINT_DIVERGED');
    }
    if (checkpoint?.state !== 'UPLOADING') throw new Error('UPLOAD_CHECKPOINT_STATE_INVALID');
    const handle = await open(file, 'r'),
      partSize = 8 * 1024 * 1024,
      streamHash = createHash('sha256');
    try {
      for (let offset = 0, partNumber = 1; offset < info.size; offset += partSize, partNumber++) {
        await authority();
        const buffer = Buffer.alloc(Math.min(partSize, info.size - offset));
        let read = 0;
        while (read < buffer.length) {
          const result = await handle.read(buffer, read, buffer.length - read, offset + read);
          if (!result.bytesRead) throw new Error('SOURCE_TRUNCATED');
          read += result.bytesRead;
        }
        streamHash.update(buffer);
        const previous = checkpoint.parts.find((p) => p.PartNumber === partNumber),
          checksum = createHash('sha256').update(buffer).digest('base64');
        if (previous) {
          if (previous.ChecksumSHA256 !== checksum) throw new Error('RESUME_SOURCE_CHANGED');
          continue;
        }
        const uploaded = await s3.send(
          new UploadPartCommand({
            ...base,
            UploadId: checkpoint.uploadId,
            PartNumber: partNumber,
            Body: buffer,
            ContentLength: buffer.length,
          }),
          { abortSignal: signal },
        );
        if (!uploaded.ETag) throw new Error('PART_ETAG_MISSING');
        await advance({
          ...checkpoint,
          parts: [
            ...checkpoint.parts,
            { PartNumber: partNumber, ETag: uploaded.ETag, ChecksumSHA256: checksum },
          ],
        });
      }
      if (streamHash.digest('hex') !== expectedSha256) throw new Error('SOURCE_CHANGED_DURING_UPLOAD');
      await advance({ ...checkpoint, state: 'COMPLETING' });
      await authority();
      try {
        const result = await s3.send(
          new CompleteMultipartUploadCommand({
            ...base,
            UploadId: checkpoint.uploadId,
            MultipartUpload: {
              Parts: checkpoint.parts.map(({ PartNumber, ETag }) => ({ PartNumber, ETag })),
            },
            IfNoneMatch: '*',
          }),
          { abortSignal: signal },
        );
        if (!result.VersionId) throw new Error('UPLOAD_OUTCOME_UNKNOWN');
        await authority();
        await store.complete(key, result.VersionId, checkpoint);
        return { key, versionId: result.VersionId };
      } catch (error) {
        const completion = conflictKind(error);
        if (!completion) throw error; // Unknown broadcast outcome remains COMPLETING; never repeat completion.
        await advance({ ...checkpoint, completion });
      }
    } finally {
      await handle.close();
    }
    // Reconcile known409/412 through restore authority before either reuse or a new multipart generation.
  }
}
