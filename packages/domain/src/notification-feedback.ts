import { z } from 'zod';
import { notificationDeliveryStateSchema } from './notification-delivery.ts';

export const notificationFeedbackQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z.uuid().optional(),
    agreementId: z.uuid().optional(),
  })
  .strict();

const utc = z.iso.datetime();
const providerSchema = z
  .object({
    state: z.enum(['NO_FEEDBACK', 'OBSERVED']),
    acceptanceObservedAt: utc.nullable(),
    mailServerDeliveryAt: utc.nullable(),
    hardBounceAt: utc.nullable(),
    transientBounceAt: utc.nullable(),
    undeterminedBounceAt: utc.nullable(),
    complaintAt: utc.nullable(),
  })
  .strict();

/** Safe internal identifiers only. Addresses, hashes, leases, raw provider and receipt IDs are excluded. */
export const notificationFeedbackItemSchema = z
  .object({
    sendId: z.uuid(),
    deliveryId: z.uuid(),
    eventId: z.uuid(),
    organizationId: z.uuid(),
    agreementId: z.uuid(),
    attempt: z.number().int().min(1).max(5),
    ordinal: z.number().int().min(0).max(2),
    startedAt: utc,
    smtp: z
      .object({
        attemptOutcome: z.enum(['ACCEPTED', 'RETRY_WAIT', 'DEAD_LETTER', 'OUTCOME_UNKNOWN']).nullable(),
        completedAt: utc.nullable(),
        currentDeliveryState: notificationDeliveryStateSchema,
      })
      .strict(),
    provider: providerSchema,
    observedAt: utc,
  })
  .strict()
  .superRefine((item, context) => {
    if ((item.smtp.attemptOutcome === null) !== (item.smtp.completedAt === null))
      context.addIssue({
        code: 'custom',
        path: ['smtp'],
        message: 'Original SMTP completion fields must agree',
      });
    if ((item.provider.state === 'OBSERVED') !== (item.provider.acceptanceObservedAt !== null))
      context.addIssue({
        code: 'custom',
        path: ['provider'],
        message: 'Provider evidence observation is required',
      });
    if (
      item.provider.state === 'NO_FEEDBACK' &&
      Object.entries(item.provider).some(([key, value]) => key !== 'state' && value !== null)
    )
      context.addIssue({
        code: 'custom',
        path: ['provider'],
        message: 'No-feedback rows must not imply provider facts',
      });
  });

export const notificationFeedbackMeanings = Object.freeze({
  smtp: 'Original SMTP attempt and current notification workflow are separate from provider evidence.',
  acceptance:
    'Authenticated provider feedback proves acceptance by the local observation time, not an exact SEND event time.',
  delivery: 'Provider-reported recipient mail-server delivery is not proof of inbox placement or readership.',
  missing: 'No correlated provider feedback observed is not proof that mail was not sent or delivered.',
  retry: 'Feedback does not rewrite SMTP history or authorize automatic retries of uncertain sends.',
} as const);

export const notificationFeedbackPageSchema = z
  .object({
    format: z.literal('exitbond.notification-provider-feedback.v1'),
    sampledAt: utc,
    observation: z.literal('CURRENT_DATABASE_READ_NOT_PROVIDER_RECEIPT_TIME'),
    items: z.array(notificationFeedbackItemSchema).max(100),
    nextCursor: z.uuid().nullable(),
    meanings: z
      .object({
        smtp: z.literal(notificationFeedbackMeanings.smtp),
        acceptance: z.literal(notificationFeedbackMeanings.acceptance),
        delivery: z.literal(notificationFeedbackMeanings.delivery),
        missing: z.literal(notificationFeedbackMeanings.missing),
        retry: z.literal(notificationFeedbackMeanings.retry),
      })
      .strict(),
  })
  .strict()
  .superRefine((page, context) => {
    if (new Set(page.items.map((item) => item.sendId)).size !== page.items.length)
      context.addIssue({ code: 'custom', path: ['items'], message: 'Duplicate send identifiers' });
    if (page.nextCursor !== null && page.items.at(-1)?.sendId !== page.nextCursor)
      context.addIssue({
        code: 'custom',
        path: ['nextCursor'],
        message: 'Cursor must bind the last returned send',
      });
    for (const [index, item] of page.items.entries()) {
      if (item.observedAt !== page.sampledAt)
        context.addIssue({
          code: 'custom',
          path: ['items', index, 'observedAt'],
          message: 'Read observation must match the page sample time',
        });
      if (index > 0 && page.items[index - 1]!.sendId.toLowerCase() >= item.sendId.toLowerCase())
        context.addIssue({
          code: 'custom',
          path: ['items', index, 'sendId'],
          message: 'Send cursor order must strictly increase',
        });
    }
  });

export type NotificationFeedbackItem = z.infer<typeof notificationFeedbackItemSchema>;
export type NotificationFeedbackPage = z.infer<typeof notificationFeedbackPageSchema>;
export type NotificationFeedbackQuery = z.infer<typeof notificationFeedbackQuerySchema>;

export function notificationFeedbackQueryString(input: Partial<NotificationFeedbackQuery> = {}): string {
  const query = notificationFeedbackQuerySchema.parse(input);
  const parameters = new URLSearchParams({ limit: String(query.limit) });
  if (query.cursor) parameters.set('cursor', query.cursor);
  if (query.agreementId) parameters.set('agreementId', query.agreementId);
  return parameters.toString();
}

/** The API, SDK and UI share scope and ordering checks, not a TypeScript cast of provider data. */
export function parseNotificationFeedbackPage(
  value: unknown,
  input: Partial<NotificationFeedbackQuery> = {},
): NotificationFeedbackPage {
  const query = notificationFeedbackQuerySchema.parse(input);
  const page = notificationFeedbackPageSchema.parse(value);
  if (
    page.items.length > query.limit ||
    page.items.some(
      (item) =>
        (query.cursor !== undefined && item.sendId.toLowerCase() <= query.cursor.toLowerCase()) ||
        (query.agreementId !== undefined &&
          item.agreementId.toLowerCase() !== query.agreementId.toLowerCase()),
    )
  )
    throw new Error('INVALID_NOTIFICATION_FEEDBACK_QUERY_BINDING');
  return page;
}
