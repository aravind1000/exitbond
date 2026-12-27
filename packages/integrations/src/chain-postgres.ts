import type { Pool, PoolClient } from 'pg';
import type { Hex } from 'viem';
import type { ChainHead, Finality } from './chain.ts';
import {
  type Cursor,
  eventKey,
  type IndexedEvent,
  type IndexerStore,
  type IndexerTransaction,
} from './chain-indexer.ts';

export class PostgresIndexerStore implements IndexerStore {
  constructor(
    private readonly pool: Pool,
    private readonly chainId: 8453 | 84532 | 31337,
    private readonly contract: Hex,
  ) {}
  async transaction<T>(work: (tx: IndexerTransaction) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        `chain:${this.chainId}:${this.contract.toLowerCase()}`,
      ]);
      const deployment = await client.query(
        'SELECT code_hash FROM escrow_deployments WHERE chain_id=$1 AND contract=$2',
        [this.chainId, this.contract.toLowerCase()],
      );
      if (deployment.rowCount !== 1) throw new Error('UNREVIEWED_DEPLOYMENT');
      const result = await work(
        new PostgresIndexerTransaction(client, this.chainId, this.contract.toLowerCase() as Hex),
      );
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}
class PostgresIndexerTransaction implements IndexerTransaction {
  constructor(
    private readonly db: PoolClient,
    private readonly chain: number,
    private readonly contract: Hex,
  ) {}
  async cursor(): Promise<Cursor | null> {
    const result = await this.db.query<{ block_number: string; block_hash: Hex }>(
      'SELECT block_number,block_hash FROM chain_cursors WHERE chain_id=$1 AND contract=$2 FOR UPDATE',
      [this.chain, this.contract],
    );
    const row = result.rows[0];
    return row ? { number: BigInt(row.block_number), hash: row.block_hash } : null;
  }
  async storedBlock(number: bigint): Promise<ChainHead | null> {
    const result = await this.db.query<{ number: string; hash: Hex; parent_hash: Hex; timestamp: string }>(
      'SELECT number,hash,parent_hash,timestamp FROM chain_blocks WHERE chain_id=$1 AND contract=$2 AND number=$3 AND canonical',
      [this.chain, this.contract, number.toString()],
    );
    const row = result.rows[0];
    return row
      ? {
          number: BigInt(row.number),
          hash: row.hash,
          parentHash: row.parent_hash,
          timestamp: BigInt(row.timestamp),
        }
      : null;
  }
  async orphanAfter(number: bigint) {
    await this.db.query('SELECT eb.orphan_chain_after($1,$2,$3)', [
      this.chain,
      this.contract,
      number.toString(),
    ]);
  }
  async appendBlock(block: ChainHead, events: readonly IndexedEvent[], finality: Finality) {
    if (finality === 'OBSERVED') throw new Error('BLOCK_NOT_INCLUDED');
    await this.db.query(
      'INSERT INTO chain_blocks(chain_id,contract,number,hash,parent_hash,timestamp,canonical,finality) VALUES($1,$2,$3,$4,$5,$6,true,$7) ON CONFLICT(chain_id,contract,hash) DO UPDATE SET canonical=true,finality=excluded.finality',
      [
        this.chain,
        this.contract,
        block.number.toString(),
        block.hash,
        block.parentHash,
        block.timestamp.toString(),
        finality,
      ],
    );
    for (const event of [...events].sort((a, b) => a.logIndex - b.logIndex)) {
      await this.db.query('SELECT eb.apply_chain_event($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)', [
        eventKey(event),
        this.chain,
        this.contract,
        event.blockNumber.toString(),
        event.blockHash,
        event.transactionHash,
        event.logIndex,
        event.agreementId.toLowerCase(),
        event.name,
        JSON.stringify(event.values),
      ]);
    }
  }
  async refreshFinality(safe: bigint, finalized: bigint) {
    await this.db.query('SELECT eb.refresh_chain_finality($1,$2,$3,$4)', [
      this.chain,
      this.contract,
      safe.toString(),
      finalized.toString(),
    ]);
  }
  async setCursor(cursor: Cursor) {
    await this.db.query(
      'INSERT INTO chain_cursors(chain_id,contract,block_number,block_hash) VALUES($1,$2,$3,$4) ON CONFLICT(chain_id,contract) DO UPDATE SET block_number=excluded.block_number,block_hash=excluded.block_hash',
      [this.chain, this.contract, cursor.number.toString(), cursor.hash],
    );
  }
}
