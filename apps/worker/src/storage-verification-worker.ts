import { z } from 'zod';
import type { Database } from '../../../packages/db/src/client.ts';
import {
  type CustomerStorageConfig,
  CustomerStorageConfigSchema,
  type StoragePurpose,
} from '../../../packages/integrations/src/customer-storage.ts';

export type StorageVerificationAction = (
  configuration: CustomerStorageConfig,
  purpose: StoragePurpose,
  probe: unknown,
) => Promise<Record<string, unknown>>;

/** A separate DB login and AWS task identity is required for each purpose. */
export async function runStorageVerification(
  db: Database,
  purpose: StoragePurpose,
  verify: StorageVerificationAction,
) {
  const identity = await db.$queryRaw<Array<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean }>>`
    SELECT rolname,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user`;
  if (
    identity[0]?.rolname !== 'exitbond_storage_' + purpose ||
    identity[0].rolsuper ||
    identity[0].rolbypassrls
  )
    throw new Error('Dedicated non-bypass purpose identity required');
  const rows = await db.$queryRaw<
    Array<{
      id: string;
      lease_token: string;
      attempt: number;
      configuration: unknown;
      connection_id: string;
      connection_revision: number;
      export_probe: unknown;
    }>
  >`SELECT * FROM eb.claim_storage_verification(${purpose})`;
  const job = rows[0];
  if (!job) return { state: 'IDLE' as const };
  let passed = false;
  let report: Record<string, unknown> | null = null;
  try {
    report = await verify(CustomerStorageConfigSchema.parse(job.configuration), purpose, job.export_probe);
    z.record(z.string(), z.unknown()).parse(report);
    if (Buffer.byteLength(JSON.stringify(report)) > 4096)
      throw new Error('Verification report quota exceeded');
    passed = true;
  } catch {
    // No raw provider response, credentials or document bytes enter logs or persisted errors.
  }
  const outcome = await db.$queryRaw<Array<{ state: string }>>`
    SELECT eb.complete_storage_verification(${job.id}::uuid,${job.lease_token}::uuid,${passed},${JSON.stringify(report ?? {})}::jsonb) AS state`;
  return { id: job.id, purpose, attempt: job.attempt, state: outcome[0]?.state ?? 'UNKNOWN' };
}
