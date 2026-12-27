import { assertApplicationRole, createDatabase } from '../../../packages/db/src/client.ts';
import { publishRecoveryPackageToCustomerStorage } from '../../../packages/integrations/src/bookstack-storage.ts';
import { runtimeConnections } from '../../../packages/integrations/src/runtime-connections.ts';
import { databaseExecutor } from './database-executor.ts';
import { processRecoveryJob } from './recovery-worker.ts';

const id = process.env.RECOVERY_JOB_ID;
if (
  !id ||
  !/^[0-9a-f-]{36}$/i.test(id) ||
  !process.env.WORKER_DATABASE_URL ||
  !process.env.ENCRYPTED_RECOVERY_WORK_ROOT
)
  throw new Error(
    'Explicit durable job ID, scoped worker database and isolated encrypted work root are required',
  );
if (!['staging', 'production'].includes(process.env.APP_ENV ?? ''))
  throw new Error('Isolated cloud entrypoint requires explicit deployment environment');
const db = createDatabase(process.env.WORKER_DATABASE_URL);
try {
  await assertApplicationRole(db);
  const connections = await runtimeConnections();
  if (!connections.vault) throw new Error('Managed credential vault required');
  const result = await processRecoveryJob(
    db,
    id,
    databaseExecutor(db, connections.vault, {
      ...connections,
      environment: process.env.APP_ENV!,
      encryptedWorkRoot: process.env.ENCRYPTED_RECOVERY_WORK_ROOT,
      publish: publishRecoveryPackageToCustomerStorage,
    }),
  );
  console.log(JSON.stringify({ event: 'isolated_recovery.finished', jobId: id, state: result }));
  if (result !== 'SUCCEEDED') process.exitCode = 1;
} finally {
  await db.$disconnect();
}
