import { z } from 'zod';
import { notificationDeliveryStateSchema } from './notification-delivery.ts';
import { type NotificationEvent, notificationRules } from './notifications.ts';

export const generalNotificationEventSchema = z.enum(
  Object.keys(notificationRules) as [NotificationEvent, ...NotificationEvent[]],
);
export const generalResourceSchema = z.enum(['ACCOUNT', 'AGREEMENT', 'CLAIM', 'CASE', 'ORGANIZATION']);
const channel = z.strictObject({ email: z.boolean().optional(), inApp: z.boolean().optional() });
export const generalNotificationPreferencesSchema = z.strictObject({
  version: z.literal(1),
  categories: z.strictObject({
    security: channel.optional(),
    recovery: channel.optional(),
    claims: channel.optional(),
    agreements: channel.optional(),
    billing: channel.optional(),
    support: channel.optional(),
    digest: channel.optional(),
  }),
});
export type GeneralNotificationPreferences = z.infer<typeof generalNotificationPreferencesSchema>;
export const generalNotificationQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.uuid().optional(),
});
export type GeneralNotificationQuery = z.infer<typeof generalNotificationQuerySchema>;
export const generalEventResources: Record<NotificationEvent, z.infer<typeof generalResourceSchema>> = {
  'security.session_revoked': 'ACCOUNT',
  'security.credentials_changed': 'ACCOUNT',
  'security.membership_changed': 'ACCOUNT',
  'recovery.export_failed': 'AGREEMENT',
  'recovery.verification_failed': 'AGREEMENT',
  'recovery.report_available': 'AGREEMENT',
  'claim.deadline_approaching': 'CLAIM',
  'claim.decision_recorded': 'CLAIM',
  'agreement.expiring': 'AGREEMENT',
  'billing.payment_failed': 'ORGANIZATION',
  'billing.receipt_available': 'ORGANIZATION',
  'support.reply_available': 'CASE',
  'activity.digest': 'ORGANIZATION',
};
export const generalNotificationPageSchema = z
  .strictObject({
    format: z.literal('exitbond.general-notifications.v1'),
    sampledAt: z.iso.datetime(),
    provider: z.enum(['UNCONFIGURED', 'SES']),
    items: z
      .array(
        z.strictObject({
          id: z.uuid(),
          eventId: z.uuid(),
          organizationId: z.uuid().nullable(),
          resourceId: z.uuid(),
          resourceType: generalResourceSchema,
          eventType: generalNotificationEventSchema,
          observedAt: z.iso.datetime(),
          deadlineAt: z.iso.datetime().nullable(),
          ordinal: z.number().int().min(0).max(2),
          state: notificationDeliveryStateSchema,
          attempts: z.number().int().min(0).max(5),
          errorCode: z
            .string()
            .regex(/^[A-Z_]{3,80}$/)
            .nullable(),
          acceptedAt: z.iso.datetime().nullable(),
          availableAt: z.iso.datetime(),
          feedback: z
            .strictObject({
              acceptanceObservedAt: z.iso.datetime(),
              mailServerDeliveryAt: z.iso.datetime().nullable(),
              hardBounceAt: z.iso.datetime().nullable(),
              transientBounceAt: z.iso.datetime().nullable(),
              undeterminedBounceAt: z.iso.datetime().nullable(),
              complaintAt: z.iso.datetime().nullable(),
            })
            .nullable()
            .default(null),
        }),
      )
      .max(100),
    nextCursor: z.uuid().nullable(),
  })
  .superRefine((page, ctx) => {
    if (page.nextCursor !== null && page.nextCursor !== page.items.at(-1)?.id)
      ctx.addIssue({ code: 'custom', message: 'Cursor binding required' });
    for (const [index, item] of page.items.entries()) {
      if (
        (item.state === 'ACCEPTED') !== (item.acceptedAt !== null) ||
        ((item.feedback !== null ||
          ['SENDING', 'ACCEPTED', 'RETRY_WAIT', 'OUTCOME_UNKNOWN', 'DEAD_LETTER'].includes(item.state)) &&
          item.attempts < 1) ||
        generalEventResources[item.eventType] !== item.resourceType ||
        (index > 0 && page.items[index - 1]!.id.toLowerCase() >= item.id.toLowerCase())
      )
        ctx.addIssue({
          code: 'custom',
          path: ['items', index],
          message: 'Invalid delivery state or resource binding',
        });
    }
  });
export type GeneralNotificationPage = z.infer<typeof generalNotificationPageSchema>;
export function parseGeneralNotificationPage(
  value: unknown,
  input: Partial<GeneralNotificationQuery> = {},
): GeneralNotificationPage {
  const query = generalNotificationQuerySchema.parse(input),
    page = generalNotificationPageSchema.parse(value);
  if (
    page.items.length > query.limit ||
    page.items.some((item) => query.cursor && item.id.toLowerCase() <= query.cursor.toLowerCase())
  )
    throw Error('INVALID_GENERAL_NOTIFICATION_QUERY_BINDING');
  return page;
}
