import pg from 'pg';
import {
  assertNotificationCandidate,
  notificationCandidateDigest,
} from '../../../packages/db/src/notification-candidate.ts';
import { mailpitRecoveryNoticeSender } from '../../../packages/integrations/src/recovery-notice-mail.ts';
import { tickRecoveryNotices } from './recovery-notice-worker.ts';

// Supported bounded candidate command; does not enable a production or background service.
const [database, mode = '--once'] = process.argv.slice(2);
if (
  process.env.EXITBOND_NOTIFICATION_CANDIDATE !== '037' ||
  !/^exitbond_notifications037_20260923_\d{2}$/.test(database ?? '') ||
  !['--once', '--once-mailpit', '--inspect'].includes(mode) ||
  process.argv.length > 4
)
  throw Error('EXPLICIT_NOTIFICATION_CANDIDATE_COMMAND_REQUIRED');
const pool = new pg.Pool({
  connectionString: `postgresql://exitbond_worker@127.0.0.1:55444/${database}`,
  max: 2,
  connectionTimeoutMillis: 5000,
});
try {
  if (mode === '--inspect') {
    console.log(
      JSON.stringify({
        database,
        actualDigest: await notificationCandidateDigest(pool),
        mode: 'READ_ONLY_CATALOG_INSPECTION',
      }),
    );
  } else {
    await assertNotificationCandidate(pool);
    console.log(
      JSON.stringify({
        database,
        ...(await tickRecoveryNotices(
          pool,
          mode === '--once-mailpit' ? mailpitRecoveryNoticeSender('test') : undefined,
        )),
        provider: mode === '--once-mailpit' ? 'LOCAL_CAPTURE_ONLY' : 'UNCONFIGURED',
      }),
    );
  }
} finally {
  await pool.end();
}
