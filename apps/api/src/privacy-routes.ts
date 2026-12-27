import type { FastifyInstance, FastifyRequest } from 'fastify';
import { type Database, type Transaction, withPrincipal } from '../../../packages/db/src/client.ts';
import {
  ACCOUNT_EXPORT_RESPONSE_BYTES,
  ACCOUNT_EXPORT_ROW_BYTES,
  accountExportCursor,
  accountExportLimitations,
  accountExportQuery,
  parseAccountDataExportPage,
  readAccountExportCursor,
} from '../../../packages/domain/src/privacy.ts';
import { ApiError, digest, type Identity, requireSession, requireStepUp } from './auth.ts';
import type { PrivacyReviewCapability } from './privacy-review-routes.ts';
import { jsonSchema, pagination, uuid } from './schemas.ts';
import { getIdentity } from './server.ts';

export async function requireCurrentPrivacySession(
  tx: Transaction,
  request: FastifyRequest,
  identity: Identity,
) {
  const rows = await tx.$queryRaw<
    Array<{ session_id: string; user_id: string; mfa: boolean; auth_time: Date }>
  >`SELECT session_id,user_id,mfa,auth_time FROM eb.lookup_session(${digest(request.cookies.eb_session ?? '')})`;
  if (!rows[0] || rows[0].session_id !== identity.sessionId || rows[0].user_id !== identity.userId)
    throw new ApiError(401, 'UNAUTHORIZED', 'Sign in again');
  requireStepUp({ ...identity, mfa: rows[0].mfa, authTime: rows[0].auth_time });
}
// All projections are explicit allowlists. No token hashes, identity subjects, provider secrets or opaque JSON blobs.
const queries = {
  profile: `SELECT id,jsonb_build_object('id',id,'email',email,'disabled',disabled,'createdAt',created_at) AS item FROM users WHERE id=$1::uuid`,
  memberships: `SELECT organization_id AS id,jsonb_build_object('id',organization_id,'role',role,'revokedAt',revoked_at) AS item FROM memberships WHERE user_id=$1::uuid`,
  apiKeys: `SELECT id,jsonb_build_object('id',id,'organizationId',organization_id,'name',name,'scopes',scopes,'createdAt',created_at,'expiresAt',expires_at,'revokedAt',revoked_at,'lastUsedAt',last_used_at) AS item FROM api_keys WHERE user_id=$1::uuid`,
  sessions: `SELECT id,jsonb_build_object('id',id,'userAgent',user_agent,'createdAt',created_at,'expiresAt',expires_at,'revokedAt',revoked_at) AS item FROM eb.list_sessions() WHERE $1::uuid=eb.user_id()`,
  preferences: `SELECT user_id AS id,jsonb_build_object('id',user_id,'optionalEmail',optional_email,'recoveryReminders',recovery_reminders,'updatedAt',updated_at) AS item FROM notification_preferences WHERE user_id=$1::uuid`,
  privacyRequests: `SELECT id,jsonb_build_object('id',id,'organizationId',organization_id,'kind',kind,'state',state,'reason',reason,'createdAt',created_at) AS item FROM privacy_requests WHERE requested_by=$1::uuid`,
  notifications: `SELECT id,jsonb_build_object('id',id,'category',category,'resourceType',resource_type,'resourceId',resource_id,'messageKey',message_key,'createdAt',created_at,'readAt',read_at) AS item FROM user_notifications WHERE user_id=$1::uuid`,
  deletionRequests: `SELECT id,jsonb_build_object('id',id,'state',state,'requestedAt',requested_at,'completedAt',completed_at) AS item FROM account_deletion_requests WHERE user_id=$1::uuid`,
} as const;
const privateResponse = {
  onSend: async (_request: FastifyRequest, reply: import('fastify').FastifyReply, payload: unknown) => {
    reply
      .header('cache-control', 'private, no-store, max-age=0')
      .header('pragma', 'no-cache')
      .header('vary', 'Cookie, Authorization')
      .header('x-content-type-options', 'nosniff');
    return payload;
  },
};

/** Current035 read paths; no privacy state, access grant or approval is mutated. */
export function installPrivacyRoutes(
  app: FastifyInstance,
  db: Database,
  capability?: PrivacyReviewCapability,
): void {
  if (capability && capability.database !== db) throw Error('PRIVACY_DATABASE_BINDING_MISMATCH');
  app.get(
    '/api/v1/account/data-export',
    {
      ...privateResponse,
      schema: {
        querystring: jsonSchema(accountExportQuery),
        description:
          'One bounded, current-authorized account metadata page. Fresh MFA required. This is not full privacy-request fulfillment; sessions are limited to the existing latest100 projection.',
      },
    },
    async (request, reply) => {
      const identity = getIdentity(request);
      requireStepUp(identity);
      const query = accountExportQuery.parse(request.query);
      let after: string | null = null;
      try {
        after = query.cursor ? readAccountExportCursor(query.cursor, identity.userId, query.section) : null;
      } catch {
        throw new ApiError(
          400,
          'INVALID_ACCOUNT_EXPORT_CURSOR',
          'Use a cursor from this account and section',
        );
      }
      const page = await withPrincipal(db, identity.userId, async (tx) => {
        if (capability) await capability.assertBinding(tx);
        await requireCurrentPrivacySession(tx, request, identity);
        const projection =
          capability && query.section === 'preferences'
            ? `SELECT user_id AS id,jsonb_build_object('id',user_id,'optionalEmail',optional_email,'recoveryReminders',recovery_reminders,'updatedAt',updated_at,'categoryPreferences',categories) AS item FROM notification_preferences WHERE user_id=$1::uuid`
            : queries[query.section];
        const rows = await tx.$queryRawUnsafe<Array<{ id: string; item: unknown | null }>>(
          `SELECT id,CASE WHEN octet_length(item::text)<=$4 THEN item ELSE NULL END AS item FROM (${projection}) AS records WHERE ($2::uuid IS NULL OR id>$2::uuid) ORDER BY id LIMIT $3`,
          identity.userId,
          after,
          query.limit + 1,
          ACCOUNT_EXPORT_ROW_BYTES,
        );
        const items: unknown[] = [];
        let bytes = 0;
        for (const row of rows.slice(0, query.limit)) {
          if (row.item === null) {
            if (items.length) break;
            throw new ApiError(
              413,
              'ACCOUNT_EXPORT_ROW_TOO_LARGE',
              'This record exceeds the export bound. No record was skipped; request a reviewed export.',
            );
          }
          const size = Buffer.byteLength(JSON.stringify(row.item));
          if (bytes + size > ACCOUNT_EXPORT_RESPONSE_BYTES - 8192) break;
          items.push(row.item);
          bytes += size;
        }
        if (capability)
          await tx.$executeRaw`SELECT eb.audit_account_export(${identity.sessionId}::uuid,${query.section},${after}::uuid,${items.length})`;
        await requireCurrentPrivacySession(tx, request, identity);
        const last = rows[items.length - 1]?.id;
        return parseAccountDataExportPage(
          {
            format: 'exitbond-account-page-v1',
            userId: identity.userId,
            section: query.section,
            generatedAt: new Date().toISOString(),
            requestedLimit: query.limit,
            afterId: after,
            items,
            nextCursor:
              rows.length > items.length && last
                ? accountExportCursor(identity.userId, query.section, last)
                : null,
            completeness: 'AUTHORIZED_PAGE_NOT_FULL_PRIVACY_FULFILLMENT',
            limitations: capability
              ? accountExportLimitations
              : [...accountExportLimitations, 'DURABLE_ACCOUNT_EXPORT_AUDIT_UNAVAILABLE'],
          },
          query.section,
          query.cursor,
          query.limit,
        );
      });
      return reply
        .header('content-disposition', `attachment; filename="exitbond-account-${query.section}.json"`)
        .send(page);
    },
  );
  app.get(
    '/api/v1/organizations/:id/privacy-requests',
    {
      ...privateResponse,
      schema: {
        description:
          'Requests submitted by this current organization member only. Read access does not mean fulfillment.',
      },
    },
    async (request) => {
      const identity = getIdentity(request),
        id = uuid.parse((request.params as { id: string }).id),
        p = pagination.parse(request.query);
      requireSession(identity);
      return withPrincipal(db, identity.userId, async (tx) => {
        const [member] = await tx.$queryRaw<
          Array<{ allowed: boolean }>
        >`SELECT eb.member(${id}::uuid) AS allowed`;
        if (!member?.allowed)
          throw new ApiError(403, 'FORBIDDEN', 'Current organization membership required');
        const rows = await tx.$queryRaw<
          Array<{ id: string }>
        >`SELECT id,organization_id AS "organizationId",kind,state,reason,created_at AS "createdAt" FROM privacy_requests WHERE organization_id=${id}::uuid AND requested_by=${identity.userId}::uuid AND (${p.cursor ?? null}::uuid IS NULL OR id>${p.cursor ?? null}::uuid) ORDER BY id LIMIT ${p.limit + 1}`;
        return {
          items: rows.slice(0, p.limit),
          nextCursor: rows.length > p.limit ? rows[p.limit - 1]?.id : null,
          visibility: 'CURRENT_REQUESTER_ONLY',
          fulfillment: 'READING_OR_DOWNLOADING_DOES_NOT_FULFILL_REQUESTS',
        };
      });
    },
  );
}
