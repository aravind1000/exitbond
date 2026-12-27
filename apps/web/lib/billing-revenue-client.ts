import type { SubscriptionRevenueAssessment } from '../../../packages/domain/src/subscription-revenue.ts';

export interface BillingResponseTiming {
  /** performance.now() captured before the request, not when its response arrives. */
  requestStartedAt: number;
  assessmentAsOf: string;
  observationAt: string | null;
}
export type BillingViewFreshness =
  | { state: 'CURRENT'; remainingMs: number }
  | { state: 'EXPIRED' | 'UNVERIFIED' | 'SERVER_NOT_CURRENT'; remainingMs: 0 };
function instant(value: string | null): number | null {
  if (value === null || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) return null;
  const valueMs = Date.parse(value);
  return Number.isFinite(valueMs) && new Date(valueMs).toISOString() === value ? valueMs : null;
}
/** Display freshness only. Server authorization and provider reconciliation are separate. */
export function billingViewFreshness(
  assessment: SubscriptionRevenueAssessment | null | undefined,
  timing: BillingResponseTiming | null | undefined,
  monotonicNow: number | null,
): BillingViewFreshness {
  if (!assessment || assessment.status !== 'AVAILABLE' || assessment.totals === null) {
    return { state: 'SERVER_NOT_CURRENT', remainingMs: 0 };
  }
  if (
    !timing ||
    monotonicNow === null ||
    !Number.isFinite(monotonicNow) ||
    !Number.isFinite(timing.requestStartedAt) ||
    timing.requestStartedAt < 0 ||
    monotonicNow < timing.requestStartedAt ||
    monotonicNow > Number.MAX_SAFE_INTEGER ||
    timing.assessmentAsOf !== assessment.asOf ||
    timing.observationAt !== assessment.observedAt ||
    assessment.policy !== 'exitbond-recurring-value-v1'
  ) {
    return { state: 'UNVERIFIED', remainingMs: 0 };
  }
  const asOf = instant(assessment.asOf),
    observed = instant(assessment.observedAt),
    expires = instant(assessment.expiresAt);
  if (
    asOf === null ||
    observed === null ||
    expires === null ||
    observed > asOf ||
    expires <= observed ||
    expires - observed > 86400000 ||
    asOf >= expires
  ) {
    return { state: 'UNVERIFIED', remainingMs: 0 };
  }
  // The server assessed after this request began. Starting its remaining budget
  // at request start is conservative: transit/processing consumes the budget.
  const remainingMs = expires - asOf - (monotonicNow - timing.requestStartedAt);
  return remainingMs > 0 ? { state: 'CURRENT', remainingMs } : { state: 'EXPIRED', remainingMs: 0 };
}
