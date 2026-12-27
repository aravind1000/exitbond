import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Transaction } from '../../../packages/db/src/client.ts';
import { type Database, withPrincipal } from '../../../packages/db/src/client.ts';
import { ApiError, type Identity, requireScope, requireStepUp } from './auth.ts';
import { jsonSchema, uuid } from './schemas.ts';
import { audit, getIdentity, idempotent, permission, readAgreement } from './server.ts';

async function authorizeRecovery(tx: Transaction, agreementId: string, identity: Identity) {
  const agreement = await readAgreement(tx, agreementId, identity, true);
  const roles = await tx.$queryRaw<
    Array<{ role: string | null }>
  >`SELECT eb.role(${agreement.vendor_id}::uuid) AS role`;
  const organization =
    identity.organizationId ?? (roles[0]?.role ? agreement.vendor_id : agreement.customer_id);
  await permission(tx, identity, organization, 'recovery:request');
  return { agreement, organization };
}

export function installRecoveryLifecycleRoutes(app: FastifyInstance, db: Database) {
  const workSchema = z.strictObject({
    id: uuid,
    kind: z.enum(['EXPORT', 'DRILL']),
    state: z.enum(['QUEUED', 'RUNNING', 'WAITING_DEPENDENCY', 'SUCCEEDED', 'FAILED', 'BLOCKED', 'CANCELLED']),
    errorCode: z.string().nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    attempts: z.number().int().nonnegative(),
    executionFailures: z.number().int().nonnegative().nullable(),
    dependencyRounds: z.number().int().nonnegative(),
  });
  app.get(
    '/api/v1/agreements/:id/recovery-work',
    {
      schema: {
        response: {
          200: jsonSchema(z.strictObject({ items: z.array(workSchema), nextCursor: uuid.nullable() })),
        },
      },
    },
    async (request) => {
      const identity = getIdentity(request);
      requireScope(identity, 'recovery:read');
      const id = uuid.parse((request.params as { id: string }).id);
      const query = z
        .object({ after: uuid.optional(), limit: z.coerce.number().int().min(1).max(100).default(25) })
        .parse(request.query);
      return withPrincipal(db, identity.userId, async (tx) => {
        await readAgreement(tx, id, identity);
        const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT * FROM (
        SELECT id,'EXPORT' AS kind,state,error_code AS "errorCode",created_at AS "createdAt",updated_at AS "updatedAt",attempts,execution_failures AS "executionFailures",dependency_rounds AS "dependencyRounds" FROM recovery_jobs WHERE agreement_id=${id}::uuid
        UNION ALL SELECT j.id,'DRILL' AS kind,j.state,j.error_code AS "errorCode",j.created_at AS "createdAt",j.updated_at AS "updatedAt",j.attempts,NULL::integer AS "executionFailures",0 AS "dependencyRounds" FROM recovery_drill_jobs j JOIN snapshots s ON s.id=j.snapshot_id WHERE s.agreement_id=${id}::uuid
      ) jobs WHERE (${query.after ?? null}::uuid IS NULL OR id>${query.after ?? null}::uuid) ORDER BY id LIMIT ${query.limit + 1}`;
        return {
          items: rows.slice(0, query.limit),
          nextCursor: rows.length > query.limit ? rows[query.limit - 1]?.id : null,
        };
      });
    },
  );
  const scheduleInput = z.strictObject({ enabled: z.boolean(), revision: z.number().int().nonnegative() });
  app.get('/api/v1/agreements/:id/recovery-schedule', async (request) => {
    const identity = getIdentity(request);
    requireScope(identity, 'recovery:read');
    const id = uuid.parse((request.params as { id: string }).id);
    return withPrincipal(db, identity.userId, async (tx) => {
      await readAgreement(tx, id, identity);
      const rows = await tx.$queryRaw<
        Array<Record<string, unknown>>
      >`SELECT agreement_id AS "agreementId",state,next_export_at AS "nextExportAt",next_test_at AS "nextTestAt",missed_exports AS "missedExports",error_code AS "errorCode",revision FROM recovery_schedules WHERE agreement_id=${id}::uuid`;
      return { schedule: rows[0] ?? null };
    });
  });
  app.post(
    '/api/v1/agreements/:id/recovery-schedule',
    { schema: { body: jsonSchema(scheduleInput) } },
    async (request) => {
      const identity = getIdentity(request);
      requireStepUp(identity);
      const id = uuid.parse((request.params as { id: string }).id),
        body = scheduleInput.parse(request.body);
      return withPrincipal(db, identity.userId, async (tx) => {
        const { agreement } = await authorizeRecovery(tx, id, identity);
        if (agreement.acceptance !== 'ACCEPTED')
          throw new ApiError(409, 'TERMS_NOT_ACCEPTED', 'Accepted terms are required');
        return idempotent(tx, request, identity, async () => {
          const existing = await tx.$queryRaw<
            Array<{ revision: number }>
          >`SELECT revision FROM recovery_schedules WHERE agreement_id=${id}::uuid`;
          if ((existing[0]?.revision ?? 0) !== body.revision)
            throw new ApiError(409, 'REVISION_CONFLICT', 'Reload the recovery schedule');
          const rows = await tx.$queryRaw<
            Array<Record<string, unknown>>
          >`SELECT * FROM eb.configure_recovery_schedule(${id}::uuid,${body.enabled},${body.revision})`;
          return { schedule: rows[0], financialObligationsUnchanged: true };
        });
      });
    },
  );
  app.get('/api/v1/agreements/:id/snapshots', async (request) => {
    const identity = getIdentity(request);
    requireScope(identity, 'recovery:read');
    const id = uuid.parse((request.params as { id: string }).id);
    const query = z
      .object({ after: uuid.optional(), limit: z.coerce.number().int().min(1).max(100).default(25) })
      .parse(request.query);
    return withPrincipal(db, identity.userId, async (tx) => {
      await readAgreement(tx, id, identity);
      const rows = await tx.$queryRaw<
        Array<{ id: string }>
      >`SELECT id,job_id AS "jobId",state,manifest_digest AS "manifestDigest",object_count AS "objectCount",report,created_at AS "createdAt" FROM snapshots WHERE agreement_id=${id}::uuid AND (${query.after ?? null}::uuid IS NULL OR id>${query.after ?? null}::uuid) ORDER BY id LIMIT ${query.limit + 1}`;
      return {
        items: rows.slice(0, query.limit),
        nextCursor: rows.length > query.limit ? rows[query.limit - 1]?.id : null,
      };
    });
  });
  app.post(
    '/api/v1/snapshots/:id/drills',
    { schema: { body: { type: 'object', additionalProperties: false } } },
    async (request) => {
      const identity = getIdentity(request);
      requireScope(identity, 'recovery:write');
      const id = uuid.parse((request.params as { id: string }).id);
      return withPrincipal(db, identity.userId, async (tx) => {
        const snapshots = await tx.$queryRaw<
          Array<{ agreement_id: string; state: string }>
        >`SELECT agreement_id,state FROM snapshots WHERE id=${id}::uuid`;
        const snapshot = snapshots[0];
        if (!snapshot) throw new ApiError(404, 'NOT_FOUND', 'Snapshot not found');
        const { organization } = await authorizeRecovery(tx, snapshot.agreement_id, identity);
        if (!['EXPORTED', 'VERIFIED', 'STALE'].includes(snapshot.state))
          throw new ApiError(409, 'SNAPSHOT_UNAVAILABLE', 'An available exported snapshot is required');
        return idempotent(tx, request, identity, async () => {
          const active = await tx.$queryRaw<
            Array<{ id: string }>
          >`SELECT id FROM recovery_drill_jobs WHERE snapshot_id=${id}::uuid AND state IN('QUEUED','RUNNING')`;
          if (active.length) throw new ApiError(409, 'DRILL_ACTIVE', 'A drill is already accepted');
          const jobs = await tx.$queryRaw<
            Array<{ id: string; state: string }>
          >`INSERT INTO recovery_drill_jobs(snapshot_id,requested_by) VALUES(${id}::uuid,${identity.userId}::uuid) RETURNING id,state`;
          if (!jobs[0]) throw new Error('DRILL_INSERT_FAILED');
          await audit(tx, organization, 'recovery.drill.requested', jobs[0].id, { snapshotId: id });
          return jobs[0];
        });
      });
    },
  );
  app.get('/api/v1/recovery-drills/:id', async (request) => {
    const identity = getIdentity(request);
    requireScope(identity, 'recovery:read');
    const id = uuid.parse((request.params as { id: string }).id);
    return withPrincipal(db, identity.userId, async (tx) => {
      const rows = await tx.$queryRaw<
        Array<{ agreementId: string }>
      >`SELECT j.id,j.snapshot_id AS "snapshotId",s.agreement_id AS "agreementId",j.state,j.attempts,j.error_code AS "errorCode",j.signed_report AS "signedReport",j.created_at AS "createdAt",j.updated_at AS "updatedAt" FROM recovery_drill_jobs j JOIN snapshots s ON s.id=j.snapshot_id WHERE j.id=${id}::uuid`;
      if (!rows[0]) throw new ApiError(404, 'NOT_FOUND', 'Drill not found');
      await readAgreement(tx, rows[0].agreementId, identity);
      return rows[0];
    });
  });
  const cancelInput = z.strictObject({ kind: z.enum(['EXPORT', 'DRILL']) });
  app.post(
    '/api/v1/recovery-work/:id/cancel',
    { schema: { body: jsonSchema(cancelInput) } },
    async (request) => {
      const identity = getIdentity(request);
      requireScope(identity, 'recovery:write');
      const id = uuid.parse((request.params as { id: string }).id),
        body = cancelInput.parse(request.body);
      return withPrincipal(db, identity.userId, async (tx) => {
        const rows =
          body.kind === 'DRILL'
            ? await tx.$queryRaw<
                Array<{ agreement_id: string }>
              >`SELECT s.agreement_id FROM recovery_drill_jobs j JOIN snapshots s ON s.id=j.snapshot_id WHERE j.id=${id}::uuid`
            : await tx.$queryRaw<
                Array<{ agreement_id: string }>
              >`SELECT agreement_id FROM recovery_jobs WHERE id=${id}::uuid`;
        if (!rows[0]) throw new ApiError(404, 'NOT_FOUND', 'Recovery work not found');
        await authorizeRecovery(tx, rows[0].agreement_id, identity);
        return idempotent(tx, request, identity, async () => {
          const cancelled = await tx.$queryRaw<
            Array<{ changed: boolean }>
          >`SELECT eb.cancel_recovery_work(${id}::uuid,${body.kind === 'DRILL'}) AS changed`;
          if (!cancelled[0]?.changed)
            throw new ApiError(409, 'WORK_NOT_ACTIVE', 'Only queued or running work can be cancelled');
          return { id, state: 'CANCELLED', financialObligationsUnchanged: true };
        });
      });
    },
  );
}
