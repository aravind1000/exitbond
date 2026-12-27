import { z } from 'zod';

/** SMTP submission state is distinct from provider feedback and recipient readership. */
export const notificationDeliveryStateSchema = z.enum([
  'QUEUED',
  'LEASED',
  'SENDING',
  'ACCEPTED',
  'RETRY_WAIT',
  'OUTCOME_UNKNOWN',
  'DEAD_LETTER',
  'BLOCKED',
  'SUPPRESSED',
  'CANCELLED',
]);
export const notificationDeliveryQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z.uuid().optional(),
    agreementId: z.uuid().optional(),
  })
  .strict();
export const notificationDeliverySchema = z
  .object({
    id: z.uuid(),
    eventId: z.uuid(),
    organizationId: z.uuid(),
    agreementId: z.uuid(),
    ordinal: z.number().int().min(0).max(2),
    state: notificationDeliveryStateSchema,
    attempts: z.number().int().min(0).max(5),
    errorCode: z
      .string()
      .regex(/^[A-Z_]{3,80}$/)
      .nullable(),
    acceptedAt: z.iso.datetime().nullable(),
    availableAt: z.iso.datetime(),
    eventType: z.enum(['recovery.export_failed', 'recovery.verification_failed']),
    observedAt: z.iso.datetime(),
  })
  .strict();
export const notificationDeliveryPageSchema = z
  .object({
    format: z.literal('exitbond.notification-deliveries.v1'),
    sampledAt: z.iso.datetime(),
    items: z.array(notificationDeliverySchema).max(100),
    nextCursor: z.uuid().nullable(),
    provider: z
      .object({
        mode: z.enum(['UNCONFIGURED', 'LOCAL_CAPTURE', 'SES']),
        configured: z.boolean(),
        observation: z.literal('SERVER_CONFIGURATION_ONLY'),
      })
      .strict(),
    queuedMeaning: z.string().min(1).max(200),
    acceptedMeaning: z.string().min(1).max(200),
    unknownPolicy: z.string().min(1).max(200),
  })
  .strict()
  .superRefine((page, context) => {
    if (page.provider.configured !== (page.provider.mode !== 'UNCONFIGURED'))
      context.addIssue({
        code: 'custom',
        path: ['provider'],
        message: 'Inconsistent provider configuration',
      });
    if (new Set(page.items.map((item) => item.id)).size !== page.items.length)
      context.addIssue({ code: 'custom', path: ['items'], message: 'Duplicate delivery identifiers' });
    if (page.nextCursor !== null && page.items.at(-1)?.id !== page.nextCursor)
      context.addIssue({
        code: 'custom',
        path: ['nextCursor'],
        message: 'Cursor must bind the last returned delivery',
      });
    for (const [index, item] of page.items.entries()) {
      if ((item.state === 'ACCEPTED') !== (item.acceptedAt !== null))
        context.addIssue({
          code: 'custom',
          path: ['items', index, 'acceptedAt'],
          message: 'Invalid SMTP acceptance state',
        });
      if (index > 0 && page.items[index - 1]!.id.toLowerCase() >= item.id.toLowerCase())
        context.addIssue({
          code: 'custom',
          path: ['items', index, 'id'],
          message: 'Delivery cursor order must strictly increase',
        });
    }
  });
export type NotificationDelivery = z.infer<typeof notificationDeliverySchema>;
export type NotificationDeliveryPage = z.infer<typeof notificationDeliveryPageSchema>;
export type NotificationDeliveryQuery = z.infer<typeof notificationDeliveryQuerySchema>;
export type NotificationProviderMode = NotificationDeliveryPage['provider']['mode'];

export function notificationDeliveryQueryString(input: Partial<NotificationDeliveryQuery> = {}) {
  const query = notificationDeliveryQuerySchema.parse(input);
  const params = new URLSearchParams({ limit: String(query.limit) });
  if (query.cursor) params.set('cursor', query.cursor);
  if (query.agreementId) params.set('agreementId', query.agreementId);
  return params.toString();
}

export function parseNotificationDeliveryPage(
  value: unknown,
  input: Partial<NotificationDeliveryQuery> = {},
): NotificationDeliveryPage {
  const query = notificationDeliveryQuerySchema.parse(input);
  const page = notificationDeliveryPageSchema.parse(value);
  if (
    page.items.length > query.limit ||
    page.items.some(
      (item) =>
        (query.cursor !== undefined && item.id.toLowerCase() <= query.cursor.toLowerCase()) ||
        (query.agreementId !== undefined &&
          item.agreementId.toLowerCase() !== query.agreementId.toLowerCase()),
    )
  )
    throw new Error('INVALID_NOTIFICATION_DELIVERY_QUERY_BINDING');
  return page;
}
