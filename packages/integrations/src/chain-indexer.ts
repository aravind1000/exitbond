import type { Hex } from 'viem';
import type { ChainHead, Finality } from './chain.ts';
import { classifyFinality } from './chain.ts';

export type IndexedEvent = Readonly<{
  chainId: number;
  contract: Hex;
  blockNumber: bigint;
  blockHash: Hex;
  transactionHash: Hex;
  logIndex: number;
  name: string;
  agreementId: Hex;
  values: Readonly<Record<string, string>>;
}>;
export type Cursor = Readonly<{ number: bigint; hash: Hex }>;
export interface ChainReader {
  chainId(): Promise<number>;
  head(tag: 'latest' | 'safe' | 'finalized'): Promise<ChainHead>;
  block(number: bigint): Promise<ChainHead>;
  events(from: bigint, to: bigint): Promise<readonly IndexedEvent[]>;
}
/** Durable adapter must implement each transaction with a database advisory/row lock and commit atomically. */
export interface IndexerTransaction {
  cursor(): Promise<Cursor | null>;
  storedBlock(number: bigint): Promise<ChainHead | null>;
  /** Append compensating journals and orphan audit records; never delete source history. */
  orphanAfter(number: bigint): Promise<void>;
  /** Unique event key includes block hash so a transaction re-included after reorg is a new observation. */
  appendBlock(block: ChainHead, events: readonly IndexedEvent[], finality: Finality): Promise<void>;
  refreshFinality(safe: bigint, finalized: bigint): Promise<void>;
  setCursor(cursor: Cursor): Promise<void>;
}
export interface IndexerStore {
  transaction<T>(work: (tx: IndexerTransaction) => Promise<T>): Promise<T>;
}
export function eventKey(event: IndexedEvent): string {
  return `${event.chainId}:${event.contract.toLowerCase()}:${event.blockHash.toLowerCase()}:${event.transactionHash.toLowerCase()}:${event.logIndex}`;
}
export class SettlementIndexer {
  constructor(
    private readonly primary: ChainReader,
    private readonly secondary: ChainReader,
    private readonly store: IndexerStore,
    private readonly config: {
      chainId: 8453 | 84532 | 31337;
      contract: Hex;
      deploymentBlock: bigint;
      maxBatch: bigint;
      maxReorgDepth: bigint;
      maxHeadAgeSeconds: bigint;
    },
  ) {
    if (
      config.maxBatch < 1n ||
      config.maxBatch > 1000n ||
      config.maxReorgDepth < 1n ||
      config.maxReorgDepth > 10000n
    )
      throw new Error('INVALID_INDEXER_LIMITS');
  }
  async tick(nowSeconds: bigint): Promise<{ indexed: number; rewound: boolean }> {
    const [
      chainA,
      chainB,
      primaryLatest,
      primarySafe,
      finalized,
      secondaryLatest,
      secondarySafe,
      otherFinalized,
    ] = await Promise.all([
      this.primary.chainId(),
      this.secondary.chainId(),
      this.primary.head('latest'),
      this.primary.head('safe'),
      this.primary.head('finalized'),
      this.secondary.head('latest'),
      this.secondary.head('safe'),
      this.secondary.head('finalized'),
    ]);
    if (chainA !== this.config.chainId || chainB !== this.config.chainId)
      throw new Error('RPC_WRONG_NETWORK');
    for (const head of [primaryLatest, secondaryLatest])
      if (nowSeconds - head.timestamp > this.config.maxHeadAgeSeconds || head.timestamp > nowSeconds + 60n)
        throw new Error('STALE_CHAIN_HEAD');
    if (
      finalized.number > primarySafe.number ||
      primarySafe.number > primaryLatest.number ||
      otherFinalized.number > secondarySafe.number ||
      secondarySafe.number > secondaryLatest.number
    )
      throw new Error('INCONSISTENT_RPC_HEADS');
    const latest = primaryLatest.number <= secondaryLatest.number ? primaryLatest : secondaryLatest;
    const safe = primarySafe.number <= secondarySafe.number ? primarySafe : secondarySafe;
    if (latest.number < this.config.deploymentBlock) throw new Error('DEPLOYMENT_HISTORY_UNAVAILABLE');
    for (const [reader, heads] of [
      [this.primary, [primaryLatest, primarySafe, finalized]],
      [this.secondary, [secondaryLatest, secondarySafe, otherFinalized]],
    ] as const)
      for (const tagged of heads)
        if ((await reader.block(tagged.number)).hash !== tagged.hash)
          throw new Error('RPC_FINALITY_DISAGREEMENT');
    const common = finalized.number < otherFinalized.number ? finalized.number : otherFinalized.number;
    const [commonA, commonB] = await Promise.all([this.primary.block(common), this.secondary.block(common)]);
    if (commonA.hash !== commonB.hash) throw new Error('RPC_FINALITY_DISAGREEMENT');
    for (const number of [latest.number, safe.number]) {
      const [a, b] = await Promise.all([this.primary.block(number), this.secondary.block(number)]);
      if (a.hash !== b.hash) throw new Error('RPC_CANONICAL_DISAGREEMENT');
    }
    return this.store.transaction(async (tx) => {
      let cursor = await tx.cursor();
      let rewound = false;
      if (cursor) {
        const shortHead = cursor.number > latest.number;
        const live = shortHead ? null : await this.primary.block(cursor.number);
        if (live && live.hash !== (await this.secondary.block(cursor.number)).hash)
          throw new Error('RPC_CANONICAL_DISAGREEMENT');
        if (shortHead || live?.hash !== cursor.hash) {
          let candidate = shortHead ? latest.number : cursor.number;
          let ancestor: ChainHead | null = null;
          for (
            let depth = cursor.number - candidate;
            depth <= this.config.maxReorgDepth && candidate >= this.config.deploymentBlock;
            depth++, candidate--
          ) {
            const [stored, a, b] = await Promise.all([
              tx.storedBlock(candidate),
              this.primary.block(candidate),
              this.secondary.block(candidate),
            ]);
            if (a.hash !== b.hash) throw new Error('RPC_CANONICAL_DISAGREEMENT');
            if (stored?.hash === a.hash) {
              ancestor = a;
              break;
            }
          }
          // Fails closed if the whole retained history diverged: operator-approved rescan required.
          if (!ancestor) throw new Error('REORG_EXCEEDS_RETAINED_HISTORY');
          await tx.orphanAfter(ancestor.number);
          cursor = { number: ancestor.number, hash: ancestor.hash };
          rewound = true;
          await tx.setCursor(cursor);
        }
      }
      const from = cursor ? cursor.number + 1n : this.config.deploymentBlock;
      const to =
        from + this.config.maxBatch - 1n < latest.number ? from + this.config.maxBatch - 1n : latest.number;
      let count = 0;
      if (from <= to) {
        const [events, secondaryEvents] = await Promise.all([
          this.primary.events(from, to),
          this.secondary.events(from, to),
        ]);
        const describe = (event: IndexedEvent) =>
          JSON.stringify([
            eventKey(event),
            event.name,
            event.agreementId.toLowerCase(),
            Object.entries(event.values).sort(([a], [b]) => a.localeCompare(b)),
          ]);
        if (
          JSON.stringify(events.map(describe).sort()) !== JSON.stringify(secondaryEvents.map(describe).sort())
        )
          throw new Error('RPC_LOG_DISAGREEMENT');
        const seen = new Set<string>();
        for (const event of events) {
          if (
            event.chainId !== this.config.chainId ||
            event.contract.toLowerCase() !== this.config.contract.toLowerCase() ||
            event.blockNumber < from ||
            event.blockNumber > to ||
            !Number.isSafeInteger(event.logIndex) ||
            event.logIndex < 0
          )
            throw new Error('INVALID_CHAIN_EVENT');
          if (seen.has(eventKey(event))) throw new Error('DUPLICATE_RPC_LOG');
          seen.add(eventKey(event));
        }
        for (let number = from; number <= to; number++) {
          const [a, b] = await Promise.all([this.primary.block(number), this.secondary.block(number)]);
          if (a.hash !== b.hash || (cursor && a.parentHash !== cursor.hash))
            throw new Error('RPC_CANONICAL_DISAGREEMENT');
          const blockEvents = events.filter((event) => event.blockNumber === number);
          if (blockEvents.some((event) => event.blockHash !== a.hash)) throw new Error('ORPHANED_LOG');
          await tx.appendBlock(
            a,
            blockEvents,
            classifyFinality(a, safe, { ...finalized, number: common }, a.hash),
          );
          cursor = { number: a.number, hash: a.hash };
          await tx.setCursor(cursor);
          count++;
        }
      }
      await tx.refreshFinality(safe.number, common);
      if (cursor) await tx.setCursor(cursor);
      return { indexed: count, rewound };
    });
  }
}

export type BroadcastStatus =
  | 'PREPARED'
  | 'BROADCAST_UNKNOWN'
  | 'INCLUDED'
  | 'REPLACED'
  | 'DROPPED'
  | 'FINALIZED'
  | 'REVERTED';
export function mayAutomaticallyBroadcast(status: BroadcastStatus): boolean {
  return status === 'PREPARED';
}
