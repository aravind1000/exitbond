import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { readPublishedRecoveryReceipt } from '../../../packages/crypto/src/recovery-publication.ts';
import { type Database, withPrincipal } from '../../../packages/db/src/client.ts';
import { BookStackConnector } from '../../../packages/integrations/src/bookstack.ts';
import {
  exportBookStackToCustomerPackage,
  recoveryScopeFingerprint,
} from '../../../packages/integrations/src/bookstack-pipeline.ts';
import { createBookStackTransport } from '../../../packages/integrations/src/bookstack-transport.ts';
import type { CredentialVault } from '../../../packages/integrations/src/credential-vault.ts';
import {
  type CheckpointStore,
  type CustomerStorageConfig,
  CustomerStorageConfigSchema,
  type StorageInspection,
} from '../../../packages/integrations/src/customer-storage.ts';
import {
  assertStorageNetworkPolicy,
  storageNetworkPolicy,
} from '../../../packages/integrations/src/storage-network-policy.ts';
import { type ConnectionOptions, sourceCredentials } from '../../api/src/connection-routes.ts';
import { termsSchema } from '../../api/src/schemas.ts';
import { DependencyUnavailable, type RecoveryExecutor } from './recovery-worker.ts';
import { databaseStorageInspection } from './storage-inspection.ts';
export interface DurableUploadCheckpoints extends CheckpointStore {
  getCompletedVersion(key: string): Promise<string | undefined>;
}
export type CustomerPackagePublisher = (options: {
  directory: string;
  manifestDigest: string;
  storageConfig: CustomerStorageConfig;
  checkpointStore: DurableUploadCheckpoints;
  signal: AbortSignal;
  snapshotId: string;
  inspection?: StorageInspection;
}) => Promise<{ descriptorSha256: string; descriptorVersionId: string; publicationId: string }>;
export function databaseUploadCheckpoints(
  db: Database,
  principal: string,
  jobId: string,
  attempt: number,
  config: CustomerStorageConfig,
): DurableUploadCheckpoints {
  const configuration = JSON.stringify(config);
  const read = (key: string) =>
    withPrincipal(db, principal, async (tx) => {
      const rows = await tx.$queryRaw<
        Array<{ checkpoint: Awaited<ReturnType<CheckpointStore['get']>>; completed_version: string | null }>
      >`SELECT * FROM eb.read_upload_checkpoint(${jobId}::uuid,${attempt},${configuration}::jsonb,${key})`;
      return rows[0];
    });
  return {
    async assertAuthority() {
      await withPrincipal(db, principal, async (tx) => {
        await tx.$queryRaw`SELECT eb.assert_upload_authority(${jobId}::uuid,${attempt},${configuration}::jsonb)::text`;
      });
    },
    async get(key) {
      return (await read(key))?.checkpoint ?? undefined;
    },
    async compareAndSet(expected, next) {
      return withPrincipal(db, principal, async (tx) => {
        const [row] = await tx.$queryRaw<
          Array<{ changed: boolean }>
        >`SELECT eb.cas_upload_checkpoint(${jobId}::uuid,${attempt},${configuration}::jsonb,${next.key},${expected ? JSON.stringify(expected) : null}::jsonb,${JSON.stringify(next)}::jsonb) AS changed`;
        return row?.changed === true;
      });
    },
    async complete(key, versionId, expected) {
      await withPrincipal(db, principal, async (tx) => {
        await tx.$queryRaw`SELECT eb.complete_upload_checkpoint(${jobId}::uuid,${attempt},${configuration}::jsonb,${key},${JSON.stringify(expected)}::jsonb,${versionId})::text`;
      });
    },
    async getCompletedVersion(key) {
      return (await read(key))?.completed_version ?? undefined;
    },
  };
}
type ConnectionRow = {
  source_id: string;
  source_organization_id: string;
  base_url: string;
  network_path_id: string | null;
  credential_ciphertext: string;
  credential_version: number;
  storage_kind: string;
  storage_configuration: unknown;
  recipients: string[];
};
export function databaseExecutor(
  db: Database,
  vault: CredentialVault,
  options: Pick<ConnectionOptions, 'environment' | 'privateNetworks' | 'localArtifactRoots'> & {
    encryptedWorkRoot: string;
    publish?: CustomerPackagePublisher;
  },
): RecoveryExecutor {
  return async (work) => {
    const row = await withPrincipal(db, work.requestedBy, async (tx) => {
      const rows = await tx.$queryRaw<
        ConnectionRow[]
      >`SELECT * FROM eb.connections_for_job(${work.jobId}::uuid)`;
      return rows[0];
    });
    if (!row) throw new DependencyUnavailable('AGREEMENT_CONNECTIONS_UNVERIFIED_OR_REVOKED');
    // Reject unsupported AWS destinations before source credentials, content or checkpoint reads.
    if (row.storage_kind !== 'LOCAL_DEV')
      assertStorageNetworkPolicy(
        CustomerStorageConfigSchema.parse(row.storage_configuration),
        storageNetworkPolicy({ ...process.env, APP_ENV: options.environment }),
      );
    const privateNetwork = row.network_path_id ? options.privateNetworks?.[row.network_path_id] : undefined;
    if (row.network_path_id && !privateNetwork)
      throw new DependencyUnavailable('APPROVED_NETWORK_PATH_UNAVAILABLE');
    const bytes = await vault.open(row.credential_ciphertext, {
      organizationId: row.source_organization_id,
      resourceId: row.source_id,
      purpose: 'bookstack-v1',
      version: row.credential_version,
    });
    let credentials: ReturnType<typeof sourceCredentials.parse>;
    try {
      credentials = sourceCredentials.parse(JSON.parse(Buffer.from(bytes).toString('utf8')));
    } finally {
      bytes.fill(0);
    }
    const terms = termsSchema.parse(work.terms),
      scope = {
        agreementId: work.agreementId,
        customerOrganizationId: work.customerOrganizationId,
        version: 1,
        bookIds: terms.scope.bookIds,
        pageIds: terms.scope.pageIds,
        requiredObjectIds: terms.scope.requiredObjectIds,
        mappings: terms.scope.mappings,
        recipientFingerprints: terms.scope.recipientFingerprints,
        probes: credentials.probes,
        expiresAt: new Date(work.createdAt.getTime() + terms.testScheduleHours * 3600000).toISOString(),
      };
    let root: string;
    if (row.storage_kind === 'LOCAL_DEV') {
      if (!['development', 'test'].includes(options.environment))
        throw new DependencyUnavailable('LOCAL_STORAGE_FORBIDDEN');
      const profile = (row.storage_configuration as { localProfileId: string }).localProfileId,
        configured = options.localArtifactRoots?.[profile];
      if (!configured) throw new DependencyUnavailable('LOCAL_STORAGE_PROFILE_UNAVAILABLE');
      root = resolve(configured);
    } else {
      if (!options.publish) throw new DependencyUnavailable('AWS_PUBLISHER_NOT_CONFIGURED');
      root = resolve(options.encryptedWorkRoot);
    }
    await mkdir(root, { recursive: true, mode: 0o700 });
    const destination = join(root, work.jobId);
    const receipt = await readPublishedRecoveryReceipt({
      directory: destination,
      scopeFingerprint: recoveryScopeFingerprint(scope),
      recipients: row.recipients,
    });
    if (!receipt)
      await exportBookStackToCustomerPackage({
        connector: new BookStackConnector(
          createBookStackTransport({ baseUrl: row.base_url, privateNetwork }),
          credentials.token,
        ),
        scope,
        recipients: row.recipients,
        destination,
        signal: work.signal,
      });
    const result =
      receipt ??
      (await readPublishedRecoveryReceipt({
        directory: destination,
        scopeFingerprint: recoveryScopeFingerprint(scope),
        recipients: row.recipients,
      }));
    if (!result) throw new Error('PUBLICATION_RESULT_MISSING');
    if (row.storage_kind === 'LOCAL_DEV')
      return {
        manifestDigest: result.manifestDigest,
        storageKey: 'local:' + result.directory,
        objectCount: result.objectCount,
        encryptionRecipientFingerprints: result.recipientFingerprints,
        resourceAssessment: result.resourceAssessment,
      };
    const publisher = options.publish;
    if (!publisher) throw new DependencyUnavailable('CUSTOMER_STORAGE_PUBLISHER_REQUIRED');
    const config = CustomerStorageConfigSchema.parse(row.storage_configuration),
      published = await publisher({
        directory: result.directory,
        manifestDigest: result.manifestDigest,
        storageConfig: config,
        checkpointStore: databaseUploadCheckpoints(db, work.requestedBy, work.jobId, work.attempt, config),
        signal: work.signal,
        snapshotId: work.jobId,
        inspection: databaseStorageInspection(db, work.requestedBy, work.jobId, config, work.attempt),
      });
    return {
      manifestDigest: result.manifestDigest,
      storageKey:
        's3:' +
        config.bucket +
        '/' +
        config.prefix +
        '/' +
        published.publicationId +
        '?versionId=' +
        encodeURIComponent(published.descriptorVersionId) +
        '&sha256=' +
        published.descriptorSha256,
      objectCount: result.objectCount,
      encryptionRecipientFingerprints: result.recipientFingerprints,
      resourceAssessment: result.resourceAssessment,
    };
  };
}
