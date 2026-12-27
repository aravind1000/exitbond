import { runtimeBilling } from '../../../packages/integrations/src/runtime-billing.ts';

const configured = await runtimeBilling();
if (!configured)
  throw new Error('Billing worker requires explicit provider and dedicated database configuration');
const billing = configured;
let stopping = false,
  busy = false;
async function tick() {
  if (busy || stopping) return;
  busy = true;
  try {
    const command = await billing.processor.processOne();
    const inbox = await billing.inbox.processOne(billing.adapter);
    await billing.processor.reconcilePendingRefund();
    await billing.inbox.reconcileOneAccount(billing.adapter);
    if (command !== 'IDLE' || inbox !== 'IDLE')
      console.info(JSON.stringify({ event: 'billing.tick', command, inbox }));
  } catch {
    console.error(JSON.stringify({ event: 'billing.worker_failed', code: 'BILLING_PROCESSING_FAILED' }));
  } finally {
    busy = false;
  }
}
const timer = setInterval(() => {
  void tick();
}, 5000);
await tick();
for (const signal of ['SIGINT', 'SIGTERM'])
  process.on(signal, () => {
    stopping = true;
    clearInterval(timer);
    const close = setInterval(() => {
      if (!busy) {
        clearInterval(close);
        void billing.close();
      }
    }, 100);
  });
