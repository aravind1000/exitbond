import { randomUUID } from 'node:crypto';
import { access, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { type Database, withPrincipal } from '../../../packages/db/src/client.ts';
import { sqlState } from '../../../packages/db/src/errors.ts';
import { BookStackConnector } from '../../../packages/integrations/src/bookstack.ts';
import { createBookStackTransport } from '../../../packages/integrations/src/bookstack-transport.ts';
import type { CredentialVault } from '../../../packages/integrations/src/credential-vault.ts';
import { CustomerStorageConfigSchema } from '../../../packages/integrations/src/customer-storage.ts';
import { ApiError, requireSession, requireStepUp } from './auth.ts';
import { jsonSchema, pagination, uuid } from './schemas.ts';
import { audit, getIdentity, idempotent, permission, readAgreement } from './server.ts';
export interface ConnectionOptions {
  vault?: CredentialVault;
  environment: string;
  privateNetworks?: Record<string, { exactOrigin: string; addresses: string[] }>;
  localArtifactRoots?: Record<string, string>;
  aws?: {
    platformPrincipals: Record<'export' | 'restore' | 'maintenance', string>;
    allowedRegions: string[];
  };
}
export const sourceCredentials = z
  .object({
    token: z
      .string()
      .min(3)
      .max(512)
      .regex(/^[^\r\n]+$/),
    probes: z
      .array(
        z
          .object({
            principal: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/),
            token: z
              .string()
              .min(3)
              .max(512)
              .regex(/^[^\r\n]+$/),
          })
          .strict(),
      )
      .min(2)
      .max(8),
  })
  .strict();
const sourceInput = z
  .object({
    organizationId: uuid,
    name: z.string().min(2).max(160),
    baseUrl: z.url().max(2048),
    networkPathId: z.string().min(1).max(100).optional(),
    credentials: sourceCredentials,
  })
  .strict();
const storageInput = z
  .object({
    organizationId: uuid,
    name: z.string().min(2).max(160),
    kind: z.enum(['LOCAL_DEV', 'AWS_S3']),
    localProfileId: z.string().min(1).max(100).optional(),
    onboardingChallengeId: uuid.optional(),
    configuration: CustomerStorageConfigSchema.optional(),
    recipients: z
      .array(z.string().regex(/^age1[a-z0-9]{58}$/))
      .min(1)
      .max(10),
  })
  .strict();
const sourceCols =
  'id,organization_id AS "organizationId",name,kind,base_url AS "baseUrl",network_path_id AS "networkPathId",state,observed_version AS "observedVersion",last_checked_at AS "lastCheckedAt",last_error AS "lastError",revision,created_at AS "createdAt"';
const storageCols =
  'id,organization_id AS "organizationId",name,kind,state,recipients,last_checked_at AS "lastCheckedAt",last_error AS "lastError",revision,created_at AS "createdAt"';
function privatePath(options: ConnectionOptions, pathId: string | undefined) {
  if (!pathId) return undefined;
  const path = options.privateNetworks?.[pathId];
  if (!path)
    throw new ApiError(
      400,
      'NETWORK_PATH_NOT_APPROVED',
      'Private sources require an operator-approved network path',
    );
  return path;
}
function requireVault(options: ConnectionOptions) {
  if (!options.vault)
    throw new ApiError(
      503,
      'CREDENTIAL_VAULT_NOT_CONFIGURED',
      'Managed credential encryption must be configured',
    );
  return options.vault;
}
export function installConnectionRoutes(app: FastifyInstance, db: Database, options: ConnectionOptions) {
  app.post(
    '/api/v1/storage-onboarding-challenges',
    { schema: { body: jsonSchema(z.strictObject({ organizationId: uuid })) } },
    async (request) => {
      const identity = getIdentity(request);
      requireStepUp(identity);
      if (!options.aws)
        throw new ApiError(
          503,
          'AWS_STORAGE_NOT_CONFIGURED',
          'Purpose-bound AWS deployment policy is required',
        );
      const body = z.strictObject({ organizationId: uuid }).parse(request.body);
      return withPrincipal(db, identity.userId, async (tx) => {
        await permission(tx, identity, body.organizationId, 'integration:manage');
        return idempotent(tx, request, identity, async () => {
          const active = await tx.$queryRaw<
            Array<{ count: bigint }>
          >`SELECT count(*) FROM storage_onboarding_challenges WHERE organization_id=${body.organizationId}::uuid AND consumed_at IS NULL AND expires_at>now()`;
          if (Number(active[0]?.count ?? 0) >= 10)
            throw new ApiError(
              429,
              'ONBOARDING_LIMIT',
              'Complete or wait for expiry of outstanding onboarding requests',
            );
          const [challenge] = await tx.$queryRaw<
            Array<{ id: string; external_id: string; expires_at: Date }>
          >`SELECT * FROM eb.begin_storage_onboarding(${body.organizationId}::uuid)`;
          if (!challenge)
            throw new ApiError(503, 'ONBOARDING_UNAVAILABLE', 'Onboarding challenge was not created');
          return {
            id: challenge.id,
            externalId: challenge.external_id,
            expiresAt: challenge.expires_at.toISOString(),
            platformPrincipals: options.aws!.platformPrincipals,
            allowedRegions: options.aws!.allowedRegions,
          };
        });
      });
    },
  );
  app.get('/api/v1/connection-profiles', async (request) => {
    requireSession(getIdentity(request));
    return {
      privateNetworks: Object.keys(options.privateNetworks ?? {}),
      localStorage:
        options.environment === 'development' || options.environment === 'test'
          ? Object.keys(options.localArtifactRoots ?? {})
          : [],
      awsConfigured: Boolean(options.aws),
      aws: options.aws
        ? {
            platformPrincipals: options.aws.platformPrincipals,
            allowedRegions: options.aws.allowedRegions,
          }
        : null,
    };
  });
  app.post('/api/v1/source-connections', { schema: { body: jsonSchema(sourceInput) } }, async (request) => {
    const identity = getIdentity(request);
    requireStepUp(identity);
    const body = sourceInput.parse(request.body);
    try {
      createBookStackTransport({
        baseUrl: body.baseUrl,
        privateNetwork: privatePath(options, body.networkPathId),
      });
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(400, 'UNSAFE_SOURCE', 'Source must be HTTPS or an approved exact private origin');
    }
    return withPrincipal(db, identity.userId, async (tx) => {
      await permission(tx, identity, body.organizationId, 'integration:manage');
      if ((await tx.organization.findUnique({ where: { id: body.organizationId } }))?.kind !== 'VENDOR')
        throw new ApiError(
          400,
          'VENDOR_ORGANIZATION_REQUIRED',
          'Source connections belong to vendor organizations',
        );
      return idempotent(tx, request, identity, async () => {
        const id = randomUUID(),
          secret = Buffer.from(JSON.stringify(body.credentials));
        if (secret.length > 4096)
          throw new ApiError(400, 'CREDENTIAL_SIZE_LIMIT', 'Credential envelope exceeds managed-key limit');
        let ciphertext: string;
        try {
          ciphertext = await requireVault(options).seal(secret, {
            organizationId: body.organizationId,
            resourceId: id,
            purpose: 'bookstack-v1',
            version: 1,
          });
        } finally {
          secret.fill(0);
        }
        const rows = await tx.$queryRawUnsafe(
          'INSERT INTO source_connections(id,organization_id,created_by,name,base_url,network_path_id,credential_ciphertext) VALUES($1::uuid,$2::uuid,$3::uuid,$4,$5,$6,$7) RETURNING ' +
            sourceCols,
          id,
          body.organizationId,
          identity.userId,
          body.name,
          body.baseUrl,
          body.networkPathId ?? null,
          ciphertext,
        );
        await audit(tx, body.organizationId, 'source.connection_created', id);
        return (rows as unknown[])[0];
      });
    });
  });
  app.post('/api/v1/storage-connections', { schema: { body: jsonSchema(storageInput) } }, async (request) => {
    const identity = getIdentity(request);
    requireStepUp(identity);
    const body = storageInput.parse(request.body);
    let configuration: unknown;
    if (body.kind === 'LOCAL_DEV') {
      if (
        !['development', 'test'].includes(options.environment) ||
        !body.localProfileId ||
        !options.localArtifactRoots?.[body.localProfileId] ||
        body.configuration ||
        body.onboardingChallengeId
      )
        throw new ApiError(
          400,
          'LOCAL_STORAGE_PROFILE_DENIED',
          'Choose an explicitly enabled local development storage profile',
        );
      configuration = { localProfileId: body.localProfileId };
    } else {
      if (!body.onboardingChallengeId)
        throw new ApiError(
          400,
          'ONBOARDING_REQUIRED',
          'Begin storage onboarding to obtain an organization-bound external ID',
        );
      if (!options.aws || !body.configuration || body.localProfileId)
        throw new ApiError(
          503,
          'AWS_STORAGE_NOT_CONFIGURED',
          'Customer AWS configuration and operator identity are required',
        );
      if (
        (['export', 'restore', 'maintenance'] as const).some(
          (p) => body.configuration!.platformPrincipals[p] !== options.aws!.platformPrincipals[p],
        ) ||
        body.configuration.allowedRegions.some((region) => !options.aws!.allowedRegions.includes(region))
      )
        throw new ApiError(
          400,
          'AWS_OPERATOR_POLICY_MISMATCH',
          'Storage configuration conflicts with approved deployment policy',
        );
      configuration = body.configuration;
    }
    return withPrincipal(db, identity.userId, async (tx) => {
      await permission(tx, identity, body.organizationId, 'integration:manage');
      if ((await tx.organization.findUnique({ where: { id: body.organizationId } }))?.kind !== 'CUSTOMER')
        throw new ApiError(
          400,
          'CUSTOMER_ORGANIZATION_REQUIRED',
          'Storage connections belong to customer organizations',
        );
      return idempotent(tx, request, identity, async () => {
        if (body.kind === 'AWS_S3') {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${body.onboardingChallengeId},25))`;
          const [challenge] = await tx.$queryRaw<
            Array<{
              organization_id: string;
              external_id: string;
              expires_at: Date;
              consumed_at: Date | null;
            }>
          >`SELECT organization_id,external_id,expires_at,consumed_at FROM storage_onboarding_challenges WHERE id=${body.onboardingChallengeId}::uuid`;
          if (
            !challenge ||
            challenge.organization_id !== body.organizationId ||
            challenge.external_id !== body.configuration?.externalId
          )
            throw new ApiError(
              400,
              'ONBOARDING_MISMATCH',
              'Challenge, customer organization and external ID must match',
            );
          if (challenge.consumed_at || challenge.expires_at.getTime() <= Date.now())
            throw new ApiError(409, 'ONBOARDING_EXPIRED_OR_CONSUMED', 'Obtain a new onboarding challenge');
        }
        const id = randomUUID(),
          rows = await tx.$queryRawUnsafe(
            'INSERT INTO storage_connections(id,organization_id,created_by,name,kind,configuration,recipients' +
              (body.kind === 'AWS_S3' ? ',onboarding_challenge_id' : '') +
              ') VALUES($1::uuid,$2::uuid,$3::uuid,$4,$5,$6::jsonb,$7::jsonb' +
              (body.kind === 'AWS_S3' ? ',$8::uuid' : '') +
              ') RETURNING ' +
              storageCols,
            id,
            body.organizationId,
            identity.userId,
            body.name,
            body.kind,
            JSON.stringify(configuration),
            JSON.stringify(body.recipients),
            ...(body.kind === 'AWS_S3' ? [body.onboardingChallengeId] : []),
          );
        await audit(tx, body.organizationId, 'storage.connection_created', id, { kind: body.kind });
        return (rows as unknown[])[0];
      });
    });
  });
  for (const kind of ['source', 'storage'] as const) {
    app.get('/api/v1/' + kind + '-connections', async (request) => {
      const identity = getIdentity(request);
      requireSession(identity);
      const query = z.object({ organizationId: uuid, ...pagination.shape }).parse(request.query);
      return withPrincipal(db, identity.userId, async (tx) => {
        await permission(tx, identity, query.organizationId, 'integration:manage');
        const rows = await tx.$queryRawUnsafe<Array<{ id: string }>>(
          'SELECT ' +
            (kind === 'source' ? sourceCols : storageCols) +
            ' FROM ' +
            kind +
            '_connections WHERE organization_id=$1::uuid AND ($2::uuid IS NULL OR id>$2::uuid) ORDER BY id LIMIT $3',
          query.organizationId,
          query.cursor ?? null,
          query.limit + 1,
        );
        return {
          items: rows.slice(0, query.limit),
          nextCursor: rows.length > query.limit ? rows[query.limit - 1]?.id : null,
        };
      });
    });
    app.delete('/api/v1/' + kind + '-connections/:id', async (request, reply) => {
      const identity = getIdentity(request);
      requireStepUp(identity);
      const id = uuid.parse((request.params as { id: string }).id);
      await withPrincipal(db, identity.userId, async (tx) => {
        const rows = await tx.$queryRawUnsafe<Array<{ organization_id: string }>>(
          'UPDATE ' +
            kind +
            "_connections SET state='REVOKED',revision=revision+1 WHERE id=$1::uuid AND state<>'REVOKED' RETURNING organization_id",
          id,
        );
        if (!rows[0]) throw new ApiError(404, 'NOT_FOUND', 'Connection not found');
        await audit(tx, rows[0].organization_id, kind + '.connection_revoked', id);
      });
      return reply.code(204).send();
    });
    app.post('/api/v1/' + kind + '-connections/:id/verify', async (request, reply) => {
      const identity = getIdentity(request);
      requireStepUp(identity);
      const id = uuid.parse((request.params as { id: string }).id);
      const row = await withPrincipal(db, identity.userId, async (tx) => {
        const rows = await tx.$queryRawUnsafe<Array<Record<string, unknown>>>(
          'SELECT * FROM ' + kind + '_connections WHERE id=$1::uuid',
          id,
        );
        if (!rows[0] || rows[0].state === 'REVOKED')
          throw new ApiError(404, 'NOT_FOUND', 'Connection not found');
        return rows[0];
      });
      if (kind === 'storage' && row.kind === 'AWS_S3') {
        if (!options.aws)
          throw new ApiError(503, 'AWS_NOT_CONFIGURED', 'AWS purpose identities must be configured');
        const result = await withPrincipal(db, identity.userId, (tx) =>
          idempotent(tx, request, identity, async () => {
            const batches = await tx.$queryRaw<
              Array<{ id: string }>
            >`SELECT eb.request_storage_verification(${id}::uuid) AS id`;
            return {
              id,
              state: 'UNVERIFIED',
              verificationBatchId: batches[0]?.id,
              verificationState: 'PENDING',
              limitations:
                'Separate export, restore and maintenance identities must complete same-revision checks. No AWS success is inferred from enqueue.',
            };
          }),
        );
        return reply.code(202).send(result);
      }
      let state = 'HEALTHY',
        error: string | null = null,
        observedVersion: string | null = null;
      try {
        if (kind === 'source') {
          const bytes = await requireVault(options).open(row.credential_ciphertext as string, {
            organizationId: row.organization_id as string,
            resourceId: id,
            purpose: 'bookstack-v1',
            version: row.credential_version as number,
          });
          try {
            const credentials = sourceCredentials.parse(JSON.parse(Buffer.from(bytes).toString('utf8'))),
              connector = new BookStackConnector(
                createBookStackTransport({
                  baseUrl: row.base_url as string,
                  privateNetwork: privatePath(options, row.network_path_id as string | undefined),
                }),
                credentials.token,
              );
            observedVersion = (await connector.health(AbortSignal.timeout(10000))).version;
          } finally {
            bytes.fill(0);
          }
        } else if (row.kind === 'LOCAL_DEV') {
          if (!['development', 'test'].includes(options.environment)) throw new Error('LOCAL_FORBIDDEN');
          const profile = (row.configuration as { localProfileId: string }).localProfileId,
            root = options.localArtifactRoots?.[profile];
          if (!root) throw new Error('LOCAL_PROFILE_REMOVED');
          await mkdir(resolve(root), { recursive: true, mode: 0o700 });
          await access(resolve(root));
        } else throw new Error('UNSUPPORTED_STORAGE_KIND');
      } catch {
        state = 'DEGRADED';
        error = 'CONNECTION_VERIFICATION_FAILED';
      }
      await withPrincipal(db, identity.userId, async (tx) => {
        const updated = await tx.$executeRawUnsafe(
          'UPDATE ' +
            kind +
            '_connections SET state=$2,last_checked_at=now(),last_error=$3' +
            (kind === 'source' ? ',observed_version=$5' : '') +
            " WHERE id=$1::uuid AND revision=$4 AND state<>'REVOKED'",
          id,
          state,
          error,
          row.revision,
          ...(kind === 'source' ? [observedVersion] : []),
        );
        if (updated !== 1)
          throw new ApiError(
            409,
            'CONNECTION_CHANGED',
            'Connection was rotated or revoked during verification',
          );
        await audit(tx, row.organization_id as string, kind + '.connection_checked', id, { state });
      });
      return {
        id,
        state,
        checkedAt: new Date().toISOString(),
        observedVersion,
        error,
        limitations:
          kind === 'source'
            ? 'Connection health does not prove scope completeness or permission fidelity.'
            : row.kind === 'LOCAL_DEV'
              ? 'Local filesystem only; not AWS evidence.'
              : 'AWS access checked; independent recovery is separate.',
      };
    });
  }
  app.get('/api/v1/storage-connections/:id/verifications', async (request) => {
    const identity = getIdentity(request);
    requireSession(identity);
    const id = uuid.parse((request.params as { id: string }).id);
    return withPrincipal(db, identity.userId, async (tx) => {
      const connection = await tx.$queryRaw<
        Array<{ id: string }>
      >`SELECT id FROM storage_connections WHERE id=${id}::uuid`;
      if (!connection[0]) throw new ApiError(404, 'NOT_FOUND', 'Connection not found');
      const items =
        await tx.$queryRaw`SELECT b.id AS "batchId",b.connection_revision AS revision,b.created_at AS "requestedAt",j.purpose,j.state,j.attempts,j.last_error AS "lastError",j.checked_at AS "checkedAt" FROM storage_verification_batches b JOIN storage_verification_jobs j ON j.batch_id=b.id WHERE b.connection_id=${id}::uuid ORDER BY b.created_at DESC,j.purpose LIMIT 90`;
      return { items, limit: 90 };
    });
  });
  app.post(
    '/api/v1/source-connections/:id/rotate',
    {
      schema: {
        body: jsonSchema(
          z
            .object({ expectedRevision: z.number().int().positive(), credentials: sourceCredentials })
            .strict(),
        ),
      },
    },
    async (request) => {
      const identity = getIdentity(request);
      requireStepUp(identity);
      const id = uuid.parse((request.params as { id: string }).id),
        body = z
          .object({ expectedRevision: z.number().int().positive(), credentials: sourceCredentials })
          .parse(request.body);
      return withPrincipal(db, identity.userId, async (tx) => {
        const rows = await tx.$queryRaw<
          Array<{ organization_id: string; credential_version: number; revision: number }>
        >`SELECT organization_id,credential_version,revision FROM source_connections WHERE id=${id}::uuid AND state<>'REVOKED' FOR UPDATE`;
        const row = rows[0];
        if (!row) throw new ApiError(404, 'NOT_FOUND', 'Connection not found');
        if (row.revision !== body.expectedRevision)
          throw new ApiError(409, 'REVISION_CONFLICT', 'Refresh connection before rotating');
        const bytes = Buffer.from(JSON.stringify(body.credentials));
        if (bytes.length > 4096)
          throw new ApiError(400, 'CREDENTIAL_SIZE_LIMIT', 'Credential envelope exceeds managed-key limit');
        let ciphertext: string;
        try {
          ciphertext = await requireVault(options).seal(bytes, {
            organizationId: row.organization_id,
            resourceId: id,
            purpose: 'bookstack-v1',
            version: row.credential_version + 1,
          });
        } finally {
          bytes.fill(0);
        }
        await tx.$executeRaw`UPDATE source_connections SET credential_ciphertext=${ciphertext},credential_version=credential_version+1,revision=revision+1,state='UNVERIFIED',last_checked_at=NULL WHERE id=${id}::uuid`;
        await audit(tx, row.organization_id, 'source.credentials_rotated', id);
        return { id, state: 'UNVERIFIED', revision: row.revision + 1 };
      });
    },
  );
  app.get('/api/v1/agreements/:id/connections', async (request) => {
    const identity = getIdentity(request);
    requireSession(identity);
    const id = uuid.parse((request.params as { id: string }).id);
    return withPrincipal(db, identity.userId, async (tx) => {
      await readAgreement(tx, id, identity);
      const rows =
        await tx.$queryRaw`SELECT agreement_id AS "agreementId",source_id AS "sourceId",storage_id AS "storageId",revision FROM agreement_connections WHERE agreement_id=${id}::uuid`;
      return (rows as unknown[])[0] ?? { agreementId: id, sourceId: null, storageId: null, revision: 0 };
    });
  });
  app.post(
    '/api/v1/agreements/:id/connections',
    {
      schema: {
        body: jsonSchema(
          z
            .object({
              kind: z.enum(['SOURCE', 'STORAGE']),
              connectionId: uuid,
              expectedRevision: z.number().int().nonnegative(),
            })
            .strict(),
        ),
      },
    },
    async (request) => {
      const identity = getIdentity(request);
      requireStepUp(identity);
      const id = uuid.parse((request.params as { id: string }).id),
        body = z
          .object({
            kind: z.enum(['SOURCE', 'STORAGE']),
            connectionId: uuid,
            expectedRevision: z.number().int().nonnegative(),
          })
          .parse(request.body);
      try {
        return await withPrincipal(db, identity.userId, async (tx) => {
          await readAgreement(tx, id, identity);
          return idempotent(tx, request, identity, async () => {
            const rows = await tx.$queryRaw<
              Array<{ revision: number }>
            >`SELECT eb.bind_agreement_connection(${id}::uuid,${body.connectionId}::uuid,${body.kind},${body.expectedRevision}) AS revision`;
            return { agreementId: id, ...rows[0] };
          });
        });
      } catch (error) {
        if (sqlState(error) === 'P0001')
          throw new ApiError(
            409,
            'CONNECTION_BINDING_DENIED',
            'Party ownership, healthy connection and current revision are required',
          );
        throw error;
      }
    },
  );
}
