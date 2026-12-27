import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { type Database, type Transaction, withPrincipal } from '../../../packages/db/src/client.ts';
import { ApiError, requireSession } from './auth.ts';
import { uuid } from './schemas.ts';
import { getIdentity } from './server.ts';

const page = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z.string().max(512).optional(),
  })
  .strict();
const agreementId = (request: FastifyRequest) => uuid.parse((request.params as { id: string }).id);
async function authorized(tx: Transaction, id: string) {
  if (
    !(await tx.$queryRaw<Array<{ allowed: boolean }>>`SELECT eb.finance_access(${id}::uuid) AS allowed`)[0]
      ?.allowed
  )
    throw new ApiError(404, 'NOT_FOUND', 'Financial records not found');
}
export function installFinanceOperationsRoutes(app: FastifyInstance, db: Database) {
  app.get('/api/v1/agreements/:id/finance', async (request) => {
    const identity = getIdentity(request);
    requireSession(identity);
    const id = agreementId(request);
    return withPrincipal(db, identity.userId, async (tx) => {
      await authorized(tx, id);
      await tx.$executeRaw`SELECT eb.record_finance_access(${id}::uuid,'SUMMARY',${request.id})`;
      const summary = (
        await tx.$queryRaw<Array<{ value: unknown }>>`SELECT eb.finance_summary(${id}::uuid) AS value`
      )[0]?.value;
      const checks = await tx.$queryRaw<
        Array<{ id: string }>
      >`SELECT id,status,observed_at AS "observedAt",block_number::text AS "blockNumber",block_hash AS "blockHash",expected_buckets AS "expectedBuckets",actual_buckets AS "actualBuckets",error_code AS "errorCode" FROM settlement_checks WHERE agreement_id=${id}::uuid ORDER BY observed_at DESC LIMIT 25`;
      return {
        summary,
        checks,
        policy:
          'Chain events are settlement authority. Differences require investigation; this console cannot edit balances or broadcast transactions.',
      };
    });
  });
  app.get('/api/v1/agreements/:id/ledger', async (request) => {
    const identity = getIdentity(request);
    requireSession(identity);
    const id = agreementId(request),
      p = page.parse(request.query);
    return withPrincipal(db, identity.userId, async (tx) => {
      await authorized(tx, id);
      await tx.$executeRaw`SELECT eb.record_finance_access(${id}::uuid,'LEDGER',${request.id})`;
      const rows = await tx.$queryRaw<
        Array<{ id: string }>
      >`SELECT id,domain,asset,postings,reason,reverses,recorded_at AS "recordedAt",source_key AS "sourceKey" FROM journal_entries WHERE agreement_id=${id}::uuid AND (${p.cursor ?? null}::text IS NULL OR id>${p.cursor ?? null}) ORDER BY id LIMIT ${p.limit + 1}`;
      return {
        items: rows.slice(0, p.limit),
        nextCursor: rows.length > p.limit ? rows[p.limit - 1]?.id : null,
      };
    });
  });
  app.get('/api/v1/agreements/:id/settlement-events', async (request) => {
    const identity = getIdentity(request);
    requireSession(identity);
    const id = agreementId(request),
      p = page.parse(request.query);
    return withPrincipal(db, identity.userId, async (tx) => {
      await authorized(tx, id);
      await tx.$executeRaw`SELECT eb.record_finance_access(${id}::uuid,'EVENTS',${request.id})`;
      const rows = await tx.$queryRaw<
        Array<{ value: { id: string } }>
      >`SELECT eb.finance_events(${id}::uuid,${p.cursor ?? null},${p.limit + 1}) AS value`;
      return {
        items: rows.slice(0, p.limit).map((r) => r.value),
        nextCursor: rows.length > p.limit ? rows[p.limit - 1]?.value.id : null,
      };
    });
  });
}
