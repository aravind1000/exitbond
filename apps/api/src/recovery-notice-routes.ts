import type { FastifyInstance } from 'fastify';
import type { Database } from '../../../packages/db/src/client.ts';
import {
  notificationDeliveryPageSchema,
  notificationDeliveryQuerySchema,
  parseNotificationDeliveryPage,
} from '../../../packages/domain/src/notification-delivery.ts';
import { ApiError, requireSession } from './auth.ts';
import type { NotificationDeliveryReader } from './notification-delivery-reader.ts';
import { jsonSchema } from './schemas.ts';
import { getIdentity } from './server.ts';

/** Absent reviewed capability is explicit503, never an empty successful history. */
export function installRecoveryNoticeRoutes(
  app: FastifyInstance,
  db: Database,
  reader?: NotificationDeliveryReader,
) {
  app.get(
    '/api/v1/notification-deliveries',
    {
      onSend: async (_request, reply, payload) => {
        reply
          .header('cache-control', 'private, no-store, max-age=0')
          .header('pragma', 'no-cache')
          .header('vary', 'Cookie, Authorization')
          .header('x-content-type-options', 'nosniff');
        return payload;
      },
      schema: {
        summary: 'Read your recovery email submission history; SMTP acceptance is not delivery',
        tags: ['Notifications'],
        security: [{ session: [] }],
        querystring: jsonSchema(notificationDeliveryQuerySchema),
        response: { 200: jsonSchema(notificationDeliveryPageSchema) },
      },
    },
    async (request, reply) => {
      reply.header('cache-control', 'private, no-store');
      const identity = getIdentity(request);
      requireSession(identity);
      const query = notificationDeliveryQuerySchema.parse(request.query);
      if (!reader || reader.database !== db)
        throw new ApiError(
          503,
          'NOTIFICATION_DELIVERY_UNAVAILABLE',
          'Recovery email delivery history is not enabled for this deployment.',
        );
      const result = await reader.read(identity, query);
      try {
        return parseNotificationDeliveryPage(result, query);
      } catch {
        throw new ApiError(
          503,
          'NOTIFICATION_STATE_UNAVAILABLE',
          'Notification delivery state could not be safely displayed.',
        );
      }
    },
  );
}
