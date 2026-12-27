import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { z } from 'zod';
import {
  assertReviewedNotificationRuntime,
  notificationRuntimeSelection,
} from '../../../packages/db/src/notification-runtime-schema.ts';
import { assertRuntimePool } from '../../../packages/db/src/runtime-schema.ts';
import { readSesFeedbackProfile } from '../../../packages/integrations/src/ses-feedback-postgres.ts';
import { createSesNoticeSender } from '../../../packages/integrations/src/ses-notice-sender.ts';
import { tickGeneralNotices } from './general-notice-worker.ts';
import { createSesNoticeWorker } from './ses-notice-worker.ts';

/** Separate explicit entrypoint: never started by local dev, the035 worker or queue discovery. */
async function main() {
  const selection = notificationRuntimeSelection(process.env);
  if (selection === 'release035') throw Error('SES_WORKER_REQUIRES_EXPLICIT_REVIEWED038_RUNTIME');
  if (!['development', 'staging', 'production'].includes(process.env.APP_ENV ?? ''))
    throw Error('APP_ENV_REQUIRED');
  const databaseUrl = process.env.WORKER_DATABASE_URL;
  if (!databaseUrl) throw Error('WORKER_DATABASE_URL_REQUIRED');
  const profileId =
    process.env.SES_NOTIFICATION_PROFILE_ID === undefined && selection !== 'ses038'
      ? undefined
      : z.uuid().parse(process.env.SES_NOTIFICATION_PROFILE_ID);
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== '--once'))
    throw Error('SUPPORTED_ARGUMENT: --once');
  const once = args[0] === '--once';
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 2,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 10000,
  });
  const stopping = new AbortController();
  const stop = () => stopping.abort();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try {
    // Full history/role check before an enabled profile can cause a Secrets Manager request.
    if (selection === 'ses038') await assertReviewedNotificationRuntime(pool, 'exitbond_worker');
    else await assertRuntimePool(pool, 'exitbond_worker');
    const sender =
      selection !== 'ses038' && profileId
        ? await createSesNoticeSender(await readSesFeedbackProfile(pool, profileId))
        : undefined;
    const worker =
      selection === 'ses038' && profileId
        ? await createSesNoticeWorker(pool, profileId)
        : {
            tick: async () => {
              await assertRuntimePool(pool, 'exitbond_worker');
              return tickGeneralNotices(pool, sender);
            },
          };
    do {
      if (stopping.signal.aborted) break;
      // A tick is bounded and lease-fenced; wait for it to finish on shutdown, never replay unknown sends.
      const state = await worker.tick();
      console.info(JSON.stringify({ event: 'notification.tick', ...state }));
      if (once || stopping.signal.aborted) break;
      try {
        await delay(5000, undefined, { signal: stopping.signal });
      } catch {
        if (!stopping.signal.aborted) throw Error('NOTIFICATION_WORKER_DELAY_FAILED');
      }
    } while (!stopping.signal.aborted);
  } finally {
    process.removeListener('SIGTERM', stop);
    process.removeListener('SIGINT', stop);
    await pool.end();
  }
}

void main().catch(() => {
  // Never print connection strings, secret-provider output, recipients or imported content.
  console.error(
    'NOTIFICATION_WORKER_STOPPED: review schema, dedicated role, approved profile and provider availability; no automatic fallback',
  );
  process.exitCode = 1;
});
