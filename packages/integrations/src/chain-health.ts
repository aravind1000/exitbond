import type { Pool } from 'pg';
import type { Hex } from 'viem';

const publicFailureCodes = new Set([
  'RPC_WRONG_NETWORK',
  'RPC_FINALITY_DISAGREEMENT',
  'RPC_CANONICAL_DISAGREEMENT',
  'RPC_LOG_DISAGREEMENT',
  'RPC_STATE_DISAGREEMENT',
  'STALE_CHAIN_HEAD',
  'INCONSISTENT_RPC_HEADS',
  'REORG_EXCEEDS_RETAINED_HISTORY',
  'ESCROW_BYTECODE_MISMATCH',
  'ESCROW_INSOLVENT',
  'SETTLEMENT_CONFIGURATION_MISMATCH',
  'SETTLEMENT_RESERVE_MISMATCH',
  'SETTLEMENT_RECONCILIATION_UNAVAILABLE',
  'SETTLEMENT_INDEXING_UNAVAILABLE',
  'TERMS_BINDING_MISMATCH',
]);
export function indexerFailureCode(error: unknown): string {
  if (error instanceof Error && error.message === 'DEPLOYMENT_HISTORY_UNAVAILABLE')
    return 'REORG_EXCEEDS_RETAINED_HISTORY';
  return error instanceof Error && publicFailureCodes.has(error.message)
    ? error.message
    : 'SETTLEMENT_INDEXING_UNAVAILABLE';
}

export type IndexerHealth = {
  state: 'UNKNOWN' | 'VERIFYING' | 'UNHEALTHY' | 'HEALTHY';
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  errorCode: string | null;
};
export const unknownIndexerHealth: IndexerHealth = {
  state: 'UNKNOWN',
  lastSuccessAt: null,
  lastFailureAt: null,
  errorCode: null,
};
/** This boundary never broadcasts or edits balances. It observes a whole canonical indexing and
 * exact-block reserve reconciliation cycle. Persisted failure invalidates every earlier generation;
 * restarting a process or a single successful RPC call cannot clear it. */
export async function runSettlementCycle<T>(input: {
  pool: Pool;
  chainId: 31337 | 84532 | 8453;
  contract: Hex;
  index: () => Promise<T>;
  reconcile: () => Promise<{ checked: number; mismatches: number; unavailable: number }>;
}) {
  const contract = input.contract.toLowerCase();
  const generation = (
    await input.pool.query<{ generation: string }>(
      'SELECT eb.begin_indexer_health_check($1,$2)::text AS generation',
      [input.chainId, contract],
    )
  ).rows[0]?.generation;
  if (generation === undefined) throw new Error('INDEXER_HEALTH_NOT_PERSISTED');
  try {
    const indexed = await input.index();
    const reconciled = await input.reconcile();
    if (reconciled.mismatches || reconciled.unavailable) {
      await input.pool.query('SELECT eb.fail_indexer_health($1,$2,$3)', [
        input.chainId,
        contract,
        reconciled.mismatches ? 'SETTLEMENT_RESERVE_MISMATCH' : 'SETTLEMENT_RECONCILIATION_UNAVAILABLE',
      ]);
      return { indexed, reconciled, healthy: false };
    }
    const health = await input.pool.query<{ healthy: boolean }>(
      'SELECT eb.complete_indexer_health_check($1,$2,$3::bigint) AS healthy',
      [input.chainId, contract, generation],
    );
    return { indexed, reconciled, healthy: health.rows[0]?.healthy === true };
  } catch (error) {
    const code = indexerFailureCode(error);
    await input.pool.query('SELECT eb.fail_indexer_health($1,$2,$3)', [input.chainId, contract, code]);
    throw error;
  }
}
