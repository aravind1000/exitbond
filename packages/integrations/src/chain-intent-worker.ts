import type { Pool } from 'pg';
import type { Address, Hex } from 'viem';
import type { FinancialBindingGateway, FinancialTerms } from './chain-binding.ts';

/** Durable bounded read-only RPC observations. Never broadcasts, retries a signature or invents an unknown hash. */
export async function observeFinancialIntents(pool: Pool, gateway: FinancialBindingGateway) {
  const rows = (
    await pool.query<{
      id: string;
      action: string;
      preview: { from: Address; to: Address; data: Hex; value: '0'; chainId: number };
      transaction_hash: Hex;
      replacement_hash: Hex | null;
      registration_id: string;
      onchain_terms: FinancialTerms;
    }>(
      `
    SELECT i.id,i.action,i.preview,i.transaction_hash,i.replacement_hash,r.id AS registration_id,r.onchain_terms
    FROM financial_transaction_intents i JOIN financial_registrations r ON r.agreement_id=i.agreement_id
    LEFT JOIN LATERAL(SELECT observed_at FROM financial_transaction_observations o WHERE o.intent_id=i.id ORDER BY o.id DESC LIMIT 1) last_seen ON true
    WHERE r.chain_id=$1 AND r.contract=$2 AND i.transaction_hash IS NOT NULL AND (last_seen.observed_at IS NULL OR last_seen.observed_at<now()-interval '60 seconds')
    ORDER BY last_seen.observed_at NULLS FIRST,i.id LIMIT 25`,
      [gateway.config.chainId, gateway.config.escrow.toLowerCase()],
    )
  ).rows;
  let observed = 0,
    unavailable = 0;
  for (const row of rows) {
    const hash = row.replacement_hash ?? row.transaction_hash;
    try {
      const value = await gateway.observeTransaction(
        row.preview,
        hash,
        row.replacement_hash ? row.transaction_hash : undefined,
      );
      await pool.query('SELECT eb.record_financial_transaction_observation($1,$2,$3,$4,$5)', [
        row.id,
        hash.toLowerCase(),
        value.state,
        value.blockNumber ?? null,
        value.blockHash?.toLowerCase() ?? null,
      ]);
      if (row.action === 'REGISTER' && value.state === 'FINALIZED') {
        const registration = await gateway.observeRegistration(row.onchain_terms, hash);
        await pool.query('SELECT eb.confirm_financial_registration($1,$2,$3,$4,$5,$6)', [
          row.registration_id,
          hash.toLowerCase(),
          registration.blockNumber,
          registration.blockHash.toLowerCase(),
          registration.state,
          registration.termsHash,
        ]);
      }
      observed++;
    } catch {
      unavailable++;
    }
  }
  // Unavailability is reported, never relabeled as success or used to rebroadcast.
  return { transactionObservations: observed, transactionObservationUnavailable: unavailable };
}
