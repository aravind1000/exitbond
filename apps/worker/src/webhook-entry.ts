import pg from 'pg';
import { kmsWebhookVault, secureWebhookTransport } from '../../../packages/integrations/src/webhooks.ts';
import { assertWebhookWorker, deliverOne } from './webhook-worker.ts';

if (!process.env.WEBHOOK_DATABASE_URL || !process.env.WEBHOOK_KMS_KEY_ARN || !process.env.AWS_REGION)
  throw new Error('Explicit webhook database role, KMS key ARN and AWS region required');
const pool = new pg.Pool({ connectionString: process.env.WEBHOOK_DATABASE_URL, max: 3 });
await assertWebhookWorker(pool);
const vault = kmsWebhookVault(process.env.WEBHOOK_KMS_KEY_ARN, process.env.AWS_REGION),
  transport = secureWebhookTransport();
let running = false;
async function tick() {
  if (running) return;
  running = true;
  try {
    for (let i = 0; i < 20; i++) if ((await deliverOne(pool, vault, transport)) === 'IDLE') break;
  } catch {
    console.error(JSON.stringify({ event: 'webhook.worker_failed', at: new Date().toISOString() }));
  } finally {
    running = false;
  }
}
const interval = setInterval(() => void tick(), 1000);
await tick();
for (const signal of ['SIGINT', 'SIGTERM'])
  process.on(signal, () => {
    clearInterval(interval);
    void pool.end();
  });
