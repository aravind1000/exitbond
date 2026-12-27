import type { FastifyInstance } from 'fastify';
import type { Database } from '../../../packages/db/src/client.ts';
import {
  generalNotificationPageSchema,
  generalNotificationPreferencesSchema,
  generalNotificationQuerySchema,
} from '../../../packages/domain/src/general-notifications.ts';
import { ApiError, requireSession } from './auth.ts';
import type { GeneralNotifications } from './general-notification-reader.ts';
import { jsonSchema } from './schemas.ts';
import { getIdentity } from './server.ts';
export function installGeneralNotificationRoutes(
  app: FastifyInstance,
  db: Database,
  capability?: GeneralNotifications,
) {
  const available = () => {
    if (!capability || capability.database !== db)
      throw new ApiError(
        503,
        'GENERAL_NOTIFICATIONS_UNAVAILABLE',
        'General notifications are unavailable for this deployment.',
      );
    return capability;
  };
  const headers = {
    onSend: async (_request: unknown, reply: import('fastify').FastifyReply, payload: unknown) => {
      reply
        .header('cache-control', 'private, no-store, max-age=0')
        .header('vary', 'Cookie, Authorization')
        .header('x-content-type-options', 'nosniff');
      return payload;
    },
  };
  app.get(
    '/api/v1/general-notification-deliveries',
    {
      ...headers,
      schema: {
        tags: ['Notifications'],
        security: [{ session: [] }],
        summary: 'Your private service email submission states; acceptance is not mailbox delivery',
        querystring: jsonSchema(generalNotificationQuerySchema),
        response: { 200: jsonSchema(generalNotificationPageSchema) },
      },
    },
    async (request) => {
      const identity = getIdentity(request);
      requireSession(identity);
      return available().read(identity, generalNotificationQuerySchema.parse(request.query));
    },
  );
  app.get(
    '/api/v1/general-notification-preferences',
    {
      ...headers,
      schema: {
        tags: ['Notifications'],
        security: [{ session: [] }],
        response: { 200: jsonSchema(generalNotificationPreferencesSchema) },
      },
    },
    async (request) => {
      const identity = getIdentity(request);
      requireSession(identity);
      return available().preferences(identity);
    },
  );
  app.post(
    '/api/v1/general-notification-preferences',
    {
      ...headers,
      schema: {
        tags: ['Notifications'],
        security: [{ session: [] }],
        body: jsonSchema(generalNotificationPreferencesSchema),
        response: { 200: jsonSchema(generalNotificationPreferencesSchema) },
      },
    },
    async (request) => {
      const identity = getIdentity(request);
      requireSession(identity);
      return available().updatePreferences(
        identity,
        generalNotificationPreferencesSchema.parse(request.body),
      );
    },
  );
}
