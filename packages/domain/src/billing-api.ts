import { z } from 'zod';

/** Wire contracts only. These schemas confer no billing or spending authority. */
export const billingId = z.string().uuid();
export const billingIdempotencyKey = z.string().regex(/^[A-Za-z0-9_.:-]{8,100}$/);
const instant = z.iso.datetime();
const unsignedUnits = z.string().regex(/^(0|[1-9][0-9]*)$/);
const signedUnits = z.string().regex(/^(0|-?[1-9][0-9]*)$/);
const positiveUnits = z.string().regex(/^[1-9][0-9]*$/);
const invoiceId = z.string().regex(/^in_[A-Za-z0-9]+$/);
const planId = z.string().min(1).max(80);
const reason = z.string().min(10).max(2000);
const record = z.record(z.string(), z.unknown());
export const billingCommandInput = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('CHECKOUT'), planId }).strict(),
  z.object({ kind: z.literal('CHANGE_PLAN'), planId }).strict(),
  z.object({ kind: z.literal('PORTAL') }).strict(),
  z.object({ kind: z.literal('CANCEL') }).strict(),
]);
export const billingRefundInput = z
  .object({
    invoiceId,
    paymentIntentId: z.string().regex(/^pi_[A-Za-z0-9]+$/),
    minorUnits: z.string().regex(/^[1-9][0-9]{0,7}$/),
    reason,
  })
  .strict();
export const billingApprovalInput = z.object({ reason }).strict();
export const billingInvoiceQuery = z.object({ cursor: invoiceId.optional() }).strict();
export const billingReviewQuery = z
  .object({
    limit: z.number().int().min(1).max(100).optional(),
    cursor: billingId.optional(),
  })
  .strict();

const revenueIssue = z.enum([
  'INPUT_UNAVAILABLE',
  'INPUT_INVALID',
  'WRONG_DOMAIN',
  'WRONG_PROVIDER_MODE',
  'INCOMPLETE_ITEMS',
  'FUTURE_OBSERVATION',
  'STALE_OBSERVATION',
  'SUBSCRIPTION_INACTIVE',
  'COLLECTION_PAUSED',
  'TRIAL',
  'ONE_TIME',
  'METERED',
  'FREE',
  'DISCOUNT_NET_UNRESOLVED',
  'TAX_EXCLUSIVE_AMOUNT_UNRESOLVED',
  'TIERED_PRICE_UNRESOLVED',
  'QUANTITY_TRANSFORMATION_UNRESOLVED',
  'INTERVAL_UNSUPPORTED',
  'FRACTIONAL_NET_UNRESOLVED',
]);
const revenueTotals = z.record(
  z.string().regex(/^[A-Z]{3}$/),
  z.looseObject({
    mrrNumerator: unsignedUnits,
    mrrDenominator: positiveUnits,
    arrNumerator: unsignedUnits,
    arrDenominator: positiveUnits,
  }),
);
export const billingRevenueAssessment = z.looseObject({
  policy: z.literal('exitbond-recurring-value-v1'),
  status: z.enum(['AVAILABLE', 'PARTIAL', 'UNAVAILABLE', 'STALE']),
  observedAt: instant.nullable(),
  expiresAt: instant.nullable(),
  asOf: instant,
  mode: z.enum(['TEST', 'LIVE']).nullable(),
  totals: revenueTotals.nullable(),
  knownObservedSubtotal: revenueTotals,
  observedItemCount: z.number().int().nonnegative().nullable(),
  includedItemCount: z.number().int().nonnegative(),
  excludedItemCount: z.number().int().nonnegative(),
  unresolvedItemCount: z.number().int().nonnegative(),
  reasons: z.array(revenueIssue),
  itemResults: z.array(
    z.looseObject({
      itemId: z.string(),
      disposition: z.enum(['INCLUDED', 'EXCLUDED', 'UNRESOLVED']),
      reason: revenueIssue.nullable(),
    }),
  ),
});
/** Historical projections may predate these fields. Unknown metric inputs are retained, not treated as revenue. */
export const billingSubscriptionProjection = z.looseObject({
  organizationId: billingId.optional(),
  subscriptionId: z.string().optional(),
  customerId: z.string().optional(),
  status: z.string().optional(),
  mayPurchaseNewCoverage: z.boolean().optional(),
  cancelAtPeriodEnd: z.boolean().optional(),
  observedAt: instant.optional(),
  sourceEventId: z.string().optional(),
  trialEnd: z.number().int().nullable().optional(),
  priceIds: z.array(z.string()).optional(),
  revenueInput: z.unknown().optional(),
  revenueInputFailure: z.string().nullable().optional(),
  enrollmentFacts: z.unknown().optional(),
});
export const billingSnapshot = z.looseObject({
  configured: z.boolean(),
  configuration: z
    .looseObject({
      mode: z.enum(['test', 'live']),
      automaticTax: z.boolean(),
      proration: z.string(),
      plans: z.array(z.looseObject({ id: planId, trialDays: z.number().int().nonnegative() })),
    })
    .nullable(),
  subscription: billingSubscriptionProjection.nullable(),
  observedAt: instant.nullable(),
  revenue: billingRevenueAssessment,
  commands: z.array(
    z.looseObject({
      id: billingId,
      kind: z.enum(['CHECKOUT', 'PORTAL', 'CHANGE_PLAN', 'CANCEL', 'REFUND']),
      state: z.enum(['QUEUED', 'RETRY', 'SUCCEEDED', 'UNKNOWN', 'DEAD']),
      errorCode: z.string().nullable(),
      result: record.nullable(),
      createdAt: instant,
      completedAt: instant.nullable(),
    }),
  ),
  refunds: z.array(
    z.looseObject({
      id: billingId,
      invoiceId,
      minorUnits: positiveUnits,
      state: z.enum(['REQUESTED', 'APPROVED', 'REFUNDED', 'REJECTED']),
      createdAt: instant,
    }),
  ),
  obligations: z.string(),
});
export const billingCatalog = z.looseObject({
  source: z.literal('STRIPE_CURRENT_PRICES'),
  items: z.array(
    z.looseObject({
      id: planId,
      trialDays: z.number().int().nonnegative(),
      minorUnits: unsignedUnits,
      currency: z.string().regex(/^[a-z]{3}$/),
      interval: z.enum(['month', 'year', 'week', 'day']),
      intervalCount: z.number().int().positive(),
      taxBehavior: z.enum(['inclusive', 'exclusive', 'unspecified']).nullable().optional(),
      observedAt: instant,
    }),
  ),
});
export const billingQueuedCommand = z.looseObject({
  id: billingId,
  state: z.literal('QUEUED'),
  effect: z.literal('NO_SUBSCRIPTION_CONFIRMATION_UNTIL_PROVIDER_RECONCILIATION'),
});
export const billingInvoices = z.looseObject({
  items: z
    .array(
      z.looseObject({
        id: invoiceId,
        status: z.enum(['draft', 'open', 'paid', 'uncollectible', 'void']).nullable(),
        currency: z.string().regex(/^[a-z]{3}$/),
        totalMinorUnits: signedUnits,
        paidMinorUnits: unsignedUnits,
        createdAt: instant,
        hostedInvoiceUrl: z.url({ protocol: /^https$/ }).nullable(),
        pdfUrl: z.url({ protocol: /^https$/ }).nullable(),
      }),
    )
    .max(25),
  nextCursor: invoiceId.nullable(),
});
export const billingRequestedRefund = z.looseObject({
  id: billingId,
  state: z.literal('REQUESTED'),
  effect: z.literal('NO_REFUND_WITHOUT_TWO_INDEPENDENT_CONTROLLED_APPROVALS'),
});
export const billingRefundReview = z.looseObject({
  items: z
    .array(
      z.looseObject({
        id: billingId,
        organizationId: billingId,
        invoiceId,
        minorUnits: positiveUnits,
        reason,
        state: z.literal('REQUESTED'),
      }),
    )
    .max(100),
  nextCursor: billingId.nullable(),
});
export const billingRefundApproval = z.looseObject({
  id: billingId,
  state: z.enum(['AWAITING_INDEPENDENT_SECOND_APPROVAL', 'APPROVED']),
});
export const billingError = z.looseObject({
  error: z.looseObject({ code: z.string(), message: z.string(), requestId: z.string() }),
});

export type BillingCommandInput = z.infer<typeof billingCommandInput>;
export type BillingRefundInput = z.infer<typeof billingRefundInput>;
export type BillingApprovalInput = z.infer<typeof billingApprovalInput>;
export type BillingInvoiceQuery = z.infer<typeof billingInvoiceQuery>;
export type BillingReviewQuery = z.infer<typeof billingReviewQuery>;
export type BillingSnapshot = z.infer<typeof billingSnapshot>;
export type BillingCatalog = z.infer<typeof billingCatalog>;
export type BillingQueuedCommand = z.infer<typeof billingQueuedCommand>;
export type BillingInvoices = z.infer<typeof billingInvoices>;
export type BillingRequestedRefund = z.infer<typeof billingRequestedRefund>;
export type BillingRefundReview = z.infer<typeof billingRefundReview>;
export type BillingRefundApproval = z.infer<typeof billingRefundApproval>;
