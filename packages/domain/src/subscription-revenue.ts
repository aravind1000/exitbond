import { recurringRevenue } from './finance.ts';

/** Analytics only: this policy grants no purchase, recovery or settlement rights. */
export const SUBSCRIPTION_REVENUE_POLICY = 'exitbond-recurring-value-v1';
export const SUBSCRIPTION_REVENUE_INPUT = 'exitbond-subscription-revenue-v1';
export type RevenueTotals = ReturnType<typeof recurringRevenue>;
export type RevenueIssue =
  | 'INPUT_UNAVAILABLE'
  | 'INPUT_INVALID'
  | 'WRONG_DOMAIN'
  | 'WRONG_PROVIDER_MODE'
  | 'INCOMPLETE_ITEMS'
  | 'FUTURE_OBSERVATION'
  | 'STALE_OBSERVATION'
  | 'SUBSCRIPTION_INACTIVE'
  | 'COLLECTION_PAUSED'
  | 'TRIAL'
  | 'ONE_TIME'
  | 'METERED'
  | 'FREE'
  | 'DISCOUNT_NET_UNRESOLVED'
  | 'TAX_EXCLUSIVE_AMOUNT_UNRESOLVED'
  | 'TIERED_PRICE_UNRESOLVED'
  | 'QUANTITY_TRANSFORMATION_UNRESOLVED'
  | 'INTERVAL_UNSUPPORTED'
  | 'FRACTIONAL_NET_UNRESOLVED';
export interface RevenueItemInput {
  itemId: string;
  priceId: string;
  currency: string;
  kind: 'recurring' | 'one_time';
  usageType: 'licensed' | 'metered' | null;
  billingScheme: 'per_unit' | 'tiered';
  unitAmountDecimalMinorUnits: string | null;
  quantity: string | null;
  interval: 'month' | 'year' | 'day' | 'week' | null;
  intervalCount: number | null;
  taxBehavior: 'exclusive' | 'inclusive' | 'unspecified';
  hasDiscounts: boolean;
  hasQuantityTransformation: boolean;
  trialEndsAt: string | null;
}
export interface SubscriptionRevenueInput {
  format: typeof SUBSCRIPTION_REVENUE_INPUT;
  provider: 'STRIPE';
  domain: 'PLATFORM_FEES';
  mode: 'TEST' | 'LIVE';
  subscriptionId: string;
  customerId: string;
  organizationId: string;
  observedAt: string;
  sourceEventId: string | null;
  status:
    | 'active'
    | 'past_due'
    | 'trialing'
    | 'canceled'
    | 'unpaid'
    | 'incomplete'
    | 'incomplete_expired'
    | 'paused';
  itemsComplete: boolean;
  collectionPaused: boolean;
  hasSubscriptionDiscounts: boolean;
  trialEndsAt: string | null;
  items: readonly RevenueItemInput[];
}
export interface SubscriptionRevenueAssessment {
  policy: typeof SUBSCRIPTION_REVENUE_POLICY;
  status: 'AVAILABLE' | 'PARTIAL' | 'UNAVAILABLE' | 'STALE';
  observedAt: string | null;
  expiresAt: string | null;
  asOf: string;
  mode: 'TEST' | 'LIVE' | null;
  /** Null is unknown, never a zero-valued current total. */
  totals: RevenueTotals | null;
  /** Known observed subset only; neither a complete nor necessarily fresh total. */
  knownObservedSubtotal: RevenueTotals;
  observedItemCount: number | null;
  includedItemCount: number;
  excludedItemCount: number;
  unresolvedItemCount: number;
  reasons: readonly RevenueIssue[];
  itemResults: readonly {
    itemId: string;
    disposition: 'INCLUDED' | 'EXCLUDED' | 'UNRESOLVED';
    reason: RevenueIssue | null;
  }[];
}
type RecordValue = Record<string, unknown>;
function record(value: unknown): value is RecordValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function instant(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? ms : null;
}
function optionalInstant(value: unknown): boolean {
  return value === null || instant(value) !== null;
}
function identifier(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length >= 1 && value.length <= 128 && /^[A-Za-z0-9_-]+$/u.test(value)
  );
}
function oneOf(value: unknown, choices: readonly unknown[]): boolean {
  return choices.includes(value);
}
function validItem(item: unknown): item is RevenueItemInput {
  if (!record(item)) return false;
  return (
    identifier(item.itemId) &&
    identifier(item.priceId) &&
    typeof item.currency === 'string' &&
    /^[A-Z]{3}$/u.test(item.currency) &&
    oneOf(item.kind, ['recurring', 'one_time']) &&
    oneOf(item.usageType, ['licensed', 'metered', null]) &&
    oneOf(item.billingScheme, ['per_unit', 'tiered']) &&
    (item.unitAmountDecimalMinorUnits === null ||
      (typeof item.unitAmountDecimalMinorUnits === 'string' &&
        /^(?:0|[1-9]\d{0,29})(?:\.\d{1,12})?$/u.test(item.unitAmountDecimalMinorUnits))) &&
    (item.quantity === null ||
      (typeof item.quantity === 'string' && /^(?:0|[1-9]\d{0,11})$/u.test(item.quantity))) &&
    oneOf(item.interval, ['month', 'year', 'day', 'week', null]) &&
    (item.intervalCount === null ||
      (Number.isSafeInteger(item.intervalCount) &&
        (item.intervalCount as number) >= 1 &&
        (item.intervalCount as number) <= 36)) &&
    oneOf(item.taxBehavior, ['exclusive', 'inclusive', 'unspecified']) &&
    typeof item.hasDiscounts === 'boolean' &&
    typeof item.hasQuantityTransformation === 'boolean' &&
    optionalInstant(item.trialEndsAt)
  );
}
function validInput(input: RecordValue): input is RecordValue & SubscriptionRevenueInput {
  return (
    input.format === SUBSCRIPTION_REVENUE_INPUT &&
    input.provider === 'STRIPE' &&
    oneOf(input.mode, ['TEST', 'LIVE']) &&
    identifier(input.subscriptionId) &&
    identifier(input.customerId) &&
    identifier(input.organizationId) &&
    instant(input.observedAt) !== null &&
    (input.sourceEventId === null || identifier(input.sourceEventId)) &&
    oneOf(input.status, [
      'active',
      'past_due',
      'trialing',
      'canceled',
      'unpaid',
      'incomplete',
      'incomplete_expired',
      'paused',
    ]) &&
    typeof input.itemsComplete === 'boolean' &&
    typeof input.collectionPaused === 'boolean' &&
    typeof input.hasSubscriptionDiscounts === 'boolean' &&
    optionalInstant(input.trialEndsAt) &&
    Array.isArray(input.items) &&
    input.items.length <= 100 &&
    input.items.every(validItem) &&
    new Set(input.items.map((item) => item.itemId)).size === input.items.length &&
    new Set(input.items.map((item) => item.currency)).size <= 1 &&
    (!['active', 'past_due', 'trialing'].includes(input.status as string) || input.items.length > 0)
  );
}

/**
 * Input must be constructed from a customer/org-bound provider API retrieval,
 * not browser input, checkout redirect, an old catalog or a webhook alone.
 * Persist it alongside the existing reconciled projection. maxAgeMs is the
 * trusted server's documented metric freshness policy (1ms..24h).
 */
export function assessSubscriptionRevenue(
  input: unknown,
  options: { asOf: string; maxAgeMs: number; expectedMode: 'TEST' | 'LIVE' },
): SubscriptionRevenueAssessment {
  const now = instant(options.asOf);
  if (
    now === null ||
    !Number.isSafeInteger(options.maxAgeMs) ||
    options.maxAgeMs < 1 ||
    options.maxAgeMs > 86400000 ||
    !oneOf(options.expectedMode, ['TEST', 'LIVE'])
  ) {
    throw new Error('REVENUE_POLICY_CONFIGURATION_INVALID');
  }
  const base: SubscriptionRevenueAssessment = {
    policy: SUBSCRIPTION_REVENUE_POLICY,
    status: 'UNAVAILABLE',
    observedAt: null,
    expiresAt: null,
    asOf: options.asOf,
    mode: null,
    totals: null,
    knownObservedSubtotal: {},
    observedItemCount: null,
    includedItemCount: 0,
    excludedItemCount: 0,
    unresolvedItemCount: 0,
    reasons: [],
    itemResults: [],
  };
  if (input === undefined || input === null) return { ...base, reasons: ['INPUT_UNAVAILABLE'] };
  if (!record(input) || !validInput(input)) return { ...base, reasons: ['INPUT_INVALID'] };
  if (input.domain !== 'PLATFORM_FEES') return { ...base, reasons: ['WRONG_DOMAIN'] };
  if (input.mode !== options.expectedMode) return { ...base, reasons: ['WRONG_PROVIDER_MODE'] };
  const observed = instant(input.observedAt)!;
  const result: SubscriptionRevenueAssessment = {
    ...base,
    observedAt: input.observedAt,
    mode: input.mode,
    observedItemCount: input.items.length,
  };
  if (observed > now) return { ...result, reasons: ['FUTURE_OBSERVATION'] };
  const reasons = new Set<RevenueIssue>();
  if (!input.itemsComplete) reasons.add('INCOMPLETE_ITEMS');
  const metrics: Parameters<typeof recurringRevenue>[0][number][] = [];
  const itemResults: {
    itemId: string;
    disposition: 'INCLUDED' | 'EXCLUDED' | 'UNRESOLVED';
    reason: RevenueIssue | null;
  }[] = [];
  let included = 0,
    excluded = 0,
    unresolved = 0;
  // Trial classification describes the provider observation, not a prediction
  // that a stale trial automatically converted at the reader's current time.
  const trialAtObservation = (end: string | null) => end !== null && instant(end)! > observed;
  for (const item of input.items) {
    let disposition: 'INCLUDED' | 'EXCLUDED' | 'UNRESOLVED' = 'INCLUDED';
    let reason: RevenueIssue | null = null;
    if (
      input.status === 'trialing' ||
      trialAtObservation(input.trialEndsAt) ||
      trialAtObservation(item.trialEndsAt)
    )
      reason = 'TRIAL';
    else if (input.status !== 'active' && input.status !== 'past_due') reason = 'SUBSCRIPTION_INACTIVE';
    else if (input.collectionPaused) reason = 'COLLECTION_PAUSED';
    else if (item.kind === 'one_time') reason = 'ONE_TIME';
    else if (item.usageType === 'metered') reason = 'METERED';
    if (reason !== null) disposition = 'EXCLUDED';
    else {
      if (input.hasSubscriptionDiscounts || item.hasDiscounts) reason = 'DISCOUNT_NET_UNRESOLVED';
      else if (item.taxBehavior !== 'exclusive') reason = 'TAX_EXCLUSIVE_AMOUNT_UNRESOLVED';
      else if (item.billingScheme !== 'per_unit') reason = 'TIERED_PRICE_UNRESOLVED';
      else if (item.hasQuantityTransformation) reason = 'QUANTITY_TRANSFORMATION_UNRESOLVED';
      else if ((item.interval !== 'month' && item.interval !== 'year') || item.intervalCount === null)
        reason = 'INTERVAL_UNSUPPORTED';
      else if (
        item.usageType !== 'licensed' ||
        item.unitAmountDecimalMinorUnits === null ||
        item.quantity === null
      )
        reason = 'INPUT_INVALID';
      if (reason === null) {
        const [whole, fraction = ''] = item.unitAmountDecimalMinorUnits!.split('.');
        const scale = 10n ** BigInt(fraction.length);
        const amount = (BigInt(whole!) * scale + BigInt(fraction || '0')) * BigInt(item.quantity!);
        if (amount % scale !== 0n) reason = 'FRACTIONAL_NET_UNRESOLVED';
        else if (amount === 0n) {
          reason = 'FREE';
          disposition = 'EXCLUDED';
        } else
          metrics.push({
            currency: item.currency,
            netRecurringMinorUnits: (amount / scale).toString(),
            interval: item.interval as 'month' | 'year',
            intervalCount: item.intervalCount!,
            active: true,
          });
      }
      if (reason !== null && disposition !== 'EXCLUDED') disposition = 'UNRESOLVED';
    }
    if (disposition === 'INCLUDED') included++;
    else if (disposition === 'EXCLUDED') excluded++;
    else unresolved++;
    if (reason !== null) reasons.add(reason);
    itemResults.push({ itemId: item.itemId, disposition, reason });
  }
  const subtotal = recurringRevenue(metrics);
  const incomplete = !input.itemsComplete || unresolved > 0;
  const stale = now >= observed + options.maxAgeMs;
  if (stale) reasons.add('STALE_OBSERVATION');
  return {
    ...result,
    expiresAt: new Date(observed + options.maxAgeMs).toISOString(),
    status: stale ? 'STALE' : incomplete ? (included > 0 ? 'PARTIAL' : 'UNAVAILABLE') : 'AVAILABLE',
    totals: !stale && !incomplete ? subtotal : null,
    knownObservedSubtotal: subtotal,
    includedItemCount: included,
    excludedItemCount: excluded,
    unresolvedItemCount: unresolved,
    reasons: [...reasons],
    itemResults,
  };
}
