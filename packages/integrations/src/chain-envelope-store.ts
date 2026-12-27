import type { Pool, PoolClient } from 'pg';
import type { Hex } from 'viem';
import { z } from 'zod';
import { sameEnvelope, type VerifiedTransactionEnvelope } from './chain-envelope.ts';
export type EnvelopeBinding = {
  chainId: number;
  contract: Hex;
  intentId: string;
  agreementId: string;
  action: string;
  originalHash: Hex;
};
const address = z.string().regex(/^0x[a-f0-9]{40}$/),
  digest = z.string().regex(/^0x[a-f0-9]{64}$/);
const envelopeSchema = z.strictObject({
  version: z.literal(1),
  chainId: z
    .number()
    .int()
    .refine((value) => [31337, 84532, 8453].includes(value)),
  hash: digest,
  nonce: z
    .string()
    .regex(/^(0|[1-9][0-9]{0,15})$/)
    .refine(
      (value) => /^(0|[1-9][0-9]{0,15})$/.test(value) && BigInt(value) <= BigInt(Number.MAX_SAFE_INTEGER),
    ),
  from: address,
  to: address,
  value: z.literal('0'),
  dataDigest: digest,
});
const recordSchema = z.strictObject({
  source: z.literal('DUAL_RPC_VERIFIED_TRANSACTION_ENVELOPE_V1'),
  intentId: z.string().uuid(),
  agreementId: z.string().uuid(),
  action: z.string(),
  originalHash: digest,
  envelope: envelopeSchema,
});
async function existing(db: Pool | PoolClient, binding: EnvelopeBinding, hash: Hex) {
  const records = await db.query<{ details: unknown }>(
    'SELECT eb.financial_transaction_envelope($1,$2,$3,$4,$5,$6,$7) AS details',
    [
      binding.intentId,
      binding.agreementId,
      binding.action,
      binding.chainId,
      binding.contract.toLowerCase(),
      binding.originalHash.toLowerCase(),
      hash.toLowerCase(),
    ],
  );
  if (records.rows.length !== 1) throw new Error('TRANSACTION_ENVELOPE_CONFLICT');
  let envelope: VerifiedTransactionEnvelope | undefined;
  for (const row of records.rows) {
    if (row.details === null) continue;
    const parsed = recordSchema.safeParse(row.details);
    if (!parsed.success) throw new Error('TRANSACTION_ENVELOPE_CONFLICT');
    const record = parsed.data;
    if (
      record.intentId !== binding.intentId ||
      record.agreementId !== binding.agreementId ||
      record.action !== binding.action ||
      record.originalHash !== binding.originalHash.toLowerCase() ||
      record.envelope.chainId !== binding.chainId ||
      record.envelope.hash !== hash.toLowerCase()
    )
      throw new Error('TRANSACTION_ENVELOPE_CONFLICT');
    const value = record.envelope as VerifiedTransactionEnvelope;
    if (envelope && !sameEnvelope(envelope, value)) throw new Error('TRANSACTION_ENVELOPE_CONFLICT');
    envelope = value;
  }
  return envelope;
}
export function readOriginalEnvelope(pool: Pool, binding: EnvelopeBinding) {
  return existing(pool, binding, binding.originalHash);
}
export async function retainVerifiedEnvelope(
  pool: Pool,
  binding: EnvelopeBinding,
  envelope: VerifiedTransactionEnvelope,
) {
  if (envelope.chainId !== binding.chainId) throw new Error('TRANSACTION_ENVELOPE_CONFLICT');
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      `transaction-envelope:${binding.intentId}:${envelope.hash}`,
    ]);
    const retained = await existing(db, binding, envelope.hash);
    if (retained && !sameEnvelope(retained, envelope)) throw new Error('TRANSACTION_ENVELOPE_CONFLICT');
    if (!retained)
      await db.query('SELECT eb.retain_financial_transaction_envelope($1,$2,$3,$4,$5,$6,$7::jsonb)', [
        binding.intentId,
        binding.agreementId,
        binding.action,
        binding.chainId,
        binding.contract.toLowerCase(),
        binding.originalHash.toLowerCase(),
        JSON.stringify(envelope),
      ]);
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}
