import { createHash } from 'node:crypto';
import Stripe from 'stripe';
import { ENROLLMENT_OBSERVATION, type EnrollmentFacts } from '../../domain/src/enrollment-admission.ts';
import { unsignedUnits } from '../../domain/src/finance.ts';
import type { SubscriptionRevenueInput } from '../../domain/src/subscription-revenue.ts';
import { stripeSubscriptionRevenue, subscriptionRevenueFingerprint } from './stripe-subscription-revenue.ts';

export const STRIPE_API_VERSION = '2026-08-26.dahlia' as const;
export type BillingAccount = Readonly<{
  organizationId: string;
  stripeCustomerId: string;
  stripeSubscriptionId?: string;
}>;
export type BillingPlan = Readonly<{
  id: string;
  stripePriceId: string;
  trialDays: number;
  enabled: boolean;
}>;
export type BillingConfiguration = Readonly<{
  apiKey: string;
  mode: 'test' | 'live';
  webhookSecrets: readonly string[];
  publicOrigin: string;
  merchantApprovalReference?: string;
  automaticTax: boolean;
  plans: readonly BillingPlan[];
  proration: 'create_prorations' | 'always_invoice' | 'none';
}>;
export type AcceptedBillingEvent = Readonly<{
  id: string;
  type: string;
  created: number;
  customerId: string | null;
  body: Buffer;
  digest: string;
}>;
export interface BillingInbox {
  /** Persist verified event and durable work/outbox in one transaction before acknowledgment. */
  accept(event: AcceptedBillingEvent): Promise<'INSERTED' | 'DUPLICATE'>;
}
export type SubscriptionProjection = Readonly<{
  organizationId: string;
  subscriptionId: string;
  customerId: string;
  status: Stripe.Subscription.Status;
  mayPurchaseNewCoverage: boolean;
  cancelAtPeriodEnd: boolean;
  trialEnd: number | null;
  priceIds: readonly string[];
  observedAt: string;
  sourceEventId: string;
  enrollmentFacts: EnrollmentFacts;
  revenueInput: SubscriptionRevenueInput | null;
  revenueInputFailure: 'PROVIDER_FIELDS_UNAVAILABLE' | 'ITEMS_INCOMPLETE_OR_CHANGED' | null;
}>;
const idOf = (object: string | { id: string }): string => (typeof object === 'string' ? object : object.id);
const eventCustomer = (event: Stripe.Event): string | null => {
  const object = event.data.object as { customer?: unknown };
  if (typeof object.customer === 'string') return object.customer;
  if (
    object.customer &&
    typeof object.customer === 'object' &&
    'id' in object.customer &&
    typeof object.customer.id === 'string'
  )
    return object.customer.id;
  return null;
};
export class StripeBilling {
  readonly client: Stripe;
  private readonly origin: string;
  constructor(private readonly config: BillingConfiguration) {
    if (!config.apiKey.startsWith(config.mode === 'live' ? 'sk_live_' : 'sk_test_'))
      throw new Error('STRIPE_MODE_MISMATCH');
    if (config.mode === 'live' && !config.merchantApprovalReference)
      throw new Error('MERCHANT_APPROVAL_REQUIRED');
    if (
      config.webhookSecrets.length < 1 ||
      config.webhookSecrets.length > 2 ||
      config.webhookSecrets.some((s) => !s.startsWith('whsec_') || s.length < 20)
    )
      throw new Error('STRIPE_WEBHOOK_SECRET_REQUIRED');
    const url = new URL(config.publicOrigin);
    if (
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash ||
      (url.protocol !== 'https:' &&
        !(
          config.mode === 'test' &&
          url.protocol === 'http:' &&
          ['localhost', '127.0.0.1'].includes(url.hostname)
        ))
    )
      throw new Error('INVALID_BILLING_ORIGIN');
    if (new Set(config.plans.map((p) => p.id)).size !== config.plans.length)
      throw new Error('DUPLICATE_PLAN');
    for (const plan of config.plans)
      if (
        !/^price_\w+$/.test(plan.stripePriceId) ||
        !Number.isInteger(plan.trialDays) ||
        plan.trialDays < 0 ||
        plan.trialDays > 365
      )
        throw new Error('INVALID_PLAN');
    this.origin = url.origin;
    this.client = new Stripe(config.apiKey, {
      apiVersion: STRIPE_API_VERSION,
      maxNetworkRetries: 0,
      timeout: 15_000,
      telemetry: false,
    });
  }
  private plan(id: string) {
    const plan = this.config.plans.find((p) => p.id === id && p.enabled);
    if (!plan) throw new Error('PLAN_UNAVAILABLE');
    return plan;
  }
  configuration() {
    return {
      mode: this.config.mode,
      automaticTax: this.config.automaticTax,
      proration: this.config.proration,
      plans: this.config.plans.filter((p) => p.enabled).map((p) => ({ id: p.id, trialDays: p.trialDays })),
    };
  }
  async catalog() {
    return Promise.all(
      this.config.plans
        .filter((p) => p.enabled)
        .map(async (plan) => {
          const price = await this.client.prices.retrieve(plan.stripePriceId);
          if (
            !price.active ||
            !price.recurring ||
            price.unit_amount === null ||
            !Number.isSafeInteger(price.unit_amount)
          )
            throw new Error('UNSUPPORTED_BILLING_PRICE');
          return {
            id: plan.id,
            trialDays: plan.trialDays,
            minorUnits: String(price.unit_amount),
            currency: price.currency,
            interval: price.recurring.interval,
            intervalCount: price.recurring.interval_count,
            taxBehavior: price.tax_behavior,
            observedAt: new Date().toISOString(),
          };
        }),
    );
  }
  private idempotencyKey(key: string) {
    if (!/^[a-zA-Z0-9:_-]{16,200}$/.test(key)) throw new Error('IDEMPOTENCY_KEY_REQUIRED');
    return key;
  }
  async createCustomer(organizationId: string, email: string, idempotencyKey: string) {
    if (!organizationId || !email.includes('@')) throw new Error('INVALID_BILLING_CUSTOMER');
    return this.client.customers.create(
      { email, metadata: { exitbond_organization: organizationId, exitbond_domain: 'platform_fees' } },
      { idempotencyKey: this.idempotencyKey(idempotencyKey) },
    );
  }
  async checkout(account: BillingAccount, planId: string, idempotencyKey: string) {
    if (account.stripeSubscriptionId) throw new Error('SUBSCRIPTION_ALREADY_EXISTS');
    const plan = this.plan(planId);
    const subscriptions = await this.client.subscriptions.list({
      customer: account.stripeCustomerId,
      status: 'all',
      limit: 100,
    });
    if (
      subscriptions.has_more ||
      subscriptions.data.some((s) => !['canceled', 'incomplete_expired'].includes(s.status))
    )
      throw new Error('SUBSCRIPTION_ALREADY_EXISTS');
    const sessions = await this.client.checkout.sessions.list({
      customer: account.stripeCustomerId,
      status: 'open',
      limit: 100,
    });
    const own = sessions.data.find((s) => s.metadata?.exitbond_command === idempotencyKey);
    if (own) return own;
    if (sessions.has_more || sessions.data.length) throw new Error('CHECKOUT_ALREADY_OPEN');
    return this.client.checkout.sessions.create(
      {
        mode: 'subscription',
        customer: account.stripeCustomerId,
        line_items: [{ price: plan.stripePriceId, quantity: 1 }],
        success_url: `${this.origin}/billing?checkout=return`,
        cancel_url: `${this.origin}/billing?checkout=cancelled`,
        client_reference_id: account.organizationId,
        payment_method_collection: 'always',
        automatic_tax: { enabled: this.config.automaticTax },
        tax_id_collection: { enabled: this.config.automaticTax },
        subscription_data: {
          metadata: { exitbond_organization: account.organizationId, exitbond_domain: 'platform_fees' },
          ...(plan.trialDays > 0 ? { trial_period_days: plan.trialDays } : {}),
        },
        metadata: {
          exitbond_organization: account.organizationId,
          exitbond_domain: 'platform_fees',
          exitbond_command: idempotencyKey,
        },
      },
      { idempotencyKey: this.idempotencyKey(idempotencyKey) },
    );
  }
  async portal(account: BillingAccount, idempotencyKey: string) {
    return this.client.billingPortal.sessions.create(
      {
        customer: account.stripeCustomerId,
        return_url: `${this.origin}/billing`,
      },
      { idempotencyKey: this.idempotencyKey(idempotencyKey) },
    );
  }
  private async subscription(account: BillingAccount) {
    if (!account.stripeSubscriptionId) throw new Error('SUBSCRIPTION_REQUIRED');
    const subscription = await this.client.subscriptions.retrieve(account.stripeSubscriptionId);
    if (
      idOf(subscription.customer) !== account.stripeCustomerId ||
      subscription.metadata.exitbond_organization !== account.organizationId ||
      subscription.metadata.exitbond_domain !== 'platform_fees'
    )
      throw new Error('BILLING_OWNERSHIP_MISMATCH');
    return subscription;
  }
  async changePlan(account: BillingAccount, planId: string, idempotencyKey: string) {
    const plan = this.plan(planId),
      subscription = await this.subscription(account);
    if (subscription.items.data.length !== 1 || !subscription.items.data[0])
      throw new Error('UNSUPPORTED_SUBSCRIPTION_ITEMS');
    return this.client.subscriptions.update(
      subscription.id,
      {
        items: [{ id: subscription.items.data[0].id, price: plan.stripePriceId, quantity: 1 }],
        proration_behavior: this.config.proration,
        payment_behavior: 'pending_if_incomplete',
      },
      { idempotencyKey: this.idempotencyKey(idempotencyKey) },
    );
  }
  async cancelAtPeriodEnd(account: BillingAccount, idempotencyKey: string) {
    const subscription = await this.subscription(account);
    return this.client.subscriptions.update(
      subscription.id,
      { cancel_at_period_end: true },
      { idempotencyKey: this.idempotencyKey(idempotencyKey) },
    );
  }
  async invoices(account: BillingAccount, startingAfter?: string) {
    return this.client.invoices.list({
      customer: account.stripeCustomerId,
      limit: 25,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    });
  }
  async refundPlatformFee(
    account: BillingAccount,
    invoiceId: string,
    paymentIntentId: string,
    minorUnits: string,
    idempotencyKey: string,
  ) {
    const units = unsignedUnits(minorUnits);
    if (units === 0n || units > 99_999_999n) throw new Error('INVALID_FEE_REFUND_AMOUNT');
    const subscription = await this.subscription(account);
    const invoice = await this.client.invoices.retrieve(invoiceId);
    const invoiceSubscription = invoice.parent?.subscription_details?.subscription;
    if (
      !invoice.customer ||
      idOf(invoice.customer) !== account.stripeCustomerId ||
      !invoiceSubscription ||
      idOf(invoiceSubscription) !== subscription.id
    )
      throw new Error('PLATFORM_INVOICE_OWNERSHIP_MISMATCH');
    let matched = false,
      cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const payments = await this.client.invoicePayments.list({
        invoice: invoice.id,
        limit: 100,
        ...(cursor ? { starting_after: cursor } : {}),
      });
      if (
        payments.data.some(
          (p) => p.payment.payment_intent && idOf(p.payment.payment_intent) === paymentIntentId,
        )
      ) {
        matched = true;
        break;
      }
      if (!payments.has_more) break;
      cursor = payments.data.at(-1)?.id;
      if (!cursor) throw new Error('INVALID_STRIPE_PAGINATION');
    }
    if (!matched) throw new Error('PAYMENT_NOT_IN_PLATFORM_INVOICE');
    // Stripe's wire API requires a JSON integer. Conversion is exact only after the explicit bound; all calculations remain bigint.
    return this.client.refunds.create(
      {
        payment_intent: paymentIntentId,
        amount: Number(units),
        metadata: {
          exitbond_organization: account.organizationId,
          exitbond_domain: 'platform_fees',
          invoice: invoice.id,
        },
      },
      { idempotencyKey: this.idempotencyKey(idempotencyKey) },
    );
  }
  verifyWebhook(rawBody: Buffer, signature: string): AcceptedBillingEvent {
    if (!Buffer.isBuffer(rawBody) || rawBody.length > 1_048_576 || !signature)
      throw new Error('INVALID_STRIPE_WEBHOOK');
    let event: Stripe.Event | undefined;
    for (const secret of this.config.webhookSecrets) {
      try {
        event = this.client.webhooks.constructEvent(rawBody, signature, secret, 300);
        break;
      } catch (error) {
        if (!(error instanceof Stripe.errors.StripeSignatureVerificationError)) throw error;
      }
    }
    if (!event || event.livemode !== (this.config.mode === 'live'))
      throw new Error('INVALID_STRIPE_SIGNATURE_OR_MODE');
    return {
      id: event.id,
      type: event.type,
      created: event.created,
      customerId: eventCustomer(event),
      body: rawBody,
      digest: createHash('sha256').update(rawBody).digest('hex'),
    };
  }
  async acceptWebhook(rawBody: Buffer, signature: string, inbox: BillingInbox) {
    const event = this.verifyWebhook(rawBody, signature);
    const result = await inbox.accept(event);
    return { accepted: true, eventId: event.id, duplicate: result === 'DUPLICATE' };
  }
  /** Retrieve current provider state under the persistence adapter's per-customer lock; event order never grants access. */
  async reconcile(account: BillingAccount, sourceEventId: string): Promise<SubscriptionProjection> {
    const subscription = await this.subscription(account);
    if (subscription.livemode !== (this.config.mode === 'live')) throw new Error('BILLING_MODE_MISMATCH');
    const observedAt = new Date().toISOString();
    let items = [...subscription.items.data];
    let itemsComplete =
      subscription.items.has_more === false &&
      items.length <= 100 &&
      new Set(items.map((item) => item.id)).size === items.length;
    if (subscription.items.has_more === true) {
      try {
        // Bounded full observation, repeated to detect changing pages; no automatic pagination iterator.
        const first = await this.client.subscriptionItems.list({ subscription: subscription.id, limit: 100 });
        const second = await this.client.subscriptionItems.list({
          subscription: subscription.id,
          limit: 100,
        });
        const after = await this.subscription(account);
        items = first.data.slice(0, 100);
        itemsComplete =
          first.has_more === false &&
          second.has_more === false &&
          first.data.length <= 100 &&
          new Set(first.data.map((item) => item.id)).size === first.data.length &&
          subscription.items.data.every((item) =>
            first.data.some((full) => full.id === item.id && JSON.stringify(full) === JSON.stringify(item)),
          ) &&
          JSON.stringify(first.data) === JSON.stringify(second.data) &&
          subscriptionRevenueFingerprint(subscription) === subscriptionRevenueFingerprint(after);
      } catch {
        // Optional metric retrieval must not lose the valid status observation. Incomplete item
        // authorization denies new purchases; it never weakens established obligations.
        itemsComplete = false;
      }
    }
    const validPrices = items.every((item) =>
      this.config.plans.some((p) => p.stripePriceId === item.price.id),
    );
    if (!validPrices) throw new Error('UNRECOGNIZED_SUBSCRIPTION_PRICE');
    if (items.some((item) => item.subscription !== subscription.id))
      throw new Error('BILLING_ITEM_OWNERSHIP_MISMATCH');
    const revenueInput = stripeSubscriptionRevenue(subscription, items, {
      organizationId: account.organizationId,
      customerId: account.stripeCustomerId,
      observedAt,
      sourceEventId: sourceEventId.startsWith('poll:') ? null : sourceEventId,
      mode: this.config.mode,
      itemsComplete,
    });
    return {
      organizationId: account.organizationId,
      subscriptionId: subscription.id,
      customerId: account.stripeCustomerId,
      status: subscription.status,
      mayPurchaseNewCoverage:
        itemsComplete && items.length > 0 && ['active', 'trialing'].includes(subscription.status),
      cancelAtPeriodEnd: subscription.cancel_at_period_end,
      trialEnd: subscription.trial_end,
      priceIds: items.map((i) => i.price.id),
      observedAt,
      sourceEventId,
      enrollmentFacts: {
        format: ENROLLMENT_OBSERVATION,
        provider: 'STRIPE',
        domain: 'PLATFORM_FEES',
        mode: this.config.mode === 'live' ? 'LIVE' : 'TEST',
        itemsComplete,
      },
      revenueInput,
      revenueInputFailure: !itemsComplete
        ? 'ITEMS_INCOMPLETE_OR_CHANGED'
        : revenueInput
          ? null
          : 'PROVIDER_FIELDS_UNAVAILABLE',
    };
  }
}
