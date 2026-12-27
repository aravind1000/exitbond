import {
  type NotificationFeedbackPage,
  type NotificationFeedbackQuery,
  notificationFeedbackQueryString,
  parseNotificationFeedbackPage,
} from '../../domain/src/notification-feedback.ts';

export type {
  NotificationFeedbackItem,
  NotificationFeedbackPage,
  NotificationFeedbackQuery,
} from '../../domain/src/notification-feedback.ts';

/** Session-only, one bounded page. No API-key fallback, provider retry or automatic pagination. */
export async function listNotificationProviderFeedback(
  request: (path: string) => Promise<unknown>,
  query: Partial<NotificationFeedbackQuery> = {},
): Promise<NotificationFeedbackPage> {
  const result = await request('/notification-provider-feedback?' + notificationFeedbackQueryString(query));
  try {
    return parseNotificationFeedbackPage(result, query);
  } catch {
    throw new Error('INVALID_NOTIFICATION_FEEDBACK_RESPONSE');
  }
}
