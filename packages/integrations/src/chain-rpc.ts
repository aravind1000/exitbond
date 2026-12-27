import { type Hex, keccak256 } from 'viem';
import { assertReserve, type ReserveBuckets } from '../../domain/src/finance.ts';
import {
  type ChainHead,
  erc20Abi,
  escrowAbi,
  inspectSettlement,
  type SettlementConfiguration,
  settlementClient,
  settlementNetwork,
} from './chain.ts';
import { bindingAbi } from './chain-binding.ts';
import type { ChainReader, IndexedEvent } from './chain-indexer.ts';

const financialEvents = new Set([
  'Funded',
  'Notice',
  'Credited',
  'PayoutWithdrawn',
  'RefundCredited',
  'RefundWithdrawn',
]);
/** Operator-configured endpoints only. A reviewed runtime bytecode hash is mandatory, never a customer URL. */
export class ViemChainReader implements ChainReader {
  readonly client: ReturnType<typeof settlementClient>;
  private inspected: Promise<unknown> | undefined;
  constructor(readonly config: SettlementConfiguration & { expectedEscrowCodeHash: Hex }) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(config.expectedEscrowCodeHash))
      throw new Error('REVIEWED_BYTECODE_HASH_REQUIRED');
    this.client = settlementClient(config);
  }
  async chainId() {
    this.inspected ??= inspectSettlement(this.config);
    try {
      await this.inspected;
    } catch (error) {
      this.inspected = undefined;
      throw error;
    }
    return this.client.getChainId();
  }
  private asHead(block: {
    number: bigint | null;
    hash: Hex | null;
    parentHash: Hex;
    timestamp: bigint;
  }): ChainHead {
    if (block.number === null || block.hash === null) throw new Error('PENDING_BLOCK_NOT_CANONICAL');
    return {
      number: block.number,
      hash: block.hash,
      parentHash: block.parentHash,
      timestamp: block.timestamp,
    };
  }
  async head(tag: 'latest' | 'safe' | 'finalized') {
    return this.asHead(await this.client.getBlock({ blockTag: tag }));
  }
  async block(number: bigint) {
    return this.asHead(await this.client.getBlock({ blockNumber: number }));
  }
  async events(from: bigint, to: bigint): Promise<readonly IndexedEvent[]> {
    if (from < 0n || to < from || to - from >= 1000n) throw new Error('LOG_RANGE_LIMIT');
    // Explicit event topics avoid fetching unrelated event payloads. Decode strictly against this contract version.
    const logs = await this.client.getLogs({
      address: this.config.escrow,
      events: escrowAbi.filter((item) => item.type === 'event'),
      fromBlock: from,
      toBlock: to,
      strict: true,
    });
    if (logs.length > 100_000) throw new Error('LOG_RESPONSE_LIMIT');
    return logs.map((log) => {
      if (
        log.removed ||
        log.blockNumber === null ||
        log.blockHash === null ||
        log.transactionHash === null ||
        log.logIndex === null
      )
        throw new Error('NONCANONICAL_RPC_LOG');
      if (!financialEvents.has(log.eventName)) throw new Error('UNEXPECTED_FINANCIAL_EVENT');
      const values: Record<string, string> = {};
      for (const [key, value] of Object.entries(log.args)) values[key] = String(value);
      const agreementId = values.agreementId;
      if (!agreementId || !/^0x[0-9a-fA-F]{64}$/.test(agreementId))
        throw new Error('INVALID_AGREEMENT_EVENT');
      return {
        chainId: this.config.chainId,
        contract: this.config.escrow,
        blockNumber: log.blockNumber,
        blockHash: log.blockHash,
        transactionHash: log.transactionHash,
        logIndex: log.logIndex,
        name: log.eventName,
        agreementId: agreementId as Hex,
        values,
      };
    });
  }
}

const reserveKeys = [
  'funded',
  'availableLocked',
  'claimEncumbered',
  'payoutCredits',
  'refundCredits',
  'paid',
  'refunded',
] as const;
export type SerializedReserve = { readonly [K in keyof ReserveBuckets]: string };
export type ReconciliationObservation = Readonly<{
  block: ChainHead;
  tokenBalance: string;
  outstandingLiabilities: string;
  reserves: Readonly<Record<string, SerializedReserve>>;
  asset: { chainId: number; token: string; decimals: number };
  commitments: Readonly<Record<string, { termsDigest: string; version: number }>>;
  observedAt: string;
}>;
/** Bounded read-only reconciliation at a common finalized block. Never retries or repairs a financial action. */
export async function observeFinalizedReserves(
  primary: ViemChainReader,
  secondary: ViemChainReader,
  agreementIds: readonly Hex[],
): Promise<ReconciliationObservation> {
  if (
    primary.config.chainId !== secondary.config.chainId ||
    primary.config.escrow.toLowerCase() !== secondary.config.escrow.toLowerCase() ||
    primary.config.rpcUrl === secondary.config.rpcUrl
  )
    throw new Error('INDEPENDENT_RPC_CONFIGURATION_REQUIRED');
  if (agreementIds.length > 100 || new Set(agreementIds).size !== agreementIds.length)
    throw new Error('RECONCILIATION_BATCH_LIMIT');
  const ids = await Promise.all([primary.chainId(), secondary.chainId()]);
  if (ids.some((id) => id !== primary.config.chainId)) throw new Error('RPC_WRONG_NETWORK');
  const [a, b] = await Promise.all([primary.head('finalized'), secondary.head('finalized')]);
  const number = a.number < b.number ? a.number : b.number;
  const [block, other] = await Promise.all([primary.block(number), secondary.block(number)]);
  if (block.hash !== other.hash) throw new Error('RPC_FINALITY_DISAGREEMENT');
  const read = async (reader: ViemChainReader) => {
    const address = reader.config.escrow,
      blockNumber = number;
    const token = await reader.client.readContract({
      address,
      abi: escrowAbi,
      functionName: 'token',
      blockNumber,
    });
    const decimals = await reader.client.readContract({
      address: token,
      abi: erc20Abi,
      functionName: 'decimals',
      blockNumber,
    });
    if (token.toLowerCase() !== settlementNetwork(reader.config).token.toLowerCase() || decimals !== 6)
      throw new Error('SETTLEMENT_CONFIGURATION_MISMATCH');
    const acceptedTerms = await Promise.all(
      agreementIds.map((id) =>
        reader.client.readContract({
          address,
          abi: bindingAbi,
          functionName: 'terms',
          args: [id],
          blockNumber,
        }),
      ),
    );
    const [balance, liabilities, code, ...reserves] = await Promise.all([
      reader.client.readContract({
        address: token,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [address],
        blockNumber,
      }),
      reader.client.readContract({
        address,
        abi: escrowAbi,
        functionName: 'outstandingLiabilities',
        blockNumber,
      }),
      reader.client.getCode({ address, blockNumber }),
      ...agreementIds.map((id) =>
        reader.client.readContract({
          address,
          abi: escrowAbi,
          functionName: 'reserve',
          args: [id],
          blockNumber,
        }),
      ),
    ]);
    if (!code || keccak256(code) !== reader.config.expectedEscrowCodeHash)
      throw new Error('ESCROW_BYTECODE_MISMATCH');
    if (liabilities > balance) throw new Error('ESCROW_INSOLVENT');
    const result: Record<string, SerializedReserve> = {};
    for (let i = 0; i < agreementIds.length; i++) {
      const reserve = reserves[i];
      if (!reserve) throw new Error('MISSING_RESERVE');
      assertReserve(reserve);
      const bucket = Object.fromEntries(
        reserveKeys.map((key) => [key, reserve[key].toString()]),
      ) as SerializedReserve;
      const agreementId = agreementIds[i];
      if (!agreementId) throw new Error('MISSING_AGREEMENT_ID');
      result[agreementId] = bucket;
    }
    return {
      tokenBalance: balance.toString(),
      outstandingLiabilities: liabilities.toString(),
      asset: { chainId: reader.config.chainId, token: token.toLowerCase(), decimals },
      commitments: Object.fromEntries(
        agreementIds.map((id, i) => {
          const accepted = acceptedTerms[i];
          if (!accepted) throw new Error('TERMS_BINDING_MISMATCH');
          return [id, { termsDigest: accepted.termsDigest, version: accepted.version }];
        }),
      ),
      reserves: result,
    };
  };
  const [one, two] = await Promise.all([read(primary), read(secondary)]);
  if (JSON.stringify(one) !== JSON.stringify(two)) throw new Error('RPC_STATE_DISAGREEMENT');
  return { block, ...one, observedAt: new Date().toISOString() };
}
