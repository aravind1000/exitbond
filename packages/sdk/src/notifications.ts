import {
  type NotificationDeliveryPage,
  type NotificationDeliveryQuery,
  notificationDeliveryQueryString,
  parseNotificationDeliveryPage,
} from '../../domain/src/notification-delivery.ts';

export type {
  NotificationDelivery,
  NotificationDeliveryPage,
  NotificationDeliveryQuery,
} from '../../domain/src/notification-delivery.ts';

/** Session-only endpoint. A scoped API key cannot authorize personal notification history. */
export async function listNotificationDeliveries(
  request: (path: string) => Promise<unknown>,
  query: Partial<NotificationDeliveryQuery> = {},
): Promise<NotificationDeliveryPage> {
  const result = await request('/notification-deliveries?' + notificationDeliveryQueryString(query));
  try {
    return parseNotificationDeliveryPage(result, query);
  } catch {
    throw new Error('INVALID_NOTIFICATION_DELIVERY_RESPONSE');
  }
}
