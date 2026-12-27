import { type Hex, sha256 } from 'viem';

export type VerifiedTransactionEnvelope = Readonly<{
  version: 1;
  chainId: number;
  hash: Hex;
  nonce: string;
  from: Hex;
  to: Hex;
  value: string;
  dataDigest: Hex;
}>;
type Transaction = { hash: Hex; nonce: number; from: Hex; to: Hex | null; value: bigint; input: Hex };
export type EnvelopeReader = { getTransaction(input: { hash: Hex }): Promise<Transaction> };
export function transactionEnvelope(
  transaction: Transaction,
  hash: Hex,
  chainId: number,
): VerifiedTransactionEnvelope {
  if (
    ![31337, 84532, 8453].includes(chainId) ||
    !/^0x[a-fA-F0-9]{64}$/.test(hash) ||
    transaction.hash.toLowerCase() !== hash.toLowerCase() ||
    !Number.isSafeInteger(transaction.nonce) ||
    transaction.nonce < 0 ||
    !transaction.to ||
    !/^0x[a-fA-F0-9]{40}$/.test(transaction.from) ||
    !/^0x[a-fA-F0-9]{40}$/.test(transaction.to) ||
    typeof transaction.value !== 'bigint' ||
    transaction.value < 0n ||
    !/^0x(?:[a-fA-F0-9]{2})*$/.test(transaction.input)
  )
    throw new Error('RPC_TRANSACTION_ENVELOPE_INVALID');
  return {
    version: 1,
    chainId,
    hash: hash.toLowerCase() as Hex,
    nonce: transaction.nonce.toString(),
    from: transaction.from.toLowerCase() as Hex,
    to: transaction.to.toLowerCase() as Hex,
    value: transaction.value.toString(),
    dataDigest: sha256(transaction.input),
  };
}
export function sameEnvelope(a: VerifiedTransactionEnvelope, b: VerifiedTransactionEnvelope) {
  return (Object.keys(a) as (keyof VerifiedTransactionEnvelope)[]).every((key) => a[key] === b[key]);
}
export async function readVerifiedEnvelope(
  one: EnvelopeReader,
  two: EnvelopeReader,
  hash: Hex,
  chainId: number,
): Promise<VerifiedTransactionEnvelope | null> {
  const observed = await Promise.allSettled([one.getTransaction({ hash }), two.getTransaction({ hash })]);
  const missing = (value: PromiseSettledResult<Transaction>) =>
    value.status === 'rejected' &&
    value.reason instanceof Error &&
    value.reason.name === 'TransactionNotFoundError';
  if (observed.every(missing)) return null;
  const [a, b] = observed;
  if (a?.status !== 'fulfilled' || b?.status !== 'fulfilled')
    throw new Error('RPC_TRANSACTION_ENVELOPE_DISAGREEMENT');
  const first = transactionEnvelope(a.value, hash, chainId),
    second = transactionEnvelope(b.value, hash, chainId);
  if (!sameEnvelope(first, second)) throw new Error('RPC_TRANSACTION_ENVELOPE_DISAGREEMENT');
  return first;
}
export function matchesEnvelopePreview(
  envelope: VerifiedTransactionEnvelope,
  preview: { chainId: number; from: Hex; to: Hex; data: Hex; value: '0' },
) {
  return (
    envelope.chainId === preview.chainId &&
    envelope.from === preview.from.toLowerCase() &&
    envelope.to === preview.to.toLowerCase() &&
    envelope.value === preview.value &&
    envelope.dataDigest === sha256(preview.data)
  );
}
