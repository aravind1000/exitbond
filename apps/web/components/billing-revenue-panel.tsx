'use client';

import { useEffect, useId, useState } from 'react';
import type {
  RevenueIssue,
  RevenueTotals,
  SubscriptionRevenueAssessment,
} from '../../../packages/domain/src/subscription-revenue.ts';
import { type BillingResponseTiming, billingViewFreshness } from '../lib/billing-revenue-client.ts';
import { ScrollRegion } from './scroll-region.tsx';

const reasonLabels: Record<RevenueIssue, string> = {
  INPUT_UNAVAILABLE: 'No provider-sourced recurring-value input is recorded.',
  INPUT_INVALID: 'A required provider classification or value is missing or invalid.',
  WRONG_DOMAIN: 'This observation is not for platform subscription fees.',
  WRONG_PROVIDER_MODE: 'The provider observation is from a different live/test mode.',
  INCOMPLETE_ITEMS: 'The observed subscription-item list is incomplete.',
  FUTURE_OBSERVATION: 'The provider observation timestamp is in the future.',
  STALE_OBSERVATION: 'The provider observation has expired.',
  SUBSCRIPTION_INACTIVE: 'Inactive subscriptions are excluded.',
  COLLECTION_PAUSED: 'Paused collection is excluded under this metric policy.',
  TRIAL: 'Trial subscriptions or items are excluded.',
  ONE_TIME: 'One-time charges are excluded.',
  METERED: 'Metered usage is excluded.',
  FREE: 'Free items are excluded.',
  DISCOUNT_NET_UNRESOLVED: 'The net recurring amount after discounts is unresolved.',
  TAX_EXCLUSIVE_AMOUNT_UNRESOLVED: 'The recurring amount excluding tax is unresolved.',
  TIERED_PRICE_UNRESOLVED: 'The net recurring value of tiered pricing is unresolved.',
  QUANTITY_TRANSFORMATION_UNRESOLVED: 'The provider quantity transformation is unresolved.',
  INTERVAL_UNSUPPORTED: 'The recurring interval cannot currently be normalized.',
  FRACTIONAL_NET_UNRESOLVED: 'A fractional minor-unit amount needs authoritative net-value resolution.',
};
function exactRatio(numerator: string, denominator: string): string {
  return denominator === '1' ? numerator : numerator + ' / ' + denominator;
}
function ExactValues({ totals, historical }: { totals: RevenueTotals; historical: boolean }) {
  const entries = Object.entries(totals).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return <p>No eligible recurring items contribute to this observation.</p>;
  return (
    <ScrollRegion label="Recurring subscription values">
      <table>
        <caption>
          {historical
            ? 'Known observed subtotal only — not a complete current total'
            : 'Complete current recurring-value observation'}
        </caption>
        <thead>
          <tr>
            <th scope="col">Currency</th>
            <th scope="col">Monthly value (exact minor units)</th>
            <th scope="col">Annualized value (exact minor units)</th>
          </tr>
        </thead>
        <tbody>
          {entries.map(([currency, value]) => (
            <tr key={currency}>
              <th scope="row">{currency}</th>
              <td style={{ overflowWrap: 'anywhere' }}>
                {exactRatio(value.mrrNumerator, value.mrrDenominator)}
              </td>
              <td style={{ overflowWrap: 'anywhere' }}>
                {exactRatio(value.arrNumerator, value.arrDenominator)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </ScrollRegion>
  );
}
function UtcTime({ value }: { value: string | null }) {
  if (value === null) return <>not available</>;
  return <time dateTime={value}>{value.replace('T', ' ').replace('Z', ' UTC')}</time>;
}

/** Render only inside the existing server-authorized owner billing view. */
export function BillingRevenuePanel({
  assessment,
  timing,
  loading = false,
}: {
  assessment: SubscriptionRevenueAssessment | null | undefined;
  timing?: BillingResponseTiming | null;
  loading?: boolean;
}) {
  const headingId = useId();
  const [reading, setReading] = useState<{
    input: typeof assessment;
    timing: typeof timing;
    now: number;
  } | null>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;
    const update = () => {
      if (disposed) return;
      if (timer !== undefined) clearTimeout(timer);
      const now = performance.now();
      setReading({ input: assessment, timing, now });
      const state = billingViewFreshness(assessment, timing, now);
      if (state.state === 'CURRENT')
        timer = setTimeout(update, Math.max(1, Math.min(1000, Math.ceil(state.remainingMs))));
    };
    update();
    window.addEventListener('focus', update);
    window.addEventListener('pageshow', update);
    document.addEventListener('visibilitychange', update);
    return () => {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
      window.removeEventListener('focus', update);
      window.removeEventListener('pageshow', update);
      document.removeEventListener('visibilitychange', update);
    };
  }, [assessment, timing]);
  const monotonicNow =
    reading !== null && reading.input === assessment && reading.timing === timing ? reading.now : null;
  const freshness = billingViewFreshness(assessment, timing, monotonicNow);
  const current = !loading && freshness.state === 'CURRENT';
  const hasKnown = assessment && Object.keys(assessment.knownObservedSubtotal).length > 0;
  return (
    <section aria-labelledby={headingId} aria-busy={loading} data-testid="billing-recurring-value">
      <h3 id={headingId}>Recurring platform subscription value</h3>
      <p>
        This is subscription analytics, not paid cash, recognized accounting revenue, or customer reserves.
        Currency values are separate and exact; a fraction is not rounded to a charge.
      </p>
      {loading ? (
        <p role="status">Loading the provider observation…</p>
      ) : !assessment ? (
        <p role="status">
          Recurring value is unavailable. This billing projection has no verified recurring-value inputs yet.
          Its absence is not a zero balance.
        </p>
      ) : (
        <>
          {assessment.mode === 'TEST' && (
            <p role="note">
              <strong>Test provider data — not live revenue.</strong>
            </p>
          )}
          <p role="status">
            Server state when assessed: <strong>{assessment.status}</strong>. Current display freshness:{' '}
            <strong>{freshness.state}</strong>.
            {freshness.state === 'EXPIRED' &&
              ' The display freshness window expired; refresh billing to reassess it.'}
            {freshness.state === 'UNVERIFIED' &&
              ' Freshness is not established for this response; no current total is shown.'}
            {assessment.status === 'STALE' && ' The observation expired; no current total is shown.'}
            {assessment.status === 'PARTIAL' &&
              ' Required inputs are unresolved or incomplete; no complete total is shown.'}
            {assessment.status === 'UNAVAILABLE' && ' No dependable complete current total is available.'}
          </p>
          <p>
            Provider observation: <UtcTime value={assessment.observedAt} />. Assessed at:{' '}
            <UtcTime value={assessment.asOf} />. Observation expires: <UtcTime value={assessment.expiresAt} />
            .
          </p>
          {current && <ExactValues totals={assessment.totals!} historical={false} />}
          {!current && assessment.totals !== null && Object.keys(assessment.totals).length === 0 && (
            <p>No eligible recurring items contribute to this observation.</p>
          )}
          {!current && hasKnown && (
            <details>
              <summary>Inspect the known observed subtotal and its limitations</summary>
              <p>
                This subset can omit required items and can be stale. Do not use it as current MRR or ARR.
              </p>
              <ExactValues totals={assessment.knownObservedSubtotal} historical />
            </details>
          )}
          <p>
            Observed items: {assessment.observedItemCount === null ? 'unknown' : assessment.observedItemCount}
            ; included: {assessment.includedItemCount}; excluded: {assessment.excludedItemCount}; unresolved:{' '}
            {assessment.unresolvedItemCount}. Observed count is not a complete subscription total when
            pagination is incomplete.
          </p>
          {assessment.reasons.length > 0 && (
            <ul aria-label="Recurring-value classifications and limitations">
              {assessment.reasons.map((reason) => (
                <li key={reason}>
                  {reasonLabels[reason] ?? 'An unrecognized classification prevents a dependable total.'}
                </li>
              ))}
            </ul>
          )}
          <p>
            <small>
              Metric policy: {assessment.policy}. Billing reconciliation supplies these values; changing this
              view cannot fund or cancel protection.
            </small>
          </p>
        </>
      )}
    </section>
  );
}
