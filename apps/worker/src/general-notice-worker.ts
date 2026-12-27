import type { Pool } from 'pg';
import { notificationRetry } from '../../../packages/domain/src/notifications.ts';
import type { GeneralNoticeMail } from '../../../packages/integrations/src/general-notice-mail.ts';
import { NotificationSendError } from '../../../packages/integrations/src/recovery-notice-mail.ts';
import { readSesFeedbackProfile } from '../../../packages/integrations/src/ses-feedback-postgres.ts';
import type { SesNoticeSender } from '../../../packages/integrations/src/ses-notice-sender.ts';

/** Only composed by the exact operations runtime. Every SQL phase commits before SMTP. */
export async function tickGeneralNotices(pool: Pool, sender?: SesNoticeSender) {
  const feedback =
    (await pool.query<{ state: string }>('SELECT eb.process_ses_feedback() AS state')).rows[0]?.state ??
    'IDLE';
  await pool.query('SELECT eb.schedule_general_notices()');
  await pool.query('SELECT eb.schedule_recovery_notice_reminders()');
  const fanout =
    (await pool.query<{ count: number }>('SELECT eb.materialize_general_notices() AS count')).rows[0]
      ?.count ?? 0;
  if (!sender) return { feedback, fanout, delivery: 'PROVIDER_UNCONFIGURED' };
  if (
    JSON.stringify(await readSesFeedbackProfile(pool, sender.profile.id)) !== JSON.stringify(sender.profile)
  )
    return { feedback, fanout, delivery: 'PROVIDER_CONFIGURATION_CHANGED' };
  const lease = (
    await pool.query<{ id: string; lease_token: string }>('SELECT * FROM eb.claim_general_notice()')
  ).rows[0];
  if (!lease) return { feedback, fanout, delivery: 'IDLE' };
  const mail = (
    await pool.query<{
      send_id: string;
      email: string;
      resource_id: string;
      resource_type: GeneralNoticeMail['resourceType'];
      event_type: GeneralNoticeMail['event'];
      occurred_at: Date;
      deadline_at: Date | null;
      ordinal: number;
      attempt: number;
    }>('SELECT * FROM eb.begin_general_notice_send($1,$2,$3)', [
      lease.id,
      lease.lease_token,
      sender.profile.id,
    ])
  ).rows[0];
  if (!mail) return { feedback, fanout, delivery: 'AUTHORITY_PREFERENCE_OR_EMAIL_BLOCKED' };
  let state: 'ACCEPTED' | 'RETRY_WAIT' | 'DEAD_LETTER' | 'OUTCOME_UNKNOWN',
    reason: string | null = null,
    messageId: string | null = null,
    delay = 0;
  try {
    const result = await sender.send({
      id: lease.id,
      sendId: mail.send_id,
      email: mail.email,
      resourceId: mail.resource_id,
      resourceType: mail.resource_type,
      event: mail.event_type,
      observedAt: mail.occurred_at.toISOString(),
      deadlineAt: mail.deadline_at?.toISOString() ?? null,
      reminder: mail.ordinal > 0,
    });
    state = 'ACCEPTED';
    messageId = result.providerMessageId;
  } catch (error) {
    const retry = notificationRetry({
      failure: error instanceof NotificationSendError ? error.failure : 'UNKNOWN_ACCEPTANCE',
      attempts: mail.attempt,
      maxAttempts: 5,
      random: Math.random(),
    });
    state = retry.state;
    reason = retry.reason;
    delay = retry.delayMs ?? 0;
  }
  const done = (
    await pool.query<{ done: boolean }>('SELECT eb.finish_ses_notice_send($1,$2,$3,$4,$5,$6) AS done', [
      mail.send_id,
      lease.lease_token,
      state,
      reason,
      messageId,
      delay,
    ])
  ).rows[0]?.done;
  return { feedback, fanout, delivery: done ? state : 'LATE_OR_CONFLICTING_SMTP_OUTCOME' };
}
