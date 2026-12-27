import type { Pool } from 'pg';
import { type Database, type Transaction, withPrincipal } from '../../../packages/db/src/client.ts';
import {
  type GeneralNotificationPage,
  type GeneralNotificationPreferences,
  type GeneralNotificationQuery,
  generalNotificationPreferencesSchema,
  generalNotificationQuerySchema,
  parseGeneralNotificationPage,
} from '../../../packages/domain/src/general-notifications.ts';
import { ApiError, type Identity, requireSession } from './auth.ts';

export interface GeneralNotifications {
  readonly database: Database;
  read(identity: Identity, query: GeneralNotificationQuery): Promise<GeneralNotificationPage>;
  preferences(identity: Identity): Promise<GeneralNotificationPreferences>;
  updatePreferences(
    identity: Identity,
    input: GeneralNotificationPreferences,
  ): Promise<GeneralNotificationPreferences>;
}
/** The operations runtime supplies exact schema and actual transaction database binding. */
export async function createGeneralNotifications(
  db: Database,
  _pool: Pool,
  assertBinding: (connection: Database | Transaction) => Promise<void>,
  provider: 'UNCONFIGURED' | 'SES' = 'UNCONFIGURED',
): Promise<GeneralNotifications> {
  await assertBinding(db);
  async function authorized<T>(identity: Identity, action: (tx: Transaction) => Promise<T>): Promise<T> {
    requireSession(identity);
    return withPrincipal(db, identity.userId, async (tx) => {
      await assertBinding(tx);
      async function sessionCurrent() {
        const [session] = await tx.$queryRaw<
          { ok: boolean }[]
        >`SELECT eb.general_notification_session(${identity.sessionId ?? null}::uuid) AS ok`;
        if (!session?.ok) throw new ApiError(401, 'SESSION_REVOKED', 'A current session is required.');
      }
      await sessionCurrent();
      const result = await action(tx);
      await sessionCurrent();
      return result;
    });
  }
  async function preferences(tx: Transaction): Promise<GeneralNotificationPreferences> {
    const [row] = await tx.$queryRaw<
      { value: unknown }[]
    >`SELECT eb.general_notification_preferences() AS value`;
    return generalNotificationPreferencesSchema.parse(row?.value);
  }
  return {
    database: db,
    async preferences(identity) {
      return authorized(identity, preferences);
    },
    async updatePreferences(identity, input) {
      const value = generalNotificationPreferencesSchema.parse(input);
      return authorized(identity, async (tx) => {
        await tx.$executeRaw`SELECT eb.update_general_notification_preferences(${JSON.stringify(value)}::jsonb)`;
        return preferences(tx);
      });
    },
    async read(identity, input) {
      const query = generalNotificationQuerySchema.parse(input);
      return authorized(identity, async (tx) => {
        const rows = await tx.$queryRaw<
          Array<{
            id: string;
            eventId: string;
            organizationId: string | null;
            resourceId: string;
            resourceType: string;
            eventType: string;
            observedAt: Date;
            deadlineAt: Date | null;
            ordinal: number;
            state: string;
            attempts: number;
            errorCode: string | null;
            acceptedAt: Date | null;
            availableAt: Date;
            feedback: unknown;
          }>
        >`
          SELECT d.id,d.event_id AS "eventId",d.organization_id AS "organizationId",e.resource_id AS "resourceId",e.resource_type AS "resourceType",e.event_type AS "eventType",e.occurred_at AS "observedAt",e.deadline_at AS "deadlineAt",d.ordinal,d.state,d.attempts,d.error_code AS "errorCode",d.accepted_at AS "acceptedAt",d.available_at AS "availableAt",
          CASE WHEN f.send_id IS NULL THEN NULL ELSE jsonb_build_object('acceptanceObservedAt',to_char(f.provider_acceptance_observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'mailServerDeliveryAt',to_char(f.mail_server_delivery_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'hardBounceAt',to_char(f.hard_bounce_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'transientBounceAt',to_char(f.transient_bounce_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'undeterminedBounceAt',to_char(f.undetermined_bounce_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'complaintAt',to_char(f.complaint_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) END AS feedback
          FROM recovery_notice_deliveries d JOIN recovery_notice_events e ON e.id=d.event_id
          LEFT JOIN LATERAL(SELECT s.id FROM notification_ses_sends s WHERE s.delivery_id=d.id ORDER BY s.attempt DESC LIMIT 1) latest ON true
          LEFT JOIN notification_ses_feedback f ON f.send_id=latest.id
          WHERE d.user_id=${identity.userId}::uuid AND eb.notification_event_owner(e.id,${identity.userId}::uuid) AND (${query.cursor ?? null}::uuid IS NULL OR d.id>${query.cursor ?? null}::uuid)
          ORDER BY d.id LIMIT ${query.limit + 1}`;
        return parseGeneralNotificationPage(
          {
            format: 'exitbond.general-notifications.v1',
            sampledAt: new Date().toISOString(),
            provider,
            items: rows.slice(0, query.limit).map((row) => ({
              ...row,
              observedAt: row.observedAt.toISOString(),
              deadlineAt: row.deadlineAt?.toISOString() ?? null,
              acceptedAt: row.acceptedAt?.toISOString() ?? null,
              availableAt: row.availableAt.toISOString(),
            })),
            nextCursor: rows.length > query.limit ? rows[query.limit - 1]!.id : null,
          },
          query,
        );
      });
    },
  };
}
