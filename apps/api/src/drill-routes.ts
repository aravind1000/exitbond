import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { type DrillWrappingKey, validateDrillWrappingKey } from '../../../packages/crypto/src/drill-grant.ts';
import { type Database, withPrincipal } from '../../../packages/db/src/client.ts';
import { drillAdmission } from '../../../packages/domain/src/drill-resource-profile.ts';
import { ApiError, requireSession, requireStepUp } from './auth.ts';
import { installDrillReauthorizationRoutes } from './drill-reauthorization-routes.ts';
import { jsonSchema, uuid } from './schemas.ts';
import { getIdentity, idempotent } from './server.ts';

export interface DrillRouteOptions {
  wrappingKey?: DrillWrappingKey;
}
const metadata = `g.id,g.snapshot_id AS "snapshotId",g.customer_id AS "customerId",g.terms_digest AS "termsDigest",g.manifest_digest AS "manifestDigest",g.recipient_fingerprint AS "recipientFingerprint",g.wrapping_key_arn AS "wrappingKeyArn",g.wrapping_key_fingerprint AS "wrappingKeyFingerprint",g.state,g.expires_at AS "expiresAt",g.created_at AS "createdAt",g.approved_at AS "approvedAt",g.revoked_at AS "revokedAt"`;
export function installDrillRoutes(app: FastifyInstance, db: Database, options: DrillRouteOptions = {}) {
  if (options.wrappingKey) validateDrillWrappingKey(options.wrappingKey);
  installDrillReauthorizationRoutes(app, db, options);
  app.post(
    '/api/v1/snapshots/:id/drill-grants',
    {
      schema: {
        body: jsonSchema(z.strictObject({ recipientFingerprint: z.string().regex(/^[a-f0-9]{64}$/) })),
      },
    },
    async (request) => {
      const identity = getIdentity(request);
      requireStepUp(identity);
      const key = options.wrappingKey;
      if (!key)
        throw new ApiError(
          503,
          'MANAGED_DRILL_WRAPPING_KEY_REQUIRED',
          'A reviewed managed wrapping key and distinct approved drill recipient are required',
        );
      const snapshotId = uuid.parse((request.params as { id: string }).id),
        body = z
          .strictObject({ recipientFingerprint: z.string().regex(/^[a-f0-9]{64}$/) })
          .parse(request.body);
      return withPrincipal(db, identity.userId, (tx) =>
        idempotent(tx, request, identity, async () => {
          const [permission] = await tx.$queryRaw<
            Array<{ allowed: boolean; assessment: unknown }>
          >`SELECT eb.role(a.customer_id)='customer_owner' AS allowed,s.drill_resource_assessment AS assessment FROM snapshots s JOIN agreements a ON a.id=s.agreement_id WHERE s.id=${snapshotId}::uuid`;
          if (!permission?.allowed)
            throw new ApiError(
              403,
              'CUSTOMER_DRILL_AUTHORITY_REQUIRED',
              'Customer ownership is required for an automated drill decryption grant',
            );
          const admission = drillAdmission(permission.assessment);
          if (!admission.allowed)
            throw new ApiError(
              409,
              'ISOLATED_RESOURCE_PROFILE_UNAVAILABLE',
              'A current explicitly supported export resource profile is required; independent recovery and financial obligations are unchanged',
            );
          const [row] = await tx.$queryRaw<
            Array<{ id: string }>
          >`SELECT id FROM eb.create_drill_grant(${snapshotId}::uuid,${body.recipientFingerprint},${key.keyArn},${key.fingerprint})`;
          if (!row)
            throw new ApiError(
              409,
              'DRILL_GRANT_UNAVAILABLE',
              'An eligible new export with an explicitly approved drill recipient is required',
            );
          const records = await tx.$queryRawUnsafe<Array<Record<string, unknown>>>(
            'SELECT ' + metadata + ' FROM drill_grants g WHERE g.id=$1::uuid',
            row.id,
          );
          return {
            ...records[0],
            wrappingKey: key,
            warning:
              'Only wrap the distinct drill identity, never the independent customer recovery identity. Verify the full key ARN and SPKI pin out of band.',
          };
        }),
      );
    },
  );
  app.get('/api/v1/drill-grants', async (request) => {
    const identity = getIdentity(request);
    requireSession(identity);
    const query = z.strictObject({ snapshotId: uuid }).parse(request.query);
    return withPrincipal(db, identity.userId, async (tx) => ({
      items: await tx.$queryRawUnsafe(
        'SELECT ' +
          metadata +
          ' FROM drill_grants g WHERE snapshot_id=$1::uuid ORDER BY created_at DESC LIMIT 100',
        query.snapshotId,
      ),
      limit: 100,
    }));
  });
  app.post(
    '/api/v1/drill-grants/:id/approve',
    {
      schema: {
        body: jsonSchema(
          z.strictObject({
            ciphertextBase64: z
              .string()
              .length(684)
              .regex(/^[A-Za-z0-9+/]+={0,2}$/),
            confirmation: z.literal('AUTHORIZE_DISTINCT_DRILL_KEY_NOT_CUSTOMER_RECOVERY_KEY'),
          }),
        ),
      },
    },
    async (request) => {
      const identity = getIdentity(request);
      requireStepUp(identity);
      const id = uuid.parse((request.params as { id: string }).id),
        body = request.body as { ciphertextBase64: string };
      return withPrincipal(db, identity.userId, (tx) =>
        idempotent(tx, request, identity, async () => {
          await tx.$executeRaw`SELECT eb.approve_drill_grant(${id}::uuid,${body.ciphertextBase64})`;
          return {
            id,
            state: 'ACTIVE',
            limits: 'Job-scoped and expiring; revocation cannot recall plaintext already processed.',
          };
        }),
      );
    },
  );
  app.post('/api/v1/drill-grants/:id/request', async (request) => {
    const identity = getIdentity(request);
    requireStepUp(identity);
    const id = uuid.parse((request.params as { id: string }).id);
    z.strictObject({}).parse(request.body);
    return withPrincipal(db, identity.userId, (tx) =>
      idempotent(tx, request, identity, async () => {
        const [row] = await tx.$queryRaw<
          Array<{ jobId: string }>
        >`SELECT eb.request_isolated_drill(${id}::uuid) AS "jobId"`;
        return { ...row, state: 'QUEUED', isolation: 'NOT_ESTABLISHED_BY_ENQUEUE' };
      }),
    );
  });
  app.delete('/api/v1/drill-grants/:id', async (request, reply) => {
    const identity = getIdentity(request);
    requireStepUp(identity);
    const id = uuid.parse((request.params as { id: string }).id);
    await withPrincipal(db, identity.userId, async (tx) => {
      await tx.$executeRaw`SELECT eb.revoke_drill_grant(${id}::uuid)`;
    });
    return reply.code(204).send();
  });
}
