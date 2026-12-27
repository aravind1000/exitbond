import type { Pool } from 'pg';
import type { Hex } from 'viem';
import { indexerFailureCode } from './chain-health.ts';
import type { ReconciliationObservation, SerializedReserve } from './chain-rpc.ts';

const zero: SerializedReserve = {
  funded: '0',
  availableLocked: '0',
  claimEncumbered: '0',
  payoutCredits: '0',
  refundCredits: '0',
  paid: '0',
  refunded: '0',
};
const keys = Object.keys(zero) as (keyof SerializedReserve)[];
/** Compare the exact same finalized block, never latest DB projections against older RPC state. */
export async function reconcileSettlementBatch(
  pool: Pool,
  contract: Hex,
  observe: (ids: readonly Hex[]) => Promise<ReconciliationObservation>,
  minimumAgeSeconds = 60,
  chainId: 31337 | 84532 | 8453 = 84532,
) {
  if (![31337, 84532, 8453].includes(chainId)) throw new Error('UNSUPPORTED_NETWORK');
  if (!Number.isInteger(minimumAgeSeconds) || minimumAgeSeconds < 0 || minimumAgeSeconds > 86400)
    throw new Error('INVALID_RECONCILIATION_INTERVAL');
  const bindings = (
    await pool.query<{
      agreement_id: string;
      onchain_agreement: Hex;
      terms_digest: string;
      version: number;
      token: string;
    }>('SELECT * FROM eb.reconciliation_bindings($1,$2,$3)', [
      contract.toLowerCase(),
      minimumAgeSeconds,
      chainId,
    ])
  ).rows;
  if (!bindings.length) return { checked: 0, mismatches: 0, unavailable: 0 };
  const db = await pool.connect();
  try {
    const observation = await observe(bindings.map((b) => b.onchain_agreement));
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      `chain:${chainId}:${contract.toLowerCase()}`,
    ]);
    const indexed = (
      await db.query<{ hash: string }>(
        'SELECT hash FROM chain_blocks WHERE chain_id=$4 AND contract=$1 AND number=$2 AND canonical AND finality=$3',
        [contract.toLowerCase(), observation.block.number.toString(), 'FINALIZED', chainId],
      )
    ).rows[0];
    if (indexed?.hash !== observation.block.hash) throw new Error('FINALIZED_BLOCK_NOT_INDEXED');
    let mismatches = 0;
    for (const binding of bindings) {
      const commitment = observation.commitments[binding.onchain_agreement];
      if (commitment?.termsDigest !== `0x${binding.terms_digest}` || commitment.version !== binding.version)
        throw new Error('TERMS_BINDING_MISMATCH');
      if (
        observation.asset.chainId !== chainId ||
        observation.asset.token !== binding.token ||
        observation.asset.decimals !== 6
      )
        throw new Error('SETTLEMENT_CONFIGURATION_MISMATCH');
      const expected =
        (
          await db.query<{ after_buckets: SerializedReserve }>(
            'SELECT after_buckets FROM chain_events WHERE agreement_id=$1 AND canonical AND block_number<=$2 ORDER BY block_number DESC,log_index DESC LIMIT 1',
            [binding.agreement_id, observation.block.number.toString()],
          )
        ).rows[0]?.after_buckets ?? zero;
      const actual = observation.reserves[binding.onchain_agreement];
      if (!actual) throw new Error('RPC_AGREEMENT_MISSING');
      const match = keys.every((key) => expected[key] === actual[key]);
      if (!match) mismatches++;
      await db.query(
        'INSERT INTO settlement_checks(agreement_id,chain_id,contract,block_number,block_hash,status,expected_buckets,actual_buckets,verified_terms_digest,verified_terms_version,verified_asset) VALUES($1,$8,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$9,$10,$11::jsonb)',
        [
          binding.agreement_id,
          contract.toLowerCase(),
          observation.block.number.toString(),
          observation.block.hash,
          match ? 'MATCH' : 'MISMATCH',
          JSON.stringify(expected),
          JSON.stringify(actual),
          chainId,
          binding.terms_digest,
          binding.version,
          JSON.stringify(observation.asset),
        ],
      );
    }
    await db.query('COMMIT');
    return { checked: bindings.length, mismatches, unavailable: 0 };
  } catch (error) {
    await db.query('ROLLBACK');
    const code = indexerFailureCode(error);
    await db.query('BEGIN');
    try {
      for (const binding of bindings)
        await db.query(
          "INSERT INTO settlement_checks(agreement_id,chain_id,contract,status,error_code) VALUES($1,$4,$2,'UNAVAILABLE',$3)",
          [binding.agreement_id, contract.toLowerCase(), code, chainId],
        );
      await db.query('COMMIT');
    } catch (persistenceError) {
      await db.query('ROLLBACK');
      throw persistenceError;
    }
    return { checked: bindings.length, mismatches: 0, unavailable: bindings.length };
  } finally {
    db.release();
  }
}
