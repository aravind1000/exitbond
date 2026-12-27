import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import type { AcceptedBillingEvent, BillingAccount, BillingInbox, StripeBilling } from './billing.ts';
import { billingAccountLockKey } from './billing-account-lock.ts';

export class PostgresBillingInbox implements BillingInbox {
  constructor(private readonly pool: Pool) {}
  async reconcileOneAccount(adapter: StripeBilling, organizationId?: string): Promise<'IDLE' | 'RECONCILED'> {
    const db = await this.pool.connect();
    try {
      await db.query('BEGIN');
      const row = (
        await db.query<{
          organization_id: string;
          stripe_customer_id: string;
          stripe_subscription_id: string | null;
        }>(
          "SELECT organization_id,stripe_customer_id,stripe_subscription_id FROM billing_accounts WHERE updated_at<now()-interval '5 minutes' AND ($1::uuid IS NULL OR organization_id=$1::uuid) ORDER BY updated_at FOR UPDATE SKIP LOCKED LIMIT 1",
          [organizationId ?? null],
        )
      ).rows[0];
      if (!row) {
        await db.query('COMMIT');
        return 'IDLE';
      }
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        billingAccountLockKey(row.organization_id),
      ]);
      let subscriptionId = row.stripe_subscription_id;
      if (!subscriptionId) {
        const subscriptions = await adapter.client.subscriptions.list({
          customer: row.stripe_customer_id,
          status: 'all',
          limit: 100,
        });
        const owned = subscriptions.data.filter(
          (s) =>
            s.metadata.exitbond_organization === row.organization_id &&
            s.metadata.exitbond_domain === 'platform_fees' &&
            !['canceled', 'incomplete_expired'].includes(s.status),
        );
        if (subscriptions.has_more || owned.length > 1) throw new Error('SUBSCRIPTION_MAPPING_AMBIGUOUS');
        subscriptionId = owned[0]?.id ?? null;
      }
      if (subscriptionId) {
        const projection = await adapter.reconcile(
          {
            organizationId: row.organization_id,
            stripeCustomerId: row.stripe_customer_id,
            stripeSubscriptionId: subscriptionId,
          },
          `poll:${new Date().toISOString()}`,
        );
        await db.query(
          'UPDATE billing_accounts SET stripe_subscription_id=$2,projection=$3::jsonb,updated_at=now() WHERE organization_id=$1',
          [row.organization_id, subscriptionId, JSON.stringify(projection)],
        );
      } else
        await db.query('UPDATE billing_accounts SET updated_at=now() WHERE organization_id=$1', [
          row.organization_id,
        ]);
      await db.query('COMMIT');
      return 'RECONCILED';
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    } finally {
      db.release();
    }
  }
  async accept(event: AcceptedBillingEvent): Promise<'INSERTED' | 'DUPLICATE'> {
    const db = await this.pool.connect();
    try {
      await db.query('BEGIN');
      const result = await db.query(
        'INSERT INTO billing_events(id,type,created,customer_id,body,digest) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING id',
        [event.id, event.type, event.created, event.customerId, event.body, event.digest],
      );
      if (!result.rowCount) {
        const existing = await db.query<{ digest: string }>('SELECT digest FROM billing_events WHERE id=$1', [
          event.id,
        ]);
        if (existing.rows[0]?.digest !== event.digest) throw new Error('BILLING_EVENT_PAYLOAD_CONFLICT');
      }
      // The durable inbox itself is the recoverable work queue. Redis is never the only copy.
      await db.query('COMMIT');
      return result.rowCount ? 'INSERTED' : 'DUPLICATE';
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    } finally {
      db.release();
    }
  }
  async processOne(
    adapter: StripeBilling,
    customerId?: string,
  ): Promise<'IDLE' | 'PROCESSED' | 'RETRY' | 'DEAD_LETTER'> {
    const db = await this.pool.connect();
    let eventId: string | undefined;
    try {
      await db.query('BEGIN');
      const result = await db.query<{
        id: string;
        type: string;
        body: Buffer;
        digest: string;
        customer_id: string | null;
        attempts: number;
      }>(
        "SELECT id,type,body,digest,customer_id,attempts FROM billing_events WHERE state='PENDING' AND available_at<=now() AND ($1::text IS NULL OR customer_id=$1) ORDER BY received_at,id FOR UPDATE SKIP LOCKED LIMIT 1",
        [customerId ?? null],
      );
      const event = result.rows[0];
      if (!event) {
        await db.query('COMMIT');
        return 'IDLE';
      }
      eventId = event.id;
      if (createHash('sha256').update(event.body).digest('hex') !== event.digest)
        throw new Error('BILLING_INBOX_CORRUPTION');
      if (!event.customer_id) throw new Error('BILLING_EVENT_CUSTOMER_MISSING');
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`stripe:${event.customer_id}`]);
      const accountResult = await db.query<{
        organization_id: string;
        stripe_customer_id: string;
        stripe_subscription_id: string | null;
      }>(
        'SELECT organization_id,stripe_customer_id,stripe_subscription_id FROM billing_accounts WHERE stripe_customer_id=$1 FOR UPDATE',
        [event.customer_id],
      );
      const row = accountResult.rows[0];
      if (!row) throw new Error('UNMAPPED_BILLING_CUSTOMER');
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        billingAccountLockKey(row.organization_id),
      ]);
      let subscription = row.stripe_subscription_id;
      if (!subscription) {
        const payload = JSON.parse(event.body.toString('utf8')) as {
          data: { object: { object?: string; id?: string; subscription?: string } };
        };
        const object = payload.data.object;
        subscription = object.object === 'subscription' ? (object.id ?? null) : (object.subscription ?? null);
        if (!subscription) throw new Error('SUBSCRIPTION_MAPPING_PENDING');
      }
      const account: BillingAccount = {
        organizationId: row.organization_id,
        stripeCustomerId: row.stripe_customer_id,
        stripeSubscriptionId: subscription,
      };
      const projection = await adapter.reconcile(account, event.id);
      await db.query(
        'UPDATE billing_accounts SET stripe_subscription_id=$1,projection=$2::jsonb,updated_at=now() WHERE organization_id=$3',
        [subscription, JSON.stringify(projection), row.organization_id],
      );
      await db.query(
        "UPDATE billing_events SET state='PROCESSED',processed_at=now(),attempts=attempts+1,error_code=NULL WHERE id=$1",
        [event.id],
      );
      await db.query('COMMIT');
      return 'PROCESSED';
    } catch (error) {
      await db.query('ROLLBACK');
      if (!eventId) throw error;
      // Do not persist provider error bodies, which can contain customer information.
      const code =
        error instanceof Error && /^[A-Z_]{3,80}$/.test(error.message)
          ? error.message
          : 'BILLING_RECONCILIATION_FAILED';
      const retry = await db.query<{ state: string }>(
        "UPDATE billing_events SET attempts=attempts+1,error_code=$2,state=CASE WHEN attempts+1>=8 THEN 'DEAD_LETTER' ELSE 'PENDING' END,available_at=now()+(least(3600,power(2,attempts+1))*(0.8+random()*0.4))*interval '1 second' WHERE id=$1 AND state='PENDING' RETURNING state",
        [eventId, code],
      );
      return retry.rows[0]?.state === 'DEAD_LETTER' ? 'DEAD_LETTER' : 'RETRY';
    } finally {
      db.release();
    }
  }
}
