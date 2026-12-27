import type { Pool } from 'pg';
import { notificationRetry } from '../../../packages/domain/src/notifications.ts';
import {
  NotificationSendError,
  type RecoveryNoticeSender,
} from '../../../packages/integrations/src/recovery-notice-mail.ts';

/** Candidate037 worker. Each DB function commits before any SMTP side effect. */
export async function tickRecoveryNotices(pool: Pool, sender?: RecoveryNoticeSender) {
  await pool.query('SELECT eb.schedule_recovery_notice_reminders()');
  const fanout =
    (await pool.query<{ count: number }>('SELECT eb.materialize_recovery_notices() AS count')).rows[0]
      ?.count ?? 0;
  if (!sender) return { fanout, delivery: 'PROVIDER_UNCONFIGURED' as const };
  const lease = (
    await pool.query<{ id: string; lease_token: string }>('SELECT * FROM eb.claim_recovery_notice()')
  ).rows[0];
  if (!lease) return { fanout, delivery: 'IDLE' as const };
  const mail = (
    await pool.query<{
      email: string;
      agreement_id: string;
      event_type: 'recovery.export_failed' | 'recovery.verification_failed';
      occurred_at: Date;
      ordinal: number;
      attempt: number;
    }>('SELECT * FROM eb.begin_recovery_notice_send($1,$2)', [lease.id, lease.lease_token])
  ).rows[0];
  if (!mail) return { fanout, delivery: 'AUTHORITY_OR_PREFERENCE_CHANGED' as const };
  let state: 'ACCEPTED' | 'RETRY_WAIT' | 'DEAD_LETTER' | 'OUTCOME_UNKNOWN',
    code: string | null = null,
    messageId: string | null = null,
    delay = 0;
  try {
    const result = await sender.send({
      id: lease.id,
      email: mail.email,
      agreementId: mail.agreement_id,
      event: mail.event_type,
      observedAt: mail.occurred_at.toISOString(),
      reminder: mail.ordinal > 0,
    });
    state = 'ACCEPTED';
    messageId = result.messageId;
  } catch (error) {
    const failure = error instanceof NotificationSendError ? error.failure : 'UNKNOWN_ACCEPTANCE';
    const retry = notificationRetry({
      failure,
      attempts: mail.attempt,
      maxAttempts: 5,
      random: Math.random(),
    });
    state = retry.state;
    code = retry.reason;
    delay = retry.delayMs ?? 0;
  }
  const finished = (
    await pool.query<{ done: boolean }>('SELECT eb.finish_recovery_notice($1,$2,$3,$4,$5,$6) AS done', [
      lease.id,
      lease.lease_token,
      state,
      code,
      messageId,
      delay,
    ])
  ).rows[0]?.done;
  return { fanout, delivery: finished ? state : ('OUTCOME_PERSISTENCE_CONFLICT' as const) };
}
