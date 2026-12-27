import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { validateDrillWrappingKey } from '../../../packages/crypto/src/drill-grant.ts';
import { type Database, type Transaction, withPrincipal } from '../../../packages/db/src/client.ts';
import { canonicalTerms } from '../../../packages/domain/src/agreement.ts';
import {
  assertDrillAdmission,
  type DrillResourceAssessment,
} from '../../../packages/domain/src/drill-resource-profile.ts';
import {
  previewStandingConsent,
  StandingConsentSchema,
  type StandingContext,
  StandingPreviewInputSchema,
  validateStandingConfirmation,
} from '../../../packages/domain/src/standing-drill.ts';
import { ApiError, digest, type Identity, requireSession, requireStepUp } from './auth.ts';
import type { DrillRouteOptions } from './drill-routes.ts';
import { jsonSchema, uuid } from './schemas.ts';
import { getIdentity, idempotent, readAgreement } from './server.ts';

export function standingAutomationPath(method: string, path: string): boolean {
  return (
    method === 'POST' &&
    /^\/api\/v1\/drill-automation\/(?:lease|requests\/[a-f0-9-]{36}\/envelope)$/.test(path)
  );
}
function automationHash(request: FastifyRequest): string {
  const header = request.headers.authorization;
  if (
    request.cookies.eb_session ||
    typeof header !== 'string' ||
    !/^Bearer ebd_[A-Za-z0-9_-]{43}$/.test(header) ||
    header.length !== 54
  )
    throw new ApiError(
      401,
      'AUTOMATION_CREDENTIAL_REQUIRED',
      'Use the dedicated customer automation credential, not a session or general API key',
    );
  return digest(header.slice(7));
}
function assuredSession(identity: Identity): string {
  requireStepUp(identity);
  if (!identity.sessionId)
    throw new ApiError(403, 'FRESH_OWNER_SESSION_REQUIRED', 'A fresh customer-owner session is required');
  return identity.sessionId;
}
function policy<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(
      409,
      'STANDING_CONSENT_OR_PROFILE_CHANGED',
      'Reload the exact accepted scope, due slots and resource profile before approving this finite authority',
    );
  }
}
async function context(
  tx: Transaction,
  identity: Identity,
  agreementId: string,
  options: DrillRouteOptions,
): Promise<StandingContext> {
  const agreement = await readAgreement(tx, agreementId, identity, true);
  const [role] = await tx.$queryRaw<
    Array<{ role: string | null }>
  >`SELECT eb.role(${agreement.customer_id}::uuid) AS role`;
  if (role?.role !== 'customer_owner')
    throw new ApiError(
      403,
      'CUSTOMER_OWNER_REQUIRED',
      'Only the customer owner may authorize unattended drill access',
    );
  if (agreement.acceptance !== 'ACCEPTED')
    throw new ApiError(
      409,
      'EXACT_ACCEPTED_TERMS_REQUIRED',
      'Both parties must accept this exact scope first',
    );
  const key = options.wrappingKey;
  if (!key)
    throw new ApiError(
      503,
      'MANAGED_DRILL_WRAPPING_KEY_REQUIRED',
      'A reviewed full wrapping-key ARN and SPKI fingerprint are required',
    );
  // Read-only application permission; the consent-creation function locks and rechecks this exact anchor atomically.
  const [schedule] = await tx.$queryRaw<
    Array<{ next_due: Date }>
  >`SELECT date_trunc('milliseconds',next_test_at) AS next_due FROM recovery_schedules WHERE agreement_id=${agreement.id}::uuid`;
  if (!schedule)
    throw new ApiError(
      409,
      'DURABLE_RECOVERY_SCHEDULE_REQUIRED',
      'Configure the recovery schedule before previewing its exact due slots',
    );
  const terms = agreement.terms as { scope: { recipientFingerprints: string[] }; testScheduleHours: number };
  const [baseline] = await tx.$queryRaw<
    Array<{
      id: string;
      state: string;
      manifest_digest: string;
      drill_resource_assessment: DrillResourceAssessment | null;
    }>
  >`SELECT id,state,manifest_digest,drill_resource_assessment FROM snapshots WHERE agreement_id=${agreement.id}::uuid ORDER BY created_at DESC,id DESC LIMIT 1`;
  if (
    !baseline ||
    !['EXPORTED', 'VERIFIED', 'STALE'].includes(baseline.state) ||
    !baseline.drill_resource_assessment ||
    Date.parse(baseline.drill_resource_assessment.snapshotExpiresAt) <= Date.now()
  )
    throw new ApiError(
      409,
      'ELIGIBLE_RESOURCE_BASELINE_REQUIRED',
      'Export the complete scope and confirm that every mandatory object and permission test fits this isolated profile before consent',
    );
  return {
    agreementId: agreement.id,
    customerOrganizationId: agreement.customer_id,
    termsVersion: agreement.version,
    termsDigest: agreement.terms_digest,
    scopeDigest: digest(canonicalTerms(terms.scope)),
    acceptedRecipientFingerprints: terms.scope.recipientFingerprints,
    cadenceHours: terms.testScheduleHours,
    nextDueAnchor: schedule.next_due.toISOString(),
    coverageStart: agreement.coverage_start.toISOString(),
    coverageEnd: agreement.coverage_end.toISOString(),
    wrappingKeyArn: key.keyArn,
    wrappingKeyFingerprint: key.fingerprint,
    baselineSnapshotId: baseline.id,
    baselineManifestDigest: baseline.manifest_digest,
    baselineAssessment: policy(() => assertDrillAdmission(baseline.drill_resource_assessment)),
  };
}
const confirmation = z.strictObject({
  consent: StandingConsentSchema,
  consentDigest: z
    .string()
    .length(64)
    .regex(/^[a-f0-9]{64}$/),
  confirmation: z.literal('AUTHORIZE_FINITE_DISTINCT_DRILL_KEY_SCHEDULE'),
});
const keyInput = z.strictObject({
  tokenHash: z
    .string()
    .length(64)
    .regex(/^[a-f0-9]{64}$/),
  prefix: z
    .string()
    .length(12)
    .regex(/^ebd_[A-Za-z0-9_-]{8}$/),
});
const pageInput = z.strictObject({
  after: uuid.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

export function installStandingDrillRoutes(
  app: FastifyInstance,
  db: Database,
  options: DrillRouteOptions = {},
) {
  if (options.wrappingKey) validateDrillWrappingKey(options.wrappingKey);
  app.post(
    '/api/v1/agreements/:id/standing-drills/preview',
    {
      schema: {
        body: jsonSchema(StandingPreviewInputSchema),
        response: {
          200: jsonSchema(
            z.strictObject({
              consent: StandingConsentSchema,
              consentDigest: z.string(),
              wrappingKey: z.unknown(),
              warning: z.string(),
            }),
          ),
        },
      },
    },
    async (request) => {
      const identity = getIdentity(request);
      requireSession(identity);
      return withPrincipal(db, identity.userId, async (tx) => {
        const current = await context(
          tx,
          identity,
          uuid.parse((request.params as { id: string }).id),
          options,
        );
        const consent = policy(() => previewStandingConsent(request.body, current));
        return {
          consent,
          consentDigest: digest(canonicalTerms(consent)),
          wrappingKey: options.wrappingKey,
          warning:
            'Operational deadlines do not alter claim rights or report freshness. Revocation cannot recall plaintext already processed. Keep the independent customer recovery key out of automation.',
        };
      });
    },
  );
  app.post(
    '/api/v1/agreements/:id/standing-drills',
    { schema: { body: jsonSchema(confirmation) } },
    async (request) => {
      const identity = getIdentity(request),
        sid = assuredSession(identity),
        body = confirmation.parse(request.body);
      const agreementId = uuid.parse((request.params as { id: string }).id);
      return withPrincipal(db, identity.userId, (tx) =>
        idempotent(tx, request, identity, async () => {
          const current = await context(tx, identity, agreementId, options);
          const consent = policy(() => validateStandingConfirmation(body.consent, current));
          if (digest(canonicalTerms(consent)) !== body.consentDigest)
            throw new ApiError(409, 'CONSENT_DIGEST_MISMATCH', 'Preview and approve the exact consent again');
          const [row] = await tx.$queryRaw<
            Array<{ id: string; state: string; revision: number }>
          >`SELECT id,state,revision FROM eb.create_standing_authority(${canonicalTerms(consent)},${body.consentDigest},${sid}::uuid)`;
          if (!row)
            throw new ApiError(
              409,
              'STANDING_AUTHORITY_NOT_CREATED',
              'Reload the exact schedule and retry safely',
            );
          return { ...row, consent, consentDigest: body.consentDigest, financialObligationsUnchanged: true };
        }),
      );
    },
  );
  app.get('/api/v1/agreements/:id/standing-drills', async (request) => {
    const identity = getIdentity(request);
    requireSession(identity);
    const agreementId = uuid.parse((request.params as { id: string }).id),
      page = pageInput.parse(request.query);
    return withPrincipal(db, identity.userId, async (tx) => {
      await readAgreement(tx, agreementId, identity);
      const rows = await tx.$queryRaw<
        Array<Record<string, unknown> & { id: string }>
      >`SELECT id,state,revision,consent,consent_digest AS "consentDigest",approved_by AS "approvedBy",created_at AS "createdAt",expires_at AS "expiresAt",consumed_runs AS "consumedRuns",slot_count AS "slotCount",reserved_transport_bytes::text AS "reservedTransportBytes",accounted_transport_bytes::text AS "accountedTransportBytes" FROM standing_drill_authorities WHERE agreement_id=${agreementId}::uuid AND(${page.after ?? null}::uuid IS NULL OR id>${page.after ?? null}::uuid) ORDER BY id LIMIT ${page.limit + 1}`;
      return {
        items: rows.slice(0, page.limit),
        nextCursor: rows.length > page.limit ? rows[page.limit - 1]?.id : null,
      };
    });
  });
  app.get('/api/v1/standing-drills/:id/requests', async (request) => {
    const identity = getIdentity(request);
    requireSession(identity);
    const authorityId = uuid.parse((request.params as { id: string }).id),
      page = pageInput.parse(request.query);
    return withPrincipal(db, identity.userId, async (tx) => {
      const rows = await tx.$queryRaw<
        Array<Record<string, unknown> & { id: string }>
      >`SELECT id,slot,state,due_at AS "dueAt",execution_not_after AS "executionNotAfter",snapshot_id AS "snapshotId",job_id AS "jobId",grant_id AS "grantId",lease_attempt AS "leaseAttempt",error_code AS "errorCode",reserved_transport_bytes::text AS "reservedTransportBytes",accounted_transport_bytes::text AS "accountedTransportBytes" FROM standing_drill_requests WHERE authority_id=${authorityId}::uuid AND(${page.after ?? null}::uuid IS NULL OR id>${page.after ?? null}::uuid) ORDER BY id LIMIT ${page.limit + 1}`;
      return {
        items: rows.slice(0, page.limit),
        nextCursor: rows.length > page.limit ? rows[page.limit - 1]?.id : null,
      };
    });
  });
  app.get('/api/v1/standing-drills/:id', async (request) => {
    const identity = getIdentity(request);
    requireSession(identity);
    const authorityId = uuid.parse((request.params as { id: string }).id);
    return withPrincipal(db, identity.userId, async (tx) => {
      const [row] =
        (await tx.$queryRaw`SELECT id,state,revision,consent,consent_digest AS "consentDigest",approved_by AS "approvedBy",created_at AS "createdAt",expires_at AS "expiresAt",consumed_runs AS "consumedRuns",slot_count AS "slotCount",reserved_transport_bytes::text AS "reservedTransportBytes",accounted_transport_bytes::text AS "accountedTransportBytes" FROM standing_drill_authorities WHERE id=${authorityId}::uuid`) as Array<
          Record<string, unknown>
        >;
      if (!row) throw new ApiError(404, 'STANDING_AUTHORITY_NOT_FOUND', 'This authority is unavailable');
      return row;
    });
  });
  app.post(
    '/api/v1/standing-drills/:id/state',
    {
      schema: {
        body: jsonSchema(
          z.strictObject({
            state: z.enum(['ACTIVE', 'PAUSED', 'REVOKED']),
            revision: z.number().int().positive(),
          }),
        ),
      },
    },
    async (request) => {
      const identity = getIdentity(request),
        sid = assuredSession(identity),
        authorityId = uuid.parse((request.params as { id: string }).id);
      const body = request.body as { state: string; revision: number };
      return withPrincipal(db, identity.userId, (tx) =>
        idempotent(tx, request, identity, async () => {
          const [row] = await tx.$queryRaw<
            Array<{ id: string; state: string; revision: number }>
          >`SELECT id,state,revision FROM eb.change_standing_authority(${authorityId}::uuid,${body.state},${body.revision},${sid}::uuid)`;
          return {
            ...row,
            financialObligationsUnchanged: true,
            alreadyProcessedPlaintextCannotBeRecalled: true,
          };
        }),
      );
    },
  );
  app.get('/api/v1/standing-drills/:id/automation-configuration', async (request) => {
    const identity = getIdentity(request);
    requireSession(identity);
    const authorityId = uuid.parse((request.params as { id: string }).id);
    return withPrincipal(db, identity.userId, async (tx) => {
      const [row] = await tx.$queryRaw<
        Array<{ consent: unknown; consent_digest: string }>
      >`SELECT consent,consent_digest FROM standing_drill_authorities WHERE id=${authorityId}::uuid`;
      if (!row) throw new ApiError(404, 'STANDING_AUTHORITY_NOT_FOUND', 'This authority is unavailable');
      const consent = StandingConsentSchema.parse(row.consent),
        key = options.wrappingKey;
      if (!key || key.keyArn !== consent.wrappingKeyArn || key.fingerprint !== consent.wrappingKeyFingerprint)
        throw new ApiError(
          409,
          'STANDING_WRAPPING_KEY_UNAVAILABLE',
          'The exact approved wrapping key is not available; do not substitute a rotated key or change existing consent',
        );
      return { consent, consentDigest: row.consent_digest, wrappingKey: key };
    });
  });
  app.post(
    '/api/v1/standing-drills/:id/automation-keys',
    { schema: { body: jsonSchema(keyInput) } },
    async (request) => {
      const identity = getIdentity(request),
        sid = assuredSession(identity),
        authorityId = uuid.parse((request.params as { id: string }).id),
        body = keyInput.parse(request.body);
      return withPrincipal(db, identity.userId, (tx) =>
        idempotent(tx, request, identity, async () => {
          const [row] = await tx.$queryRaw<
            Array<{ id: string }>
          >`SELECT eb.create_standing_key(${authorityId}::uuid,${body.tokenHash},${body.prefix},${sid}::uuid) AS id`;
          return { ...row, authorityId, previousKeysRevoked: true, tokenStoredByPlatform: false };
        }),
      );
    },
  );
  app.get('/api/v1/standing-drills/:id/automation-keys', async (request) => {
    const identity = getIdentity(request);
    requireSession(identity);
    const authorityId = uuid.parse((request.params as { id: string }).id);
    return withPrincipal(db, identity.userId, async (tx) => ({
      items:
        await tx.$queryRaw`SELECT id,prefix,created_at AS "createdAt",expires_at AS "expiresAt",revoked_at AS "revokedAt",last_used_at AS "lastUsedAt" FROM standing_drill_keys WHERE authority_id=${authorityId}::uuid ORDER BY created_at DESC LIMIT 100`,
    }));
  });
  app.delete('/api/v1/standing-drill-keys/:id', async (request, reply) => {
    const identity = getIdentity(request),
      sid = assuredSession(identity),
      id = uuid.parse((request.params as { id: string }).id);
    await withPrincipal(
      db,
      identity.userId,
      (tx) => tx.$executeRaw`SELECT eb.revoke_standing_key(${id}::uuid,${sid}::uuid)`,
    );
    return reply.code(204).send();
  });
  app.post(
    '/api/v1/drill-automation/lease',
    {
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: { body: jsonSchema(z.strictObject({ authorityId: uuid, requestId: uuid.optional() })) },
    },
    async (request) => {
      const hash = automationHash(request),
        body = request.body as { authorityId: string; requestId?: string };
      const [row] = await db.$queryRaw<
        Array<{ request: unknown }>
      >`SELECT eb.lease_standing_envelope(${hash},${body.authorityId}::uuid,${body.requestId ?? null}::uuid) AS request`;
      return { request: row?.request ?? null };
    },
  );
  app.post(
    '/api/v1/drill-automation/requests/:id/envelope',
    {
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: {
        body: jsonSchema(
          z.strictObject({
            authorityId: uuid,
            leaseToken: uuid,
            ciphertextBase64: z
              .string()
              .length(684)
              .regex(/^[A-Za-z0-9+/]+={0,2}$/),
          }),
        ),
      },
    },
    async (request) => {
      const hash = automationHash(request),
        requestId = uuid.parse((request.params as { id: string }).id);
      const body = request.body as { authorityId: string; leaseToken: string; ciphertextBase64: string };
      const [row] = await db.$queryRaw<
        Array<{ result: unknown }>
      >`SELECT eb.submit_standing_envelope(${hash},${body.authorityId}::uuid,${requestId}::uuid,${body.leaseToken}::uuid,${body.ciphertextBase64}) AS result`;
      return row?.result;
    },
  );
}
