import type { Pool } from 'pg';
import type { Database, Transaction } from '../../../packages/db/src/client.ts';
import { assertSesFeedbackSchema } from '../../../packages/db/src/ses-feedback-schema.ts';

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

/** Inspect the actual Prisma transaction, not a previously inspected pool connection. */
export async function assertFutureNotificationBinding(connection: Database | Transaction, catalogPool: Pool) {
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
    throw Error('NOTIFICATION_DATABASE_BINDING_REQUIRED');
}
