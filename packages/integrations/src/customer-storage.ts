import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { GetRoleCommand, IAMClient } from '@aws-sdk/client-iam';
import { DescribeKeyCommand, KMSClient } from '@aws-sdk/client-kms';
import {
  AbortMultipartUploadCommand,
  type CompletedPart,
  CreateMultipartUploadCommand,
  GetBucketEncryptionCommand,
  GetBucketLocationCommand,
  GetBucketOwnershipControlsCommand,
  GetBucketVersioningCommand,
  GetObjectCommand,
  type GetObjectCommandOutput,
  GetPublicAccessBlockCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { AssumeRoleCommand, GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { z } from 'zod';
import { executeStorageUpload } from './customer-storage-upload.js';

const account = z.string().regex(/^\d{12}$/);
const roleArn = z.string().regex(/^arn:aws:iam::\d{12}:role\/[A-Za-z0-9+=,.@_/-]+$/);
export const CustomerStorageConfigSchema = z
  .object({
    customerAccountId: account,
    region: z.string().regex(/^[a-z]{2}(?:-[a-z]+)+-\d$/),
    allowedRegions: z.array(z.string()).min(1),
    bucket: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/),
    kmsKeyArn: z.string().regex(/^arn:aws:kms:[a-z0-9-]+:\d{12}:key\/[a-f0-9-]+$/),
    prefix: z.string().regex(/^exitbond\/[a-f0-9-]{36}$/),
    externalId: z.string().uuid(),
    platformPrincipals: z.strictObject({ export: roleArn, restore: roleArn, maintenance: roleArn }),
    exportRoleArn: roleArn,
    restoreRoleArn: roleArn,
    maintenanceRoleArn: roleArn,
    maxObjectBytes: z
      .number()
      .int()
      .positive()
      .max(5 * 1024 ** 3)
      .default(1024 ** 3),
  })
  .strict()
  .superRefine((value, context) => {
    if (!value.allowedRegions.includes(value.region))
      context.addIssue({ code: 'custom', message: 'Region is not customer-approved' });
    for (const name of ['exportRoleArn', 'restoreRoleArn', 'maintenanceRoleArn'] as const) {
      if (value[name].split(':')[4] !== value.customerAccountId)
        context.addIssue({ code: 'custom', message: 'Role must belong to customer' });
    }
    if (new Set([value.exportRoleArn, value.restoreRoleArn, value.maintenanceRoleArn]).size !== 3)
      context.addIssue({ code: 'custom', message: 'Storage roles must be separate' });
    if (new Set(Object.values(value.platformPrincipals)).size !== 3)
      context.addIssue({ code: 'custom', message: 'Platform workload roles must be separate' });
    const keyParts = value.kmsKeyArn.split(':');
    if (keyParts[3] !== value.region || keyParts[4] !== value.customerAccountId)
      context.addIssue({ code: 'custom', message: 'KMS must belong to customer and bucket region' });
  });
export type CustomerStorageConfig = z.infer<typeof CustomerStorageConfigSchema>;
export type StoragePurpose = 'export' | 'restore' | 'maintenance';
export interface StorageInspection {
  inspectUploadOutcome(sha256: string, uploadId: string): Promise<StorageObjectInspection | undefined>;
  inspectObject(
    sha256: string,
    versionId?: string,
  ): Promise<{ size: number; sha256: string; versionId: string; keyArn: string }>;
  readPublishedManifest(
    snapshotId: string,
    refresh?: boolean,
  ): Promise<{ body: string; versionId: string } | undefined>;
}
export type StorageObjectInspection = { size: number; sha256: string; versionId: string; keyArn: string };
export class StorageInspectionPending extends Error {
  readonly code = 'STORAGE_INSPECTION_PENDING';
  constructor() {
    super('STORAGE_INSPECTION_PENDING');
  }
}
export const StorageVerificationProbeSchema = z.strictObject({
  objectKey: z.string().min(1).max(1024),
  versionId: z.string().min(1).max(1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  size: z.literal(32),
  maintenanceKey: z.string().min(1).max(1024),
  maintenanceUploadId: z.string().min(1).max(2048),
});
export type StorageVerificationProbe = z.infer<typeof StorageVerificationProbeSchema>;
export type StorageVerificationReport = {
  checkedAt: string;
  account: string;
  region: string;
  keyArn: string;
  purpose: StoragePurpose;
  status: 'VERIFIED_CONFIGURATION';
  probe: StorageVerificationProbe;
  checks: string[];
};
export type UploadCheckpoint = {
  uploadId: string;
  key: string;
  sha256: string;
  size: number;
  parts: CompletedPart[];
  state: 'UPLOADING' | 'COMPLETING' | 'RESTARTING';
  storageBinding: string;
  restartCount: number;
  completion?: 'CONFLICT_409' | 'PRECONDITION_412';
};
export interface CheckpointStore {
  assertAuthority(): Promise<void>;
  get(key: string): Promise<UploadCheckpoint | undefined>;
  compareAndSet(expected: UploadCheckpoint | undefined, next: UploadCheckpoint): Promise<boolean>;
  complete(key: string, versionId: string, expected: UploadCheckpoint): Promise<void>;
}
const statementSchema = z
  .object({
    Effect: z.enum(['Allow', 'Deny']),
    Action: z.union([z.string(), z.array(z.string())]),
    Principal: z
      .union([z.string(), z.record(z.string(), z.union([z.string(), z.array(z.string())]))])
      .optional(),
    Condition: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
  })
  .passthrough();
export function validateRoleTrust(policy: unknown, principal: string, externalId: string): void {
  const parsed = z.object({ Statement: z.union([statementSchema, z.array(statementSchema)]) }).parse(policy);
  const statements = Array.isArray(parsed.Statement) ? parsed.Statement : [parsed.Statement];
  let granted = false;
  for (const statement of statements) {
    if (statement.Effect !== 'Allow') continue;
    const actions = Array.isArray(statement.Action) ? statement.Action : [statement.Action];
    const who = statement.Principal;
    const aws = typeof who === 'object' ? who.AWS : undefined;
    const principals = typeof aws === 'string' ? [aws] : aws;
    if (
      actions.length !== 1 ||
      actions[0] !== 'sts:AssumeRole' ||
      !principals ||
      principals.length !== 1 ||
      principals[0] !== principal ||
      typeof who !== 'object' ||
      Object.keys(who).length !== 1 ||
      'NotPrincipal' in statement ||
      'NotAction' in statement
    ) {
      throw new Error('UNSAFE_ROLE_TRUST');
    }
    if (statement.Condition?.StringEquals?.['sts:ExternalId'] !== externalId)
      throw new Error('EXTERNAL_ID_NOT_REQUIRED');
    granted = true;
  }
  if (!granted) throw new Error('PLATFORM_TRUST_MISSING');
}
export function objectKey(config: Pick<CustomerStorageConfig, 'prefix'>, sha256: string): string {
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error('INVALID_OBJECT_DIGEST');
  return `${config.prefix}/objects/${sha256}`;
}
const isDenied = (error: unknown) =>
  error instanceof Error && ['AccessDenied', 'AccessDeniedException'].includes(error.name);

/** Real AWS adapter. No endpoint override, permanent customer credentials, or emulator fallback. */
export class CustomerStorage {
  readonly config: CustomerStorageConfig;
  private readonly sts: STSClient;
  constructor(
    config: CustomerStorageConfig,
    private readonly execution: { purpose: StoragePurpose; inspection?: StorageInspection; sts?: STSClient },
  ) {
    this.config = CustomerStorageConfigSchema.parse(config);
    this.sts = execution.sts ?? new STSClient({ region: this.config.region, maxAttempts: 3 });
  }
  private assertPurpose(purpose: StoragePurpose) {
    if (this.execution.purpose !== purpose) throw new Error('STORAGE_WORKLOAD_PURPOSE_MISMATCH');
  }
  private role(purpose: StoragePurpose) {
    return this.config[`${purpose}RoleArn` as 'exportRoleArn' | 'restoreRoleArn' | 'maintenanceRoleArn'];
  }
  private credentials(purpose: StoragePurpose) {
    this.assertPurpose(purpose);
    const role = this.role(purpose);
    let cached:
      | { accessKeyId: string; secretAccessKey: string; sessionToken: string; expiration: Date }
      | undefined;
    return async () => {
      if (cached && cached.expiration.getTime() > Date.now() + 120_000) return cached;
      const workload = await this.sts.send(new GetCallerIdentityCommand({}));
      const principal = this.config.platformPrincipals[purpose];
      const workloadPrefix = `arn:aws:sts::${principal.split(':')[4]}:assumed-role/${principal.split('/').at(-1)}/`;
      if (workload.Account !== principal.split(':')[4] || !workload.Arn?.startsWith(workloadPrefix))
        throw new Error('PLATFORM_WORKLOAD_IDENTITY_MISMATCH');
      const result = await this.sts.send(
        new AssumeRoleCommand({
          RoleArn: role,
          ExternalId: this.config.externalId,
          RoleSessionName: `exitbond-${purpose}-${randomUUID().slice(0, 8)}`,
          DurationSeconds: 900,
        }),
      );
      const c = result.Credentials;
      if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken || !c.Expiration)
        throw new Error('TEMPORARY_CREDENTIALS_UNAVAILABLE');
      cached = {
        accessKeyId: c.AccessKeyId,
        secretAccessKey: c.SecretAccessKey,
        sessionToken: c.SessionToken,
        expiration: c.Expiration,
      };
      return cached;
    };
  }
  private s3(purpose: StoragePurpose) {
    return new S3Client({
      region: this.config.region,
      credentials: this.credentials(purpose),
      maxAttempts: 3,
    });
  }
  async verifyConfiguration(purpose: StoragePurpose): Promise<Omit<StorageVerificationReport, 'probe'>> {
    this.assertPurpose(purpose);
    const cfg = this.config;
    for (const badId of [undefined, randomUUID()]) {
      try {
        await this.sts.send(
          new AssumeRoleCommand({
            RoleArn: this.role(purpose),
            ExternalId: badId,
            RoleSessionName: 'exitbond-trust-negative',
            DurationSeconds: 900,
          }),
        );
      } catch (error) {
        if (isDenied(error)) continue;
        throw new Error('TRUST_NEGATIVE_PROBE_INCONCLUSIVE', { cause: error });
      }
      throw new Error('ROLE_ACCEPTS_MISSING_OR_WRONG_EXTERNAL_ID');
    }
    const credentials = this.credentials(purpose);
    const identity = await new STSClient({ region: cfg.region, credentials }).send(
      new GetCallerIdentityCommand({}),
    );
    if (
      identity.Account !== cfg.customerAccountId ||
      !identity.Arn?.startsWith(
        `arn:aws:sts::${cfg.customerAccountId}:assumed-role/${this.role(purpose).split('/').at(-1)}/`,
      )
    )
      throw new Error('CUSTOMER_ACCOUNT_OR_ROLE_MISMATCH');
    const roleName = this.role(purpose).split('/').at(-1);
    const role = await new IAMClient({ region: cfg.region, credentials }).send(
      new GetRoleCommand({ RoleName: roleName }),
    );
    if (!role.Role?.AssumeRolePolicyDocument || role.Role.Arn !== this.role(purpose))
      throw new Error('TRUST_POLICY_UNAVAILABLE');
    validateRoleTrust(
      JSON.parse(decodeURIComponent(role.Role.AssumeRolePolicyDocument)),
      cfg.platformPrincipals[purpose],
      cfg.externalId,
    );
    const s3 = this.s3(purpose);
    const owner = { Bucket: cfg.bucket, ExpectedBucketOwner: cfg.customerAccountId };
    const [location, encryption, versioning, publicAccess, ownership] = await Promise.all([
      s3.send(new GetBucketLocationCommand(owner)),
      s3.send(new GetBucketEncryptionCommand(owner)),
      s3.send(new GetBucketVersioningCommand(owner)),
      s3.send(new GetPublicAccessBlockCommand(owner)),
      s3.send(new GetBucketOwnershipControlsCommand(owner)),
    ]);
    if ((location.LocationConstraint || 'us-east-1') !== cfg.region)
      throw new Error('BUCKET_REGION_MISMATCH');
    if (versioning.Status !== 'Enabled') throw new Error('BUCKET_VERSIONING_REQUIRED');
    const block = publicAccess.PublicAccessBlockConfiguration;
    if (
      !block?.BlockPublicAcls ||
      !block.BlockPublicPolicy ||
      !block.IgnorePublicAcls ||
      !block.RestrictPublicBuckets
    )
      throw new Error('PUBLIC_ACCESS_NOT_BLOCKED');
    if (!ownership.OwnershipControls?.Rules?.some((r) => r.ObjectOwnership === 'BucketOwnerEnforced'))
      throw new Error('BUCKET_OWNER_ENFORCED_REQUIRED');
    const rules = encryption.ServerSideEncryptionConfiguration?.Rules;
    if (
      !rules?.length ||
      rules.some(
        (r) =>
          r.BucketKeyEnabled !== false ||
          r.ApplyServerSideEncryptionByDefault?.SSEAlgorithm !== 'aws:kms' ||
          r.ApplyServerSideEncryptionByDefault.KMSMasterKeyID !== cfg.kmsKeyArn,
      )
    )
      throw new Error('CUSTOMER_KMS_ENCRYPTION_REQUIRED');
    const key = await new KMSClient({ region: cfg.region, credentials: this.credentials(purpose) }).send(
      new DescribeKeyCommand({ KeyId: cfg.kmsKeyArn }),
    );
    if (
      key.KeyMetadata?.Arn !== cfg.kmsKeyArn ||
      key.KeyMetadata.KeyManager !== 'CUSTOMER' ||
      key.KeyMetadata.KeyState !== 'Enabled'
    )
      throw new Error('CUSTOMER_KMS_KEY_UNAVAILABLE');
    return {
      checkedAt: new Date().toISOString(),
      account: cfg.customerAccountId,
      region: cfg.region,
      keyArn: cfg.kmsKeyArn,
      purpose,
      checks: [
        'EXACT_WORKLOAD_ROLE',
        'EXACT_CUSTOMER_ROLE',
        'EXTERNAL_ID_DENIALS',
        'EXACT_TRUST',
        'BUCKET_OWNER_REGION_VERSIONING_PUBLIC_BLOCK_KMS',
      ],
      status: 'VERIFIED_CONFIGURATION',
    };
  }
  async verify(
    purpose: StoragePurpose,
    input?: StorageVerificationProbe,
  ): Promise<StorageVerificationReport> {
    const configuration = await this.verifyConfiguration(purpose);
    const cfg = this.config,
      s3 = this.s3(purpose),
      owner = { Bucket: cfg.bucket, ExpectedBucketOwner: cfg.customerAccountId };
    let probe: StorageVerificationProbe;
    if (purpose === 'export') {
      const bytes = randomBytes(32),
        sha256 = createHash('sha256').update(bytes).digest('hex');
      const base = `${cfg.prefix}/verification/${randomUUID()}`;
      const written = await s3.send(
        new PutObjectCommand({
          ...owner,
          Key: `${base}.bin`,
          Body: bytes,
          ServerSideEncryption: 'aws:kms',
          SSEKMSKeyId: cfg.kmsKeyArn,
          BucketKeyEnabled: false,
          Metadata: { sha256 },
          IfNoneMatch: '*',
        }),
      );
      if (!written.VersionId) throw new Error('VERIFICATION_PROBE_VERSION_MISSING');
      const multipart = await s3.send(
        new CreateMultipartUploadCommand({
          ...owner,
          Key: `${base}.multipart`,
          ServerSideEncryption: 'aws:kms',
          SSEKMSKeyId: cfg.kmsKeyArn,
          BucketKeyEnabled: false,
        }),
      );
      if (!multipart.UploadId) throw new Error('VERIFICATION_PROBE_UPLOAD_MISSING');
      probe = {
        objectKey: `${base}.bin`,
        versionId: written.VersionId,
        sha256,
        size: 32,
        maintenanceKey: `${base}.multipart`,
        maintenanceUploadId: multipart.UploadId,
      };
    } else {
      probe = StorageVerificationProbeSchema.parse(input);
      const prefix = `${cfg.prefix}/verification/`,
        id = probe.objectKey.slice(prefix.length, -4);
      if (
        !probe.objectKey.startsWith(prefix) ||
        !probe.objectKey.endsWith('.bin') ||
        !z.uuid().safeParse(id).success ||
        probe.maintenanceKey !== `${prefix}${id}.multipart`
      )
        throw new Error('VERIFICATION_PROBE_OUTSIDE_SCOPE');
    }
    const checks = [...configuration.checks];
    if (purpose === 'restore') {
      const object = await s3.send(
        new GetObjectCommand({ ...owner, Key: probe.objectKey, VersionId: probe.versionId }),
      );
      if (
        !object.Body ||
        object.VersionId !== probe.versionId ||
        object.ContentLength !== probe.size ||
        object.ServerSideEncryption !== 'aws:kms' ||
        object.SSEKMSKeyId !== cfg.kmsKeyArn
      )
        throw new Error('RESTORE_PROBE_METADATA_MISMATCH');
      const hash = createHash('sha256');
      let size = 0;
      const body = object.Body as Readable;
      try {
        for await (const chunk of body) {
          size += chunk.length;
          if (size > 32) throw new Error('RESTORE_PROBE_OVERSIZED');
          hash.update(chunk);
        }
      } finally {
        body.destroy();
      }
      if (size !== 32 || hash.digest('hex') !== probe.sha256)
        throw new Error('RESTORE_PROBE_INTEGRITY_FAILURE');
      checks.push('RESTORE_READ_DECRYPT_EXACT_BYTES');
    } else {
      await this.expectDenied(async () => {
        const object = await s3.send(
          new GetObjectCommand({ ...owner, Key: probe.objectKey, VersionId: probe.versionId }),
        );
        (object.Body as Readable | undefined)?.destroy();
      }, 'READ_MUST_BE_DENIED');
      checks.push('CONTENT_READ_DENIED');
    }
    if (purpose !== 'export') {
      await this.expectDenied(
        () =>
          s3.send(
            new PutObjectCommand({
              ...owner,
              Key: `${probe.objectKey}.forbidden-${randomUUID()}`,
              Body: Buffer.alloc(32),
              ServerSideEncryption: 'aws:kms',
              SSEKMSKeyId: cfg.kmsKeyArn,
              BucketKeyEnabled: false,
              IfNoneMatch: '*',
            }),
          ),
        'WRITE_MUST_BE_DENIED',
      );
      checks.push('CONTENT_WRITE_DENIED');
    } else checks.push('EXPORT_WRITE_VERSIONED_KMS');
    if (purpose === 'maintenance') {
      await s3.send(
        new AbortMultipartUploadCommand({
          ...owner,
          Key: probe.maintenanceKey,
          UploadId: probe.maintenanceUploadId,
        }),
      );
      checks.push('SCOPED_MULTIPART_ABORT');
    }
    return { ...configuration, probe, checks };
  }
  private async expectDenied(action: () => Promise<unknown>, code: string): Promise<void> {
    try {
      await action();
    } catch (error) {
      if (isDenied(error)) return;
      throw new Error('PERMISSION_PROBE_INCONCLUSIVE', { cause: error });
    }
    throw new Error(code);
  }
  async uploadFile(
    file: string,
    expectedSha256: string,
    store: CheckpointStore,
    signal?: AbortSignal,
  ): Promise<{ key: string; versionId: string }> {
    this.assertPurpose('export');
    return executeStorageUpload({
      file,
      expectedSha256,
      store,
      signal,
      config: this.config,
      s3: this.s3('export'),
      inspectOutcome: (digest, uploadId) => this.inspectUploadOutcome(digest, uploadId),
    });
  }
  async inspectUploadOutcome(sha256: string, uploadId: string): Promise<StorageObjectInspection | undefined> {
    if (!uploadId || uploadId.length > 2048) throw new Error('INVALID_UPLOAD_ID');
    if (this.execution.purpose === 'export') {
      if (!this.execution.inspection) throw new StorageInspectionPending();
      return this.execution.inspection.inspectUploadOutcome(sha256, uploadId);
    }
    this.assertPurpose('restore');
    const cfg = this.config,
      key = objectKey(cfg, sha256);
    const listed = await this.s3('restore').send(
      new ListObjectsV2Command({
        Bucket: cfg.bucket,
        ExpectedBucketOwner: cfg.customerAccountId,
        Prefix: key,
        MaxKeys: 1,
      }),
    );
    if (
      listed.KeyCount === undefined ||
      listed.KeyCount < 0 ||
      listed.KeyCount > 1 ||
      listed.KeyCount !== (listed.Contents?.length ?? 0)
    )
      throw new Error('UPLOAD_OUTCOME_LIST_INVALID');
    if (listed.Contents?.some((item) => typeof item.Key !== 'string' || !item.Key.startsWith(key)))
      throw new Error('UPLOAD_OUTCOME_LIST_SCOPE_INVALID');
    if (!listed.Contents?.some((item) => item.Key === key)) return undefined;
    const metadata = await this.inspectObject(sha256);
    const stream = await this.readVerifiedObject(sha256, metadata.versionId);
    let size = 0;
    try {
      for await (const bytes of stream) size += bytes.length;
    } finally {
      stream.destroy();
    }
    if (size !== metadata.size) throw new Error('UPLOAD_OUTCOME_SIZE_CHANGED');
    return metadata;
  }
  async publishManifest(
    snapshotId: string,
    canonicalManifest: string,
    objects: { sha256: string; size: number; versionId: string }[],
  ): Promise<{ versionId: string; sha256: string }> {
    this.assertPurpose('export');
    if (
      !z.string().uuid().safeParse(snapshotId).success ||
      Buffer.byteLength(canonicalManifest) > 8 * 1024 * 1024 ||
      objects.length > 100_000
    )
      throw new Error('MANIFEST_LIMIT_EXCEEDED');
    const cfg = this.config,
      s3 = this.s3('export');
    // Sequential checks bound concurrency and costs; publication is last and immutable.
    for (const object of objects) {
      const existing = await this.inspectObject(object.sha256, object.versionId);
      if (
        existing.size !== object.size ||
        existing.sha256 !== object.sha256 ||
        existing.versionId !== object.versionId ||
        existing.keyArn !== cfg.kmsKeyArn
      )
        throw new Error('MANIFEST_OBJECT_UNAVAILABLE');
    }
    const digest = createHash('sha256').update(canonicalManifest).digest('hex');
    const result = await s3.send(
      new PutObjectCommand({
        Bucket: cfg.bucket,
        Key: `${cfg.prefix}/snapshots/${snapshotId}/manifest.json`,
        ExpectedBucketOwner: cfg.customerAccountId,
        Body: canonicalManifest,
        ContentType: 'application/json',
        ServerSideEncryption: 'aws:kms',
        SSEKMSKeyId: cfg.kmsKeyArn,
        BucketKeyEnabled: false,
        Metadata: { sha256: digest },
        IfNoneMatch: '*',
      }),
    );
    if (!result.VersionId) throw new Error('PUBLICATION_OUTCOME_UNKNOWN');
    return { versionId: result.VersionId, sha256: digest };
  }
  async inspectObject(
    sha256: string,
    versionId?: string,
  ): Promise<{ size: number; sha256: string; versionId: string; keyArn: string }> {
    const cfg = this.config,
      key = objectKey(cfg, sha256);
    if (versionId !== undefined && (!versionId || versionId.length > 1024))
      throw new Error('INVALID_OBJECT_VERSION');
    if (this.execution.purpose === 'export') {
      if (!this.execution.inspection) throw new StorageInspectionPending();
      return this.execution.inspection.inspectObject(sha256, versionId);
    }
    this.assertPurpose('restore');
    const result = await this.s3('restore').send(
      new HeadObjectCommand({
        Bucket: cfg.bucket,
        Key: key,
        VersionId: versionId,
        ExpectedBucketOwner: cfg.customerAccountId,
      }),
    );
    if (
      !result.VersionId ||
      (versionId && result.VersionId !== versionId) ||
      result.ContentLength === undefined ||
      result.ContentLength > cfg.maxObjectBytes ||
      result.Metadata?.sha256 !== sha256 ||
      result.ServerSideEncryption !== 'aws:kms' ||
      result.SSEKMSKeyId !== cfg.kmsKeyArn
    )
      throw new Error('OBJECT_INSPECTION_FAILED');
    return { size: result.ContentLength, sha256, versionId: result.VersionId, keyArn: cfg.kmsKeyArn };
  }
  async readPublishedManifest(
    snapshotId: string,
    refresh = false,
  ): Promise<{ body: string; versionId: string } | undefined> {
    if (!z.string().uuid().safeParse(snapshotId).success) throw new Error('INVALID_SNAPSHOT_ID');
    if (this.execution.purpose === 'export') {
      if (!this.execution.inspection) throw new StorageInspectionPending();
      return this.execution.inspection.readPublishedManifest(snapshotId, refresh);
    }
    this.assertPurpose('restore');
    const cfg = this.config;
    let response: GetObjectCommandOutput;
    try {
      response = await this.s3('restore').send(
        new GetObjectCommand({
          Bucket: cfg.bucket,
          Key: `${cfg.prefix}/snapshots/${snapshotId}/manifest.json`,
          ExpectedBucketOwner: cfg.customerAccountId,
        }),
      );
    } catch (error) {
      if (error instanceof Error && error.name === 'NoSuchKey') return undefined;
      throw error;
    }
    const limit = 8 * 1024 * 1024;
    if (
      !response.Body ||
      !response.VersionId ||
      response.ContentLength === undefined ||
      response.ContentLength > limit
    )
      throw new Error('PUBLISHED_MANIFEST_UNAVAILABLE_OR_OVERSIZED');
    if (response.ServerSideEncryption !== 'aws:kms' || response.SSEKMSKeyId !== cfg.kmsKeyArn)
      throw new Error('PUBLISHED_MANIFEST_ENCRYPTION_MISMATCH');
    const chunks: Buffer[] = [];
    let bytes = 0;
    const stream = response.Body as Readable;
    try {
      for await (const chunk of stream) {
        const data = Buffer.from(chunk);
        bytes += data.length;
        if (bytes > limit) throw new Error('MANIFEST_LIMIT_EXCEEDED');
        chunks.push(data);
      }
    } catch (error) {
      stream.destroy();
      throw error;
    }
    const data = Buffer.concat(chunks);
    if (
      bytes !== response.ContentLength ||
      createHash('sha256').update(data).digest('hex') !== response.Metadata?.sha256
    )
      throw new Error('PUBLISHED_MANIFEST_INTEGRITY_FAILURE');
    return { body: new TextDecoder('utf-8', { fatal: true }).decode(data), versionId: response.VersionId };
  }
  async readVerifiedObject(sha256: string, versionId: string): Promise<Readable> {
    this.assertPurpose('restore');
    if (!versionId || versionId.length > 1024) throw new Error('INVALID_OBJECT_VERSION');
    const cfg = this.config;
    const response = await this.s3('restore').send(
      new GetObjectCommand({
        Bucket: cfg.bucket,
        Key: objectKey(cfg, sha256),
        VersionId: versionId,
        ExpectedBucketOwner: cfg.customerAccountId,
      }),
    );
    if (
      !response.Body ||
      response.ContentLength === undefined ||
      response.ContentLength > cfg.maxObjectBytes ||
      response.VersionId !== versionId ||
      response.ServerSideEncryption !== 'aws:kms' ||
      response.SSEKMSKeyId !== cfg.kmsKeyArn ||
      response.Metadata?.sha256 !== sha256
    )
      throw new Error('OBJECT_UNAVAILABLE_OR_OVERSIZED');
    const body = response.Body as Readable;
    return Readable.from(
      (async function* () {
        const hash = createHash('sha256');
        let count = 0;
        for await (const chunk of body) {
          const data = Buffer.from(chunk);
          count += data.length;
          if (count > cfg.maxObjectBytes) throw new Error('OBJECT_LIMIT_EXCEEDED');
          hash.update(data);
          yield data;
        }
        if (count !== response.ContentLength || hash.digest('hex') !== sha256)
          throw new Error('STORAGE_INTEGRITY_FAILURE');
      })(),
    );
  }
}
