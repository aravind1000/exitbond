import type { Pool } from 'pg';
import { type Database, type Transaction, withPrincipal } from '../../../packages/db/src/client.ts';
import { assertNotificationCandidate } from '../../../packages/db/src/notification-candidate.ts';
import {
  type NotificationDeliveryPage,
  type NotificationDeliveryQuery,
  type NotificationProviderMode,
  notificationDeliveryQuerySchema,
  parseNotificationDeliveryPage,
} from '../../../packages/domain/src/notification-delivery.ts';
import { ApiError, type Identity, requireSession } from './auth.ts';
import { assertFutureNotificationBinding } from './notification-database-binding.ts';

export interface NotificationDeliveryReader {
  readonly database: Database;
  read(identity: Identity, query: NotificationDeliveryQuery): Promise<NotificationDeliveryPage>;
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

/** Explicit candidate-only dependency, not discovery, schema activation, or a permission flag. */
export async function candidate037NotificationReader(
  db: Database,
  catalogPool: Pool,
  provider: NotificationProviderMode = 'UNCONFIGURED',
): Promise<NotificationDeliveryReader> {
  async function assertBinding(connection: Database | Transaction) {
    await assertNotificationCandidate(catalogPool);
    const target = (
      await catalogPool.query<ConnectionIdentity>(
        `SELECT current_database() AS database,d.oid::text AS "databaseId",inet_server_addr()::text AS address,
       inet_server_port() AS port,pg_postmaster_start_time() AS started,current_user AS role,session_user AS "sessionRole",r.rolsuper,r.rolbypassrls
       FROM pg_database d CROSS JOIN pg_roles r WHERE d.datname=current_database() AND r.rolname=current_user`,
      )
    ).rows[0];
    const [application] = await connection.$queryRaw<ConnectionIdentity[]>`
      SELECT current_database() AS database,d.oid::text AS "databaseId",inet_server_addr()::text AS address,
      inet_server_port() AS port,pg_postmaster_start_time() AS started,current_user AS role,session_user AS "sessionRole",r.rolsuper,r.rolbypassrls
      FROM pg_database d CROSS JOIN pg_roles r WHERE d.datname=current_database() AND r.rolname=current_user`;
    if (
      !target ||
      !application ||
      !target.address ||
      !application.address ||
      target.port === null ||
      application.database !== target.database ||
      application.databaseId !== target.databaseId ||
      application.address !== target.address ||
      application.port !== target.port ||
      application.started.toISOString() !== target.started.toISOString() ||
      target.role !== 'exitbond_app' ||
      application.role !== 'exitbond_app' ||
      target.sessionRole !== 'exitbond_app' ||
      application.sessionRole !== 'exitbond_app' ||
      target.rolsuper ||
      target.rolbypassrls ||
      application.rolsuper ||
      application.rolbypassrls
    )
      throw new Error('NOTIFICATION_READER_DATABASE_BINDING_REQUIRED');
  }
  return createNotificationReader(db, assertBinding, provider);
}

/** No candidate-database bypass: full startup history is separately required by runtime composition. */
export async function future038NotificationReader(
  db: Database,
  catalogPool: Pool,
  provider: 'UNCONFIGURED' | 'SES' = 'UNCONFIGURED',
): Promise<NotificationDeliveryReader> {
  return createNotificationReader(
    db,
    (connection) => assertFutureNotificationBinding(connection, catalogPool),
    provider,
  );
}

async function createNotificationReader(
  db: Database,
  assertBinding: (connection: Database | Transaction) => Promise<void>,
  provider: NotificationProviderMode,
): Promise<NotificationDeliveryReader> {
  await assertBinding(db);
  return {
    database: db,
    async read(identity, input) {
      requireSession(identity);
      const query = notificationDeliveryQuerySchema.parse(input);
      return withPrincipal(db, identity.userId, async (tx) => {
        // Check the actual request transaction, not a different previously observed pool connection.
        try {
          await assertBinding(tx);
        } catch {
          throw new ApiError(
            503,
            'NOTIFICATION_SCHEMA_UNAVAILABLE',
            'Notification delivery history is unavailable for this deployment.',
          );
        }
        const rows = await tx.$queryRaw<
          Array<{
            id: string;
            eventId: string;
            organizationId: string;
            agreementId: string;
            ordinal: number;
            state: string;
            attempts: number;
            errorCode: string | null;
            acceptedAt: Date | null;
            availableAt: Date;
            eventType: string;
            observedAt: Date;
          }>
        >`SELECT d.id,d.event_id AS "eventId",d.organization_id AS "organizationId",d.ordinal,d.state,d.attempts,d.error_code AS "errorCode",d.accepted_at AS "acceptedAt",d.available_at AS "availableAt",e.agreement_id AS "agreementId",e.event_type AS "eventType",e.occurred_at AS "observedAt" FROM recovery_notice_deliveries d JOIN recovery_notice_events e ON e.id=d.event_id WHERE e.event_type IN('recovery.export_failed','recovery.verification_failed') AND d.user_id=${identity.userId}::uuid AND eb.notification_event_owner(d.event_id,${identity.userId}::uuid) AND (${query.cursor ?? null}::uuid IS NULL OR d.id>${query.cursor ?? null}::uuid) AND (${query.agreementId ?? null}::uuid IS NULL OR e.agreement_id=${query.agreementId ?? null}::uuid) ORDER BY d.id LIMIT ${query.limit + 1}`;
        const value = {
          format: 'exitbond.notification-deliveries.v1',
          sampledAt: new Date().toISOString(),
          items: rows.slice(0, query.limit).map((row) => ({
            ...row,
            acceptedAt: row.acceptedAt?.toISOString() ?? null,
            availableAt: row.availableAt.toISOString(),
            observedAt: row.observedAt.toISOString(),
          })),
          nextCursor: rows.length > query.limit ? (rows[query.limit - 1]?.id ?? null) : null,
          provider: {
            mode: provider,
            configured: provider !== 'UNCONFIGURED',
            observation: 'SERVER_CONFIGURATION_ONLY',
          },
          queuedMeaning:
            provider === 'UNCONFIGURED'
              ? 'Awaiting configured provider; not sent'
              : 'Waiting for worker attempt; not sent',
          acceptedMeaning: 'Accepted by configured SMTP transport, not proof of mailbox delivery',
          unknownPolicy: 'No automatic retry after unknown acceptance; provider reconciliation is required',
        };
        try {
          return parseNotificationDeliveryPage(value, query);
        } catch {
          throw new ApiError(
            503,
            'NOTIFICATION_STATE_UNAVAILABLE',
            'Notification delivery state could not be safely displayed.',
          );
        }
      });
    },
  };
}
