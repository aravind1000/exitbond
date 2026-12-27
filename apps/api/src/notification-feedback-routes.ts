import type { FastifyInstance } from 'fastify';
import type { Database } from '../../../packages/db/src/client.ts';
import {
  notificationFeedbackPageSchema,
  notificationFeedbackQuerySchema,
  parseNotificationFeedbackPage,
} from '../../../packages/domain/src/notification-feedback.ts';
import { ApiError, requireSession } from './auth.ts';
import type { NotificationFeedbackReader } from './notification-feedback-reader.ts';
import { jsonSchema } from './schemas.ts';
import { getIdentity } from './server.ts';

/** Optional capability; an unavailable future schema never becomes an empty successful history. */
export function installNotificationFeedbackRoutes(
  app: FastifyInstance,
  db: Database,
  reader?: NotificationFeedbackReader,
): void {
  app.get(
    '/api/v1/notification-provider-feedback',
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
        description:
          'Session-only, own-user/current agreement-owner SES attempt and provider feedback history. Provider mail-server delivery is not mailbox placement or readership; no retry is authorized.',
        querystring: jsonSchema(notificationFeedbackQuerySchema),
        response: { 200: jsonSchema(notificationFeedbackPageSchema) },
      },
    },
    async (request) => {
      const identity = getIdentity(request);
      requireSession(identity);
      const query = notificationFeedbackQuerySchema.parse(request.query);
      if (!reader)
        throw new ApiError(
          503,
          'NOTIFICATION_FEEDBACK_UNAVAILABLE',
          'Provider feedback history is not configured for this deployment.',
        );
      if (reader.database !== db)
        throw new ApiError(
          503,
          'NOTIFICATION_FEEDBACK_SCHEMA_UNAVAILABLE',
          'Provider feedback history is unavailable for this deployment.',
        );
      const result = await reader.read(identity, query);
      try {
        return parseNotificationFeedbackPage(result, query);
      } catch {
        throw new ApiError(
          503,
          'NOTIFICATION_FEEDBACK_STATE_UNAVAILABLE',
          'Provider feedback history could not be safely displayed.',
        );
      }
    },
  );
}
