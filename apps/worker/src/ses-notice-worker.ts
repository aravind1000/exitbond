import type { Pool } from 'pg';
import { assertSesFeedbackSchema } from '../../../packages/db/src/ses-feedback-schema.ts';
import { notificationRetry } from '../../../packages/domain/src/notifications.ts';
import { NotificationSendError } from '../../../packages/integrations/src/recovery-notice-mail.ts';
import { readSesFeedbackProfile } from '../../../packages/integrations/src/ses-feedback-postgres.ts';
import {
  createSesNoticeSender,
  type SesNoticeSender,
} from '../../../packages/integrations/src/ses-notice-sender.ts';

export async function createSesNoticeWorker(pool: Pool, profileId: string) {
  await assertSesFeedbackSchema(pool, 'exitbond_worker');
  const sender = await createSesNoticeSender(await readSesFeedbackProfile(pool, profileId));
  return { tick: () => tickSesNotices(pool, sender) };
}

/** One bounded tick. Canonical/037 workers cannot silently activate this038 path. */
export async function tickSesNotices(pool: Pool, sender?: SesNoticeSender) {
  await assertSesFeedbackSchema(pool, 'exitbond_worker');
  const feedback =
    (await pool.query<{ state: string }>('SELECT eb.process_ses_feedback() AS state')).rows[0]?.state ??
    'IDLE';
  await pool.query('SELECT eb.schedule_recovery_notice_reminders()');
  const fanout =
    (await pool.query<{ count: number }>('SELECT eb.materialize_recovery_notices() AS count')).rows[0]
      ?.count ?? 0;
  if (!sender) return { feedback, fanout, delivery: 'PROVIDER_UNCONFIGURED' };
  const current = await readSesFeedbackProfile(pool, sender.profile.id);
  if (JSON.stringify(current) !== JSON.stringify(sender.profile))
    return { feedback, fanout, delivery: 'PROVIDER_CONFIGURATION_CHANGED' };
  const lease = (
    await pool.query<{ id: string; lease_token: string }>('SELECT * FROM eb.claim_recovery_notice()')
  ).rows[0];
  if (!lease) return { feedback, fanout, delivery: 'IDLE' };
  const mail = (
    await pool.query<{
      send_id: string;
      email: string;
      agreement_id: string;
      event_type: 'recovery.export_failed' | 'recovery.verification_failed';
      occurred_at: Date;
      ordinal: number;
      attempt: number;
    }>('SELECT * FROM eb.begin_ses_notice_send($1,$2,$3)', [lease.id, lease.lease_token, sender.profile.id])
  ).rows[0];
  if (!mail) return { feedback, fanout, delivery: 'AUTHORITY_PREFERENCE_OR_EMAIL_BLOCKED' };
  let outcome: 'ACCEPTED' | 'RETRY_WAIT' | 'DEAD_LETTER' | 'OUTCOME_UNKNOWN',
    reason: string | null = null,
    providerId: string | null = null,
    delay = 0;
  try {
    const result = await sender.send({
      id: lease.id,
      sendId: mail.send_id,
      email: mail.email,
      agreementId: mail.agreement_id,
      event: mail.event_type,
      observedAt: mail.occurred_at.toISOString(),
      reminder: mail.ordinal > 0,
    });
    outcome = 'ACCEPTED';
    providerId = result.providerMessageId;
  } catch (error) {
    const retry = notificationRetry({
      failure: error instanceof NotificationSendError ? error.failure : 'UNKNOWN_ACCEPTANCE',
      attempts: mail.attempt,
      maxAttempts: 5,
      random: Math.random(),
    });
    outcome = retry.state;
    reason = retry.reason;
    delay = retry.delayMs ?? 0;
  }
  const completed = (
    await pool.query<{ done: boolean }>('SELECT eb.finish_ses_notice_send($1,$2,$3,$4,$5,$6) AS done', [
      mail.send_id,
      lease.lease_token,
      outcome,
      reason,
      providerId,
      delay,
    ])
  ).rows[0]?.done;
  return { feedback, fanout, delivery: completed ? outcome : 'LATE_OR_CONFLICTING_SMTP_OUTCOME' };
}
