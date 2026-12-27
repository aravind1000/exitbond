'use client';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { SubscriptionRevenueAssessment } from '../../../packages/domain/src/subscription-revenue.ts';
import type { BillingResponseTiming } from '../lib/billing-revenue-client.ts';
import { BillingRevenuePanel } from './billing-revenue-panel.tsx';

type Plan = {
  id: string;
  minorUnits: string;
  currency: string;
  interval: string;
  intervalCount: number;
  trialDays: number;
  taxBehavior: string;
  observedAt: string;
};
type Command = {
  id: string;
  kind: string;
  state: string;
  errorCode: string | null;
  createdAt: string;
  result: { url?: string; expiresAt?: string; status?: string } | null;
};
type Invoice = {
  id: string;
  status: string;
  currency: string;
  totalMinorUnits: string;
  paidMinorUnits: string;
  createdAt: string;
  hostedInvoiceUrl: string | null;
  pdfUrl: string | null;
};
type Snapshot = {
  configured: boolean;
  configuration: { mode: string; automaticTax: boolean; proration: string } | null;
  subscription: {
    status: string;
    mayPurchaseNewCoverage: boolean;
    cancelAtPeriodEnd: boolean;
    observedAt: string;
  } | null;
  commands: Command[];
  refunds: { id: string; invoiceId: string; minorUnits: string; state: string }[];
  obligations: string;
  revenue: SubscriptionRevenueAssessment;
};
class BillingRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
async function request<T>(path: string, csrf: string, body?: unknown): Promise<T> {
  const response = await fetch(`/api/v1${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers:
      body === undefined
        ? {}
        : {
            'content-type': 'application/json',
            'x-csrf-token': csrf,
            'idempotency-key': crypto.randomUUID(),
          },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const value = await response.json();
  if (!response.ok)
    throw new BillingRequestError(response.status, value.error?.message ?? 'Billing request failed');
  return value as T;
}
function providerUrl(value: string | undefined | null) {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' &&
      ['checkout.stripe.com', 'billing.stripe.com', 'invoice.stripe.com', 'pay.stripe.com'].includes(
        url.hostname,
      )
      ? url.toString()
      : undefined;
  } catch {
    return undefined;
  }
}
const at = (value: string) => new Date(value).toLocaleString();
export default function BillingPanel({
  organizationId,
  csrfToken,
}: {
  organizationId: string;
  csrfToken: string;
}) {
  return <OrganizationBilling key={organizationId} organizationId={organizationId} csrfToken={csrfToken} />;
}
function OrganizationBilling({ organizationId, csrfToken }: { organizationId: string; csrfToken: string }) {
  const requestSequence = useRef(0);
  const id = useId(),
    base = `/organizations/${organizationId}/billing`;
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null),
    [revenueTiming, setRevenueTiming] = useState<BillingResponseTiming | null>(null),
    [plans, setPlans] = useState<Plan[]>([]),
    [plan, setPlan] = useState(''),
    [invoices, setInvoices] = useState<Invoice[]>([]),
    [cursor, setCursor] = useState<string | null>(null),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState(''),
    [error, setError] = useState(''),
    [confirmed, setConfirmed] = useState(false);
  const [invoiceId, setInvoiceId] = useState(''),
    [paymentIntentId, setPaymentIntentId] = useState(''),
    [minorUnits, setMinorUnits] = useState(''),
    [reason, setReason] = useState('');
  const refresh = useCallback(async () => {
    const sequence = ++requestSequence.current;
    const requestStartedAt = performance.now();
    let value: Snapshot;
    try {
      value = await request<Snapshot>(base, csrfToken);
    } catch (failure) {
      if (
        sequence === requestSequence.current &&
        failure instanceof BillingRequestError &&
        [401, 403].includes(failure.status)
      ) {
        setSnapshot(null);
        setRevenueTiming(null);
        setPlans([]);
        setInvoices([]);
      }
      throw failure;
    }
    if (sequence === requestSequence.current) {
      setSnapshot(value);
      setRevenueTiming(
        value.revenue
          ? { requestStartedAt, assessmentAsOf: value.revenue.asOf, observationAt: value.revenue.observedAt }
          : null,
      );
    }
    return value;
  }, [base, csrfToken]);
  useEffect(() => {
    let active = true;
    void refresh()
      .then(async (value) => {
        if (value.configured) {
          const catalog = await request<{ items: Plan[] }>(`${base}/plans`, csrfToken);
          if (active) setPlans(catalog.items);
        }
      })
      .catch((e) => {
        if (active) setError(e instanceof Error ? e.message : 'Billing is unavailable');
      });
    return () => {
      active = false;
    };
  }, [refresh, base, csrfToken]);
  const pending = snapshot?.commands.some((c) => ['QUEUED', 'RETRY'].includes(c.state));
  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(() => {
      void refresh().catch((e) => setError(e instanceof Error ? e.message : 'Billing status unavailable'));
    }, 5000);
    return () => clearInterval(timer);
  }, [pending, refresh]);
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Billing operation failed');
    } finally {
      setBusy(false);
    }
  }
  async function command(kind: 'CHECKOUT' | 'PORTAL' | 'CHANGE_PLAN' | 'CANCEL') {
    await run(async () => {
      if (!confirmed) throw new Error('Review the consequences and confirm before proceeding');
      const result = await request<{ id: string; state: string }>(`${base}/commands`, csrfToken, {
        kind,
        ...(['CHECKOUT', 'CHANGE_PLAN'].includes(kind) ? { planId: plan } : {}),
      });
      setMessage(
        `Command ${result.id}: ${result.state}. Provider reconciliation, not a redirect, confirms subscription status.`,
      );
      setConfirmed(false);
      await refresh();
    });
  }
  async function loadInvoices(next = false) {
    await run(async () => {
      const result = await request<{ items: Invoice[]; nextCursor: string | null }>(
        `${base}/invoices${next && cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`,
        csrfToken,
      );
      setInvoices((existing) => (next ? [...existing, ...result.items] : result.items));
      setCursor(result.nextCursor);
    });
  }
  const unresolved = snapshot?.commands.some((c) => ['QUEUED', 'RETRY', 'UNKNOWN'].includes(c.state)),
    selected = plans.find((p) => p.id === plan);
  return (
    <section className="stack" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>Platform subscription</h2>
      <p>
        Stripe handles platform SaaS fees only. Reserve deposits and claim payouts never use this checkout.
      </p>
      {error && (
        <p role="alert" className="notice">
          {error}
        </p>
      )}
      {message && (
        <p role="status" className="notice">
          {message}
        </p>
      )}
      {!snapshot ? (
        <p role="status">Loading authorized billing records...</p>
      ) : (
        <>
          <p className="notice">{snapshot.obligations}</p>
          <BillingRevenuePanel assessment={snapshot.revenue} timing={revenueTiming} />
          {!snapshot.configured ? (
            <p role="status">
              Billing is unconfigured. Merchant eligibility, approved business details and provider
              credentials are required; no checkout or subscription is simulated.
            </p>
          ) : (
            <>
              <dl>
                <dt>Provider mode</dt>
                <dd>{snapshot.configuration?.mode}</dd>
                <dt>Subscription</dt>
                <dd>{snapshot.subscription?.status ?? 'Not yet confirmed'}</dd>
                <dt>Last provider observation</dt>
                <dd>
                  {snapshot.subscription?.observedAt ? at(snapshot.subscription.observedAt) : 'Not observed'}
                </dd>
                <dt>Renewal</dt>
                <dd>
                  {snapshot.subscription?.cancelAtPeriodEnd
                    ? 'Cancellation scheduled at period end'
                    : 'See confirmed provider subscription'}
                </dd>
                <dt>Tax calculation</dt>
                <dd>
                  {snapshot.configuration?.automaticTax
                    ? 'Stripe automatic tax enabled'
                    : 'Not automatically collected by this configuration'}
                </dd>
                <dt>Plan change proration</dt>
                <dd>{snapshot.configuration?.proration}</dd>
              </dl>
              <label htmlFor={`${id}-plan`}>Server-approved plan</label>
              <select
                id={`${id}-plan`}
                value={plan}
                onChange={(e) => {
                  setPlan(e.target.value);
                  setConfirmed(false);
                }}
              >
                <option value="">Select a current Stripe price</option>
                {plans.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.id}: {p.minorUnits} minor units {p.currency.toUpperCase()} / {p.intervalCount}{' '}
                    {p.interval}
                  </option>
                ))}
              </select>
              {selected && (
                <p>
                  Trial: {selected.trialDays} days. Price observed {at(selected.observedAt)}; tax behavior:{' '}
                  {selected.taxBehavior}. Stripe displays the payable total before payment.
                </p>
              )}
              <label>
                <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />{' '}
                I understand this action affects platform fees. Plan changes use the stated proration policy;
                cancellation stops renewal at period end and does not cancel established protection.
              </label>
              <div className="actions">
                <button
                  type="button"
                  disabled={busy || unresolved || !plan || !confirmed}
                  onClick={() => void command('CHECKOUT')}
                >
                  Create checkout
                </button>
                <button
                  type="button"
                  disabled={busy || unresolved || !plan || !confirmed}
                  onClick={() => void command('CHANGE_PLAN')}
                >
                  Change plan
                </button>
                <button
                  type="button"
                  disabled={busy || unresolved || !confirmed}
                  onClick={() => void command('CANCEL')}
                >
                  Cancel renewal
                </button>
                <button
                  type="button"
                  disabled={busy || unresolved || !confirmed}
                  onClick={() => void command('PORTAL')}
                >
                  Open billing portal
                </button>
              </div>
            </>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await refresh();
              })
            }
          >
            Refresh provider-backed state
          </button>
          <h3>Recent billing commands</h3>
          {!snapshot.commands.length ? (
            <p>No billing commands.</p>
          ) : (
            <ul>
              {snapshot.commands.map((c) => (
                <li key={c.id}>
                  <strong>
                    {c.kind}: {c.state}
                  </strong>{' '}
                  - {at(c.createdAt)} {c.errorCode && <span>{c.errorCode}</span>}
                  {c.state === 'UNKNOWN' && (
                    <p>
                      Provider outcome is unknown. Do not repeat the action; operator reconciliation is
                      required.
                    </p>
                  )}
                  {providerUrl(c.result?.url) &&
                    (!c.result?.expiresAt || Date.parse(c.result.expiresAt) > Date.now()) && (
                      <a href={providerUrl(c.result?.url)} target="_blank" rel="noopener noreferrer">
                        Continue with Stripe
                      </a>
                    )}
                </li>
              ))}
            </ul>
          )}
          <h3>Invoices and receipts</h3>
          <button type="button" disabled={busy || !snapshot.configured} onClick={() => void loadInvoices()}>
            Load invoices
          </button>
          <ul>
            {invoices.map((i) => (
              <li key={i.id}>
                {i.id}: {i.status}; {i.totalMinorUnits} minor units {i.currency.toUpperCase()}, paid{' '}
                {i.paidMinorUnits}; {at(i.createdAt)}{' '}
                {providerUrl(i.hostedInvoiceUrl) && (
                  <a href={providerUrl(i.hostedInvoiceUrl)} target="_blank" rel="noopener noreferrer">
                    Invoice and receipt
                  </a>
                )}
              </li>
            ))}
          </ul>
          {cursor && (
            <button type="button" disabled={busy} onClick={() => void loadInvoices(true)}>
              More invoices
            </button>
          )}
          <h3>Request a platform-fee refund</h3>
          <p>
            Submitting a request does not approve or pay it. Two independent controlled billing operators must
            approve, and the invoice/payment ownership is verified with Stripe.
          </p>
          <form
            className="stack"
            onSubmit={(event) => {
              event.preventDefault();
              void run(async () => {
                const result = await request<{ id: string; state: string }>(`${base}/refunds`, csrfToken, {
                  invoiceId,
                  paymentIntentId,
                  minorUnits,
                  reason,
                });
                setMessage(`Refund ${result.id}: ${result.state}`);
                await refresh();
              });
            }}
          >
            <label htmlFor={`${id}-invoice`}>Stripe invoice ID</label>
            <input
              id={`${id}-invoice`}
              value={invoiceId}
              onChange={(e) => setInvoiceId(e.target.value)}
              required
              pattern="in_[A-Za-z0-9]+"
            />
            <label htmlFor={`${id}-payment`}>Invoice payment intent ID</label>
            <input
              id={`${id}-payment`}
              value={paymentIntentId}
              onChange={(e) => setPaymentIntentId(e.target.value)}
              required
              pattern="pi_[A-Za-z0-9]+"
            />
            <label htmlFor={`${id}-amount`}>Exact refund amount in invoice currency minor units</label>
            <input
              id={`${id}-amount`}
              value={minorUnits}
              onChange={(e) => setMinorUnits(e.target.value)}
              required
              inputMode="numeric"
              pattern="[1-9][0-9]{0,7}"
            />
            <label htmlFor={`${id}-reason`}>Reason</label>
            <textarea
              id={`${id}-reason`}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              required
              minLength={10}
              maxLength={2000}
            />
            <button type="submit" disabled={busy || !snapshot.configured}>
              Submit refund request
            </button>
          </form>
          <ul>
            {snapshot.refunds.map((r) => (
              <li key={r.id}>
                {r.invoiceId}: {r.minorUnits} minor units - {r.state}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
