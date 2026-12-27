import { randomBytes } from 'node:crypto';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import Fastify, { type FastifyRequest, LogController } from 'fastify';
import { z } from 'zod';
import {
  assertApplicationRole,
  type Database,
  type Transaction,
  withPrincipal,
} from '../../../packages/db/src/client.ts';
import { sqlState } from '../../../packages/db/src/errors.ts';
import { canonicalTerms, protectionState } from '../../../packages/domain/src/agreement.ts';
import { type Permission, permits } from '../../../packages/domain/src/authorization.ts';
import { assessNewEnrollment } from '../../../packages/domain/src/enrollment-admission.ts';
import { billingAccountLockKey } from '../../../packages/integrations/src/billing-account-lock.ts';
import type { CredentialVault } from '../../../packages/integrations/src/credential-vault.ts';
import { createHttpLogPrivacy } from '../../../packages/integrations/src/http-log-privacy.ts';
import type { SesFeedbackReceiver } from '../../../packages/integrations/src/ses-feedback-postgres.ts';
import { BILLING_REVENUE_MAX_AGE_MS } from '../../../packages/integrations/src/stripe-subscription-revenue.ts';
import type { WebhookSecretVault } from '../../../packages/integrations/src/webhooks.ts';
import { installAuditExportRoutes } from './audit-export-routes.ts';
import {
  ApiError,
  authenticate,
  csrf,
  digest,
  type Identity,
  installOidc,
  type OidcConfig,
  requireScope,
  requireSession,
  requireStepUp,
  type VerifiedEmailRecorder,
} from './auth.ts';
import { type BillingRouteOptions, installBillingRoutes } from './billing-routes.ts';
import { type ConnectionOptions, installConnectionRoutes } from './connection-routes.ts';
import { type DrillRouteOptions, installDrillRoutes } from './drill-routes.ts';
import { installFinanceOperationsRoutes } from './finance-operations-routes.ts';
import { type FinanceRouteOptions, installFinanceRoutes } from './finance-routes.ts';
import { type FinancialBindingOptions, installFinancialBindingRoutes } from './financial-binding-routes.ts';
import type { GeneralNotifications } from './general-notification-reader.ts';
import { installGeneralNotificationRoutes } from './general-notification-routes.ts';
import {
  installMigrationDeliveryRoutes,
  type MigrationDeliveryCapability,
} from './migration-delivery-routes.ts';
import type { NotificationDeliveryReader } from './notification-delivery-reader.ts';
import type { NotificationFeedbackReader } from './notification-feedback-reader.ts';
import { installNotificationFeedbackRoutes } from './notification-feedback-routes.ts';
import { installOrganizationRoutes } from './organization-routes.ts';
import { installPrivacyReviewRoutes, type PrivacyReviewCapability } from './privacy-review-routes.ts';
import { installPrivacyRoutes } from './privacy-routes.ts';
import { installPublicProofRoutes, publicProofPath } from './public-proof-routes.ts';
import { installRecoveryLifecycleRoutes } from './recovery-lifecycle-routes.ts';
import { installRecoveryNoticeRoutes } from './recovery-notice-routes.ts';
import {
  acceptanceInput,
  agreementInput,
  apiKeyInput,
  contactInput,
  jsonSchema,
  organizationInput,
  pagination,
  relationshipInput,
  uuid,
} from './schemas.ts';
import { installSesFeedbackRoutes } from './ses-feedback-routes.ts';
import { installStandingDrillRoutes, standingAutomationPath } from './standing-drill-routes.ts';
import { installSupportRoutes } from './support-routes.ts';
import { installWalletRoutes, type WalletRouteOptions } from './wallet-routes.ts';
import { installWebhookRoutes } from './webhook-routes.ts';
export interface ServerOptions {
  wallet?: WalletRouteOptions;
  billing?: BillingRouteOptions;
}

export interface ServerOptions {
  db: Database;
  oidc?: OidcConfig;
  recordVerifiedEmail?: VerifiedEmailRecorder;
  notificationDeliveries?: NotificationDeliveryReader;
  notificationFeedback?: NotificationFeedbackReader;
  sesFeedback?: SesFeedbackReceiver;
  generalNotifications?: GeneralNotifications;
  privacyReview?: PrivacyReviewCapability;
  migrationDelivery?: MigrationDeliveryCapability;
  environment: 'test' | 'development' | 'staging' | 'production';
  logger?: boolean;
  loggerStream?: { write(message: string): void };
  finance?: FinanceRouteOptions;
  financialBinding?: FinancialBindingOptions;
  webhookVault?: WebhookSecretVault;
  webhookTargetValidator?: (url: string) => Promise<unknown>;
  invitationVault?: CredentialVault;
  connections?: Omit<ConnectionOptions, 'environment'>;
  drill?: DrillRouteOptions;
}
type AgreementRow = {
  id: string;
  vendor_id: string;
  customer_id: string;
  service: string;
  protected_account: string;
  terms: unknown;
  terms_digest: string;
  version: number;
  acceptance: 'DRAFT' | 'ACCEPTED';
  financial_status: 'UNFUNDED' | 'PENDING' | 'FINALIZED' | 'LOCAL_FINALIZED';
  reserve_cap: string;
  finalized_allocation: string;
  recovery_status: 'NOT_RUN' | 'HEALTHY' | 'DEGRADED' | 'STALE';
  coverage_start: Date;
  coverage_end: Date;
  notice_deadline: Date;
  created_at: Date;
  revision: number;
};
export const getIdentity = (request: FastifyRequest) => {
  if (!request.identity) throw new ApiError(401, 'UNAUTHORIZED', 'Authentication required');
  return request.identity;
};
const paramsId = (request: FastifyRequest) => uuid.parse((request.params as { id: string }).id);
export async function permission(
  tx: Transaction,
  identity: Identity,
  org: string,
  action: Permission,
): Promise<void> {
  if (identity.organizationId && identity.organizationId !== org)
    throw new ApiError(403, 'INSUFFICIENT_SCOPE', 'Key is bound to another organization');
  const found = await tx.$queryRaw<Array<{ role: string }>>`SELECT eb.role(${org}::uuid) AS role`;
  if (!found[0]?.role || !permits(found[0].role, action))
    throw new ApiError(403, 'FORBIDDEN', 'Your role does not permit this action');
}
export async function readAgreement(
  tx: Transaction,
  id: string,
  identity: Identity,
  lock = false,
): Promise<AgreementRow> {
  const rows = lock
    ? await tx.$queryRaw<
        AgreementRow[]
      >`SELECT *,reserve_cap::text,finalized_allocation::text FROM agreements WHERE id=${id}::uuid FOR UPDATE`
    : await tx.$queryRaw<
        AgreementRow[]
      >`SELECT *,reserve_cap::text,finalized_allocation::text FROM agreements WHERE id=${id}::uuid`;
  const row = rows[0];
  if (
    !row ||
    (identity.organizationId &&
      identity.organizationId !== row.vendor_id &&
      identity.organizationId !== row.customer_id)
  )
    throw new ApiError(404, 'NOT_FOUND', 'Agreement not found');
  return row;
}
async function presentAgreement(tx: Transaction, row: AgreementRow) {
  const metadata = row.terms as { chainId?: number; asset?: string };
  const evidenceRows = await tx.$queryRaw<
    Array<{ evidence: { health: { state: string }; observedAt: string | null } | null }>
  >`SELECT eb.agreement_indexer_evidence(${row.id}::uuid) AS evidence`;
  const fundingEvidence = evidenceRows[0]?.evidence ?? { health: { state: 'UNKNOWN' }, observedAt: null };
  const observed = Date.parse(fundingEvidence.observedAt ?? ''),
    now = Date.now();
  const fundingEvidenceFresh =
    fundingEvidence.health.state === 'HEALTHY' &&
    Number.isFinite(observed) &&
    observed <= now &&
    now - observed < 300000;
  const acceptances = await tx.$queryRaw<
    Array<{ organizationId: string; userId: string; acceptedAt: Date; termsDigest: string }>
  >`SELECT organization_id AS "organizationId",user_id AS "userId",accepted_at AS "acceptedAt",terms_digest AS "termsDigest" FROM acceptances WHERE agreement_id=${row.id}::uuid ORDER BY accepted_at`;
  return {
    id: row.id,
    vendorOrgId: row.vendor_id,
    customerOrgId: row.customer_id,
    service: row.service,
    protectedAccount: row.protected_account,
    terms: row.terms,
    termsDigest: row.terms_digest,
    version: row.version,
    acceptance: row.acceptance,
    financialStatus: row.financial_status,
    currentFundingStatus:
      ['FINALIZED', 'LOCAL_FINALIZED'].includes(row.financial_status) && !fundingEvidenceFresh
        ? 'STALE'
        : row.financial_status,
    fundingEvidence: { ...fundingEvidence, fresh: fundingEvidenceFresh, storedAmountsAreLastKnown: true },
    chainId: metadata.chainId ?? null,
    asset: metadata.chainId === 31337 ? 'TESTUSDC' : (metadata.asset ?? 'UNKNOWN'),
    financialEnvironment:
      metadata.chainId === 31337
        ? 'LOCAL_SIMULATION'
        : metadata.chainId === 84532
          ? 'BASE_SEPOLIA_EXTERNAL'
          : metadata.chainId === 8453
            ? 'BASE_MAINNET'
            : 'UNBOUND',
    reserveCap: row.reserve_cap,
    finalizedAllocation: row.finalized_allocation,
    recoveryStatus: row.recovery_status,
    coverageStart: row.coverage_start,
    coverageEnd: row.coverage_end,
    noticeDeadline: row.notice_deadline,
    createdAt: row.created_at,
    revision: row.revision,
    acceptances,
    protectionState: protectionState(
      {
        acceptance: row.acceptance,
        financialStatus: row.financial_status,
        fundingEvidenceFresh,
        cap: BigInt(row.reserve_cap),
        finalizedAllocation: BigInt(row.finalized_allocation),
        start: row.coverage_start,
        end: row.coverage_end,
        recoveryStatus: row.recovery_status,
      },
      new Date(),
    ),
  };
}
export async function idempotent<T>(
  tx: Transaction,
  request: FastifyRequest,
  identity: Identity,
  fn: () => Promise<T>,
): Promise<T> {
  const key = request.headers['idempotency-key'];
  if (typeof key !== 'string' || !/^[A-Za-z0-9_.:-]{8,100}$/.test(key))
    throw new ApiError(
      400,
      'IDEMPOTENCY_REQUIRED',
      'Supply an Idempotency-Key containing 8 to 100 safe characters',
    );
  const route = request.method + ' ' + request.url.split('?')[0];
  const hash = digest(canonicalTerms(request.body ?? {}));
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${identity.userId + '|' + route + '|' + key},0))`;
  const existing = await tx.$queryRaw<
    Array<{ payload_digest: string; response: T }>
  >`SELECT payload_digest,response FROM idempotency_records WHERE user_id=${identity.userId}::uuid AND route=${route} AND key=${key}`;
  if (existing[0]) {
    if (existing[0].payload_digest !== hash)
      throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', 'Key was already used with a different request');
    return existing[0].response;
  }
  const result = await fn();
  await tx.$executeRaw`INSERT INTO idempotency_records(user_id,route,key,payload_digest,response) VALUES(${identity.userId}::uuid,${route},${key},${hash},${JSON.stringify(result)}::jsonb)`;
  return result;
}
export async function audit(
  tx: Transaction,
  org: string,
  action: string,
  target: string,
  details: Record<string, unknown> = {},
) {
  await tx.$queryRaw`SELECT eb.audit(${org}::uuid,${action},${target},${JSON.stringify(details)}::jsonb)`;
}
export async function createServer(options: ServerOptions) {
  if (options.loggerStream && options.environment !== 'test') throw new Error('TEST_LOG_CAPTURE_FORBIDDEN');
  if (options.finance?.testClock && options.environment !== 'test')
    throw new Error('TEST_FINANCIAL_CLOCK_FORBIDDEN');
  const { db } = options;
  await assertApplicationRole(db);
  if (options.webhookTargetValidator && options.environment !== 'test')
    throw new Error('Webhook target-validation override is test-only');
  const registeredLogRoutes: string[] = [];
  let logPrivacy = createHttpLogPrivacy(registeredLogRoutes);
  const app = Fastify({
    logController: new LogController({ disableRequestLogging: true }),
    ajv: { customOptions: { removeAdditional: false } },
    logger: options.logger
      ? {
          redact: ['req.headers.authorization', 'req.headers.cookie', 'req.body', 'res.headers.set-cookie'],
          ...(options.loggerStream ? { stream: options.loggerStream } : {}),
          serializers: {
            req(request) {
              try {
                const trusted = request as FastifyRequest;
                return {
                  ...logPrivacy.request({
                    method: trusted.method,
                    routeTemplate: trusted.routeOptions?.url,
                  }),
                };
              } catch {
                return { ...logPrivacy.request({}) };
              }
            },
            res(reply) {
              try {
                return {
                  statusCode: logPrivacy.response({ statusCode: reply.statusCode }).statusCode ?? undefined,
                };
              } catch {
                return { statusCode: undefined };
              }
            },
            err(error) {
              return {
                ...logPrivacy.error(error),
                type: 'SafeHttpError',
                message: 'request.failed',
                stack: '',
              };
            },
          },
        }
      : false,
    bodyLimit: 131072,
    trustProxy: false,
    requestIdHeader: false,
    genReqId: () => randomBytes(12).toString('hex'),
  });
  app.addHook('onRoute', (route) => {
    registeredLogRoutes.push(route.url);
    logPrivacy = createHttpLogPrivacy(registeredLogRoutes);
  });
  await app.register(cookie);
  await app.register(helmet, {
    contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
  });
  await app.register(rateLimit, { max: 200, timeWindow: '1 minute' });
  await app.register(swagger, {
    openapi: {
      info: { title: 'ExitBond API', version: '0.1.0' },
      components: {
        securitySchemes: {
          apiKey: { type: 'http', scheme: 'bearer' },
          session: { type: 'apiKey', in: 'cookie', name: 'eb_session' },
        },
      },
    },
  });
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string' },
    (_request, body, done) => done(null, Object.fromEntries(new URLSearchParams(body.toString()))),
  );
  app.decorateRequest('identity', null);
  app.addHook('onRequest', async (request, reply) => {
    reply.header('cache-control', 'no-store').header('x-request-id', request.id);
  });
  app.addHook('preHandler', async (request) => {
    if (
      request.url.startsWith('/api/v1/') &&
      !['/api/v1/contact', '/api/v1/openapi.json'].includes(request.url.split('?')[0] ?? '') &&
      !publicProofPath(request.method, request.url.split('?')[0] ?? '') &&
      !standingAutomationPath(request.method, request.url.split('?')[0] ?? '')
    ) {
      request.identity = await authenticate(request, db);
      csrf(request, request.identity);
    }
  });
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ApiError)
      return reply
        .code(error.statusCode)
        .send({ error: { code: error.code, message: error.message, requestId: request.id } });
    if (error instanceof z.ZodError || (error as { validation?: unknown }).validation)
      return reply.code(400).send({
        error: {
          code: 'INVALID_REQUEST',
          message: 'Request does not match the documented schema',
          requestId: request.id,
        },
      });
    const e = error as { code?: string; meta?: { code?: string }; statusCode?: number };
    if (e.code === 'FST_ERR_CTP_BODY_TOO_LARGE')
      return reply.code(413).send({
        error: {
          code: 'PAYLOAD_TOO_LARGE',
          message: 'Request body exceeds the allowed limit',
          requestId: request.id,
        },
      });
    if (e.code === 'P2002' || sqlState(error) === '23505')
      return reply.code(409).send({
        error: {
          code: 'CONFLICT',
          message: 'This operation conflicts with an existing record',
          requestId: request.id,
        },
      });
    if (sqlState(error) === '23514')
      return reply.code(409).send({
        error: {
          code: 'CONSTRAINT_CONFLICT',
          message: 'A current policy or state constraint prevents this operation',
          requestId: request.id,
        },
      });
    if (e.code === 'P2003' || sqlState(error) === '23503')
      return reply.code(400).send({
        error: {
          code: 'INVALID_REFERENCE',
          message: 'A supplied reference is invalid',
          requestId: request.id,
        },
      });
    if (e.statusCode === 429)
      return reply.code(429).send({
        error: { code: 'RATE_LIMITED', message: 'Too many requests; retry later', requestId: request.id },
      });
    request.log.error(
      { event: 'request.failed', requestId: request.id, error: logPrivacy.error(error) },
      'request.failed',
    );
    return reply.code(500).send({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'The operation could not be completed',
        requestId: request.id,
      },
    });
  });
  app.get('/health/live', async () => ({ status: 'alive' }));
  app.get('/health/ready', async (_request, reply) => {
    try {
      await db.$queryRaw`SELECT 1`;
      return reply.code(options.oidc ? 200 : 503).send({
        status: options.oidc ? 'dependencies_configured' : 'not_ready',
        database: 'reachable',
        identity: options.oidc ? 'configured_not_probed' : 'unconfigured',
      });
    } catch {
      return reply.code(503).send({
        status: 'not_ready',
        database: 'unavailable',
        identity: options.oidc ? 'configured_not_probed' : 'unconfigured',
      });
    }
  });
  await installOidc(app, db, options.oidc, options.recordVerifiedEmail);
  await installOrganizationRoutes(app, db, options.invitationVault);
  installConnectionRoutes(app, db, { ...options.connections, environment: options.environment });
  app.get('/api/v1/openapi.json', async () => app.swagger());
  app.get('/api/v1/me', async (request) => {
    const identity = getIdentity(request);
    return withPrincipal(db, identity.userId, async (tx) => {
      const users = await tx.$queryRaw<
        Array<{ id: string; email: string }>
      >`SELECT id,email FROM users WHERE id=${identity.userId}::uuid`;
      const memberships =
        await tx.$queryRaw`SELECT m.organization_id AS "organizationId",o.name,o.kind,m.role FROM memberships m JOIN organizations o ON o.id=m.organization_id WHERE m.user_id=${identity.userId}::uuid AND m.revoked_at IS NULL AND (${identity.organizationId ?? null}::uuid IS NULL OR m.organization_id=${identity.organizationId ?? null}::uuid) ORDER BY o.name`;
      return {
        user: users[0],
        memberships,
        csrfToken: identity.csrfToken ?? null,
        authentication: { method: identity.method, mfa: identity.mfa },
      };
    });
  });
  app.get('/api/v1/sessions', async (request) => {
    const identity = getIdentity(request);
    requireSession(identity);
    return withPrincipal(db, identity.userId, async (tx) => ({
      items: await tx.$queryRaw`SELECT * FROM eb.list_sessions()`,
      nextCursor: null,
    }));
  });
  app.delete('/api/v1/sessions/:id', async (request, reply) => {
    const identity = getIdentity(request);
    requireSession(identity);
    await withPrincipal(
      db,
      identity.userId,
      (tx) => tx.$executeRaw`SELECT eb.revoke_session(${paramsId(request)}::uuid)`,
    );
    return reply.code(204).send();
  });
  app.get('/api/v1/organizations', async (request) => {
    const identity = getIdentity(request);
    requireSession(identity);
    const p = pagination.parse(request.query);
    return withPrincipal(db, identity.userId, async (tx) => {
      const rows = await tx.$queryRaw<
        Array<{ id: string }>
      >`SELECT o.id,o.name,o.kind,m.role,o.created_at AS "createdAt" FROM organizations o JOIN memberships m ON m.organization_id=o.id WHERE m.user_id=${identity.userId}::uuid AND m.revoked_at IS NULL AND (${p.cursor ?? null}::uuid IS NULL OR o.id>${p.cursor ?? null}::uuid) ORDER BY o.id LIMIT ${p.limit + 1}`;
      return {
        items: rows.slice(0, p.limit),
        nextCursor: rows.length > p.limit ? rows[p.limit - 1]?.id : null,
      };
    });
  });
  app.post('/api/v1/organizations', { schema: { body: jsonSchema(organizationInput) } }, async (request) => {
    const body = organizationInput.parse(request.body),
      identity = getIdentity(request);
    requireSession(identity);
    return withPrincipal(db, identity.userId, (tx) =>
      idempotent(tx, request, identity, async () => {
        const organization = await tx.organization.create({
          data: { name: body.name, kind: body.kind, createdBy: identity.userId },
        });
        const role = body.kind === 'VENDOR' ? 'vendor_owner' : 'customer_owner';
        await tx.membership.create({
          data: { organizationId: organization.id, userId: identity.userId, role },
        });
        await audit(tx, organization.id, 'organization.created', organization.id, { kind: body.kind });
        return { id: organization.id, name: organization.name, kind: organization.kind, role };
      }),
    );
  });
  app.post('/api/v1/relationships', { schema: { body: jsonSchema(relationshipInput) } }, async (request) => {
    const body = relationshipInput.parse(request.body),
      identity = getIdentity(request);
    requireScope(identity, 'agreements:write', body.vendorOrgId);
    return withPrincipal(db, identity.userId, async (tx) => {
      await permission(tx, identity, body.vendorOrgId, 'agreement:draft');
      return idempotent(tx, request, identity, async () => {
        if (body.vendorOrgId === body.customerOrgId)
          throw new ApiError(400, 'INVALID_PARTIES', 'Vendor and customer must be separate organizations');
        const created =
          await tx.$executeRaw`INSERT INTO relationships(vendor_id,customer_id,created_by) VALUES(${body.vendorOrgId}::uuid,${body.customerOrgId}::uuid,${identity.userId}::uuid) ON CONFLICT(vendor_id,customer_id) DO NOTHING`;
        if (created) await audit(tx, body.vendorOrgId, 'relationship.proposed', body.customerOrgId);
        const rows = await tx.$queryRaw<
          Array<{ state: string }>
        >`SELECT state FROM relationships WHERE vendor_id=${body.vendorOrgId}::uuid AND customer_id=${body.customerOrgId}::uuid`;
        if (!rows[0])
          throw new ApiError(409, 'RELATIONSHIP_UNAVAILABLE', 'Relationship could not be resolved');
        return { ...body, state: rows[0].state };
      });
    });
  });
  app.post('/api/v1/agreements', { schema: { body: jsonSchema(agreementInput) } }, async (request) => {
    const requested = agreementInput.parse(request.body),
      identity = getIdentity(request);
    if (requested.terms.chainId === 31337 && !['test', 'development'].includes(options.environment))
      throw new ApiError(
        403,
        'LOCAL_NETWORK_FORBIDDEN',
        'Local simulation agreements are not allowed in external environments',
      );
    const body = {
      ...requested,
      terms: {
        ...requested.terms,
        commitment: { format: 'exitbond-private-terms-v1' as const, nonce: randomBytes(32).toString('hex') },
      },
    };
    requireScope(identity, 'agreements:write', body.vendorOrgId);
    return withPrincipal(db, identity.userId, async (tx) => {
      await permission(tx, identity, body.vendorOrgId, 'agreement:draft');
      return idempotent(tx, request, identity, async () => {
        // Only new effects enter this gate: a current authorized replay retains its original response.
        // The app cannot SELECT FOR UPDATE billing rows; every writer takes this same transaction gate
        // after its row lock. This read must remain non-locking, preventing an inverse lock-order cycle.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${billingAccountLockKey(body.vendorOrgId)},0))`;
        await permission(tx, identity, body.vendorOrgId, 'agreement:draft');
        const accounts = await tx.$queryRaw<
          Array<{
            organizationId: string;
            customerId: string;
            subscriptionId: string | null;
            projection: unknown;
            updatedAt: Date;
          }>
        >`SELECT organization_id AS "organizationId",stripe_customer_id AS "customerId",stripe_subscription_id AS "subscriptionId",projection,updated_at AS "updatedAt" FROM billing_accounts WHERE organization_id=${body.vendorOrgId}::uuid`;
        const account = accounts[0];
        const admission = assessNewEnrollment(
          account ? { ...account, updatedAt: account.updatedAt.toISOString() } : null,
          {
            vendorOrganizationId: body.vendorOrgId,
            providerMode: options.billing?.adapter?.configuration().mode ?? null,
            asOf: new Date().toISOString(),
            maxAgeMs: BILLING_REVENUE_MAX_AGE_MS,
          },
        );
        if (!admission.allowed)
          throw new ApiError(
            options.billing?.adapter ? 409 : 503,
            'BILLING_ENROLLMENT_UNAVAILABLE',
            'New agreement enrollment requires a current eligible vendor subscription. Existing agreements, claim rights and recovery access are unchanged.',
          );
        const termsDigest = digest(canonicalTerms({ ...body, version: 1 }));
        const rows = await tx.$queryRaw<
          Array<{ id: string }>
        >`INSERT INTO agreements(vendor_id,customer_id,service,protected_account,terms,terms_digest,reserve_cap,coverage_start,coverage_end,notice_deadline) VALUES(${body.vendorOrgId}::uuid,${body.customerOrgId}::uuid,${body.service},${body.protectedAccount},${JSON.stringify(body.terms)}::jsonb,${termsDigest},${body.terms.reserveCap}::numeric,${new Date(body.terms.coverageStart)},${new Date(body.terms.coverageEnd)},${new Date(body.terms.noticeDeadline)}) RETURNING id`;
        const id = rows[0]!.id;
        await audit(tx, body.vendorOrgId, 'agreement.drafted', id, {
          termsDigest,
          enrollmentPolicy: admission.policy,
          billingObservedAt: admission.observedAt,
        });
        return presentAgreement(tx, await readAgreement(tx, id, identity));
      });
    });
  });
  app.get('/api/v1/agreements', async (request) => {
    const identity = getIdentity(request);
    requireScope(identity, 'agreements:read');
    const p = pagination.parse(request.query);
    return withPrincipal(db, identity.userId, async (tx) => {
      const rows = await tx.$queryRaw<
        AgreementRow[]
      >`SELECT *,reserve_cap::text,finalized_allocation::text FROM agreements WHERE (${p.cursor ?? null}::uuid IS NULL OR id>${p.cursor ?? null}::uuid) AND (${identity.organizationId ?? null}::uuid IS NULL OR vendor_id=${identity.organizationId ?? null}::uuid OR customer_id=${identity.organizationId ?? null}::uuid) ORDER BY id LIMIT ${p.limit + 1}`;
      return {
        items: await Promise.all(rows.slice(0, p.limit).map((row) => presentAgreement(tx, row))),
        nextCursor: rows.length > p.limit ? rows[p.limit - 1]?.id : null,
      };
    });
  });
  app.get('/api/v1/agreements/:id', async (request) => {
    const identity = getIdentity(request);
    requireScope(identity, 'agreements:read');
    return withPrincipal(db, identity.userId, async (tx) =>
      presentAgreement(tx, await readAgreement(tx, paramsId(request), identity)),
    );
  });
  app.post(
    '/api/v1/agreements/:id/accept',
    { schema: { body: jsonSchema(acceptanceInput) } },
    async (request) => {
      const identity = getIdentity(request);
      requireStepUp(identity);
      const body = acceptanceInput.parse(request.body);
      if (options.environment === 'production' || options.environment === 'staging')
        throw new ApiError(
          403,
          'LEGAL_APPROVAL_REQUIRED',
          'Draft terms cannot be activated for live customers',
        );
      return withPrincipal(db, identity.userId, async (tx) => {
        await permission(tx, identity, body.organizationId, 'agreement:accept');
        const agreement = await readAgreement(tx, paramsId(request), identity, true);
        if (![agreement.vendor_id, agreement.customer_id].includes(body.organizationId))
          throw new ApiError(403, 'FORBIDDEN', 'Signatory organization is not a party');
        if (agreement.terms_digest !== body.termsDigest)
          throw new ApiError(409, 'TERMS_CHANGED', 'The exact terms digest is required');
        return idempotent(tx, request, identity, async () => {
          await tx.$executeRaw`INSERT INTO acceptances(agreement_id,organization_id,user_id,terms_digest,auth_time,identity_session) VALUES(${agreement.id}::uuid,${body.organizationId}::uuid,${identity.userId}::uuid,${body.termsDigest},${identity.authTime!},${identity.idpSid!}) ON CONFLICT(agreement_id,organization_id) DO NOTHING`;
          const count = await tx.$queryRaw<
            Array<{ count: bigint }>
          >`SELECT count(*) FROM acceptances WHERE agreement_id=${agreement.id}::uuid`;
          if (count[0]?.count === 2n)
            await tx.$executeRaw`UPDATE agreements SET acceptance='ACCEPTED',revision=revision+1 WHERE id=${agreement.id}::uuid`;
          await audit(tx, body.organizationId, 'agreement.accepted', agreement.id, {
            termsDigest: body.termsDigest,
          });
          return presentAgreement(tx, await readAgreement(tx, agreement.id, identity));
        });
      });
    },
  );
  app.post(
    '/api/v1/agreements/:id/recovery-jobs',
    { schema: { body: { type: 'object', additionalProperties: false } } },
    async (request) => {
      const identity = getIdentity(request);
      requireScope(identity, 'recovery:write');
      return withPrincipal(db, identity.userId, async (tx) => {
        const agreement = await readAgreement(tx, paramsId(request), identity, true);
        const vendorRole = (
          await tx.$queryRaw<Array<{ role: string }>>`SELECT eb.role(${agreement.vendor_id}::uuid) AS role`
        )[0]?.role;
        const org = identity.organizationId ?? (vendorRole ? agreement.vendor_id : agreement.customer_id);
        await permission(tx, identity, org, 'recovery:request');
        if (agreement.acceptance !== 'ACCEPTED')
          throw new ApiError(
            409,
            'TERMS_NOT_ACCEPTED',
            'Both parties must accept the exact recovery scope first',
          );
        return idempotent(tx, request, identity, async () => {
          const job = await tx.recoveryJob.create({
            data: { agreementId: agreement.id, requestedBy: identity.userId },
          });
          await tx.outboxEvent.create({
            data: {
              organizationId: org,
              eventType: 'recovery.requested.v1',
              aggregateId: job.id,
              payload: { jobId: job.id, agreementId: agreement.id },
            },
          });
          await audit(tx, org, 'recovery.requested', job.id, { agreementId: agreement.id });
          return { id: job.id, agreementId: job.agreementId, state: job.state, createdAt: job.createdAt };
        });
      });
    },
  );
  app.get('/api/v1/jobs/:id', async (request) => {
    const identity = getIdentity(request);
    requireScope(identity, 'recovery:read');
    return withPrincipal(db, identity.userId, async (tx) => {
      const job = await tx.recoveryJob.findUnique({ where: { id: paramsId(request) } });
      if (!job) throw new ApiError(404, 'NOT_FOUND', 'Job not found');
      await readAgreement(tx, job.agreementId, identity);
      const [counters] = await tx.$queryRaw<
        Array<{ executionFailures: number; dependencyRounds: number }>
      >`SELECT execution_failures AS "executionFailures",dependency_rounds AS "dependencyRounds" FROM recovery_jobs WHERE id=${job.id}::uuid`;
      return { ...job, ...counters };
    });
  });
  app.post('/api/v1/jobs/:id/cancel', async (request) => {
    const identity = getIdentity(request);
    requireScope(identity, 'recovery:write');
    return withPrincipal(db, identity.userId, async (tx) => {
      const job = await tx.recoveryJob.findUnique({ where: { id: paramsId(request) } });
      if (!job) throw new ApiError(404, 'NOT_FOUND', 'Job not found');
      await readAgreement(tx, job.agreementId, identity);
      if (job.requestedBy !== identity.userId)
        throw new ApiError(
          403,
          'FORBIDDEN',
          'Only the requesting actor may use this legacy cancellation path',
        );
      if (!['QUEUED', 'RUNNING', 'WAITING_DEPENDENCY'].includes(job.state))
        throw new ApiError(
          409,
          'JOB_NOT_CANCELLABLE',
          'Only queued, running or dependency-waiting jobs can be cancelled',
        );
      const [cancelled] = await tx.$queryRaw<
        Array<{ changed: boolean }>
      >`SELECT eb.cancel_recovery_work(${job.id}::uuid,false) AS changed`;
      if (!cancelled?.changed)
        throw new ApiError(409, 'JOB_STATE_CHANGED', 'Refresh the current job state before retrying');
      return { id: job.id, state: 'CANCELLED' };
    });
  });
  app.get('/api/v1/audit', async (request) => {
    const identity = getIdentity(request);
    requireScope(identity, 'audit:read');
    const query = z
      .object({
        organizationId: uuid,
        after: z
          .string()
          .max(19)
          .regex(/^(0|[1-9][0-9]*)$/)
          .refine(
            (value) =>
              value.length <= 19 && /^(0|[1-9][0-9]*)$/.test(value) && BigInt(value) <= 9223372036854775807n,
            'Sequence exceeds PostgreSQL bigint',
          )
          .default('0'),
        limit: z.coerce.number().int().min(1).max(100).default(25),
      })
      .parse(request.query);
    return withPrincipal(db, identity.userId, async (tx) => {
      await permission(tx, identity, query.organizationId, 'audit:read');
      const rows = await tx.$queryRaw<
        Array<{ sequence: string }>
      >`SELECT sequence::text,actor_id AS "actorId",action,target_id AS "targetId",details,occurred_at AS "occurredAt",previous_digest AS "previousDigest",digest FROM audit_events WHERE organization_id=${query.organizationId}::uuid AND sequence>${query.after}::bigint ORDER BY audit_events.sequence LIMIT ${query.limit + 1}`;
      return {
        items: rows.slice(0, query.limit),
        nextCursor: rows.length > query.limit ? rows[query.limit - 1]?.sequence : null,
      };
    });
  });
  app.get('/api/v1/api-keys', async (request) => {
    const identity = getIdentity(request);
    requireSession(identity);
    return withPrincipal(db, identity.userId, async (tx) => ({
      items:
        await tx.$queryRaw`SELECT id,organization_id AS "organizationId",name,prefix,scopes,created_at AS "createdAt",expires_at AS "expiresAt",revoked_at AS "revokedAt",last_used_at AS "lastUsedAt" FROM api_keys WHERE user_id=${identity.userId}::uuid ORDER BY created_at DESC LIMIT 100`,
      nextCursor: null,
    }));
  });
  app.post('/api/v1/api-keys', { schema: { body: jsonSchema(apiKeyInput) } }, async (request) => {
    const identity = getIdentity(request);
    requireStepUp(identity);
    const body = apiKeyInput.parse(request.body);
    if (
      new Date(body.expiresAt) <= new Date() ||
      new Date(body.expiresAt).getTime() - Date.now() > 90 * 86400000
    )
      throw new ApiError(400, 'INVALID_EXPIRY', 'Key expiry must be within 90 days');
    return withPrincipal(db, identity.userId, async (tx) => {
      await permission(tx, identity, body.organizationId, 'key:manage');
      const token = 'ebk_' + randomBytes(32).toString('base64url');
      const rows = await tx.$queryRaw<
        Array<{ id: string }>
      >`INSERT INTO api_keys(organization_id,user_id,name,key_hash,prefix,scopes,expires_at) VALUES(${body.organizationId}::uuid,${identity.userId}::uuid,${body.name},${digest(token)},${token.slice(0, 12)},${body.scopes},${new Date(body.expiresAt)}) RETURNING id`;
      const id = rows[0]!.id;
      await audit(tx, body.organizationId, 'api_key.created', id, { scopes: body.scopes });
      return { id, ...body, token };
    });
  });
  app.delete('/api/v1/api-keys/:id', async (request, reply) => {
    const identity = getIdentity(request);
    requireStepUp(identity);
    await withPrincipal(db, identity.userId, async (tx) => {
      const rows = await tx.$queryRaw<
        Array<{ organization_id: string }>
      >`UPDATE api_keys SET revoked_at=now() WHERE id=${paramsId(request)}::uuid AND user_id=${identity.userId}::uuid RETURNING organization_id`;
      if (!rows[0]) throw new ApiError(404, 'NOT_FOUND', 'Key not found');
      await audit(tx, rows[0].organization_id, 'api_key.revoked', paramsId(request));
    });
    return reply.code(204).send();
  });
  app.post(
    '/api/v1/contact',
    { config: { rateLimit: { max: 5, timeWindow: '1 hour' } }, schema: { body: jsonSchema(contactInput) } },
    async (request) => {
      const body = contactInput.parse(request.body);
      const rows = await db.$queryRaw<
        Array<{ id: string }>
      >`SELECT eb.public_contact(${body.email},${body.subject},${body.message}) AS id`;
      return { id: rows[0]!.id, state: 'OPEN', delivery: 'RECORDED_IN_SUPPORT_QUEUE' };
    },
  );
  await installFinanceRoutes(app, db, options.finance);
  installFinanceOperationsRoutes(app, db);
  await installWalletRoutes(app, db, options.wallet);
  installFinancialBindingRoutes(app, db, options.financialBinding, options.environment);
  await installBillingRoutes(app, db, options.billing);
  installPublicProofRoutes(app, db);
  installSupportRoutes(app, db, options.generalNotifications);
  installPrivacyRoutes(app, db, options.privacyReview);
  await installMigrationDeliveryRoutes(app, db, options.migrationDelivery);
  installGeneralNotificationRoutes(app, db, options.generalNotifications);
  if (options.privacyReview) {
    if (options.privacyReview.database !== db) throw Error('PRIVACY_DATABASE_BINDING_REQUIRED');
    await installPrivacyReviewRoutes(app, options.privacyReview);
  }
  installAuditExportRoutes(app, db);
  installRecoveryNoticeRoutes(app, db, options.notificationDeliveries);
  installNotificationFeedbackRoutes(app, db, options.notificationFeedback);
  await installSesFeedbackRoutes(app, options.sesFeedback);
  installRecoveryLifecycleRoutes(app, db);
  installDrillRoutes(app, db, options.drill);
  installStandingDrillRoutes(app, db, options.drill);
  installWebhookRoutes(app, db, {
    vault: options.webhookVault,
    validateTarget: options.webhookTargetValidator,
  });
  return app;
}
