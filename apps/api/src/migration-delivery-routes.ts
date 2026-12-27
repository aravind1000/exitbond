import { Encrypter } from 'age-encryption';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sha256 } from '../../../packages/crypto/src/recovery-package.ts';
import { type Database, type Transaction, withPrincipal } from '../../../packages/db/src/client.ts';
import { sqlState } from '../../../packages/db/src/errors.ts';
import { migrationCanRead } from '../../../packages/domain/src/migration.ts';
import {
  MigrationDeliveryBindingSchema,
  MigrationDeliveryGrantSchema,
  MigrationSourceCommitmentSchema,
  MigrationSourceDescriptorSchema,
  MigrationSourceInputSchema,
} from '../../../packages/domain/src/migration-delivery.ts';
import { canonicalJson } from '../../../packages/domain/src/recovery.ts';
import { ApiError, digest, type Identity, requireSession, requireStepUp } from './auth.ts';
import { actorForMigration, migration } from './finance-routes.ts';
import { jsonSchema, uuid } from './schemas.ts';
import { getIdentity } from './server.ts';
export interface MigrationDeliveryCapability {
  database: Database;
  assertBinding(connection: Database | Transaction): Promise<void>;
}
const privateResponse = {
  onSend: async (_request: FastifyRequest, reply: import('fastify').FastifyReply, payload: unknown) => {
    reply
      .header('cache-control', 'private, no-store, max-age=0')
      .header('pragma', 'no-cache')
      .header('vary', 'Cookie, Authorization');
    return payload;
  },
};
async function currentSession(tx: Transaction, request: FastifyRequest, identity: Identity) {
  const [session] = await tx.$queryRaw<
    Array<{ session_id: string; user_id: string; mfa: boolean; auth_time: Date }>
  >`SELECT session_id,user_id,mfa,auth_time FROM eb.lookup_session(${digest(request.cookies.eb_session ?? '')})`;
  if (!session || session.session_id !== identity.sessionId || session.user_id !== identity.userId)
    throw new ApiError(401, 'UNAUTHORIZED', 'Sign in again');
  requireStepUp({ ...identity, mfa: session.mfa, authTime: session.auth_time });
}
function checkRecipient(recipient: string) {
  try {
    new Encrypter().addRecipient(recipient);
  } catch {
    throw new ApiError(400, 'INVALID_MIGRATION_RECIPIENT', 'Supply a valid provider age public recipient');
  }
}
/** Source descriptor works on035. Persistence is available only with the root's exact041 capability. */
export async function installMigrationDeliveryRoutes(
  app: FastifyInstance,
  db: Database,
  capability?: MigrationDeliveryCapability,
) {
  if (capability && capability.database !== db) throw Error('MIGRATION_DELIVERY_DATABASE_BINDING_MISMATCH');
  if (capability) await capability.assertBinding(db);
  const transact = async <T>(
    request: FastifyRequest,
    persisted: boolean,
    action: (tx: Transaction, identity: Identity) => Promise<T>,
  ) => {
    const identity = getIdentity(request);
    requireSession(identity);
    requireStepUp(identity);
    if (persisted && !capability)
      throw new ApiError(
        503,
        'MIGRATION_DELIVERY_STORAGE_UNAVAILABLE',
        'Immutable source receipts require the explicitly selected compatible operations041 runtime; customer-owned CLI handoff remains available',
      );
    try {
      return await withPrincipal(db, identity.userId, async (tx) => {
        if (capability) await capability.assertBinding(tx);
        await currentSession(tx, request, identity);
        const result = await action(tx, identity);
        await currentSession(tx, request, identity);
        return result;
      });
    } catch (error) {
      const state = sqlState(error);
      if (state === '42501')
        throw new ApiError(
          403,
          'MIGRATION_SOURCE_DENIED',
          'Current owner/provider authority and an unrevoked grant are required',
        );
      if (state === 'P0002') throw new ApiError(404, 'NOT_FOUND', 'Source binding unavailable');
      if (state === '40001')
        throw new ApiError(409, 'REVISION_CONFLICT', 'Reload the current migration revision');
      if (state === '23514' || state === '23505')
        throw new ApiError(
          409,
          'MIGRATION_SOURCE_CONFLICT',
          'The exact snapshot, distinct recipient, scope and immutable package commitment are required',
        );
      if (state === '22023')
        throw new ApiError(400, 'INVALID_MIGRATION_SOURCE', 'Supply valid scoped source inputs');
      throw error;
    }
  };
  app.post(
    '/api/v1/migrations/:id/source-descriptor',
    {
      ...privateResponse,
      schema: {
        body: jsonSchema(MigrationSourceInputSchema),
        description:
          'Customer owner with fresh MFA: live scoped source grant only. NOT_RECORDED; no hosted bytes or delivery/payment claim.',
      },
    },
    (request) =>
      transact(request, false, async (tx, identity) => {
        const id = uuid.parse((request.params as { id: string }).id),
          body = MigrationSourceInputSchema.parse(request.body);
        checkRecipient(body.providerRecipient);
        const row = await migration(tx, id, identity, true),
          actor = await actorForMigration(tx, row, identity),
          now = Date.now();
        if (!actor.permissions.includes('migration:manage'))
          throw new ApiError(403, 'MIGRATION_SOURCE_DENIED', 'Current customer owner authority required');
        if (row.request_data.revision !== body.expectedRevision)
          throw new ApiError(409, 'REVISION_CONFLICT', 'Reload the migration');
        const grant = row.request_data.grant;
        if (
          !row.provider_id ||
          !grant ||
          !grant.objectIds.length ||
          grant.objectIds.some((object) => !migrationCanRead(row.request_data, row.provider_id!, object, now))
        )
          throw new ApiError(403, 'MIGRATION_GRANT_DENIED', 'A current scoped provider grant is required');
        const provider = await tx.$queryRaw<
          Array<{ id: string }>
        >`SELECT id FROM migration_providers WHERE id=${row.provider_id}::uuid`;
        if (!provider.length)
          throw new ApiError(
            403,
            'MIGRATION_GRANT_DENIED',
            'Controlled provider approval must remain current',
          );
        const [source] = await tx.$queryRaw<
          Array<{
            id: string;
            job_id: string;
            agreement_id: string;
            manifest_digest: string;
            terms_digest: string;
            customer_id: string;
            terms: unknown;
            encryption_recipient_fingerprints: unknown;
          }>
        >`SELECT s.id,s.job_id,s.agreement_id,s.manifest_digest,s.encryption_recipient_fingerprints,a.terms_digest,a.customer_id,a.terms FROM snapshots s JOIN agreements a ON a.id=s.agreement_id JOIN claims c ON c.agreement_id=a.id WHERE s.id=${body.snapshotId}::uuid AND c.id=${row.claim_id}::uuid AND c.state='FINAL' AND c.case_data#>>'{decision,approvedBy}' IS NOT NULL AND a.acceptance='ACCEPTED' AND a.terms_digest=c.policy->>'termsDigest' AND s.state IN('EXPORTED','VERIFIED')`;
        const fingerprints = source?.encryption_recipient_fingerprints,
          required = (source?.terms as { scope?: { requiredObjectIds?: unknown } } | undefined)?.scope
            ?.requiredObjectIds;
        if (
          !source ||
          source.customer_id !== row.customer_id ||
          !Array.isArray(fingerprints) ||
          !fingerprints.length ||
          fingerprints.some((value) => typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) ||
          fingerprints.includes(sha256(body.providerRecipient)) ||
          !Array.isArray(required) ||
          grant.objectIds.some(
            (object) => !required.includes(object) || !row.request_data.allowedObjectIds.includes(object),
          )
        )
          throw new ApiError(
            409,
            'MIGRATION_SOURCE_CONFLICT',
            'A matching exported snapshot, accepted scope and distinct provider recipient are required',
          );
        const descriptor = MigrationDeliveryGrantSchema.parse({
          format: 'exitbond-migration-delivery-grant-v1',
          migrationId: id,
          claimId: row.claim_id,
          customerId: row.customer_id,
          providerId: row.provider_id,
          agreementId: source.agreement_id,
          termsDigest: source.terms_digest,
          snapshotRecordId: source.id,
          snapshotId: source.job_id,
          sourceManifestDigest: source.manifest_digest,
          migrationRevision: row.request_data.revision,
          objectIds: grant.objectIds,
          providerRecipient: body.providerRecipient,
          providerRecipientFingerprint: sha256(body.providerRecipient),
          issuedAt: new Date(now).toISOString(),
          expiresAt: new Date(grant.expiresAt).toISOString(),
        });
        return MigrationSourceDescriptorSchema.parse({
          grant: descriptor,
          grantDigest: sha256(canonicalJson(descriptor)),
          persistence: 'NOT_RECORDED',
          artifactAccess: 'CUSTOMER_MANAGED_FILE_HANDOFF',
          migrationWorkCompleted: false,
          paymentExecuted: false,
        });
      }),
  );
  app.post(
    '/api/v1/migrations/:id/delivery-bindings',
    {
      ...privateResponse,
      schema: {
        body: jsonSchema(MigrationSourceInputSchema),
        description:
          'operations041 only: immutable MFA customer approval of source snapshot, scoped grant and distinct provider public recipient.',
      },
    },
    (request) =>
      transact(request, true, async (tx, identity) => {
        const id = uuid.parse((request.params as { id: string }).id),
          body = MigrationSourceInputSchema.parse(request.body);
        checkRecipient(body.providerRecipient);
        const [row] = await tx.$queryRaw<
          Array<{ value: unknown }>
        >`SELECT eb.migration_delivery_bind(${id}::uuid,${body.snapshotId}::uuid,${body.expectedRevision},${body.providerRecipient},${identity.sessionId}::uuid) AS value`;
        return MigrationDeliveryBindingSchema.parse(row?.value);
      }),
  );
  app.get('/api/v1/migrations/:id/delivery-bindings/:bindingId', privateResponse, (request) =>
    transact(request, true, async (tx, identity) => {
      const params = request.params as { id: string; bindingId: string };
      const [row] = await tx.$queryRaw<
        Array<{ value: unknown }>
      >`SELECT eb.migration_delivery_view(${uuid.parse(params.id)}::uuid,${uuid.parse(params.bindingId)}::uuid,${identity.sessionId}::uuid) AS value`;
      return MigrationDeliveryBindingSchema.parse(row?.value);
    }),
  );
  for (const suffix of ['package', 'received'] as const) {
    app.post(
      '/api/v1/migrations/:id/delivery-bindings/:bindingId/' + suffix,
      {
        ...privateResponse,
        schema: {
          body: jsonSchema(MigrationSourceCommitmentSchema),
          description:
            suffix === 'package'
              ? 'Customer commitment to the actual locally prepared source-package digest. Does not attest transmission.'
              : 'Assigned provider acknowledgment after local verification. Not work delivery, acceptance or payment.',
        },
      },
      (request) =>
        transact(request, true, async (tx, identity) => {
          const params = request.params as { id: string; bindingId: string },
            body = MigrationSourceCommitmentSchema.parse(request.body);
          const [row] = await tx.$queryRaw<
            Array<{ value: unknown }>
          >`SELECT eb.migration_delivery_record(${uuid.parse(params.id)}::uuid,${uuid.parse(params.bindingId)}::uuid,${body.grantDigest},${body.packageDigest},${suffix === 'received'},${identity.sessionId}::uuid) AS value`;
          return MigrationDeliveryBindingSchema.parse(row?.value);
        }),
    );
  }
}
