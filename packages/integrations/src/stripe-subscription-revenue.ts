import Stripe from 'stripe';
import {
  assessSubscriptionRevenue,
  SUBSCRIPTION_REVENUE_INPUT,
  type SubscriptionRevenueInput,
} from '../../domain/src/subscription-revenue.ts';

export const BILLING_REVENUE_MAX_AGE_MS = 15 * 60_000;
const decimalPrototype = Object.getPrototypeOf(Stripe.Decimal.zero);
function decimalString(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value === 'string') return value;
  // The pinned SDK exposes Decimal instances; never coerce arbitrary objects or Number money.
  if (typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === decimalPrototype)
    return decimalPrototype.toString.call(value) as string;
  throw new Error('BILLING_REVENUE_FIELDS_UNAVAILABLE');
}
function timestamp(value: unknown): string | null {
  if (value === null) return null;
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > 253402300799)
    throw new Error('BILLING_REVENUE_FIELDS_UNAVAILABLE');
  return new Date((value as number) * 1000).toISOString();
}
function discounts(value: unknown): boolean {
  if (!Array.isArray(value)) throw new Error('BILLING_REVENUE_FIELDS_UNAVAILABLE');
  return value.length > 0;
}
function known<const T extends readonly string[]>(value: unknown, choices: T): T[number] {
  const result = choices.find((choice) => choice === value);
  if (result === undefined) throw new Error('BILLING_REVENUE_FIELDS_UNAVAILABLE');
  return result;
}

/** Bound provider retrieval only. Failure to classify analytics never rewrites billing entitlements. */
export function stripeSubscriptionRevenue(
  subscription: Stripe.Subscription,
  items: readonly Stripe.SubscriptionItem[],
  context: {
    organizationId: string;
    customerId: string;
    observedAt: string;
    sourceEventId: string | null;
    mode: 'test' | 'live';
    itemsComplete: boolean;
  },
): SubscriptionRevenueInput | null {
  try {
    if (
      subscription.livemode !== (context.mode === 'live') ||
      (subscription.pause_collection !== null &&
        (typeof subscription.pause_collection !== 'object' ||
          Array.isArray(subscription.pause_collection))) ||
      items.length > 100
    )
      return null;
    const input: SubscriptionRevenueInput = {
      format: SUBSCRIPTION_REVENUE_INPUT,
      provider: 'STRIPE',
      domain: 'PLATFORM_FEES',
      mode: context.mode === 'live' ? 'LIVE' : 'TEST',
      subscriptionId: subscription.id,
      customerId: context.customerId,
      organizationId: context.organizationId,
      observedAt: context.observedAt,
      sourceEventId: context.sourceEventId,
      status: known(subscription.status, [
        'active',
        'past_due',
        'trialing',
        'canceled',
        'unpaid',
        'incomplete',
        'incomplete_expired',
        'paused',
      ]),
      collectionPaused: subscription.pause_collection !== null,
      hasSubscriptionDiscounts: discounts(subscription.discounts),
      trialEndsAt: timestamp(subscription.trial_end),
      itemsComplete: context.itemsComplete,
      items: items.map((item) => {
        const price = item.price;
        if (
          item.subscription !== subscription.id ||
          price.livemode !== subscription.livemode ||
          price.transform_quantity === undefined ||
          typeof price.currency !== 'string'
        )
          throw new Error('BILLING_REVENUE_FIELDS_UNAVAILABLE');
        return {
          itemId: item.id,
          priceId: price.id,
          currency: price.currency.toUpperCase(),
          kind: known(price.type, ['recurring', 'one_time']),
          usageType:
            price.recurring === null ? null : known(price.recurring?.usage_type, ['licensed', 'metered']),
          billingScheme: known(price.billing_scheme, ['per_unit', 'tiered']),
          unitAmountDecimalMinorUnits: decimalString(price.unit_amount_decimal),
          quantity:
            item.quantity === undefined
              ? null
              : Number.isSafeInteger(item.quantity) && item.quantity >= 0
                ? String(item.quantity)
                : 'INVALID',
          interval:
            price.recurring === null
              ? null
              : known(price.recurring?.interval, ['month', 'year', 'day', 'week']),
          intervalCount: price.recurring?.interval_count ?? null,
          taxBehavior:
            price.tax_behavior === null
              ? 'unspecified'
              : known(price.tax_behavior, ['exclusive', 'inclusive', 'unspecified']),
          hasDiscounts: discounts(item.discounts),
          hasQuantityTransformation: price.transform_quantity !== null,
          // Pinned subscription_item has no independent trial_end; the subscription carries its trial.
          trialEndsAt: null,
        };
      }),
    };
    const assessment = assessSubscriptionRevenue(input, {
      asOf: context.observedAt,
      maxAgeMs: BILLING_REVENUE_MAX_AGE_MS,
      expectedMode: input.mode,
    });
    return assessment.reasons.includes('INPUT_INVALID') ? null : input;
  } catch {
    // Fixed classification failure only, no provider bodies, secret data, or fabricated zero metric.
    return null;
  }
}

/** Compare the fields that can affect the metric while fetching paginated items. */
export function subscriptionRevenueFingerprint(subscription: Stripe.Subscription): string {
  return JSON.stringify({
    id: subscription.id,
    customer: subscription.customer,
    metadata: subscription.metadata,
    livemode: subscription.livemode,
    status: subscription.status,
    discounts: subscription.discounts,
    pause: subscription.pause_collection,
    trial: subscription.trial_end,
    items: subscription.items,
  });
}
