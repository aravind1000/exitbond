import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest, FastifySchema, RouteOptions } from 'fastify';
import { z } from 'zod';
import { type Database, type Transaction, withPrincipal } from '../../../packages/db/src/client.ts';
import { sqlState } from '../../../packages/db/src/errors.ts';
import {
  billingApprovalInput,
  billingCatalog,
  billingCommandInput,
  billingError,
  billingId,
  billingIdempotencyKey,
  billingInvoiceQuery,
  billingInvoices,
  billingQueuedCommand,
  billingRefundApproval,
  billingRefundInput,
  billingRefundReview,
  billingRequestedRefund,
  billingReviewQuery,
  billingSnapshot,
} from '../../../packages/domain/src/billing-api.ts';
import { assessSubscriptionRevenue } from '../../../packages/domain/src/subscription-revenue.ts';
import type {
  AcceptedBillingEvent,
  BillingAccount,
  BillingInbox,
  StripeBilling,
} from '../../../packages/integrations/src/billing.ts';
import { BILLING_REVENUE_MAX_AGE_MS } from '../../../packages/integrations/src/stripe-subscription-revenue.ts';
import { ApiError, requireSession, requireStepUp } from './auth.ts';
import { jsonSchema, pagination, uuid } from './schemas.ts';
import { audit, getIdentity, idempotent } from './server.ts';

export interface BillingRouteOptions {
  adapter?: StripeBilling;
  inbox?: BillingInbox;
}
const commandInput = z
  .object({
    kind: z.enum(['CHECKOUT', 'PORTAL', 'CHANGE_PLAN', 'CANCEL']),
    planId: z.string().min(1).max(80).optional(),
  })
  .strict()
  .refine((v) => (['CHECKOUT', 'CHANGE_PLAN'].includes(v.kind) ? !!v.planId : !v.planId), {
    message: 'Plan is required only for checkout and plan changes',
  });
const refundInput = z
  .object({
    invoiceId: z.string().regex(/^in_[A-Za-z0-9]+$/),
    paymentIntentId: z.string().regex(/^pi_[A-Za-z0-9]+$/),
    minorUnits: z.string().regex(/^[1-9][0-9]{0,7}$/),
    reason: z.string().min(10).max(2000),
  })
  .strict();
const approvalInput = z.object({ reason: z.string().min(10).max(2000) }).strict();
const orgId = (request: FastifyRequest) => uuid.parse((request.params as { orgId: string }).orgId);
/** Documentation transform only: no new validator or response serializer may alter historical projections. */
function billingDocumentation(
  operationId: string,
  response: z.ZodType,
  description: string,
  extra: FastifySchema = {},
): Pick<RouteOptions, 'config'> {
  return {
    config: {
      swaggerTransform: ({ schema, url }) => ({
        url,
        schema: {
          ...schema,
          tags: ['Billing'],
          operationId,
          security: [{ session: [] }],
          description,
          response: {
            200: jsonSchema(response),
            400: jsonSchema(billingError),
            401: jsonSchema(billingError),
            403: jsonSchema(billingError),
            409: jsonSchema(billingError),
            429: jsonSchema(billingError),
            500: jsonSchema(billingError),
            503: jsonSchema(billingError),
          },
          ...extra,
        },
      }),
    },
  };
}
const organizationParameters = jsonSchema(z.object({ orgId: billingId }).strict());
const mutationHeaders = (idempotent: boolean) =>
  jsonSchema(
    z.looseObject({
      'x-csrf-token': z.string().min(1),
      ...(idempotent ? { 'idempotency-key': billingIdempotencyKey } : {}),
    }),
  );
async function owner(tx: Transaction, org: string) {
  const row = await tx.$queryRaw<Array<{ role: string | null }>>`SELECT eb.role(${org}::uuid) AS role`;
  if (!['vendor_owner', 'vendor_admin', 'customer_owner'].includes(row[0]?.role ?? ''))
    throw new ApiError(403, 'FORBIDDEN', 'Organization billing authority required');
}
async function account(tx: Transaction, organizationId: string): Promise<BillingAccount | undefined> {
  await owner(tx, organizationId);
  const rows = await tx.$queryRaw<
    Array<{ customer: string; subscription: string | null }>
  >`SELECT stripe_customer_id AS customer,stripe_subscription_id AS subscription FROM billing_accounts WHERE organization_id=${organizationId}::uuid`;
  const row = rows[0];
  return row
    ? {
        organizationId,
        stripeCustomerId: row.customer,
        ...(row.subscription ? { stripeSubscriptionId: row.subscription } : {}),
      }
    : undefined;
}
export async function installBillingRoutes(
  app: FastifyInstance,
  db: Database,
  options: BillingRouteOptions = {},
) {
  const provider = () => {
    if (!options.adapter)
      throw new ApiError(
        503,
        'BILLING_UNCONFIGURED',
        'Approved Stripe account configuration is unavailable; no checkout or charge was created',
      );
    return options.adapter;
  };
  app.get(
    '/api/v1/organizations/:orgId/billing',
    billingDocumentation(
      'getBilling',
      billingSnapshot,
      'Session-only organization owner/admin billing snapshot. Historical provider projection fields are preserved; unavailable or stale revenue is not current revenue. API keys cannot authorize billing.',
      { params: organizationParameters },
    ),
    async (request, reply) => {
      reply.header('cache-control', 'private, no-store');
      const identity = getIdentity(request);
      requireSession(identity);
      const org = orgId(request);
      return withPrincipal(db, identity.userId, async (tx) => {
        await owner(tx, org);
        const accounts = await tx.$queryRaw<
          Array<{ projection: unknown; updatedAt: Date }>
        >`SELECT projection,updated_at AS "updatedAt" FROM billing_accounts WHERE organization_id=${org}::uuid`;
        const commands = await tx.$queryRaw<
          Array<{ id: string; state: string }>
        >`SELECT id,kind,state,result,error_code AS "errorCode",created_at AS "createdAt",completed_at AS "completedAt" FROM billing_commands WHERE organization_id=${org}::uuid ORDER BY created_at DESC LIMIT 25`;
        const refunds = await tx.$queryRaw<
          Array<{ id: string }>
        >`SELECT id,invoice_id AS "invoiceId",minor_units::text AS "minorUnits",state,created_at AS "createdAt" FROM billing_refund_requests WHERE organization_id=${org}::uuid ORDER BY created_at DESC LIMIT 25`;
        const projection = accounts[0]?.projection;
        const input =
          projection && typeof projection === 'object' && 'revenueInput' in projection
            ? projection.revenueInput
            : null;
        const revenue = assessSubscriptionRevenue(options.adapter ? input : null, {
          asOf: new Date().toISOString(),
          maxAgeMs: BILLING_REVENUE_MAX_AGE_MS,
          expectedMode: options.adapter?.configuration().mode === 'live' ? 'LIVE' : 'TEST',
        });
        return {
          configured: !!options.adapter,
          configuration: options.adapter?.configuration() ?? null,
          subscription: accounts[0]?.projection ?? null,
          observedAt: accounts[0]?.updatedAt ?? null,
          revenue,
          commands,
          refunds,
          obligations:
            'Established reserves, claim rights and customer-owned recovery artifacts are independent of billing.',
        };
      });
    },
  );
  app.get(
    '/api/v1/organizations/:orgId/billing/plans',
    billingDocumentation(
      'listBillingPlans',
      billingCatalog,
      'Session-only organization owner/admin catalog of current enabled Stripe platform-fee prices. This is not a subscription or reserve allocation.',
      { params: organizationParameters },
    ),
    async (request) => {
      const identity = getIdentity(request);
      requireSession(identity);
      await withPrincipal(db, identity.userId, (tx) => owner(tx, orgId(request)));
      return { items: await provider().catalog(), source: 'STRIPE_CURRENT_PRICES' };
    },
  );
  app.post(
    '/api/v1/organizations/:orgId/billing/commands',
    {
      schema: { body: jsonSchema(commandInput) },
      ...billingDocumentation(
        'createBillingCommand',
        billingQueuedCommand,
        'Session-only organization owner/admin; fresh MFA within 10 minutes and CSRF required. Queues CHECKOUT, PORTAL, CHANGE_PLAN or CANCEL using payload-bound idempotency. QUEUED is not provider completion or subscription confirmation. Existing reserve/claim/recovery obligations are unaffected.',
        {
          params: organizationParameters,
          headers: mutationHeaders(true),
          body: jsonSchema(billingCommandInput),
        },
      ),
    },
    async (request) => {
      const identity = getIdentity(request);
      requireStepUp(identity);
      const org = orgId(request),
        body = commandInput.parse(request.body),
        adapter = provider();
      if (body.planId && !adapter.configuration().plans.some((p) => p.id === body.planId))
        throw new ApiError(400, 'PLAN_UNAVAILABLE', 'Choose an enabled platform subscription plan');
      return withPrincipal(db, identity.userId, async (tx) => {
        await owner(tx, org);
        const result = await idempotent(tx, request, identity, async () => {
          await owner(tx, org);
          const id = randomUUID();
          await tx.$executeRaw`INSERT INTO billing_commands(id,organization_id,requested_by,kind,payload) VALUES(${id}::uuid,${org}::uuid,${identity.userId}::uuid,${body.kind},${JSON.stringify(body.planId ? { planId: body.planId } : {})}::jsonb)`;
          await audit(tx, org, 'billing.command_requested', id, { kind: body.kind });
          return {
            id,
            state: 'QUEUED',
            effect: 'NO_SUBSCRIPTION_CONFIRMATION_UNTIL_PROVIDER_RECONCILIATION',
          };
        });
        // A replay may have waited for another request's idempotency lock. Recheck
        // current authority before releasing either a cached or newly created result.
        await owner(tx, org);
        return result;
      });
    },
  );
  app.get(
    '/api/v1/organizations/:orgId/billing/invoices',
    billingDocumentation(
      'listBillingInvoices',
      billingInvoices,
      'Session-only organization owner/admin. At most 25 provider invoices per page; use the opaque invoice nextCursor for the next request. Monetary values are exact integer minor-unit strings, not token reserve amounts.',
      { params: organizationParameters, querystring: jsonSchema(billingInvoiceQuery) },
    ),
    async (request) => {
      const identity = getIdentity(request);
      requireSession(identity);
      const p = z
          .object({
            cursor: z
              .string()
              .regex(/^in_[A-Za-z0-9]+$/)
              .optional(),
          })
          .strict()
          .parse(request.query),
        org = orgId(request);
      const billing = await withPrincipal(db, identity.userId, (tx) => account(tx, org));
      if (!billing) return { items: [], nextCursor: null };
      if (p.cursor && !/^in_[A-Za-z0-9]+$/.test(p.cursor))
        throw new ApiError(400, 'INVALID_CURSOR', 'Invalid invoice cursor');
      const result = await provider().invoices(billing, p.cursor);
      return {
        items: result.data.map((i) => {
          // The pinned provider SDK decodes these wire integers as Number. Never
          // stringify an already-rounded, fractional, missing or non-finite amount.
          if (!Number.isSafeInteger(i.total) || !Number.isSafeInteger(i.amount_paid) || i.amount_paid < 0)
            throw new ApiError(
              503,
              'BILLING_INVOICE_AMOUNT_UNAVAILABLE',
              'Exact provider invoice amounts are unavailable; no partial invoice page was returned',
            );
          return {
            id: i.id,
            status: i.status,
            currency: i.currency,
            totalMinorUnits: String(i.total),
            paidMinorUnits: String(i.amount_paid),
            createdAt: new Date(i.created * 1000).toISOString(),
            hostedInvoiceUrl: i.hosted_invoice_url,
            pdfUrl: i.invoice_pdf,
          };
        }),
        nextCursor: result.has_more ? (result.data.at(-1)?.id ?? null) : null,
      };
    },
  );
  app.post(
    '/api/v1/organizations/:orgId/billing/refunds',
    {
      schema: { body: jsonSchema(refundInput) },
      ...billingDocumentation(
        'requestBillingRefund',
        billingRequestedRefund,
        'Session-only organization owner/admin; fresh MFA within 10 minutes and CSRF required. Records an idempotent platform-fee refund request only. Two independent controlled approvals and later provider execution are required; this operation does not pay a refund.',
        {
          params: organizationParameters,
          headers: mutationHeaders(true),
          body: jsonSchema(billingRefundInput),
        },
      ),
    },
    async (request) => {
      const identity = getIdentity(request);
      requireStepUp(identity);
      const org = orgId(request),
        body = refundInput.parse(request.body);
      provider();
      return withPrincipal(db, identity.userId, async (tx) => {
        await owner(tx, org);
        const result = await idempotent(tx, request, identity, async () => {
          if (!(await account(tx, org)))
            throw new ApiError(409, 'BILLING_ACCOUNT_REQUIRED', 'No platform billing account is mapped');
          const id = randomUUID();
          await tx.$executeRaw`INSERT INTO billing_refund_requests(id,organization_id,requested_by,invoice_id,payment_intent_id,minor_units,reason) VALUES(${id}::uuid,${org}::uuid,${identity.userId}::uuid,${body.invoiceId},${body.paymentIntentId},${body.minorUnits}::numeric,${body.reason})`;
          await audit(tx, org, 'billing.refund_requested', id);
          return { id, state: 'REQUESTED', effect: 'NO_REFUND_WITHOUT_TWO_INDEPENDENT_CONTROLLED_APPROVALS' };
        });
        await owner(tx, org);
        return result;
      });
    },
  );
  app.get(
    '/api/v1/billing/refund-review',
    billingDocumentation(
      'listBillingRefundReview',
      billingRefundReview,
      'Session-only controlled billing operator with fresh MFA within 10 minutes. Lists requests awaiting independent review; ordinary organization owners and API keys have no reviewer authority.',
      { querystring: jsonSchema(billingReviewQuery) },
    ),
    async (request) => {
      const identity = getIdentity(request);
      requireStepUp(identity);
      const p = pagination.parse(request.query);
      return withPrincipal(db, identity.userId, async (tx) => {
        if (
          !(await tx.$queryRaw<Array<{ allowed: boolean }>>`SELECT eb.billing_operator() AS allowed`)[0]
            ?.allowed
        )
          throw new ApiError(403, 'FORBIDDEN', 'Controlled billing reviewer required');
        const rows = await tx.$queryRaw<
          Array<{ id: string }>
        >`SELECT id,organization_id AS "organizationId",invoice_id AS "invoiceId",minor_units::text AS "minorUnits",reason,state FROM billing_refund_requests WHERE state='REQUESTED' AND (${p.cursor ?? null}::uuid IS NULL OR id>${p.cursor ?? null}::uuid) ORDER BY id LIMIT ${p.limit + 1}`;
        return {
          items: rows.slice(0, p.limit),
          nextCursor: rows.length > p.limit ? rows[p.limit - 1]?.id : null,
        };
      });
    },
  );
  app.post(
    '/api/v1/billing/refunds/:id/approve',
    {
      schema: { body: jsonSchema(approvalInput) },
      ...billingDocumentation(
        'approveBillingRefund',
        billingRefundApproval,
        'Session-only independent controlled billing operator; fresh MFA within 10 minutes and CSRF required. The requester and organization members cannot approve. One approval returns AWAITING_INDEPENDENT_SECOND_APPROVAL; two valid independent approvals queue execution and return APPROVED, not REFUNDED. No generic idempotency key: a repeated same-operator approval while REQUESTED does not add another approval; an already-approved/ineligible request is denied.',
        {
          params: jsonSchema(z.object({ id: billingId }).strict()),
          headers: mutationHeaders(false),
          body: jsonSchema(billingApprovalInput),
        },
      ),
    },
    async (request) => {
      const identity = getIdentity(request);
      requireStepUp(identity);
      const id = uuid.parse((request.params as { id: string }).id),
        body = approvalInput.parse(request.body);
      provider();
      try {
        return await withPrincipal(db, identity.userId, async (tx) => {
          const result = await tx.$queryRaw<
            Array<{ state: string }>
          >`SELECT eb.approve_fee_refund(${id}::uuid,${body.reason}) AS state`;
          if (!result[0])
            throw new ApiError(503, 'REFUND_APPROVAL_UNAVAILABLE', 'Approval result is unavailable');
          return { id, state: result[0].state };
        });
      } catch (error) {
        if (sqlState(error) === 'P0001')
          throw new ApiError(
            403,
            'REFUND_APPROVAL_DENIED',
            'A current independent billing operator and an eligible refund request are required',
          );
        throw error;
      }
    },
  );
  await app.register(async (webhook) => {
    webhook.removeContentTypeParser('application/json');
    webhook.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer', bodyLimit: 1_048_576 },
      (_request, body, done) => done(null, body),
    );
    webhook.post('/webhooks/stripe', { bodyLimit: 1_048_576 }, async (request, reply) => {
      const adapter = provider();
      if (!options.inbox)
        throw new ApiError(503, 'BILLING_INBOX_UNAVAILABLE', 'Durable Stripe event storage is unavailable');
      const signature = request.headers['stripe-signature'];
      if (typeof signature !== 'string' || !Buffer.isBuffer(request.body))
        throw new ApiError(400, 'INVALID_STRIPE_WEBHOOK', 'Original signed request body required');
      let event: AcceptedBillingEvent;
      try {
        event = adapter.verifyWebhook(request.body, signature);
      } catch {
        throw new ApiError(400, 'INVALID_STRIPE_WEBHOOK', 'Signature, timestamp or provider mode is invalid');
      }
      const result = await options.inbox.accept(event);
      return reply.code(200).send({ accepted: true, eventId: event.id, duplicate: result === 'DUPLICATE' });
    });
  });
}
