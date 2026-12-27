import type { FastifyInstance, FastifyRequest } from 'fastify';
import { type Database, type Transaction, withPrincipal } from '../../../packages/db/src/client.ts';
import { sqlState } from '../../../packages/db/src/errors.ts';
import {
  legalHoldInput,
  legalHoldReleaseInput,
  privacyReviewInput,
} from '../../../packages/domain/src/privacy.ts';
import { ApiError, type Identity, requireStepUp } from './auth.ts';
import { requireCurrentPrivacySession } from './privacy-routes.ts';
import { jsonSchema, pagination, uuid } from './schemas.ts';
import { getIdentity, idempotent } from './server.ts';

export interface PrivacyReviewCapability {
  database: Database;
  assertBinding(connection: Database | Transaction): Promise<void>;
}
const place = legalHoldInput,
  release = legalHoldReleaseInput,
  review = privacyReviewInput;
const privateHeaders = async (
  _request: FastifyRequest,
  reply: import('fastify').FastifyReply,
  payload: unknown,
) => {
  reply
    .header('cache-control', 'private, no-store, max-age=0')
    .header('pragma', 'no-cache')
    .header('vary', 'Cookie, Authorization');
  return payload;
};
async function security(tx: Transaction) {
  const [operator] = await tx.$queryRaw<
    Array<{ allowed: boolean }>
  >`SELECT eb.platform_operator('platform_security') AS allowed`;
  if (!operator?.allowed)
    throw new ApiError(403, 'PRIVACY_REVIEW_DENIED', 'A current security operator assignment is required');
}
/** Only root composition with the complete reviewed040/041 manifest may provide this capability. */
export async function installPrivacyReviewRoutes(
  app: FastifyInstance,
  capability: PrivacyReviewCapability,
): Promise<void> {
  const db = capability.database;
  await capability.assertBinding(db);
  const transact = async <T>(
    request: FastifyRequest,
    action: (tx: Transaction, identity: Identity) => Promise<T>,
  ) => {
    const identity = getIdentity(request);
    requireStepUp(identity);
    try {
      return await withPrincipal(db, identity.userId, async (tx) => {
        await capability.assertBinding(tx);
        await requireCurrentPrivacySession(tx, request, identity);
        const result = await action(tx, identity);
        await requireCurrentPrivacySession(tx, request, identity);
        return result;
      });
    } catch (error) {
      const state = sqlState(error);
      if (state === '42501')
        throw new ApiError(403, 'PRIVACY_REVIEW_DENIED', 'Current authority and fresh MFA are required');
      if (state === '40001')
        throw new ApiError(409, 'REVISION_CONFLICT', 'Reload this privacy record before continuing');
      if (state === '23514')
        throw new ApiError(
          409,
          'PRIVACY_HOLD',
          'A retained-record or legal-hold protection prevents this action',
        );
      if (state === '22023')
        throw new ApiError(
          400,
          'INVALID_PRIVACY_ACTION',
          'Supply the permitted action and an actual review reference',
        );
      throw error;
    }
  };
  app.get(
    '/api/v1/privacy-reviews',
    {
      onSend: privateHeaders,
      schema: { description: 'Current assigned security operator request queue; fresh MFA required.' },
    },
    (request) =>
      transact(request, async (tx) => {
        await security(tx);
        const query = pagination.extend({ organizationId: uuid.optional() }).parse(request.query);
        const rows = await tx.$queryRaw<
          Array<{ id: string }>
        >`SELECT id,organization_id AS "organizationId",kind,state,revision,created_at AS "createdAt",reviewed_at AS "reviewedAt" FROM privacy_requests WHERE (${query.organizationId ?? null}::uuid IS NULL OR organization_id=${query.organizationId ?? null}::uuid) AND (${query.cursor ?? null}::uuid IS NULL OR id>${query.cursor ?? null}::uuid) ORDER BY id LIMIT ${query.limit + 1}`;
        return {
          items: rows.slice(0, query.limit),
          nextCursor: rows.length > query.limit ? rows[query.limit - 1]?.id : null,
        };
      }),
  );
  app.get('/api/v1/privacy-requests/:id/review', { onSend: privateHeaders }, (request) =>
    transact(request, async (tx) => {
      const id = uuid.parse((request.params as { id: string }).id);
      const [row] = await tx.$queryRaw<
        Array<{ id: string; organizationId: string; kind: string; state: string; revision: number }>
      >`SELECT id,organization_id AS "organizationId",kind,state,reason,revision,created_at AS "createdAt",reviewed_at AS "reviewedAt" FROM privacy_requests WHERE id=${id}::uuid`;
      if (!row) throw new ApiError(404, 'NOT_FOUND', 'Privacy request unavailable');
      const history = await tx.$queryRaw<
        Array<Record<string, unknown>>
      >`SELECT id,actor_id AS "actorId",prior_revision AS "priorRevision",revision,state,review_reference AS "reviewReference",blockers,created_at AS "createdAt" FROM privacy_request_reviews WHERE request_id=${id}::uuid ORDER BY revision DESC LIMIT 100`;
      // Ordinary requesters may inspect recorded blockers; current clearance calculation is owner/security only.
      const [authority] = await tx.$queryRaw<
        Array<{ allowed: boolean }>
      >`SELECT (eb.platform_operator('platform_security') OR eb.role(${row.organizationId}::uuid) IN('vendor_owner','customer_owner')) AS allowed`;
      const blockers = authority?.allowed
        ? (
            await tx.$queryRaw<
              Array<{ blockers: string[] }>
            >`SELECT eb.privacy_blockers(${row.organizationId}::uuid,${row.kind}) AS blockers`
          )[0]?.blockers
        : null;
      return {
        request: row,
        history,
        historyLimit: 100,
        blockers,
        fulfillmentAvailable: false,
        customerArtifactsUnchanged: true,
        financialObligationsUnchanged: true,
      };
    }),
  );
  app.post(
    '/api/v1/privacy-requests/:id/review',
    { onSend: privateHeaders, schema: { body: jsonSchema(review) } },
    (request) =>
      transact(request, async (tx, identity) => {
        const id = uuid.parse((request.params as { id: string }).id),
          body = review.parse(request.body);
        const authorize = async () => {
          const [row] = await tx.$queryRaw<
            Array<{ allowed: boolean }>
          >`SELECT CASE WHEN ${body.state}='WITHDRAWN' THEN requested_by=eb.user_id() AND eb.member(organization_id) ELSE eb.platform_operator('platform_security') END AS allowed FROM privacy_requests WHERE id=${id}::uuid`;
          if (!row?.allowed)
            throw new ApiError(
              403,
              'PRIVACY_REVIEW_DENIED',
              'Current requester or security review authority is required',
            );
        };
        await authorize();
        const result = await idempotent(tx, request, identity, async () => {
          const [row] = await tx.$queryRaw<
            Array<{ revision: number }>
          >`SELECT eb.review_privacy_request(${id}::uuid,${body.expectedRevision},${body.state},${body.reference},${identity.sessionId}::uuid) AS revision`;
          return { id, state: body.state, revision: row?.revision, fulfillmentAvailable: false };
        });
        await authorize();
        return result;
      }),
  );
  app.get('/api/v1/organizations/:id/legal-holds', { onSend: privateHeaders }, (request) =>
    transact(request, async (tx) => {
      const id = uuid.parse((request.params as { id: string }).id),
        query = pagination.parse(request.query);
      const [authority] = await tx.$queryRaw<
        Array<{ allowed: boolean }>
      >`SELECT (eb.platform_operator('platform_security') OR eb.role(${id}::uuid) IN('vendor_owner','customer_owner')) AS allowed`;
      if (!authority?.allowed)
        throw new ApiError(403, 'PRIVACY_REVIEW_DENIED', 'Current owner or security authority required');
      const rows = await tx.$queryRaw<
        Array<{ id: string }>
      >`SELECT id,reference,reason,revision,placed_at AS "placedAt",released_at AS "releasedAt",release_reference AS "releaseReference" FROM legal_holds WHERE organization_id=${id}::uuid AND (${query.cursor ?? null}::uuid IS NULL OR id>${query.cursor ?? null}::uuid) ORDER BY id LIMIT ${query.limit + 1}`;
      return {
        items: rows.slice(0, query.limit),
        nextCursor: rows.length > query.limit ? rows[query.limit - 1]?.id : null,
      };
    }),
  );
  app.post(
    '/api/v1/organizations/:id/legal-holds',
    { onSend: privateHeaders, schema: { body: jsonSchema(place) } },
    (request) =>
      transact(request, async (tx, identity) => {
        await security(tx);
        const org = uuid.parse((request.params as { id: string }).id),
          body = place.parse(request.body);
        const result = await idempotent(tx, request, identity, async () => {
          const [row] = await tx.$queryRaw<
            Array<{ id: string }>
          >`SELECT eb.place_legal_hold(${org}::uuid,${body.reference},${body.reason},${identity.sessionId}::uuid) AS id`;
          return { id: row?.id, organizationId: org, revision: 1, releasedAt: null };
        });
        await security(tx);
        return result;
      }),
  );
  app.post(
    '/api/v1/legal-holds/:id/release',
    { onSend: privateHeaders, schema: { body: jsonSchema(release) } },
    (request) =>
      transact(request, async (tx, identity) => {
        await security(tx);
        const id = uuid.parse((request.params as { id: string }).id),
          body = release.parse(request.body);
        const result = await idempotent(tx, request, identity, async () => {
          const [row] = await tx.$queryRaw<
            Array<{ revision: number }>
          >`SELECT eb.release_legal_hold(${id}::uuid,${body.expectedRevision},${body.reference},${identity.sessionId}::uuid) AS revision`;
          return { id, revision: row?.revision, released: true };
        });
        await security(tx);
        return result;
      }),
  );
}
