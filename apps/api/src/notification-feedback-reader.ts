import type { Pool } from 'pg';
import { type Database, type Transaction, withPrincipal } from '../../../packages/db/src/client.ts';
import { assertSesFeedbackSchema } from '../../../packages/db/src/ses-feedback-schema.ts';
import {
  type NotificationFeedbackPage,
  type NotificationFeedbackQuery,
  notificationFeedbackMeanings,
  notificationFeedbackQuerySchema,
  parseNotificationFeedbackPage,
} from '../../../packages/domain/src/notification-feedback.ts';
import { ApiError, type Identity, requireSession } from './auth.ts';

export interface NotificationFeedbackReader {
  readonly database: Database;
  read(identity: Identity, query: NotificationFeedbackQuery): Promise<NotificationFeedbackPage>;
}
type ConnectionIdentity = {
  database: string;
  databaseId: string;
  address: string | null;
  port: number | null;
  started: Date;
  role: string;
  sessionRole: string;
  rolsuper: boolean;
  rolbypassrls: boolean;
};
type FeedbackRow = {
  sendId: string;
  deliveryId: string;
  eventId: string;
  organizationId: string;
  agreementId: string;
  attempt: number;
  ordinal: number;
  startedAt: Date;
  smtpCompletedAt: Date | null;
  smtpOutcome: string | null;
  currentDeliveryState: string;
  feedbackSendId: string | null;
  acceptanceObservedAt: Date | null;
  mailServerDeliveryAt: Date | null;
  hardBounceAt: Date | null;
  transientBounceAt: Date | null;
  undeterminedBounceAt: Date | null;
  complaintAt: Date | null;
};

/** Requires future reviewed038 history; never discovers, applies or activates a candidate migration. */
export async function future038NotificationFeedbackReader(
  db: Database,
  catalogPool: Pool,
): Promise<NotificationFeedbackReader> {
  async function assertBinding(connection: Database | Transaction) {
    await assertSesFeedbackSchema(catalogPool, 'exitbond_app');
    const [catalog] = (
      await catalogPool.query<ConnectionIdentity>(
        `SELECT current_database() AS database,d.oid::text AS "databaseId",inet_server_addr()::text AS address,
       inet_server_port() AS port,pg_postmaster_start_time() AS started,current_user AS role,session_user AS "sessionRole",r.rolsuper,r.rolbypassrls
       FROM pg_database d CROSS JOIN pg_roles r WHERE d.datname=current_database() AND r.rolname=current_user`,
      )
    ).rows;
    const [application] = await connection.$queryRaw<ConnectionIdentity[]>`
      SELECT current_database() AS database,d.oid::text AS "databaseId",inet_server_addr()::text AS address,
      inet_server_port() AS port,pg_postmaster_start_time() AS started,current_user AS role,session_user AS "sessionRole",r.rolsuper,r.rolbypassrls
      FROM pg_database d CROSS JOIN pg_roles r WHERE d.datname=current_database() AND r.rolname=current_user`;
    if (
      !catalog ||
      !application ||
      !catalog.address ||
      !application.address ||
      catalog.port === null ||
      catalog.database !== application.database ||
      catalog.databaseId !== application.databaseId ||
      catalog.address !== application.address ||
      catalog.port !== application.port ||
      catalog.started.toISOString() !== application.started.toISOString() ||
      catalog.role !== 'exitbond_app' ||
      application.role !== 'exitbond_app' ||
      catalog.sessionRole !== 'exitbond_app' ||
      application.sessionRole !== 'exitbond_app' ||
      catalog.rolsuper ||
      catalog.rolbypassrls ||
      application.rolsuper ||
      application.rolbypassrls
    )
      throw new Error('NOTIFICATION_FEEDBACK_DATABASE_BINDING_REQUIRED');
  }
  await assertBinding(db);
  return {
    database: db,
    async read(identity, input) {
      requireSession(identity);
      const query = notificationFeedbackQuerySchema.parse(input);
      return withPrincipal(db, identity.userId, async (tx) => {
        // Check the actual transaction connection, not just a previously inspected Prisma pool connection.
        try {
          await assertBinding(tx);
        } catch {
          throw new ApiError(
            503,
            'NOTIFICATION_FEEDBACK_SCHEMA_UNAVAILABLE',
            'Provider feedback history is unavailable for this deployment.',
          );
        }
        const rows = await tx.$queryRaw<FeedbackRow[]>`
          SELECT s.id AS "sendId",s.delivery_id AS "deliveryId",d.event_id AS "eventId",
            d.organization_id AS "organizationId",e.agreement_id AS "agreementId",s.attempt,d.ordinal,
            s.started_at AS "startedAt",s.smtp_completed_at AS "smtpCompletedAt",s.smtp_outcome AS "smtpOutcome",
            d.state AS "currentDeliveryState",f.send_id AS "feedbackSendId",
            f.provider_acceptance_observed_at AS "acceptanceObservedAt",f.mail_server_delivery_at AS "mailServerDeliveryAt",
            f.hard_bounce_at AS "hardBounceAt",f.transient_bounce_at AS "transientBounceAt",
            f.undetermined_bounce_at AS "undeterminedBounceAt",f.complaint_at AS "complaintAt"
          FROM notification_ses_sends s JOIN recovery_notice_deliveries d ON d.id=s.delivery_id
          JOIN recovery_notice_events e ON e.id=d.event_id
          LEFT JOIN notification_ses_feedback f ON f.send_id=s.id
          WHERE e.event_type IN('recovery.export_failed','recovery.verification_failed') AND s.user_id=${identity.userId}::uuid AND d.user_id=${identity.userId}::uuid
            AND eb.notification_event_owner(d.event_id,${identity.userId}::uuid)
            AND (${query.cursor ?? null}::uuid IS NULL OR s.id>${query.cursor ?? null}::uuid)
            AND (${query.agreementId ?? null}::uuid IS NULL OR e.agreement_id=${query.agreementId ?? null}::uuid)
          ORDER BY s.id LIMIT ${query.limit + 1}`;
        const sampledAt = new Date().toISOString();
        try {
          return parseNotificationFeedbackPage(
            {
              format: 'exitbond.notification-provider-feedback.v1',
              sampledAt,
              observation: 'CURRENT_DATABASE_READ_NOT_PROVIDER_RECEIPT_TIME',
              items: rows.slice(0, query.limit).map((row) => ({
                sendId: row.sendId,
                deliveryId: row.deliveryId,
                eventId: row.eventId,
                organizationId: row.organizationId,
                agreementId: row.agreementId,
                attempt: row.attempt,
                ordinal: row.ordinal,
                startedAt: row.startedAt.toISOString(),
                smtp: {
                  attemptOutcome: row.smtpOutcome,
                  completedAt: row.smtpCompletedAt?.toISOString() ?? null,
                  currentDeliveryState: row.currentDeliveryState,
                },
                provider: {
                  state: row.feedbackSendId === null ? 'NO_FEEDBACK' : 'OBSERVED',
                  acceptanceObservedAt: row.acceptanceObservedAt?.toISOString() ?? null,
                  mailServerDeliveryAt: row.mailServerDeliveryAt?.toISOString() ?? null,
                  hardBounceAt: row.hardBounceAt?.toISOString() ?? null,
                  transientBounceAt: row.transientBounceAt?.toISOString() ?? null,
                  undeterminedBounceAt: row.undeterminedBounceAt?.toISOString() ?? null,
                  complaintAt: row.complaintAt?.toISOString() ?? null,
                },
                observedAt: sampledAt,
              })),
              nextCursor: rows.length > query.limit ? (rows[query.limit - 1]?.sendId ?? null) : null,
              meanings: notificationFeedbackMeanings,
            },
            query,
          );
        } catch {
          throw new ApiError(
            503,
            'NOTIFICATION_FEEDBACK_STATE_UNAVAILABLE',
            'Provider feedback history could not be safely displayed.',
          );
        }
      });
    },
  };
}
