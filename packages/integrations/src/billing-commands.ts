import type { Pool, PoolClient } from 'pg';
import Stripe from 'stripe';
import type { BillingAccount, StripeBilling } from './billing.ts';
import { billingAccountLockKey } from './billing-account-lock.ts';

type Command = {
  id: string;
  organization_id: string;
  requested_by: string;
  kind: string;
  payload: Record<string, string>;
  attempts: number;
  created_at: Date;
};
type AccountRow = { stripe_customer_id: string; stripe_subscription_id: string | null };
function field(payload: Record<string, string>, key: string) {
  const value = payload[key];
  if (!value) throw new Error('INVALID_BILLING_COMMAND_PAYLOAD');
  return value;
}
export class BillingCommandProcessor {
  constructor(
    private readonly pool: Pool,
    private readonly adapter: StripeBilling,
  ) {}
  async reconcilePendingRefund(): Promise<'IDLE' | 'RECONCILED'> {
    const db = await this.pool.connect();
    try {
      await db.query('BEGIN');
      const row = (
        await db.query<{
          id: string;
          organization_id: string;
          payload: Record<string, string>;
          result: { providerId: string; status: string };
        }>(
          "SELECT id,organization_id,payload,result FROM billing_commands WHERE kind='REFUND' AND state='SUCCEEDED' AND result->>'status' IN('pending','requires_action') AND available_at<=now() ORDER BY available_at FOR UPDATE SKIP LOCKED LIMIT 1",
        )
      ).rows[0];
      if (!row) {
        await db.query('COMMIT');
        return 'IDLE';
      }
      const refund = await this.adapter.client.refunds.retrieve(row.result.providerId);
      const payment =
        typeof refund.payment_intent === 'string' ? refund.payment_intent : refund.payment_intent?.id;
      if (
        payment !== row.payload.paymentIntentId ||
        String(refund.amount) !== row.payload.minorUnits ||
        refund.metadata?.exitbond_organization !== row.organization_id ||
        refund.metadata?.exitbond_domain !== 'platform_fees'
      )
        throw new Error('REFUND_RECONCILIATION_MISMATCH');
      await db.query(
        "UPDATE billing_commands SET result=$2::jsonb,available_at=now()+interval '5 minutes' WHERE id=$1",
        [row.id, JSON.stringify({ ...row.result, status: refund.status })],
      );
      if (refund.status === 'succeeded')
        await db.query("UPDATE billing_refund_requests SET state='REFUNDED' WHERE command_id=$1", [row.id]);
      await db.query(
        "INSERT INTO billing_command_history(command_id,state,error_code) VALUES($1,'SUCCEEDED','REFUND_STATUS_OBSERVED')",
        [row.id],
      );
      await db.query('COMMIT');
      return 'RECONCILED';
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    } finally {
      db.release();
    }
  }
  async processOne(organizationId?: string): Promise<'IDLE' | 'SUCCEEDED' | 'RETRY' | 'UNKNOWN' | 'DEAD'> {
    const db = await this.pool.connect();
    let command: Command | undefined;
    try {
      await db.query('BEGIN');
      command = (
        await db.query<Command>(
          "SELECT * FROM billing_commands WHERE state IN('QUEUED','RETRY') AND available_at<=now() AND ($1::uuid IS NULL OR organization_id=$1::uuid) ORDER BY created_at,id FOR UPDATE SKIP LOCKED LIMIT 1",
          [organizationId ?? null],
        )
      ).rows[0];
      if (!command) {
        await db.query('COMMIT');
        return 'IDLE';
      }
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        `billing-command:${command.organization_id}`,
      ]);
      if (
        !(
          await db.query<{ allowed: boolean }>('SELECT eb.billing_command_authorized($1) AS allowed', [
            command.id,
          ])
        ).rows[0]?.allowed
      ) {
        await this.finish(db, command, 'DEAD', null, 'AUTHORITY_REVOKED');
        await db.query('COMMIT');
        return 'DEAD';
      }
      // Stripe may prune idempotency keys after 24 hours. Never redispatch an uncertain older command.
      if (Date.now() - command.created_at.getTime() >= 20 * 3600_000) {
        await this.finish(db, command, 'UNKNOWN', null, 'IDEMPOTENCY_WINDOW_REVIEW_REQUIRED');
        await db.query('COMMIT');
        return 'UNKNOWN';
      }
      let row = (
        await db.query<AccountRow>(
          'SELECT stripe_customer_id,stripe_subscription_id FROM billing_accounts WHERE organization_id=$1 FOR UPDATE',
          [command.organization_id],
        )
      ).rows[0];
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        billingAccountLockKey(command.organization_id),
      ]);
      if (!row) {
        if (command.kind !== 'CHECKOUT') throw new Error('BILLING_ACCOUNT_REQUIRED');
        const email = (
          await db.query<{ email: string }>('SELECT eb.billing_command_contact($1) AS email', [command.id])
        ).rows[0]?.email;
        if (!email) throw new Error('VERIFIED_BILLING_CONTACT_REQUIRED');
        const customer = await this.adapter.createCustomer(
          command.organization_id,
          email,
          `customer:${command.id}`,
        );
        await db.query('INSERT INTO billing_accounts(organization_id,stripe_customer_id) VALUES($1,$2)', [
          command.organization_id,
          customer.id,
        ]);
        row = { stripe_customer_id: customer.id, stripe_subscription_id: null };
      }
      const account: BillingAccount = {
        organizationId: command.organization_id,
        stripeCustomerId: row.stripe_customer_id,
        ...(row.stripe_subscription_id ? { stripeSubscriptionId: row.stripe_subscription_id } : {}),
      };
      const key = `command:${command.id}`;
      let result: Record<string, unknown>;
      if (command.kind === 'CHECKOUT') {
        const session = await this.adapter.checkout(account, field(command.payload, 'planId'), key);
        result = {
          providerId: session.id,
          url: session.url,
          expiresAt: new Date(session.expires_at * 1000).toISOString(),
          subscriptionConfirmed: false,
        };
      } else if (command.kind === 'PORTAL') {
        const session = await this.adapter.portal(account, key);
        result = { providerId: session.id, url: session.url };
      } else if (command.kind === 'CHANGE_PLAN' || command.kind === 'CANCEL') {
        const subscription =
          command.kind === 'CHANGE_PLAN'
            ? await this.adapter.changePlan(account, field(command.payload, 'planId'), key)
            : await this.adapter.cancelAtPeriodEnd(account, key);
        result = { providerId: subscription.id, reconciliationRequired: true };
      } else if (command.kind === 'REFUND') {
        const refund = await this.adapter.refundPlatformFee(
          account,
          field(command.payload, 'invoiceId'),
          field(command.payload, 'paymentIntentId'),
          field(command.payload, 'minorUnits'),
          key,
        );
        result = { providerId: refund.id, status: refund.status, minorUnits: String(refund.amount) };
        // A pending refund is not called paid. Its provider status is retained for operations reconciliation.
        if (refund.status === 'succeeded')
          await db.query("UPDATE billing_refund_requests SET state='REFUNDED' WHERE command_id=$1", [
            command.id,
          ]);
      } else throw new Error('UNSUPPORTED_BILLING_COMMAND');
      await this.finish(db, command, 'SUCCEEDED', result, null);
      await db.query('COMMIT');
      return 'SUCCEEDED';
    } catch (error) {
      await db.query('ROLLBACK');
      if (!command) throw error;
      const rateLimited = error instanceof Stripe.errors.StripeRateLimitError;
      const rejected =
        error instanceof Stripe.errors.StripeInvalidRequestError ||
        error instanceof Stripe.errors.StripeAuthenticationError ||
        error instanceof Stripe.errors.StripePermissionError ||
        (error instanceof Error && /^[A-Z_]{3,80}$/.test(error.message));
      const state =
        rateLimited && command.attempts < 7 ? 'RETRY' : rejected || rateLimited ? 'DEAD' : 'UNKNOWN';
      const code =
        error instanceof Error && /^[A-Z_]{3,80}$/.test(error.message)
          ? error.message
          : rateLimited
            ? 'STRIPE_RATE_LIMITED'
            : rejected
              ? 'STRIPE_REJECTED'
              : 'PROVIDER_OUTCOME_UNKNOWN';
      // A connection/timeout/5xx may follow an accepted side effect. Do not silently retry it.
      await db.query('BEGIN');
      try {
        await this.finish(db, command, state, null, code);
        await db.query('COMMIT');
      } catch (persistenceError) {
        await db.query('ROLLBACK');
        throw persistenceError;
      }
      return state;
    } finally {
      db.release();
    }
  }
  private async finish(
    db: PoolClient,
    command: Command,
    state: string,
    result: Record<string, unknown> | null,
    code: string | null,
  ) {
    await db.query(
      "UPDATE billing_commands SET state=$2,result=$3::jsonb,error_code=$4,attempts=attempts+1,completed_at=CASE WHEN $2='RETRY' THEN NULL ELSE now() END,available_at=now()+(least(3600,power(2,attempts+1))*(0.8+random()*0.4))*interval '1 second' WHERE id=$1 AND state IN('QUEUED','RETRY')",
      [command.id, state, result ? JSON.stringify(result) : null, code],
    );
    await db.query('INSERT INTO billing_command_history(command_id,state,error_code) VALUES($1,$2,$3)', [
      command.id,
      state,
      code,
    ]);
  }
}
