import type { z } from 'zod';
import {
  type BillingApprovalInput,
  type BillingCommandInput,
  type BillingInvoiceQuery,
  type BillingRefundInput,
  type BillingReviewQuery,
  billingApprovalInput,
  billingCatalog,
  billingCommandInput,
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
} from '../../domain/src/billing-api.ts';

export type {
  BillingApprovalInput,
  BillingCatalog,
  BillingCommandInput,
  BillingInvoiceQuery,
  BillingInvoices,
  BillingQueuedCommand,
  BillingRefundApproval,
  BillingRefundInput,
  BillingRefundReview,
  BillingRequestedRefund,
  BillingReviewQuery,
  BillingSnapshot,
} from '../../domain/src/billing-api.ts';

type Request = (
  path: string,
  init?: { method?: string; body?: unknown; idempotencyKey?: string },
) => Promise<unknown>;
function input<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new Error('INVALID_BILLING_INPUT');
  return result.data;
}
function output<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new Error('INVALID_BILLING_RESPONSE');
  return result.data;
}
const orgPath = (org: string) => `/organizations/${encodeURIComponent(input(billingId, org))}/billing`;
const key = (value: string) => input(billingIdempotencyKey, value);

/** Human sessions only. Mutations require CSRF + fresh MFA; provider execution is asynchronous. */
export class BillingOperations {
  constructor(private readonly request: Request) {}
  async snapshot(organizationId: string) {
    return output(billingSnapshot, await this.request(orgPath(organizationId)));
  }
  async plans(organizationId: string) {
    return output(billingCatalog, await this.request(orgPath(organizationId) + '/plans'));
  }
  async command(organizationId: string, body: BillingCommandInput, idempotencyKey: string) {
    const path = orgPath(organizationId) + '/commands';
    return output(
      billingQueuedCommand,
      await this.request(path, {
        method: 'POST',
        body: input(billingCommandInput, body),
        idempotencyKey: key(idempotencyKey),
      }),
    );
  }
  async invoices(organizationId: string, query: BillingInvoiceQuery = {}) {
    const path = orgPath(organizationId) + '/invoices';
    const parsed = input(billingInvoiceQuery, query);
    return output(
      billingInvoices,
      await this.request(path + (parsed.cursor ? '?cursor=' + encodeURIComponent(parsed.cursor) : '')),
    );
  }
  async refund(organizationId: string, body: BillingRefundInput, idempotencyKey: string) {
    const path = orgPath(organizationId) + '/refunds';
    return output(
      billingRequestedRefund,
      await this.request(path, {
        method: 'POST',
        body: input(billingRefundInput, body),
        idempotencyKey: key(idempotencyKey),
      }),
    );
  }
  async review(query: BillingReviewQuery = {}) {
    const parsed = input(billingReviewQuery, query),
      parameters = new URLSearchParams();
    if (parsed.limit !== undefined) parameters.set('limit', String(parsed.limit));
    if (parsed.cursor) parameters.set('cursor', parsed.cursor);
    return output(
      billingRefundReview,
      await this.request('/billing/refund-review' + (parameters.size ? '?' + parameters.toString() : '')),
    );
  }
  /** No generic idempotency key: this records the existing independent operator approval only. */
  async approve(id: string, body: BillingApprovalInput) {
    const path = `/billing/refunds/${encodeURIComponent(input(billingId, id))}/approve`;
    return output(
      billingRefundApproval,
      await this.request(path, { method: 'POST', body: input(billingApprovalInput, body) }),
    );
  }
}
