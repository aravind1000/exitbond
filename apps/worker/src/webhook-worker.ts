import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import {
  type DeliveryTransport,
  retryDelivery,
  signWebhook,
  type WebhookSecretVault,
} from '../../../packages/integrations/src/webhooks.ts';

type Leased = {
  id: string;
  endpoint_id: string;
  organization_id: string;
  event_id: string;
  url: string;
  payload: unknown;
  key_version: number;
  key_ciphertext: string;
  previous_version: number | null;
  previous_ciphertext: string | null;
  previous_valid_until: Date | null;
  attempts: number;
  cycle_attempts: number;
  lease_token: string;
};
export async function assertWebhookWorker(pool: pg.Pool) {
  const { rows } = await pool.query(
    'SELECT current_user,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user',
  );
  if (rows[0]?.current_user !== 'exitbond_webhook_worker' || rows[0].rolsuper || rows[0].rolbypassrls)
    throw new Error('DEDICATED_WEBHOOK_WORKER_ROLE_REQUIRED');
}
export async function deliverOne(
  pool: pg.Pool,
  vault: WebhookSecretVault,
  transport: DeliveryTransport,
  now = new Date(),
  targetDeliveryId?: string,
): Promise<'IDLE' | 'SUCCEEDED' | 'RETRY' | 'DEAD'> {
  const client = await pool.connect();
  let row: Leased | undefined;
  try {
    await client.query('BEGIN');
    const pending = await client.query<{ id: string }>(
      "SELECT d.id FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id=d.endpoint_id WHERE e.state='ACTIVE' AND d.cycle_attempts<12 AND d.available_at<=$1 AND (d.state='PENDING' OR d.state='LEASED' AND d.lease_until<$1) AND ($2::uuid IS NULL OR d.id=$2::uuid) ORDER BY d.available_at,d.id FOR UPDATE OF d SKIP LOCKED LIMIT 1",
      [now, targetDeliveryId ?? null],
    );
    if (!pending.rows[0]) {
      await client.query('COMMIT');
      return 'IDLE';
    }
    const token = randomUUID();
    const result = await client.query<Leased>(
      "UPDATE webhook_deliveries d SET state='LEASED',lease_token=$2,lease_until=$3,attempts=attempts+1,cycle_attempts=cycle_attempts+1 FROM webhook_endpoints e WHERE d.id=$1 AND e.id=d.endpoint_id RETURNING d.*,e.url,e.key_version,e.key_ciphertext,e.previous_version,e.previous_ciphertext,e.previous_valid_until",
      [pending.rows[0].id, token, new Date(now.getTime() + 30000)],
    );
    row = result.rows[0];
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  if (!row) throw new Error('WEBHOOK_LEASE_LOST');
  let status: number | null = null,
    errorCode: string | null = null;
  const start = Date.now();
  try {
    const active = await pool.query('SELECT 1 FROM webhook_endpoints WHERE id=$1 AND state=$2', [
      row.endpoint_id,
      'ACTIVE',
    ]);
    if (!active.rowCount) throw new Error('ENDPOINT_REVOKED');
    const body = JSON.stringify(row.payload),
      context = {
        organizationId: row.organization_id,
        endpointId: row.endpoint_id,
        version: row.key_version,
      };
    const secret = await vault.open(row.key_ciphertext, context);
    const headers: Record<string, string> = {
      'x-exitbond-event-id': row.event_id,
      'x-exitbond-key-version': String(row.key_version),
      'x-exitbond-signature': signWebhook(body, row.event_id, secret, now),
    };
    secret.fill(0);
    if (
      row.previous_ciphertext &&
      row.previous_version &&
      row.previous_valid_until &&
      row.previous_valid_until > now
    ) {
      const previous = await vault.open(row.previous_ciphertext, {
        ...context,
        version: row.previous_version,
      });
      headers['x-exitbond-previous-signature'] = signWebhook(body, row.event_id, previous, now);
      previous.fill(0);
    }
    status = (await transport.send(row.url, body, headers)).status;
  } catch (error) {
    errorCode =
      error instanceof Error &&
      ['WEBHOOK_SSRF_DENIED', 'UNSAFE_WEBHOOK_URL', 'ENDPOINT_REVOKED'].includes(error.message)
        ? error.message
        : 'DELIVERY_OR_KEY_ACCESS_FAILED';
  }
  const permanent =
    errorCode === 'WEBHOOK_SSRF_DENIED' ||
    errorCode === 'UNSAFE_WEBHOOK_URL' ||
    errorCode === 'ENDPOINT_REVOKED';
  const succeeded = status !== null && status >= 200 && status < 300;
  const retry = retryDelivery(status, row.cycle_attempts);
  const state = succeeded ? 'SUCCEEDED' : !permanent && retry.retry ? 'PENDING' : 'DEAD';
  const finish = await pool.connect();
  try {
    await finish.query('BEGIN');
    const result = await finish.query(
      "UPDATE webhook_deliveries SET state=$3,available_at=$4,lease_until=NULL,lease_token=NULL,last_status=$5,last_error=$6,delivered_at=CASE WHEN $3='SUCCEEDED' THEN $7 ELSE delivered_at END WHERE id=$1 AND lease_token=$2 RETURNING id",
      [row.id, row.lease_token, state, new Date(now.getTime() + retry.delayMs), status, errorCode, now],
    );
    if (result.rowCount)
      await finish.query(
        'INSERT INTO webhook_attempts(delivery_id,organization_id,attempt,event_id,status,error_code,elapsed_ms,occurred_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
        [
          row.id,
          row.organization_id,
          row.attempts,
          row.event_id,
          status,
          errorCode,
          Math.max(0, Date.now() - start),
          now,
        ],
      );
    await finish.query('COMMIT');
  } catch (error) {
    await finish.query('ROLLBACK');
    throw error;
  } finally {
    finish.release();
  }
  return succeeded ? 'SUCCEEDED' : state === 'PENDING' ? 'RETRY' : 'DEAD';
}
