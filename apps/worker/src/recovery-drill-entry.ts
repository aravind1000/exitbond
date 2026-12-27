import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { readCustomerIdentity } from '../../../packages/crypto/src/recovery-package.js';
import {
  getManagedReportKey,
  HistoricalReportKeySchema,
} from '../../../packages/crypto/src/recovery-report.js';
import { assertApplicationRole, createDatabase } from '../../../packages/db/src/client.js';
import { managedRecoveryDrillRunner } from './recovery-drill-runner.js';
import { processRecoveryDrill } from './recovery-lifecycle.js';
import { DependencyUnavailable } from './recovery-worker.js';

const configurationSchema = z.strictObject({
  region: z.string().regex(/^[a-z]{2}-[a-z]+-\d$/),
  trustedKey: HistoricalReportKeySchema,
  artifactRoot: z.string().min(1),
  keyRoot: z.string().min(1),
  grants: z
    .array(
      z.strictObject({
        snapshotId: z.uuid(),
        agreementId: z.uuid(),
        manifestDigest: z.string().regex(/^[a-f0-9]{64}$/),
        directory: z.string().min(1),
        identityFile: z.string().min(1),
        expiresAt: z.iso.datetime(),
        customerApprovalReference: z.string().min(20).max(500),
      }),
    )
    .max(100),
});
async function confined(rootInput: string, input: string): Promise<string> {
  const root = await realpath(resolve(rootInput)),
    target = await realpath(resolve(input));
  const child = relative(root, target);
  if (!child || child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child))
    throw new Error('RECOVERY_GRANT_PATH_OUTSIDE_ROOT');
  return target;
}

/** One-shot controlled runner. Configured mounted customer grants are manual, auditable inputs, never client API paths. */
async function main() {
  if (
    process.env.APP_ENV !== 'development' ||
    !process.env.WORKER_DATABASE_URL ||
    !process.env.RECOVERY_DRILL_CONFIG
  )
    throw new DependencyUnavailable(
      'LEGACY_MANUAL_DRILL_IS_LOCAL_ONLY_USE_ISOLATED_BROKER_OUTSIDE_DEVELOPMENT',
    );
  const file = resolve(process.env.RECOVERY_DRILL_CONFIG),
    metadata = await lstat(file);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 256 * 1024)
    throw new Error('UNSAFE_DRILL_CONFIGURATION');
  const config = configurationSchema.parse(JSON.parse(await readFile(file, 'utf8')));
  const key = await getManagedReportKey({
    keyArn: config.trustedKey.keyId,
    region: config.region,
    validFrom: config.trustedKey.validFrom,
    ...(config.trustedKey.validUntil ? { validUntil: config.trustedKey.validUntil } : {}),
  });
  if (
    key.fingerprint !== config.trustedKey.fingerprint ||
    key.publicKeySpkiBase64 !== config.trustedKey.publicKeySpkiBase64
  )
    throw new Error('MANAGED_SIGNER_PIN_MISMATCH');
  const db = createDatabase(process.env.WORKER_DATABASE_URL);
  try {
    await assertApplicationRole(db);
    const roles = await db.$queryRaw<Array<{ role: string }>>`SELECT current_user AS role`;
    if (roles[0]?.role !== 'exitbond_worker') throw new Error('DEDICATED_RECOVERY_WORKER_ROLE_REQUIRED');
    const execute = managedRecoveryDrillRunner({
      key,
      region: config.region,
      verifier: 'customer-granted-managed-recovery-task-v1',
      async resolveArtifact(work) {
        const grant = config.grants.find(
          (value) =>
            value.snapshotId === work.snapshotId &&
            value.agreementId === work.agreementId &&
            value.manifestDigest === work.manifestDigest,
        );
        if (!grant || Date.parse(grant.expiresAt) <= Date.now())
          throw new DependencyUnavailable('CUSTOMER_DECRYPTION_GRANT_REQUIRED_OR_EXPIRED');
        const directory = await confined(config.artifactRoot, grant.directory),
          identityFile = await confined(config.keyRoot, grant.identityFile);
        const identity = await readCustomerIdentity(identityFile);
        // Mounted customer keys are not owned/deleted by this process. The task supervisor revokes/unmounts grants.
        return { directory, identity };
      },
    });
    const jobs = await db.$queryRaw<
      Array<{ id: string; requested_by: string }>
    >`SELECT * FROM eb.pending_recovery_drills()`;
    for (const job of jobs)
      await processRecoveryDrill(db, job.id, job.requested_by, { execute, trustedKeys: [config.trustedKey] });
    process.stdout.write(
      `${JSON.stringify({
        event: 'recovery.drill.batch.completed',
        attempted: jobs.length,
        isolationAttested: false,
      })}\n`,
    );
  } finally {
    await db.$disconnect();
  }
}
main().catch((error) => {
  process.stderr.write(
    `${JSON.stringify({
      status: error instanceof DependencyUnavailable ? 'BLOCKED' : 'FAILED',
      code: error instanceof DependencyUnavailable ? error.code : 'RECOVERY_DRILL_RUNNER_FAILED',
    })}\n`,
  );
  process.exitCode = 1;
});
