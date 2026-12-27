import { type Database, withPrincipal } from '../../../packages/db/src/client.ts';
import {
  type DrillResourceAssessment,
  DrillResourceAssessmentSchema,
} from '../../../packages/domain/src/drill-resource-profile.ts';
import { StorageInspectionPending } from '../../../packages/integrations/src/customer-storage.ts';
import { StorageNetworkPolicyError } from '../../../packages/integrations/src/storage-network-policy.ts';
export interface RecoveryWork {
  jobId: string;
  agreementId: string;
  customerOrganizationId: string;
  requestedBy: string;
  createdAt: Date;
  attempt: number;
  terms: Record<string, unknown>;
  signal: AbortSignal;
}
export interface ExportResult {
  manifestDigest: string;
  storageKey: string;
  objectCount: number;
  encryptionRecipientFingerprints?: string[];
  resourceAssessment?: DrillResourceAssessment;
}
export type RecoveryExecutor = (work: RecoveryWork) => Promise<ExportResult>;
export class DependencyUnavailable extends Error {
  constructor(public code: string) {
    super(code);
  }
}
export async function processRecoveryJob(
  db: Database,
  jobId: string,
  executor?: RecoveryExecutor,
): Promise<string> {
  const principal = (
    await db.$queryRaw<Array<{ id: string | null }>>`SELECT eb.job_principal(${jobId}::uuid) AS id`
  )[0]?.id;
  if (!principal) return 'NOT_FOUND';
  const acquired = await withPrincipal(db, principal, async (tx) => {
    const jobs = await tx.$queryRaw<
      Array<{ agreement_id: string; attempts: number; created_at: Date }>
    >`UPDATE recovery_jobs SET state='RUNNING',attempts=attempts+1,lease_until=now()+interval '5 minutes',updated_at=now() WHERE id=${jobId}::uuid AND state='QUEUED' RETURNING agreement_id,attempts,created_at`;
    const job = jobs[0];
    if (!job) return null;
    const agreements = await tx.$queryRaw<
      Array<{ customer_id: string; terms: Record<string, unknown> }>
    >`SELECT customer_id,terms FROM agreements WHERE id=${job.agreement_id}::uuid`;
    const agreement = agreements[0];
    if (!agreement) throw new Error('AGREEMENT_ACCESS_REVOKED');
    return {
      agreementId: job.agreement_id,
      customerOrganizationId: agreement.customer_id,
      requestedBy: principal,
      createdAt: job.created_at,
      attempt: job.attempts,
      terms: agreement.terms,
    };
  });
  if (!acquired) return 'ALREADY_PROCESSED_OR_REVOKED';
  const controller = new AbortController();
  const heartbeat = setInterval(() => {
    void withPrincipal(
      db,
      principal,
      (tx) =>
        tx.$executeRaw`UPDATE recovery_jobs SET lease_until=now()+interval '5 minutes',updated_at=now() WHERE id=${jobId}::uuid AND state='RUNNING' AND attempts=${acquired.attempt}`,
    )
      .then((count) => {
        if (count !== 1) controller.abort(new Error('LEASE_LOST'));
      })
      .catch(() => controller.abort(new Error('DATABASE_UNAVAILABLE')));
  }, 60_000);
  heartbeat.unref();
  try {
    if (!executor) throw new DependencyUnavailable('RECOVERY_CONNECTIONS_NOT_CONFIGURED');
    const result = await executor({ jobId, ...acquired, signal: controller.signal });
    controller.signal.throwIfAborted();
    if (
      !/^[a-f0-9]{64}$/.test(result.manifestDigest) ||
      !Number.isSafeInteger(result.objectCount) ||
      result.objectCount < 1
    )
      throw new Error('INVALID_PIPELINE_RESULT');
    if (
      result.encryptionRecipientFingerprints &&
      (result.encryptionRecipientFingerprints.length < 1 ||
        result.encryptionRecipientFingerprints.length > 10 ||
        new Set(result.encryptionRecipientFingerprints).size !==
          result.encryptionRecipientFingerprints.length ||
        result.encryptionRecipientFingerprints.some((value) => !/^[a-f0-9]{64}$/.test(value)))
    )
      throw new Error('INVALID_RECIPIENT_PUBLICATION_METADATA');
    return await withPrincipal(db, principal, async (tx) => {
      if (result.resourceAssessment) DrillResourceAssessmentSchema.parse(result.resourceAssessment);
      const completed =
        await tx.$executeRaw`UPDATE recovery_jobs SET state='SUCCEEDED',lease_until=NULL,error_code=NULL,updated_at=now() WHERE id=${jobId}::uuid AND attempts=${acquired.attempt} AND state='RUNNING'`;
      if (completed !== 1) throw new Error('LEASE_LOST');
      if (result.encryptionRecipientFingerprints) {
        await tx.$executeRaw`INSERT INTO snapshots(agreement_id,job_id,state,manifest_digest,storage_key,object_count,encryption_recipient_fingerprints,drill_resource_assessment) VALUES(${acquired.agreementId}::uuid,${jobId}::uuid,'EXPORTED',${result.manifestDigest},${result.storageKey},${result.objectCount},${JSON.stringify(result.encryptionRecipientFingerprints)}::jsonb,${result.resourceAssessment ? JSON.stringify(result.resourceAssessment) : null}::jsonb)`;
      } else
        await tx.snapshot.create({
          data: {
            agreementId: acquired.agreementId,
            jobId,
            state: 'EXPORTED',
            manifestDigest: result.manifestDigest,
            storageKey: result.storageKey,
            objectCount: result.objectCount,
          },
        });
      // Exported is not recovered: an independent drill must promote this to VERIFIED.
      return 'SUCCEEDED';
    });
  } catch (error) {
    if (error instanceof StorageInspectionPending) {
      return withPrincipal(db, principal, async (tx) => {
        const [row] = await tx.$queryRaw<
          Array<{ state: string }>
        >`SELECT eb.wait_for_storage_inspection(${jobId}::uuid,${acquired.attempt}) AS state`;
        return row?.state ?? 'UNKNOWN';
      });
    }
    const state = error instanceof DependencyUnavailable ? 'BLOCKED' : 'FAILED';
    const code =
      error instanceof DependencyUnavailable || error instanceof StorageNetworkPolicyError
        ? error.code
        : 'EXPORT_FAILED';
    await withPrincipal(db, principal, async (tx) => {
      const changed =
        await tx.$executeRaw`UPDATE recovery_jobs SET state=${state},error_code=${code},lease_until=NULL,updated_at=now() WHERE id=${jobId}::uuid AND attempts=${acquired.attempt} AND state='RUNNING'`;
      if (changed && state === 'FAILED')
        await tx.$executeRaw`UPDATE agreements SET recovery_status='DEGRADED',revision=revision+1 WHERE id=${acquired.agreementId}::uuid`;
    });
    return state;
  } finally {
    clearInterval(heartbeat);
  }
}
export interface QueuePublisher {
  add(
    name: string,
    data: { jobId: string },
    options: { jobId: string; attempts: number; removeOnComplete: boolean; removeOnFail: boolean },
  ): Promise<unknown>;
}
export async function dispatchOutbox(db: Database, queue: QueuePublisher): Promise<number> {
  await db.$executeRaw`SELECT eb.recover_jobs()`;
  const events = await db.$queryRaw<
    Array<{ id: string; event_type: string; aggregate_id: string }>
  >`SELECT * FROM eb.pending_outbox()`;
  let sent = 0;
  for (const event of events) {
    if (event.event_type !== 'recovery.requested.v1') continue;
    await queue.add(
      'recovery-export',
      { jobId: event.aggregate_id },
      { jobId: event.aggregate_id, attempts: 3, removeOnComplete: true, removeOnFail: false },
    );
    await db.$executeRaw`SELECT eb.mark_dispatched(${event.id}::uuid)`;
    sent++;
  }
  return sent;
}
