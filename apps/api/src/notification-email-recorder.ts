import type { Pool } from 'pg';
import type { Database } from '../../../packages/db/src/client.ts';
import { assertNotificationCandidate } from '../../../packages/db/src/notification-candidate.ts';
import type { VerifiedEmailRecorder } from './auth.ts';
import { assertFutureNotificationBinding } from './notification-database-binding.ts';

/** No automatic discovery/fallback: only a schema-pinned isolated candidate can opt in. */
export async function candidate037EmailRecorder(pool: Pool): Promise<VerifiedEmailRecorder> {
  await assertNotificationCandidate(pool);
  return async (tx, assertion) => {
    const result = await tx.$queryRaw<
      Array<{ ok: boolean }>
    >`SELECT eb.record_notification_email_assertion(${assertion.userId}::uuid,${assertion.subject},${assertion.email},${assertion.issuer},${assertion.sid}) AS ok`;
    if (result[0]?.ok !== true) throw Error('VERIFIED_EMAIL_ASSERTION_REJECTED');
  };
}

/** Opt-in future038 deployment only; the OIDC hook still receives verified IdP assertions. */
export async function future038EmailRecorder(db: Database, pool: Pool): Promise<VerifiedEmailRecorder> {
  await assertFutureNotificationBinding(db, pool);
  return async (tx, assertion) => {
    await assertFutureNotificationBinding(tx, pool);
    const result = await tx.$queryRaw<Array<{ ok: boolean }>>`
      SELECT eb.record_notification_email_assertion(${assertion.userId}::uuid,${assertion.subject},${assertion.email},${assertion.issuer},${assertion.sid}) AS ok`;
    if (result[0]?.ok !== true) throw Error('VERIFIED_EMAIL_ASSERTION_REJECTED');
  };
}
