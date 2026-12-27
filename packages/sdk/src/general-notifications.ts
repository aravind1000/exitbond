import {
  type GeneralNotificationPreferences,
  type GeneralNotificationQuery,
  generalNotificationPreferencesSchema,
  generalNotificationQuerySchema,
  parseGeneralNotificationPage,
} from '../../domain/src/general-notifications.ts';

export type {
  GeneralNotificationPage,
  GeneralNotificationPreferences,
  GeneralNotificationQuery,
} from '../../domain/src/general-notifications.ts';

type Request = (path: string, init?: { method?: string; body?: unknown }) => Promise<unknown>;
/** Human session APIs; the enclosing SDK supplies the existing CSRF header. */
export class GeneralNotificationOperations {
  constructor(private readonly request: Request) {}
  async deliveries(input: Partial<GeneralNotificationQuery> = {}) {
    const query = generalNotificationQuerySchema.parse(input),
      parameters = new URLSearchParams({ limit: String(query.limit) });
    if (query.cursor) parameters.set('cursor', query.cursor);
    return parseGeneralNotificationPage(
      await this.request('/general-notification-deliveries?' + parameters),
      query,
    );
  }
  async preferences() {
    return generalNotificationPreferencesSchema.parse(
      await this.request('/general-notification-preferences'),
    );
  }
  async updatePreferences(value: GeneralNotificationPreferences) {
    const body = generalNotificationPreferencesSchema.parse(value);
    return generalNotificationPreferencesSchema.parse(
      await this.request('/general-notification-preferences', { method: 'POST', body }),
    );
  }
}
