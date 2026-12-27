import { Pool } from 'pg';
import { z } from 'zod';
import type { Database, Transaction } from '../../../packages/db/src/client.ts';
import {
  assertReviewedNotificationRuntime,
  notificationRuntimeSelection,
} from '../../../packages/db/src/notification-runtime-schema.ts';
import { assertRuntimeDatabase, assertRuntimePool } from '../../../packages/db/src/runtime-schema.ts';
import { createPostgresSesFeedbackReceiver } from '../../../packages/integrations/src/ses-feedback-postgres.ts';
import { createGeneralNotifications } from './general-notification-reader.ts';
import { assertFutureNotificationBinding } from './notification-database-binding.ts';
import { future038NotificationReader } from './notification-delivery-reader.ts';
import { future038EmailRecorder } from './notification-email-recorder.ts';
import { future038NotificationFeedbackReader } from './notification-feedback-reader.ts';

/** Composition only; no migrations, profiles, approvals, SMTP connections or sends.
 * Current035 remains the default and does not even open the notification catalog pool.
 */
export async function runtimeNotifications(
  db: Database,
  databaseUrl: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  const selection = notificationRuntimeSelection(env);
  if (selection === 'release035') return undefined;
  const profile = env.SES_NOTIFICATION_PROFILE_ID;
  if (profile !== undefined && !z.uuid().safeParse(profile).success)
    throw Error('NOTIFICATION_PROFILE_ID_REQUIRED: an explicit enabled reviewed profile UUID is required');
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 2,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 10000,
  });
  try {
    if (selection === 'ses038') await assertReviewedNotificationRuntime(pool, 'exitbond_app');
    else await assertRuntimePool(pool, 'exitbond_app', env);
    const operations = selection === 'operations040' || selection === 'operations041';
    const assertBinding = async (connection: Database | Transaction) => {
      await assertRuntimeDatabase(connection, 'exitbond_app', env);
      await assertFutureNotificationBinding(connection, pool);
    };
    // Factories independently bind the Prisma connection and every actual request transaction.
    const recordVerifiedEmail = await future038EmailRecorder(db, pool);
    const notificationFeedback = await future038NotificationFeedbackReader(db, pool);
    const sesFeedback = profile ? await createPostgresSesFeedbackReceiver(pool, profile) : undefined;
    const notificationDeliveries = await future038NotificationReader(
      db,
      pool,
      profile ? 'SES' : 'UNCONFIGURED',
    );
    const generalNotifications = operations
      ? await createGeneralNotifications(db, pool, assertBinding, profile ? 'SES' : 'UNCONFIGURED')
      : undefined;
    const privacyReview = operations ? { database: db, assertBinding } : undefined;
    const migrationDelivery = selection === 'operations041' ? { database: db, assertBinding } : undefined;
    let closing: Promise<void> | undefined;
    return {
      capabilities: {
        recordVerifiedEmail,
        notificationDeliveries,
        notificationFeedback,
        sesFeedback,
        generalNotifications,
        privacyReview,
        migrationDelivery,
      },
      close: () => (closing ??= pool.end()),
    };
  } catch (error) {
    await pool.end();
    throw error;
  }
}
