import { Queue, Worker } from 'bullmq';
import { createDatabase } from '../../../packages/db/src/client.ts';
import { assertRuntimeDatabase } from '../../../packages/db/src/runtime-schema.ts';
import { publishRecoveryPackageToCustomerStorage } from '../../../packages/integrations/src/bookstack-storage.ts';
import { mailpitInvitationSender } from '../../../packages/integrations/src/invitation-mail.ts';
import { runtimeConnections } from '../../../packages/integrations/src/runtime-connections.ts';
import { databaseExecutor } from './database-executor.ts';
import { dispatchInvitationDeliveries } from './invitation-worker.ts';
import { localExecutor } from './local-executor.ts';
import { tickRecoveryLifecycle } from './recovery-lifecycle.ts';
import { dispatchOutbox, processRecoveryJob } from './recovery-worker.ts';
import { tickStandingDrills } from './standing-drill-worker.ts';

if (!process.env.WORKER_DATABASE_URL || !process.env.REDIS_URL)
  throw new Error('WORKER_DATABASE_URL and REDIS_URL are required');
const environment = process.env.APP_ENV;
if (!environment || !['development', 'staging', 'production'].includes(environment))
  throw new Error('APP_ENV must be explicit');
const db = createDatabase(process.env.WORKER_DATABASE_URL);
try {
  await assertRuntimeDatabase(db, 'exitbond_worker');
} catch (error) {
  await db.$disconnect();
  throw error;
}
const redis = new URL(process.env.REDIS_URL);
if (!['redis:', 'rediss:'].includes(redis.protocol)) throw new Error('Invalid Redis protocol');
if (process.env.APP_ENV !== 'development' && redis.protocol !== 'rediss:')
  throw new Error('TLS Redis is required outside development');
const connection = {
  host: redis.hostname,
  port: Number(redis.port || 6379),
  username: redis.username || undefined,
  password: redis.password || undefined,
  ...(redis.protocol === 'rediss:' ? { tls: {} } : {}),
};
const connections = await runtimeConnections();
const executor = connections.vault
  ? databaseExecutor(db, connections.vault, {
      ...connections,
      environment,
      encryptedWorkRoot: process.env.ENCRYPTED_RECOVERY_WORK_ROOT ?? '.local/encrypted-worker-artifacts',
      publish: publishRecoveryPackageToCustomerStorage,
    })
  : process.env.LOCAL_RECOVERY_CONNECTIONS && process.env.APP_ENV === 'development'
    ? localExecutor(process.env.LOCAL_RECOVERY_CONNECTIONS)
    : undefined;
if (process.env.LOCAL_RECOVERY_CONNECTIONS && process.env.APP_ENV !== 'development')
  throw new Error('Local artifact executor is prohibited outside development');
const queue = new Queue('exitbond-recovery', { connection });
const worker = new Worker(
  'exitbond-recovery',
  async (job) => processRecoveryJob(db, String(job.data.jobId), executor),
  { connection, concurrency: 2, lockDuration: 300000 },
);
worker.on('error', () =>
  console.error(JSON.stringify({ event: 'worker.error', code: 'QUEUE_OPERATION_FAILED' })),
);
let busy = false;
if (process.env.LOCAL_INVITATION_DELIVERY && process.env.APP_ENV !== 'development')
  throw new Error('Local mail capture prohibited outside development');
const invitationSender =
  process.env.LOCAL_INVITATION_DELIVERY === 'true' ? mailpitInvitationSender('development') : undefined;
const tick = async () => {
  if (busy) return;
  busy = true;
  try {
    await tickStandingDrills(db);
    await tickRecoveryLifecycle(db, {
      trustedKeys: [],
      externalRunner: process.env.RECOVERY_DRILL_RUNNER === 'dedicated',
    });
    await dispatchOutbox(db, queue);
    if (invitationSender && connections.vault)
      await dispatchInvitationDeliveries(db, connections.vault, invitationSender);
  } catch {
    console.error(JSON.stringify({ event: 'outbox.dispatch_failed' }));
  } finally {
    busy = false;
  }
};
const timer = setInterval(() => {
  void tick();
}, 5000);
await tick();
for (const signal of ['SIGTERM', 'SIGINT'])
  process.on(signal, () => {
    clearInterval(timer);
    void worker
      .close()
      .then(() => queue.close())
      .then(() => db.$disconnect());
  });
