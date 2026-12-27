import {
  type HistoricalReportKey,
  type SignedRecoveryReport,
  verifyRecoveryReport,
} from '../../../packages/crypto/src/recovery-report.js';
import { type Database, withPrincipal } from '../../../packages/db/src/client.ts';
import { DependencyUnavailable } from './recovery-worker.ts';

export type RecoveryDrillWork = {
  jobId: string;
  snapshotId: string;
  agreementId: string;
  requestedBy: string;
  storageKey: string;
  manifestDigest: string;
  objectCount: number;
  signal: AbortSignal;
};
export type AuthorizedRecoveryDrill = (work: RecoveryDrillWork) => Promise<SignedRecoveryReport>;
export type RecoveryDrillOptions = {
  externalRunner?: boolean;
  execute?: AuthorizedRecoveryDrill;
  trustedKeys: HistoricalReportKey[];
  revokedKeyIds?: string[];
};

/** No Redis is required to preserve accepted schedules or drills. Runtime callers cannot appoint signing keys. */
export async function tickRecoveryLifecycle(
  db: Database,
  options: RecoveryDrillOptions = { trustedKeys: [] },
): Promise<void> {
  await db.$queryRaw`SELECT eb.expire_recovery_reports()`;
  await db.$queryRaw`SELECT eb.schedule_recovery_work()`;
  if (options.externalRunner) return;
  const jobs = await db.$queryRaw<
    Array<{ id: string; requested_by: string }>
  >`SELECT * FROM eb.pending_recovery_drills()`;
  for (const job of jobs) await processRecoveryDrill(db, job.id, job.requested_by, options);
}

export async function processRecoveryDrill(
  db: Database,
  jobId: string,
  requestedBy: string,
  options: RecoveryDrillOptions,
): Promise<void> {
  const controller = new AbortController();
  const claimed = await withPrincipal(db, requestedBy, async (tx) => {
    const rows = await tx.$queryRaw<Array<{ attempts: number; snapshot_id: string }>>`
      UPDATE recovery_drill_jobs SET state='RUNNING',attempts=attempts+1,lease_until=now()+interval '5 minutes',updated_at=now()
      WHERE id=${jobId}::uuid AND requested_by=${requestedBy}::uuid AND state='QUEUED' AND requested_grant_id IS NULL
      RETURNING attempts,snapshot_id`;
    const job = rows[0];
    if (!job) return undefined;
    const snapshots = await tx.$queryRaw<
      Array<{
        agreement_id: string;
        manifest_digest: string | null;
        storage_key: string | null;
        object_count: number | null;
      }>
    >`
      SELECT agreement_id,manifest_digest,storage_key,object_count FROM snapshots WHERE id=${job.snapshot_id}::uuid AND state IN('EXPORTED','VERIFIED','STALE')`;
    return { ...job, snapshot: snapshots[0] };
  });
  if (!claimed) return;
  const heartbeat = setInterval(() => {
    void withPrincipal(
      db,
      requestedBy,
      (tx) => tx.$executeRaw`
      UPDATE recovery_drill_jobs SET lease_until=now()+interval '5 minutes',updated_at=now()
      WHERE id=${jobId}::uuid AND state='RUNNING' AND attempts=${claimed.attempts}`,
    )
      .then((count) => {
        if (count !== 1) controller.abort(new Error('DRILL_LEASE_LOST'));
      })
      .catch(() => controller.abort(new Error('DRILL_HEARTBEAT_FAILED')));
  }, 10000);
  try {
    if (!options.execute || !options.trustedKeys.length)
      throw new DependencyUnavailable('AUTHORIZED_DRILL_RUNNER_AND_MANAGED_SIGNER_REQUIRED');
    const snapshot = claimed.snapshot;
    if (!snapshot?.manifest_digest || !snapshot.storage_key || !snapshot.object_count)
      throw new Error('SNAPSHOT_NOT_AVAILABLE');
    const signed = await options.execute({
      jobId,
      snapshotId: claimed.snapshot_id,
      agreementId: snapshot.agreement_id,
      requestedBy,
      storageKey: snapshot.storage_key,
      manifestDigest: snapshot.manifest_digest,
      objectCount: snapshot.object_count,
      signal: controller.signal,
    });
    controller.signal.throwIfAborted();
    const verified = verifyRecoveryReport(signed, options.trustedKeys, {
      expectedManifestDigest: snapshot.manifest_digest,
      revokedKeyIds: options.revokedKeyIds,
    });
    const integrity = verified.report.tests.filter(
      (test) => test.id.startsWith('integrity:') && test.mandatory,
    );
    if (
      new Set(integrity.map((test) => test.id)).size !== snapshot.object_count ||
      integrity.length !== snapshot.object_count ||
      !verified.report.tests.some(
        (test) => test.id.startsWith('access:') && test.mandatory && test.detail.includes('denies'),
      ) ||
      !verified.report.tests.some(
        (test) => test.id.startsWith('access:') && test.mandatory && test.detail.includes('grants'),
      )
    )
      throw new Error('MANDATORY_DRILL_CHECKS_MISSING');
    const passed = ['PASSED', 'PASSED_WITH_WARNINGS'].includes(verified.effectiveResult);
    await withPrincipal(db, requestedBy, async (tx) => {
      const changed =
        await tx.$executeRaw`UPDATE recovery_drill_jobs SET state=${passed ? 'SUCCEEDED' : 'FAILED'},signed_report=${JSON.stringify(signed)}::jsonb,
        lease_until=NULL,error_code=${passed ? null : `DRILL_${verified.effectiveResult}`},updated_at=now()
        WHERE id=${jobId}::uuid AND state='RUNNING' AND attempts=${claimed.attempts}`;
      if (changed !== 1) throw new Error('DRILL_LEASE_LOST');
      await tx.$executeRaw`UPDATE snapshots SET state=${passed ? 'VERIFIED' : verified.effectiveResult === 'EXPIRED' ? 'STALE' : 'FAILED'},report=${JSON.stringify(signed)}::jsonb
        WHERE id=${claimed.snapshot_id}::uuid AND state<>'DELETED' AND manifest_digest=${snapshot.manifest_digest}`;
      await tx.$executeRaw`UPDATE agreements SET recovery_status=${passed ? 'HEALTHY' : 'DEGRADED'},revision=revision+1 WHERE id=${snapshot.agreement_id}::uuid
        AND (NOT ${passed} OR (NOT EXISTS(SELECT 1 FROM snapshots newer WHERE newer.agreement_id=agreements.id AND newer.created_at>(SELECT created_at FROM snapshots WHERE id=${claimed.snapshot_id}::uuid))
        AND NOT EXISTS(SELECT 1 FROM recovery_jobs failed WHERE failed.agreement_id=agreements.id AND failed.state IN('FAILED','BLOCKED') AND failed.created_at>(SELECT created_at FROM snapshots WHERE id=${claimed.snapshot_id}::uuid))))`;
      const agreements = await tx.$queryRaw<
        Array<{ organization_id: string }>
      >`SELECT CASE WHEN eb.member(customer_id) THEN customer_id ELSE vendor_id END AS organization_id FROM agreements WHERE id=${snapshot.agreement_id}::uuid`;
      if (!agreements[0]) throw new Error('RECOVERY_ACCESS_REVOKED');
      await tx.$queryRaw`SELECT eb.audit(${agreements[0].organization_id}::uuid,'recovery.drill.completed',${jobId},${JSON.stringify({ snapshotId: claimed.snapshot_id, manifestDigest: snapshot.manifest_digest, result: verified.effectiveResult, keyFingerprint: verified.fingerprint })}::jsonb)`;
    });
  } catch (error) {
    const blocked = error instanceof DependencyUnavailable;
    await withPrincipal(db, requestedBy, async (tx) => {
      const changed =
        await tx.$executeRaw`UPDATE recovery_drill_jobs SET state=${blocked ? 'BLOCKED' : 'FAILED'},error_code=${blocked ? error.message : 'DRILL_VALIDATION_FAILED'},lease_until=NULL,updated_at=now()
        WHERE id=${jobId}::uuid AND state='RUNNING' AND attempts=${claimed.attempts}`;
      if (changed && claimed.snapshot)
        await tx.$executeRaw`UPDATE agreements SET recovery_status='DEGRADED',revision=revision+1 WHERE id=${claimed.snapshot.agreement_id}::uuid`;
    });
  } finally {
    clearInterval(heartbeat);
  }
}
