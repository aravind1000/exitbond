import { indexerFailureCode, runSettlementCycle } from '../../../packages/integrations/src/chain-health.ts';
import { SettlementIndexer } from '../../../packages/integrations/src/chain-indexer.ts';
import { observeFinancialIntents } from '../../../packages/integrations/src/chain-intent-worker.ts';
import { PostgresIndexerStore } from '../../../packages/integrations/src/chain-postgres.ts';
import { reconcileSettlementBatch } from '../../../packages/integrations/src/chain-reconcile.ts';
import { observeFinalizedReserves, ViemChainReader } from '../../../packages/integrations/src/chain-rpc.ts';
import { runtimeSettlement } from '../../../packages/integrations/src/runtime-settlement.ts';

const runtime = await runtimeSettlement();
if (!runtime) throw new Error('COMPLETE_SETTLEMENT_CONFIGURATION_REQUIRED');
const { config, financePool: pool, gateway } = runtime;
const deploymentEnvironment = runtime.deployment.environment,
  closeRuntime = runtime.close;
const primary = new ViemChainReader({ ...config, expectedEscrowCodeHash: runtime.deployment.code_hash });
const secondary = new ViemChainReader({
  ...config,
  rpcUrl: runtime.secondaryRpcUrl,
  expectedEscrowCodeHash: runtime.deployment.code_hash,
});
const indexer = new SettlementIndexer(
  primary,
  secondary,
  new PostgresIndexerStore(pool, config.chainId, config.escrow),
  {
    chainId: config.chainId,
    contract: config.escrow,
    deploymentBlock: BigInt(runtime.deployment.deployment_block),
    maxBatch: 100n,
    maxReorgDepth: 128n,
    maxHeadAgeSeconds: 300n,
  },
);
let busy = false,
  stopping = false;
async function tick() {
  if (busy || stopping) return;
  busy = true;
  try {
    const observations = await observeFinancialIntents(pool, gateway);
    const { indexed, reconciled, healthy } = await runSettlementCycle({
      pool,
      chainId: config.chainId,
      contract: config.escrow,
      index: () => indexer.tick(BigInt(Math.floor(Date.now() / 1000))),
      reconcile: () =>
        reconcileSettlementBatch(
          pool,
          config.escrow,
          (ids) => observeFinalizedReserves(primary, secondary, ids),
          0,
          config.chainId,
        ),
    });
    console.info(
      JSON.stringify({
        event: 'settlement.indexed',
        chainId: config.chainId,
        environment: deploymentEnvironment,
        ...observations,
        ...indexed,
        ...reconciled,
        indexerHealthy: healthy,
      }),
    );
  } catch (error) {
    const code = indexerFailureCode(error);
    console.error(JSON.stringify({ event: 'settlement.failed', code }));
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
        void closeRuntime();
      }
    }, 100);
  });
