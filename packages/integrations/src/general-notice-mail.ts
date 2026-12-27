import { z } from 'zod';
import {
  generalEventResources,
  generalNotificationEventSchema,
  generalResourceSchema,
} from '../../domain/src/general-notifications.ts';
import { type NotificationEvent, notificationRules } from '../../domain/src/notifications.ts';

const mailSchema = z
  .strictObject({
    id: z.uuid(),
    email: z.email(),
    resourceId: z.uuid(),
    resourceType: generalResourceSchema,
    event: generalNotificationEventSchema,
    observedAt: z.iso.datetime(),
    deadlineAt: z.iso.datetime().nullable(),
    reminder: z.boolean(),
  })
  .refine(
    (mail) => generalEventResources[mail.event] === mail.resourceType,
    'Event resource binding required',
  );
export type GeneralNoticeMail = z.infer<typeof mailSchema>;
const messages: Record<NotificationEvent, string> = {
  'security.session_revoked':
    'An ExitBond account session was revoked. Review your account sessions and contact support through your verified application address if this was unexpected.',
  'security.credentials_changed':
    'An ExitBond API access credential changed. Review your account and organization access. This observation does not assert that your identity-provider password changed.',
  'security.membership_changed':
    'Your ExitBond organization membership changed. Review your account access. This notice includes no current organization information.',
  'recovery.export_failed':
    'A data export failure or dependency block was recorded. Review recovery health and the latest available snapshot.',
  'recovery.verification_failed':
    'A recovery verification failure or dependency block was recorded. Review the required checks.',
  'recovery.report_available':
    'A recovery report is available. Read its test results, limitations and freshness in the application; report availability does not itself prove successful recovery.',
  'claim.deadline_approaching':
    'A deadline recorded in the accepted claim policy is approaching. Review the current claim and its exact deadline. This notice does not extend any deadline.',
  'claim.decision_recorded':
    'A claim decision was recorded. Review its reasons and any appeal window. A decision is not proof of payment or finalized settlement.',
  'agreement.expiring':
    'The accepted agreement coverage period is approaching its end. Review coverage and the separate claim-notice deadline. Existing claim-tail rights are preserved.',
  'billing.payment_failed':
    'The platform subscription is delinquent. Review platform billing. This does not cancel established reserve allocations, claim rights or customer-held recovery artifacts.',
  'billing.receipt_available':
    'A platform-fee payment receipt is available through billing. This notice is separate from reserve deposits and claim payouts.',
  'support.reply_available':
    'A private support case has a reply. Sign in to view it using your current case access.',
  'activity.digest':
    'Recent organization activity is available. Sign in to review the authorized activity history.',
};
export function generalNoticeTemplate(value: GeneralNoticeMail): { subject: string; text: string } {
  const mail = mailSchema.parse(value),
    required = notificationRules[mail.event].required && !mail.reminder;
  return {
    subject: required ? 'ExitBond account attention required' : 'ExitBond account update',
    text: `${messages[mail.event]}\n\nObserved at: ${mail.observedAt}\n${mail.deadlineAt ? `Recorded deadline: ${mail.deadlineAt}\n` : ''}Reference: ${mail.resourceId}\nNotification reference: ${mail.id}\n\nSign in using your independently verified ExitBond address. No document content, access key, attachment or sign-in token is included.\n${required ? 'This required service notice is independent of optional notification preferences.' : 'Update optional channel preferences in your account.'}`,
  };
}
