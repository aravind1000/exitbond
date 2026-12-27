import { createHash } from 'node:crypto';
import { GetObjectCommand, S3Client, type S3ClientConfig } from '@aws-sdk/client-s3';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import { type RemoteRecoveryDescriptor, RemoteRecoveryDescriptorSchema } from './bookstack-storage.ts';
import type { CustomerStorageConfig } from './customer-storage.ts';

type ArtifactWork = {
  dispatchId: string;
  storageConfiguration: CustomerStorageConfig;
  storageKey: string;
  publicationId: string;
};

/** Credentials stay in the trusted broker. Each STS session policy restricts access to one exact object/version. */
export class CustomerDrillArtifacts {
  constructor(
    private readonly sts: Pick<STSClient, 'send'> = new STSClient({ maxAttempts: 2 }),
    private readonly s3Factory: (config: S3ClientConfig) => S3Client = (config) => new S3Client(config),
  ) {}
  private async read(
    work: ArtifactWork,
    key: string,
    versionId: string,
    limit: number,
    range?: string,
    contentRange?: string,
  ) {
    const config = work.storageConfiguration,
      resource = `arn:aws:s3:::${config.bucket}/${key}`;
    if (!key.startsWith(config.prefix + '/') || !versionId || limit > 8 * 1024 * 1024)
      throw new Error('SCOPED_ARTIFACT_READ_REQUIRED');
    const signal = AbortSignal.timeout(20000);
    const result = await this.sts.send(
      new AssumeRoleCommand({
        RoleArn: config.restoreRoleArn,
        ExternalId: config.externalId,
        RoleSessionName: 'drill-' + work.dispatchId,
        DurationSeconds: 900,
        Policy: JSON.stringify({
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Action: 's3:GetObjectVersion',
              Resource: resource,
              Condition: { StringEquals: { 's3:VersionId': versionId } },
            },
            {
              Effect: 'Allow',
              Action: 'kms:Decrypt',
              Resource: config.kmsKeyArn,
              Condition: {
                StringEquals: {
                  'kms:ViaService': `s3.${config.region}.amazonaws.com`,
                  'kms:EncryptionContext:aws:s3:arn': resource,
                },
              },
            },
          ],
        }),
      }),
      { abortSignal: signal },
    );
    const c = result.Credentials;
    if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken)
      throw new Error('RESTORE_SESSION_UNAVAILABLE');
    const client = this.s3Factory({
      region: config.region,
      maxAttempts: 2,
      credentials: {
        accessKeyId: c.AccessKeyId,
        secretAccessKey: c.SecretAccessKey,
        sessionToken: c.SessionToken,
      },
    });
    try {
      const response = await client.send(
        new GetObjectCommand({
          Bucket: config.bucket,
          Key: key,
          VersionId: versionId,
          ExpectedBucketOwner: config.customerAccountId,
          ...(range ? { Range: range } : {}),
        }),
        { abortSignal: signal },
      );
      if (
        response.VersionId !== versionId ||
        response.ServerSideEncryption !== 'aws:kms' ||
        response.SSEKMSKeyId !== config.kmsKeyArn ||
        response.BucketKeyEnabled ||
        !response.Body ||
        response.ContentLength === undefined ||
        response.ContentLength > limit
      )
        throw new Error('PINNED_ENCRYPTED_OBJECT_REQUIRED');
      if (range && (response.ContentRange !== contentRange || response.ContentLength !== limit))
        throw new Error('EXACT_CONTENT_RANGE_REQUIRED');
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of response.Body as AsyncIterable<Uint8Array>) {
        size += chunk.byteLength;
        if (size > limit) throw new Error('BROKER_OBJECT_LIMIT');
        chunks.push(Buffer.from(chunk));
      }
      if (size !== response.ContentLength) throw new Error('TRUNCATED_ARTIFACT');
      return Buffer.concat(chunks);
    } finally {
      client.destroy();
    }
  }
  async descriptor(work: ArtifactWork): Promise<RemoteRecoveryDescriptor> {
    const pointer = new URL(work.storageKey.replace(/^s3:/, 's3://')),
      config = work.storageConfiguration;
    if (
      pointer.protocol !== 's3:' ||
      pointer.hostname !== config.bucket ||
      pointer.pathname !== `/${config.prefix}/${work.publicationId}` ||
      pointer.username ||
      pointer.password ||
      pointer.hash ||
      [...pointer.searchParams.keys()].sort().join(',') !== 'sha256,versionId'
    )
      throw new Error('SNAPSHOT_STORAGE_POINTER_MISMATCH');
    const version = pointer.searchParams.get('versionId'),
      digest = pointer.searchParams.get('sha256');
    if (!version || !digest || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('PINNED_DESCRIPTOR_REQUIRED');
    const bytes = await this.read(
      work,
      `${config.prefix}/snapshots/${work.publicationId}/manifest.json`,
      version,
      8 * 1024 * 1024,
    );
    if (createHash('sha256').update(bytes).digest('hex') !== digest)
      throw new Error('DESCRIPTOR_HASH_MISMATCH');
    return RemoteRecoveryDescriptorSchema.parse(JSON.parse(bytes.toString('utf8')));
  }
  async range(
    work: ArtifactWork,
    file: RemoteRecoveryDescriptor['files'][number],
    offset: number,
    length: number,
  ) {
    if (length > 1048576 || offset < 0 || offset + length > file.size)
      throw new Error('BOUNDED_RANGE_REQUIRED');
    return this.read(
      work,
      `${work.storageConfiguration.prefix}/objects/${file.sha256}`,
      file.versionId,
      length,
      `bytes=${offset}-${offset + length - 1}`,
      `bytes ${offset}-${offset + length - 1}/${file.size}`,
    );
  }
}
