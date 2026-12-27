import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { type Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { z } from 'zod';
import { openEncryptedPackage, sha256 } from '../../../packages/crypto/src/recovery-package.js';
import { canonicalJson } from '../../../packages/domain/src/recovery.js';
import { RemoteRecoveryDescriptorSchema } from '../../../packages/integrations/src/bookstack-storage.js';

export const CustomerDownloadConfigSchema = z
  .strictObject({
    customerAccountId: z.string().regex(/^\d{12}$/),
    region: z.string().regex(/^[a-z]{2}(?:-[a-z]+)+-\d$/),
    bucket: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/),
    prefix: z.string().regex(/^exitbond\/[a-f0-9-]{36}$/),
    kmsKeyArn: z.string().regex(/^arn:aws:kms:[a-z0-9-]+:\d{12}:key\/[a-f0-9-]+$/),
    snapshotId: z.uuid(),
    descriptorVersionId: z.string().min(1).max(1024),
    descriptorSha256: z.string().regex(/^[a-f0-9]{64}$/),
    manifestDigest: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .superRefine((value, context) => {
    const parts = value.kmsKeyArn.split(':');
    if (parts[3] !== value.region || parts[4] !== value.customerAccountId)
      context.addIssue({ code: 'custom', message: 'Customer key/account/region mismatch' });
  });
export type CustomerDownloadConfig = z.infer<typeof CustomerDownloadConfigSchema>;
export interface CustomerS3ReadClient {
  send(
    command: GetObjectCommand,
    options?: { abortSignal?: AbortSignal },
  ): Promise<{
    Body?: unknown;
    ContentLength?: number;
    VersionId?: string;
    ServerSideEncryption?: string;
    SSEKMSKeyId?: string;
    Metadata?: Record<string, string>;
  }>;
}
export interface CustomerIdentityClient {
  send(command: GetCallerIdentityCommand): Promise<{ Account?: string }>;
}
async function releaseDownloadLock(path: string, failure: unknown): Promise<void> {
  try {
    await unlink(path);
  } catch (cleanup) {
    if ((cleanup as NodeJS.ErrnoException).code === 'ENOENT') return;
    if (failure) throw new AggregateError([failure, cleanup], 'DOWNLOAD_AND_LOCK_RELEASE_FAILED');
    throw cleanup;
  }
}
const regular = async (path: string, limit: number) => {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size > limit)
    throw new Error('UNSAFE_OR_OVERSIZED_FILE');
  return info;
};

/** Uses the customer's own AWS credential chain. No platform API, role or external ID exists here. */
export async function downloadCustomerRecoveryPackage(options: {
  config: CustomerDownloadConfig;
  destination: string;
  identity: string;
  signal?: AbortSignal;
  client?: CustomerS3ReadClient;
  identityClient?: CustomerIdentityClient;
}) {
  const config = CustomerDownloadConfigSchema.parse(options.config);
  const identityClient = options.identityClient ?? new STSClient({ region: config.region, maxAttempts: 3 });
  if ((await identityClient.send(new GetCallerIdentityCommand({}))).Account !== config.customerAccountId)
    throw new Error('CUSTOMER_OWN_AWS_ACCOUNT_REQUIRED');
  const client = options.client ?? new S3Client({ region: config.region, maxAttempts: 3 });
  const destination = resolve(options.destination),
    staging = `${destination}.s3-download.partial`;
  try {
    await lstat(destination);
    throw new Error('DESTINATION_EXISTS');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await mkdir(staging, { recursive: true, mode: 0o700 });
  const stagingInfo = await lstat(staging);
  if (!stagingInfo.isDirectory() || stagingInfo.isSymbolicLink())
    throw new Error('UNSAFE_DOWNLOAD_DIRECTORY');
  const lock = join(staging, '.download.lock');
  await writeFile(lock, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), {
    flag: 'wx',
    mode: 0o600,
  });
  let failure: unknown;
  try {
    const descriptorResponse = await client.send(
      new GetObjectCommand({
        Bucket: config.bucket,
        Key: `${config.prefix}/snapshots/${config.snapshotId}/manifest.json`,
        VersionId: config.descriptorVersionId,
        ExpectedBucketOwner: config.customerAccountId,
      }),
      { abortSignal: options.signal },
    );
    if (
      !descriptorResponse.Body ||
      descriptorResponse.VersionId !== config.descriptorVersionId ||
      descriptorResponse.ContentLength === undefined ||
      descriptorResponse.ContentLength > 8 * 1024 * 1024 ||
      descriptorResponse.ServerSideEncryption !== 'aws:kms' ||
      descriptorResponse.SSEKMSKeyId !== config.kmsKeyArn
    )
      throw new Error('CUSTOMER_DESCRIPTOR_UNAVAILABLE');
    const chunks: Buffer[] = [];
    let count = 0;
    for await (const chunk of descriptorResponse.Body as Readable) {
      const bytes = Buffer.from(chunk);
      count += bytes.length;
      if (count > 8 * 1024 * 1024) throw new Error('DESCRIPTOR_SIZE_LIMIT');
      chunks.push(bytes);
    }
    const descriptorBytes = Buffer.concat(chunks);
    if (count !== descriptorResponse.ContentLength || sha256(descriptorBytes) !== config.descriptorSha256)
      throw new Error('DESCRIPTOR_INTEGRITY_FAILED');
    const descriptorText = new TextDecoder('utf-8', { fatal: true }).decode(descriptorBytes);
    const descriptor = RemoteRecoveryDescriptorSchema.parse(JSON.parse(descriptorText));
    if (
      canonicalJson(descriptor) !== descriptorText ||
      descriptor.snapshotId !== config.snapshotId ||
      descriptor.manifestDigest !== config.manifestDigest
    )
      throw new Error('DESCRIPTOR_BINDING_MISMATCH');
    for (const file of descriptor.files) {
      options.signal?.throwIfAborted();
      const target = join(staging, file.name);
      let alreadyDownloaded = false;
      try {
        const info = await regular(target, file.size);
        if (info.size !== file.size || sha256(await readFile(target)) !== file.sha256)
          throw new Error('DOWNLOAD_CHECKPOINT_CORRUPTED');
        alreadyDownloaded = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (alreadyDownloaded) continue;
      const response = await client.send(
        new GetObjectCommand({
          Bucket: config.bucket,
          Key: `${config.prefix}/objects/${file.sha256}`,
          VersionId: file.versionId,
          ExpectedBucketOwner: config.customerAccountId,
        }),
        { abortSignal: options.signal },
      );
      if (
        !response.Body ||
        response.VersionId !== file.versionId ||
        response.ContentLength !== file.size ||
        response.ServerSideEncryption !== 'aws:kms' ||
        response.SSEKMSKeyId !== config.kmsKeyArn ||
        response.Metadata?.sha256 !== file.sha256
      )
        throw new Error('CUSTOMER_OBJECT_UNAVAILABLE');
      const pending = `${target}.${randomUUID()}.pending`;
      let received = 0;
      const hash = createHash('sha256');
      try {
        await pipeline(
          response.Body as Readable,
          new Transform({
            transform(chunk: Buffer, _encoding, callback) {
              received += chunk.length;
              if (received > file.size) return callback(new Error('DOWNLOAD_SIZE_LIMIT'));
              hash.update(chunk);
              callback(null, chunk);
            },
          }),
          createWriteStream(pending, { flags: 'wx', mode: 0o600 }),
          { signal: options.signal },
        );
        if (received !== file.size || hash.digest('hex') !== file.sha256)
          throw new Error('DOWNLOAD_INTEGRITY_FAILED');
        await rename(pending, target);
      } catch (error) {
        try {
          await unlink(pending);
        } catch (cleanup) {
          if ((cleanup as NodeJS.ErrnoException).code !== 'ENOENT')
            throw new AggregateError([error, cleanup], 'DOWNLOAD_AND_CLEANUP_FAILED');
        }
        throw error;
      }
    }
    await writeFile(join(staging, 'manifest.sha256'), `${config.manifestDigest}\n`, { mode: 0o600 });
    const recovered = await openEncryptedPackage({
      directory: staging,
      identity: options.identity,
      expectedManifestDigest: config.manifestDigest,
    });
    await rename(staging, destination);
    await unlink(join(destination, '.download.lock'));
    return {
      status: 'DOWNLOADED_AND_INTEGRITY_VERIFIED' as const,
      directory: destination,
      manifestDigest: config.manifestDigest,
      objects: recovered.manifest.objects.length,
      warning:
        'Storage access and artifact integrity do not prove source completeness or a successful hosted recovery drill.',
    };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await releaseDownloadLock(lock, failure);
  }
}
