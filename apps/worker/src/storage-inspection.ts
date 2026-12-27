import { z } from 'zod';
import { type Database, withPrincipal } from '../../../packages/db/src/client.ts';
import { RemoteRecoveryDescriptorSchema } from '../../../packages/integrations/src/bookstack-storage.ts';
import {
  CustomerStorage,
  type CustomerStorageConfig,
  CustomerStorageConfigSchema,
  type StorageInspection,
  StorageInspectionPending,
} from '../../../packages/integrations/src/customer-storage.ts';
import {
  assertStorageNetworkPolicy,
  storageNetworkPolicy,
} from '../../../packages/integrations/src/storage-network-policy.ts';

const objectReport = z.strictObject({
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  versionId: z.string().min(1).max(1024),
  keyArn: z.string().min(1).max(2048),
});
const manifestReport = z.strictObject({
  body: z.string().max(8 * 1024 * 1024),
  versionId: z.string().min(1).max(1024),
});
export function databaseStorageInspection(
  db: Database,
  principal: string,
  jobId: string,
  config: CustomerStorageConfig,
  attempt?: number,
): StorageInspection {
  async function request(
    kind: 'OBJECT_HEAD' | 'MANIFEST_READ',
    subject: string,
    version: string | null,
    refresh: boolean,
  ) {
    const row = await withPrincipal(db, principal, async (tx) => {
      const rows = await tx.$queryRaw<
        Array<{ id: string; state: string; result: unknown; error_code: string | null }>
      >`SELECT * FROM eb.request_storage_inspection(${jobId}::uuid,${JSON.stringify(config)}::jsonb,${kind},${subject},${version},${refresh})`;
      return rows[0];
    });
    if (!row) throw new Error('STORAGE_INSPECTION_NOT_CREATED');
    if (['PENDING', 'RUNNING'].includes(row.state)) throw new StorageInspectionPending();
    if (row.state !== 'DONE') throw new Error('STORAGE_INSPECTION_FAILED');
    return row.result;
  }
  return {
    async inspectUploadOutcome(sha256, uploadId) {
      if (!Number.isSafeInteger(attempt) || !attempt || attempt < 1)
        throw new Error('UPLOAD_ATTEMPT_REQUIRED');
      const row = await withPrincipal(db, principal, async (tx) => {
        const rows = await tx.$queryRaw<
          Array<{ state: string; result: unknown }>
        >`SELECT * FROM eb.request_upload_outcome(${jobId}::uuid,${attempt},${JSON.stringify(config)}::jsonb,${sha256},${uploadId})`;
        return rows[0];
      });
      if (!row) throw new Error('STORAGE_INSPECTION_NOT_CREATED');
      if (['PENDING', 'RUNNING'].includes(row.state)) throw new StorageInspectionPending();
      if (row.state !== 'DONE') throw new Error('STORAGE_INSPECTION_FAILED');
      return row.result === null ? undefined : objectReport.parse(row.result);
    },
    async inspectObject(sha256, versionId) {
      return objectReport.parse(await request('OBJECT_HEAD', sha256, versionId ?? null, false));
    },
    async readPublishedManifest(snapshotId, refresh = false) {
      const value = await request('MANIFEST_READ', snapshotId, null, refresh);
      return value === null ? undefined : manifestReport.parse(value);
    },
  };
}
export type InspectionAction = (
  config: CustomerStorageConfig,
  kind: 'OBJECT_HEAD' | 'MANIFEST_READ' | 'OBJECT_OUTCOME',
  subject: string,
  version: string | null,
) => Promise<unknown>;
export async function runStorageInspection(
  db: Database,
  inspect: InspectionAction = async (config, kind, subject, version) => {
    assertStorageNetworkPolicy(config, storageNetworkPolicy());
    const storage = new CustomerStorage(config, { purpose: 'restore' });
    if (kind === 'OBJECT_OUTCOME') {
      if (!version) throw new Error('UPLOAD_ID_REQUIRED');
      return storage.inspectUploadOutcome(subject, version);
    }
    return kind === 'OBJECT_HEAD'
      ? storage.inspectObject(subject, version ?? undefined)
      : storage.readPublishedManifest(subject);
  },
  target?: string,
) {
  if (target !== undefined) z.uuid().parse(target);
  const rows = await db.$queryRaw<
    Array<{
      id: string;
      lease_token: string;
      kind: 'OBJECT_HEAD' | 'MANIFEST_READ' | 'OBJECT_OUTCOME';
      subject: string;
      version_id: string | null;
      configuration: unknown;
    }>
  >`SELECT * FROM eb.claim_storage_inspection(${target ?? null}::uuid)`;
  const job = rows[0];
  if (!job) return { state: 'IDLE' as const };
  let passed = false,
    result: unknown = null;
  try {
    const config = CustomerStorageConfigSchema.parse(job.configuration),
      value = await inspect(config, job.kind, job.subject, job.version_id);
    if (job.kind === 'OBJECT_OUTCOME' && value === undefined) result = null;
    else if (job.kind === 'OBJECT_HEAD' || job.kind === 'OBJECT_OUTCOME') {
      const report = objectReport.parse(value);
      if (
        report.sha256 !== job.subject ||
        report.keyArn !== config.kmsKeyArn ||
        report.size > config.maxObjectBytes ||
        (job.kind === 'OBJECT_HEAD' && job.version_id && report.versionId !== job.version_id)
      )
        throw new Error('OBJECT_REPORT_MISMATCH');
      result = report;
    } else if (value == null) result = null;
    else {
      const report = manifestReport.parse(value),
        descriptor = RemoteRecoveryDescriptorSchema.parse(JSON.parse(report.body));
      if (descriptor.snapshotId !== job.subject) throw new Error('MANIFEST_SCOPE_MISMATCH');
      result = { body: JSON.stringify(descriptor), versionId: report.versionId };
    }
    passed = true;
  } catch {
    /* Persist only a stable failure code; provider payloads are private. */
  }
  const [outcome] = await db.$queryRaw<
    Array<{ state: string }>
  >`SELECT eb.complete_storage_inspection(${job.id}::uuid,${job.lease_token}::uuid,${passed},${JSON.stringify(result)}::jsonb) AS state`;
  return { id: job.id, state: outcome?.state ?? 'UNKNOWN' };
}
