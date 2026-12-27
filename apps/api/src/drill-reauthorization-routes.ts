import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { DrillGrantBinding } from '../../../packages/crypto/src/drill-grant-public.ts';
import { type Database, type Transaction, withPrincipal } from '../../../packages/db/src/client.ts';
import { ApiError, requireSession, requireStepUp } from './auth.ts';
import type { DrillRouteOptions } from './drill-routes.ts';
import { jsonSchema, uuid } from './schemas.ts';
import { getIdentity, idempotent } from './server.ts';

const approval = z.strictObject({
  ciphertextBase64: z
    .string()
    .length(684)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/),
  confirmation: z.literal('AUTHORIZE_REPLACEMENT_DISTINCT_DRILL_KEY_FOR_ORIGINAL_JOB'),
});
async function available(tx: Transaction) {
  const [row] = await tx.$queryRaw<
    Array<{ available: boolean }>
  >`SELECT to_regclass('public.drill_legacy_revalidations') IS NOT NULL AS available`;
  if (!row?.available)
    throw new ApiError(
      503,
      'UPGRADE_REVALIDATION_UNAVAILABLE',
      'Accepted-work revalidation has not been enabled by a verified database upgrade',
    );
}
async function authorize(tx: Transaction, jobId: string, sessionId: string) {
  await available(tx);
  const [row] = await tx.$queryRaw<
    Array<{ allowed: boolean }>
  >`SELECT eb.authorize_legacy_drill_reauthorization(${jobId}::uuid,${sessionId}::uuid) AS allowed`;
  if (!row?.allowed)
    throw new ApiError(
      403,
      'FRESH_CUSTOMER_OWNER_REQUIRED',
      'The customer owner must sign in with MFA within five minutes; vendor or API-key authority is insufficient',
    );
}
/** Same accepted job only. No grant auto-extension, new launch, private-key upload or resource-total input. */
export function installDrillReauthorizationRoutes(
  app: FastifyInstance,
  db: Database,
  options: DrillRouteOptions,
) {
  app.get('/api/v1/recovery-drill-jobs/:id/reauthorization', async (request) => {
    const identity = getIdentity(request);
    requireSession(identity);
    const id = uuid.parse((request.params as { id: string }).id);
    return withPrincipal(db, identity.userId, async (tx) => {
      await available(tx);
      const [row] = await tx.$queryRaw<
        Array<Record<string, unknown>>
      >`SELECT j.id AS "jobId",j.state,j.error_code AS "errorCode",l.snapshot_id AS "snapshotId",l.terms_digest AS "termsDigest",l.manifest_digest AS "manifestDigest",l.recipient_fingerprint AS "recipientFingerprint",g.id AS "currentGrantId",g.expires_at AS "expiresAt",EXISTS(SELECT 1 FROM isolated_drill_dispatches d WHERE d.job_id=j.id) AS "dispatchExists" FROM drill_legacy_revalidations l JOIN recovery_drill_jobs j ON j.id=l.job_id JOIN drill_grants g ON g.id=l.current_grant_id WHERE j.id=${id}::uuid`;
      if (!row)
        throw new ApiError(
          404,
          'REAUTHORIZATION_NOT_FOUND',
          'No customer-authorized legacy recovery job is visible',
        );
      return { ...row, independentRecoveryUnaffected: true, freshConsentRequired: true };
    });
  });
  app.post(
    '/api/v1/recovery-drill-jobs/:id/reauthorization',
    { schema: { body: jsonSchema(z.strictObject({})) } },
    async (request) => {
      const identity = getIdentity(request);
      requireStepUp(identity);
      if (!identity.sessionId)
        throw new ApiError(403, 'SESSION_REQUIRED', 'A fresh customer session is required');
      const id = uuid.parse((request.params as { id: string }).id),
        key = options.wrappingKey;
      if (!key)
        throw new ApiError(
          503,
          'MANAGED_DRILL_WRAPPING_KEY_REQUIRED',
          'A reviewed managed wrapping key is required',
        );
      return withPrincipal(db, identity.userId, async (tx) => {
        await authorize(tx, id, identity.sessionId!);
        return idempotent(tx, request, identity, async () => {
          const [row] = await tx.$queryRaw<
            Array<DrillGrantBinding>
          >`SELECT id AS "grantId",snapshot_id AS "snapshotId",terms_digest AS "termsDigest",manifest_digest AS "manifestDigest",recipient_fingerprint AS "recipientFingerprint",expires_at AS "expiresAt" FROM eb.prepare_legacy_drill_reauthorization(${id}::uuid,${key.keyArn},${key.fingerprint},${identity.sessionId}::uuid)`;
          if (!row)
            throw new ApiError(
              409,
              'REAUTHORIZATION_UNAVAILABLE',
              'Reload the original job and reconcile any existing dispatch',
            );
          return {
            jobId: id,
            binding: row,
            wrappingKey: key,
            state: 'DRAFT',
            warning:
              'This is new explicit authorization of the same artifact, not an extension of the old grant. Seal only the distinct drill identity using the customer CLI and independently verified wrapping-key pin.',
          };
        });
      });
    },
  );
  app.post(
    '/api/v1/recovery-drill-jobs/:id/reauthorization/:grantId/approve',
    { schema: { body: jsonSchema(approval) } },
    async (request) => {
      const identity = getIdentity(request);
      requireStepUp(identity);
      if (!identity.sessionId)
        throw new ApiError(403, 'SESSION_REQUIRED', 'A fresh customer session is required');
      const { id, grantId } = z.strictObject({ id: uuid, grantId: uuid }).parse(request.params),
        body = approval.parse(request.body);
      if (Buffer.from(body.ciphertextBase64, 'base64').toString('base64') !== body.ciphertextBase64)
        throw new ApiError(400, 'NONCANONICAL_CIPHERTEXT', 'Submit the exact encrypted CLI output');
      return withPrincipal(db, identity.userId, async (tx) => {
        await authorize(tx, id, identity.sessionId!);
        const [binding] = await tx.$queryRaw<
          Array<{ allowed: boolean }>
        >`SELECT EXISTS(SELECT 1 FROM drill_reauthorization_requests r WHERE r.job_id=${id}::uuid AND r.grant_id=${grantId}::uuid) AS allowed`;
        if (!binding?.allowed)
          throw new ApiError(
            404,
            'REAUTHORIZATION_NOT_FOUND',
            'The replacement grant must belong to this original job',
          );
        return idempotent(tx, request, identity, async () => {
          const [row] = await tx.$queryRaw<
            Array<{ jobId: string }>
          >`SELECT eb.approve_legacy_drill_reauthorization(${grantId}::uuid,${body.ciphertextBase64},${identity.sessionId}::uuid) AS "jobId"`;
          if (row?.jobId !== id)
            throw new ApiError(409, 'REAUTHORIZATION_BINDING_CHANGED', 'Reload the original job');
          return {
            jobId: id,
            grantId,
            stateAtAcceptance: 'WAITING_DEPENDENCY',
            currentStatusRequiresReload: true,
            requiredNextStep: 'SAME_TASK_ARTIFACT_RESOURCE_REVALIDATION',
            recoveryVerified: false,
          };
        });
      });
    },
  );
}
