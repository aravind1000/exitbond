import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Hex } from 'viem';
import { z } from 'zod';
import { type Database, type Transaction, withPrincipal } from '../../../packages/db/src/client.ts';
import {
  type ClaimActor,
  type ClaimCase,
  type ClaimCommand,
  type ClaimPolicy,
  transitionClaim,
} from '../../../packages/domain/src/claims.ts';
import {
  type MigrationActor,
  type MigrationCommand,
  type MigrationRequest,
  migrationCanRead,
  transitionMigration,
} from '../../../packages/domain/src/migration.ts';
import { noticeRequest, withdrawalRequest } from '../../../packages/integrations/src/chain.ts';
import { type IndexerHealth, unknownIndexerHealth } from '../../../packages/integrations/src/chain-health.ts';
import { ApiError, type Identity, requireScope, requireSession, requireStepUp } from './auth.ts';
import type { EvidenceEnvelope, EvidenceProtection, EvidenceScanner } from './finance-evidence.ts';
import { jsonSchema, pagination, termsSchema, uuid } from './schemas.ts';
import { getIdentity, idempotent, readAgreement } from './server.ts';

export interface FinanceRouteOptions {
  testClock?: () => number;
  evidenceProtection?: EvidenceProtection;
  evidenceScanner?: EvidenceScanner;
}
type ClaimRow = {
  id: string;
  agreement_id: string;
  onchain_id: Hex;
  case_data: ClaimCase;
  policy: ClaimPolicy;
  notice_salt: Buffer;
  commitment_format: 'LEGACY_V1' | 'EXITBOND_CLAIM_COMMITMENT_V2';
  notice_commitment: Hex | null;
  created_at: Date;
  updated_at: Date;
};
export type MigrationRow = {
  id: string;
  claim_id: string;
  customer_id: string;
  provider_id: string | null;
  request_data: MigrationRequest;
  reviewer_id: string;
  approver_id: string;
};
const commitment = z.string().regex(/^[a-f0-9]{64}$/),
  units = z.string().regex(/^(0|[1-9][0-9]{0,77})$/);
const claimInput = z
  .object({
    agreementId: uuid,
    incidentAt: z.iso.datetime(),
    onchainClaimId: z
      .string()
      .regex(/^0x[a-f0-9]{64}$/)
      .optional(),
  })
  .strict();
const commandInput = z
  .object({
    expectedRevision: z.number().int().positive(),
    command: z.discriminatedUnion('type', [
      z.object({ type: z.literal('SUBMIT') }).strict(),
      z.object({ type: z.literal('CHALLENGE'), reasonDigest: commitment }).strict(),
      z.object({ type: z.literal('START_REVIEW') }).strict(),
      z.object({ type: z.literal('PROPOSE'), amountUnits: units, reasonDigest: commitment }).strict(),
      z.object({ type: z.literal('APPROVE'), reasonDigest: commitment }).strict(),
      z.object({ type: z.literal('APPEAL'), reasonDigest: commitment }).strict(),
      z.object({ type: z.literal('FINALIZE') }).strict(),
      z.object({ type: z.literal('WITHDRAW_DRAFT') }).strict(),
    ]),
  })
  .strict();
const evidenceInput = z
  .object({
    contentType: z.enum(['text/plain', 'application/pdf', 'image/png', 'image/jpeg']),
    contentBase64: z.string().min(4).max(87384),
    previousVersion: uuid.optional(),
  })
  .strict();
const migrationInput = z
  .object({
    claimId: uuid,
    allowedObjectIds: z.array(z.string().min(1).max(100)).min(1).max(10000),
    budgetUnits: units,
  })
  .strict();
const migrationCommandInput = z
  .object({
    expectedRevision: z.number().int().positive(),
    command: z.discriminatedUnion('type', [
      z.object({ type: z.literal('NOMINATE'), providerId: uuid }).strict(),
      z
        .object({
          type: z.literal('GRANT'),
          objectIds: z.array(z.string().min(1).max(100)).min(1).max(10000),
          expiresAt: z.iso.datetime(),
        })
        .strict(),
      z.object({ type: z.literal('PROPOSE'), scopeDigest: commitment, amountUnits: units }).strict(),
      z.object({ type: z.literal('ACCEPT') }).strict(),
      z.object({ type: z.literal('DELIVER'), deliveryDigest: commitment }).strict(),
      z.object({ type: z.literal('DISPUTE'), reasonDigest: commitment }).strict(),
      z.object({ type: z.literal('REVIEW'), amountUnits: units }).strict(),
      z.object({ type: z.literal('RESOLVE_DISPUTE'), reasonDigest: commitment, amountUnits: units }).strict(),
      z.object({ type: z.literal('AUTHORIZE_PAYMENT') }).strict(),
      z.object({ type: z.literal('REVOKE_ACCESS') }).strict(),
      z.object({ type: z.literal('CANCEL') }).strict(),
    ]),
  })
  .strict();
function asDomainError(error: unknown): never {
  if (error instanceof ApiError || error instanceof z.ZodError) throw error;
  const code = error instanceof Error && /^[A-Z_]{3,80}$/.test(error.message) ? error.message : null;
  if (code)
    throw new ApiError(
      code === 'FORBIDDEN' || (code.includes('CONFLICT') && code.includes('REVIEWER')) ? 403 : 409,
      code,
      'The requested transition is not permitted by current authority, state, evidence or agreed deadlines',
    );
  throw error;
}
async function role(tx: Transaction, org: string) {
  return (
    (await tx.$queryRaw<Array<{ role: string | null }>>`SELECT eb.role(${org}::uuid) AS role`)[0]?.role ??
    null
  );
}
async function claim(tx: Transaction, id: string, identity: Identity, lock = false) {
  const rows = lock
    ? await tx.$queryRaw<ClaimRow[]>`SELECT * FROM claims WHERE id=${id}::uuid FOR UPDATE`
    : await tx.$queryRaw<ClaimRow[]>`SELECT * FROM claims WHERE id=${id}::uuid`;
  const row = rows[0];
  if (
    !row ||
    (identity.organizationId &&
      ![row.policy.vendorId, row.policy.customerId].includes(identity.organizationId))
  )
    throw new ApiError(404, 'NOT_FOUND', 'Claim not found');
  return row;
}
async function actorForClaim(tx: Transaction, row: ClaimRow, identity: Identity): Promise<ClaimActor> {
  const [customerRole, vendorRole] = await Promise.all([
    role(tx, row.policy.customerId),
    role(tx, row.policy.vendorId),
  ]);
  const permissions: string[] = [];
  let organizationId: string | null = null;
  if (customerRole && (!identity.organizationId || identity.organizationId === row.policy.customerId)) {
    organizationId = row.policy.customerId;
    if (customerRole === 'customer_owner')
      permissions.push('claim:submit', 'claim:participate', 'claim:execute');
  } else if (vendorRole && (!identity.organizationId || identity.organizationId === row.policy.vendorId)) {
    organizationId = row.policy.vendorId;
    if (['vendor_owner', 'vendor_admin'].includes(vendorRole)) permissions.push('claim:participate');
  }
  const assigned = await tx.$queryRaw<
    Array<{ current: boolean }>
  >`SELECT eb.adjudicator_current(${identity.userId}::uuid,${row.agreement_id}::uuid) AS current`;
  if (assigned[0]?.current) {
    if ([row.policy.reviewer, row.policy.backupReviewer].includes(identity.userId))
      permissions.push('claim:review');
    if (row.policy.decisionApprover === identity.userId) permissions.push('claim:approve', 'claim:execute');
  }
  return { subject: identity.userId, organizationId, permissions };
}
const present = (row: ClaimRow) => ({
  ...row.case_data,
  onchainClaimId: row.onchain_id,
  termsDigest: row.policy.termsDigest,
  coverageStart: new Date(row.policy.coverageStartsAt).toISOString(),
  coverageEnd: new Date(row.policy.coverageEndsAt).toISOString(),
  noticeDeadline: new Date(row.policy.noticeDeadline).toISOString(),
  reviewer: row.policy.reviewer,
  backupReviewer: row.policy.backupReviewer,
  decisionApprover: row.policy.decisionApprover,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});
async function saveClaim(
  tx: Transaction,
  row: ClaimRow,
  next: ClaimCase,
  action: string,
  details: Record<string, unknown> = {},
  noticeCommitment: Hex | null = row.notice_commitment,
) {
  await tx.$executeRaw`UPDATE claims SET case_data=${JSON.stringify(next)}::jsonb,notice_commitment=${noticeCommitment},updated_at=now() WHERE id=${row.id}::uuid AND revision=${row.case_data.revision}`;
  await tx.$executeRaw`SELECT eb.claim_history_append(${row.id}::uuid,${action},${row.case_data.revision},${JSON.stringify(details)}::jsonb)`;
  return { ...row, case_data: next, notice_commitment: noticeCommitment, updated_at: new Date() };
}
type Observation = {
  event_key: string;
  name: string;
  event_values: Record<string, string>;
  transaction_hash: Hex;
  block_number: string;
  block_timestamp: string;
  finality: string;
  canonical: boolean;
};
async function presentCurrentClaim(tx: Transaction, row: ClaimRow, now: number) {
  const historical = present(row);
  if (!['CREDIT_FINALIZED', 'WITHDRAWAL_PENDING', 'PAID'].includes(row.case_data.settlement))
    return historical;
  const events = await tx.$queryRaw<Observation[]>`SELECT * FROM eb.claim_observations(${row.id}::uuid)`;
  const notice = events.find(
    (e) =>
      e.name === 'Notice' &&
      e.canonical &&
      e.event_values.claimId === row.onchain_id &&
      e.transaction_hash === row.case_data.noticeTransaction,
  );
  const credit = events.find(
    (e) =>
      e.name === 'Credited' &&
      e.canonical &&
      e.finality === 'FINALIZED' &&
      e.event_values.claimId === row.onchain_id &&
      e.event_values.payout === row.case_data.decision?.amountUnits,
  );
  const payout = events.find(
    (e) =>
      e.name === 'PayoutWithdrawn' &&
      e.canonical &&
      e.finality === 'FINALIZED' &&
      e.transaction_hash === row.case_data.payoutTransaction &&
      e.event_values.amount === row.case_data.decision?.amountUnits,
  );
  const freshness = await tx.$queryRaw<
    Array<{ observedAt: Date | null }>
  >`SELECT eb.claim_chain_freshness(${row.id}::uuid) AS "observedAt"`;
  const healthRows = await tx.$queryRaw<
    Array<{ health: IndexerHealth | null }>
  >`SELECT eb.claim_chain_health(${row.id}::uuid) AS health`;
  const health = healthRows[0]?.health ?? unknownIndexerHealth;
  const observed = freshness[0]?.observedAt?.getTime(),
    fresh =
      health.state === 'HEALTHY' && observed !== undefined && observed <= now && now - observed < 300000;
  const current =
    !notice || !credit || (row.case_data.settlement === 'PAID' && !payout)
      ? 'REVERTED'
      : !fresh
        ? 'STALE'
        : row.case_data.settlement;
  return {
    ...historical,
    settlement: current,
    paidUnits: current === 'PAID' ? row.case_data.paidUnits : '0',
    settlementProjection: {
      source: 'CANONICAL_FINALIZED_INDEX_ON_READ',
      observedAt: freshness[0]?.observedAt ?? null,
      fresh,
      indexerHealth: health,
      paidUnitsMeaning: 'CURRENT_VERIFIABLE_INDEXED_UNITS_NOT_PROOF_OF_NONPAYMENT',
      historicalSettlement: row.case_data.settlement,
      historicalPaidUnits: row.case_data.paidUnits,
      historicalPayoutTransaction: row.case_data.payoutTransaction ?? null,
      automaticRebroadcast: false,
    },
  };
}
async function synchronizeClaim(tx: Transaction, row: ClaimRow, identity: Identity, now = Date.now()) {
  const events = await tx.$queryRaw<Observation[]>`SELECT * FROM eb.claim_observations(${row.id}::uuid)`;
  const actor: ClaimActor = {
    subject: identity.userId,
    organizationId: null,
    permissions: ['chain:project'],
  };
  const perform = async (command: ClaimCommand, source: string) => {
    const next = transitionClaim(
      row.case_data,
      command,
      actor,
      row.policy,
      now,
      row.case_data.revision,
    ).claim;
    row = await saveClaim(tx, row, next, command.type, { sourceEvent: source });
  };
  const notice = events.find(
    (e) => e.name === 'Notice' && e.canonical && e.event_values.claimId === row.onchain_id,
  );
  if (
    row.case_data.noticeTransaction &&
    (!notice || notice.transaction_hash !== row.case_data.noticeTransaction) &&
    row.case_data.settlement !== 'REVERTED'
  ) {
    await perform(
      {
        type: 'SETTLEMENT_REORG',
        reasonDigest: createHash('sha256').update('Notice no longer canonical').digest('hex'),
      },
      'NOTICE_REORG',
    );
    return row;
  }
  if (notice && ['DRAFT', 'SUBMITTED'].includes(row.case_data.state)) {
    if (BigInt(notice.event_values.incidentAt ?? '-1') * 1000n !== BigInt(row.case_data.incidentAt))
      throw new ApiError(
        409,
        'CHAIN_INCIDENT_MISMATCH',
        'The on-chain notice incident does not match this case',
      );
    await perform(
      {
        type: 'NOTICE_INCLUDED',
        noticeAt: Number(BigInt(notice.block_timestamp) * 1000n),
        transactionHash: notice.transaction_hash,
        encumberedUnits: units.parse(notice.event_values.encumbered),
      },
      notice.event_key,
    );
  }
  const credit = events.find(
    (e) =>
      e.name === 'Credited' &&
      e.canonical &&
      e.finality === 'FINALIZED' &&
      e.event_values.claimId === row.onchain_id,
  );
  if (
    ['CREDIT_FINALIZED', 'WITHDRAWAL_PENDING', 'PAID'].includes(row.case_data.settlement) &&
    (!credit || credit.event_values.payout !== row.case_data.decision?.amountUnits)
  ) {
    await perform(
      {
        type: 'SETTLEMENT_REORG',
        reasonDigest: createHash('sha256').update('Credit no longer finalized').digest('hex'),
      },
      'CREDIT_REORG',
    );
    return row;
  }
  if (credit && row.case_data.state === 'FINAL' && row.case_data.settlement === 'CREDIT_PENDING')
    await perform(
      {
        type: 'CREDIT_FINALIZED',
        transactionHash: credit.transaction_hash,
        amountUnits: units.parse(credit.event_values.payout),
      },
      credit.event_key,
    );
  const payout = credit
    ? events.find(
        (e) =>
          e.name === 'PayoutWithdrawn' &&
          e.canonical &&
          e.finality === 'FINALIZED' &&
          BigInt(e.block_number) >= BigInt(credit.block_number) &&
          e.event_values.amount === row.case_data.decision?.amountUnits,
      )
    : undefined;
  if (
    row.case_data.settlement === 'PAID' &&
    (!payout || payout.transaction_hash !== row.case_data.payoutTransaction)
  ) {
    await perform(
      {
        type: 'SETTLEMENT_REORG',
        reasonDigest: createHash('sha256').update('Payout no longer finalized').digest('hex'),
      },
      'PAYOUT_REORG',
    );
    return row;
  }
  if (payout && ['CREDIT_FINALIZED', 'WITHDRAWAL_PENDING'].includes(row.case_data.settlement))
    await perform(
      {
        type: 'PAYOUT_FINALIZED',
        transactionHash: payout.transaction_hash,
        amountUnits: units.parse(payout.event_values.amount),
      },
      payout.event_key,
    );
  return row;
}
export async function migration(tx: Transaction, id: string, identity: Identity, lock = false) {
  const rows = lock
    ? await tx.$queryRaw<MigrationRow[]>`SELECT * FROM migration_requests WHERE id=${id}::uuid FOR UPDATE`
    : await tx.$queryRaw<MigrationRow[]>`SELECT * FROM migration_requests WHERE id=${id}::uuid`;
  const row = rows[0];
  if (!row || (identity.organizationId && identity.organizationId !== row.customer_id))
    throw new ApiError(404, 'NOT_FOUND', 'Migration request not found');
  return row;
}
export async function actorForMigration(
  tx: Transaction,
  row: MigrationRow,
  identity: Identity,
): Promise<MigrationActor> {
  const permissions: string[] = [];
  let organizationId: string | null = null;
  if ((await role(tx, row.customer_id)) === 'customer_owner') {
    organizationId = row.customer_id;
    permissions.push('migration:manage');
  }
  if (row.provider_id) {
    const member = await tx.$queryRaw<
      Array<{ member: boolean }>
    >`SELECT eb.provider_member(${row.provider_id}::uuid) AS member`;
    if (member[0]?.member) {
      organizationId = row.provider_id;
      permissions.push('migration:deliver');
    }
  }
  if (identity.userId === row.reviewer_id || identity.userId === row.approver_id) {
    const rows = await tx.$queryRaw<
      Array<{ agreement_id: string }>
    >`SELECT agreement_id FROM claims WHERE id=${row.claim_id}::uuid`;
    if (rows[0]) {
      const current = await tx.$queryRaw<
        Array<{ current: boolean }>
      >`SELECT eb.adjudicator_current(${identity.userId}::uuid,${rows[0].agreement_id}::uuid) AS current`;
      if (current[0]?.current) {
        if (identity.userId === row.reviewer_id) permissions.push('migration:review');
        if (identity.userId === row.approver_id) permissions.push('migration:pay');
      }
    }
  }
  return { subject: identity.userId, organizationId, permissions };
}
async function migrationView(tx: Transaction, row: MigrationRow, identity: Identity) {
  const actor = await actorForMigration(tx, row, identity);
  return {
    ...row.request_data,
    capabilities: {
      manage: actor.permissions.includes('migration:manage'),
      deliver: actor.permissions.includes('migration:deliver'),
      review: actor.permissions.includes('migration:review'),
      pay: actor.permissions.includes('migration:pay'),
    },
  };
}
async function authorizeMigrationCommand(
  tx: Transaction,
  id: string,
  identity: Identity,
  type: z.infer<typeof migrationCommandInput>['command']['type'],
) {
  const row = await migration(tx, id, identity);
  const actor = await actorForMigration(tx, row, identity);
  const required =
    type === 'PROPOSE' || type === 'DELIVER'
      ? 'migration:deliver'
      : type === 'RESOLVE_DISPUTE'
        ? 'migration:review'
        : type === 'AUTHORIZE_PAYMENT'
          ? 'migration:pay'
          : 'migration:manage';
  if (
    !actor.permissions.includes(required) ||
    (required === 'migration:manage' && actor.organizationId !== row.customer_id) ||
    (required === 'migration:deliver' && actor.organizationId !== row.provider_id)
  )
    throw new ApiError(403, 'FORBIDDEN', 'Current migration authority required');
}
export async function installFinanceRoutes(
  app: FastifyInstance,
  db: Database,
  options: FinanceRouteOptions = {},
) {
  const clock = options.testClock ?? (() => Date.now());
  app.get('/api/v1/claims', { schema: { querystring: jsonSchema(pagination) } }, async (request) => {
    const identity = getIdentity(request);
    requireScope(identity, 'claims:read');
    const p = pagination.parse(request.query);
    return withPrincipal(db, identity.userId, async (tx) => {
      const rows = await tx.$queryRaw<
        ClaimRow[]
      >`SELECT * FROM claims WHERE (${p.cursor ?? null}::uuid IS NULL OR id>${p.cursor ?? null}::uuid) AND (${identity.organizationId ?? null}::text IS NULL OR policy->>'vendorId'=${identity.organizationId ?? null} OR policy->>'customerId'=${identity.organizationId ?? null}) ORDER BY id LIMIT ${p.limit + 1}`;
      return {
        items: await Promise.all(
          rows.slice(0, p.limit).map((row) => presentCurrentClaim(tx, row, Date.now())),
        ),
        nextCursor: rows.length > p.limit ? rows[p.limit - 1]?.id : null,
      };
    });
  });
  app.post('/api/v1/claims', { schema: { body: jsonSchema(claimInput) } }, async (request) => {
    const identity = getIdentity(request);
    requireScope(identity, 'claims:write');
    const body = claimInput.parse(request.body);
    return withPrincipal(db, identity.userId, (tx) =>
      idempotent(tx, request, identity, async () => {
        const agreement = await readAgreement(tx, body.agreementId, identity, true);
        if ((await role(tx, agreement.customer_id)) !== 'customer_owner')
          throw new ApiError(403, 'FORBIDDEN', 'Only a customer owner may open a claim draft');
        if (agreement.acceptance !== 'ACCEPTED')
          throw new ApiError(409, 'TERMS_NOT_ACCEPTED', 'Accepted terms are required');
        const terms = termsSchema.parse(agreement.terms),
          execution = terms.reviewerArrangement.execution;
        if (!execution)
          throw new ApiError(
            409,
            'REVIEWER_ARRANGEMENT_REQUIRED',
            'An exact accepted reviewer execution arrangement is required; create and accept a new agreement version',
          );
        for (const user of [execution.primaryUserId, execution.backupUserId, execution.approverUserId]) {
          const current = await tx.$queryRaw<
            Array<{ current: boolean }>
          >`SELECT eb.adjudicator_current(${user}::uuid,${agreement.id}::uuid) AS current`;
          if (!current[0]?.current)
            throw new ApiError(
              409,
              'REVIEWER_NOT_CLEARED',
              'All assigned adjudicators require current independent controlled onboarding',
            );
        }
        const id = randomUUID(),
          onchainId = body.onchainClaimId ?? `0x${randomBytes(32).toString('hex')}`,
          incidentAt = Date.parse(body.incidentAt);
        if (incidentAt % 1000 !== 0)
          throw new ApiError(
            400,
            'INCIDENT_PRECISION',
            'Use whole-second UTC incident timestamps, matching the contract',
          );
        const policy: ClaimPolicy = {
          vendorId: agreement.vendor_id,
          customerId: agreement.customer_id,
          coverageStartsAt: agreement.coverage_start.getTime(),
          coverageEndsAt: agreement.coverage_end.getTime(),
          noticeDeadline: agreement.notice_deadline.getTime(),
          cureMilliseconds: terms.cureHours * 3600000,
          challengeMilliseconds: terms.challengeHours * 3600000,
          appealMilliseconds: terms.appealHours * 3600000,
          reviewerTimeoutMilliseconds: execution.reviewerTimeoutHours * 3600000,
          reviewer: execution.primaryUserId,
          backupReviewer: execution.backupUserId,
          decisionApprover: execution.approverUserId,
          conflictedPrincipals: [],
          capUnits: agreement.reserve_cap,
          termsDigest: agreement.terms_digest,
        };
        const data: ClaimCase = {
          id,
          agreementId: agreement.id,
          state: 'DRAFT',
          settlement: 'NONE',
          revision: 1,
          incidentAt,
          evidenceDigests: [],
          appealUsed: false,
          paidUnits: '0',
        };
        await tx.$executeRaw`INSERT INTO claims(id,agreement_id,onchain_id,created_by,policy,case_data,notice_salt) VALUES(${id}::uuid,${agreement.id}::uuid,${onchainId},${identity.userId}::uuid,${JSON.stringify(policy)}::jsonb,${JSON.stringify(data)}::jsonb,${randomBytes(32)})`;
        await tx.$executeRaw`SELECT eb.claim_history_append(${id}::uuid,'DRAFT_CREATED',0,'{}'::jsonb)`;
        return present(await claim(tx, id, identity));
      }),
    );
  });
  app.get('/api/v1/claims/:id', async (request) => {
    const identity = getIdentity(request);
    requireScope(identity, 'claims:read');
    return withPrincipal(db, identity.userId, async (tx) =>
      presentCurrentClaim(
        tx,
        await claim(tx, uuid.parse((request.params as { id: string }).id), identity),
        Date.now(),
      ),
    );
  });
  app.get('/api/v1/claims/:id/history', async (request) => {
    const identity = getIdentity(request);
    requireScope(identity, 'claims:read');
    const id = uuid.parse((request.params as { id: string }).id);
    const p = z
      .object({
        after: z.coerce.number().int().min(0).default(0),
        limit: z.coerce.number().int().min(1).max(100).default(25),
      })
      .parse(request.query);
    return withPrincipal(db, identity.userId, async (tx) => {
      await claim(tx, id, identity);
      const rows = await tx.$queryRaw<
        Array<{ id: string }>
      >`SELECT id::text,actor_id AS "actorId",action,prior_revision AS "priorRevision",details,created_at AS "createdAt" FROM claim_history WHERE claim_id=${id}::uuid AND id>${p.after} ORDER BY id LIMIT ${p.limit + 1}`;
      return {
        items: rows.slice(0, p.limit),
        nextCursor: rows.length > p.limit ? rows[p.limit - 1]?.id : null,
      };
    });
  });
  app.post('/api/v1/claims/:id/commands', { schema: { body: jsonSchema(commandInput) } }, async (request) => {
    const identity = getIdentity(request);
    requireScope(identity, 'claims:write');
    requireStepUp(identity);
    const body = commandInput.parse(request.body),
      id = uuid.parse((request.params as { id: string }).id);
    try {
      return await withPrincipal(db, identity.userId, (tx) =>
        idempotent(tx, request, identity, async () => {
          const row = await claim(tx, id, identity, true),
            actor = await actorForClaim(tx, row, identity);
          if (row.case_data.settlement === 'REVERTED')
            throw new ApiError(
              409,
              'CHAIN_RECONCILIATION_REQUIRED',
              'A settlement reorganization must be reconciled before new case actions',
            );
          if ('reasonDigest' in body.command) {
            const evidence = await tx.$queryRaw<
              Array<{ id: string }>
            >`SELECT id FROM claim_evidence WHERE claim_id=${id}::uuid AND digest=${body.command.reasonDigest} AND scan_state='CLEAN' LIMIT 1`;
            if (!evidence[0])
              throw new ApiError(
                409,
                'REASON_EVIDENCE_REQUIRED',
                'Upload the private reasoned decision or challenge and wait for a clean scan',
              );
          }
          const next = transitionClaim(
            row.case_data,
            body.command,
            actor,
            row.policy,
            clock(),
            body.expectedRevision,
          ).claim;
          const noticeCommitment =
            body.command.type === 'SUBMIT'
              ? (`0x${createHash('sha256')
                  .update(row.notice_salt)
                  .update(
                    row.commitment_format === 'LEGACY_V1'
                      ? JSON.stringify([...next.evidenceDigests].sort())
                      : JSON.stringify({
                          domain: 'exitbond.claim.notice',
                          version: 2,
                          termsDigest: row.policy.termsDigest,
                          claimId: row.onchain_id,
                          evidenceDigests: [...next.evidenceDigests].sort(),
                        }),
                  )
                  .digest('hex')}` as Hex)
              : row.notice_commitment;
          return present(await saveClaim(tx, row, next, body.command.type, {}, noticeCommitment));
        }),
      );
    } catch (error) {
      asDomainError(error);
    }
  });
  app.post(
    '/api/v1/claims/:id/sync',
    { schema: { body: { type: 'object', additionalProperties: false } } },
    async (request) => {
      const identity = getIdentity(request);
      requireScope(identity, 'claims:write');
      const id = uuid.parse((request.params as { id: string }).id);
      try {
        return await withPrincipal(db, identity.userId, async (tx) =>
          presentCurrentClaim(
            tx,
            await synchronizeClaim(tx, await claim(tx, id, identity, true), identity, clock()),
            Date.now(),
          ),
        );
      } catch (error) {
        asDomainError(error);
      }
    },
  );
  app.get('/api/v1/claims/:id/transaction-request', async (request) => {
    const identity = getIdentity(request);
    requireScope(identity, 'claims:read');
    requireSession(identity);
    const id = uuid.parse((request.params as { id: string }).id),
      query = z.object({ action: z.enum(['notice', 'payout']) }).parse(request.query);
    return withPrincipal(db, identity.userId, async (tx) => {
      const row = await claim(tx, id, identity),
        actor = await actorForClaim(tx, row, identity);
      if (!actor.permissions.includes('claim:submit'))
        throw new ApiError(403, 'FORBIDDEN', 'Customer owner authority required');
      const bindings = await tx.$queryRaw<
        Array<{ chain_id: number; contract: Hex; onchain_agreement: Hex }>
      >`SELECT * FROM eb.claim_settlement_binding(${id}::uuid)`;
      const binding = bindings[0];
      if (!binding)
        throw new ApiError(
          409,
          'SETTLEMENT_UNBOUND',
          'A reviewed exact-version deployment binding is required',
        );
      if (query.action === 'notice' && (row.case_data.state !== 'SUBMITTED' || !row.notice_commitment))
        throw new ApiError(
          409,
          'CLAIM_NOT_SUBMITTED',
          'Submit the evidence-backed claim before requesting a notice',
        );
      if (query.action === 'payout' && row.case_data.settlement !== 'CREDIT_FINALIZED')
        throw new ApiError(409, 'CREDIT_NOT_FINALIZED', 'Payout credit has not been finalized');
      const unsigned =
        query.action === 'notice'
          ? noticeRequest(
              binding.contract,
              binding.onchain_agreement,
              row.onchain_id,
              BigInt(row.case_data.incidentAt / 1000),
              z
                .string()
                .regex(/^0x[a-f0-9]{64}$/)
                .parse(row.notice_commitment) as Hex,
            )
          : withdrawalRequest(binding.contract, binding.onchain_agreement, 'payout');
      return {
        chainId: binding.chain_id,
        action: query.action,
        ...unsigned,
        value: unsigned.value.toString(),
        status: 'UNSIGNED_NOT_SUBMITTED',
        noticeDeadline: new Date(row.policy.noticeDeadline).toISOString(),
        consequence:
          query.action === 'notice'
            ? 'Customer wallet must sign and include the notice before the chain deadline. No funds are encumbered by this API response.'
            : 'Withdrawal can only transfer the finalized credit to the immutable agreed beneficiary.',
      };
    });
  });
  app.post(
    '/api/v1/claims/:id/evidence',
    { schema: { body: jsonSchema(evidenceInput) } },
    async (request) => {
      const identity = getIdentity(request);
      requireScope(identity, 'claims:write');
      const id = uuid.parse((request.params as { id: string }).id),
        body = evidenceInput.parse(request.body);
      if (!options.evidenceProtection)
        throw new ApiError(
          503,
          'EVIDENCE_KEYS_UNAVAILABLE',
          'Managed private evidence encryption is not configured',
        );
      const bytes = Buffer.from(body.contentBase64, 'base64');
      if (bytes.length < 1 || bytes.length > 65536 || bytes.toString('base64') !== body.contentBase64)
        throw new ApiError(400, 'INVALID_EVIDENCE', 'Supply canonical base64 for a file of at most 64 KiB');
      await withPrincipal(db, identity.userId, async (tx) => {
        await claim(tx, id, identity);
      });
      const evidenceId = randomUUID(),
        hash = createHash('sha256').update(bytes).digest('hex');
      const scan = options.evidenceScanner
        ? await options.evidenceScanner.scan(bytes)
        : { state: 'QUARANTINED' as const, reference: 'SCANNER_NOT_CONFIGURED' };
      const envelope = await options.evidenceProtection.encrypt(bytes, { claimId: id, evidenceId });
      bytes.fill(0);
      return withPrincipal(db, identity.userId, (tx) =>
        idempotent(tx, request, identity, async () => {
          const row = await claim(tx, id, identity, true);
          if (['WITHDRAWN', 'FINAL'].includes(row.case_data.state))
            throw new ApiError(409, 'EVIDENCE_CLOSED', 'Case evidence submission has closed');
          const count = await tx.$queryRaw<
            Array<{ count: bigint }>
          >`SELECT count(*) FROM claim_evidence WHERE claim_id=${id}::uuid`;
          if ((count[0]?.count ?? 0n) >= 100n)
            throw new ApiError(409, 'EVIDENCE_QUOTA', 'Case evidence limit reached');
          if (body.previousVersion) {
            const previous = await tx.$queryRaw<
              Array<{ id: string }>
            >`SELECT id FROM claim_evidence WHERE id=${body.previousVersion}::uuid AND claim_id=${id}::uuid`;
            if (!previous[0])
              throw new ApiError(400, 'INVALID_VERSION', 'Prior evidence must belong to the same claim');
          }
          await tx.$executeRaw`INSERT INTO claim_evidence(id,claim_id,uploaded_by,digest,content_type,byte_size,envelope,scan_state,scanner_reference,previous_version) VALUES(${evidenceId}::uuid,${id}::uuid,${identity.userId}::uuid,${hash},${body.contentType},${Buffer.from(body.contentBase64, 'base64').length},${JSON.stringify(envelope)}::jsonb,${scan.state},${scan.reference},${body.previousVersion ?? null}::uuid)`;
          const next = {
            ...row.case_data,
            revision: row.case_data.revision + 1,
            evidenceDigests:
              scan.state === 'CLEAN'
                ? [...new Set([...row.case_data.evidenceDigests, hash])]
                : row.case_data.evidenceDigests,
          };
          await saveClaim(tx, row, next, 'EVIDENCE_UPLOADED', {
            evidenceId,
            digest: hash,
            scanState: scan.state,
            previousVersion: body.previousVersion ?? null,
          });
          return {
            id: evidenceId,
            digest: hash,
            scanState: scan.state,
            revision: next.revision,
            contentType: body.contentType,
          };
        }),
      );
    },
  );
  app.get('/api/v1/claims/:id/evidence', async (request) => {
    const identity = getIdentity(request);
    requireScope(identity, 'claims:read');
    const id = uuid.parse((request.params as { id: string }).id);
    return withPrincipal(db, identity.userId, async (tx) => {
      await claim(tx, id, identity);
      return {
        items:
          await tx.$queryRaw`SELECT id,uploaded_by AS "uploadedBy",digest,content_type AS "contentType",byte_size AS "byteSize",scan_state AS "scanState",previous_version AS "previousVersion",created_at AS "createdAt" FROM claim_evidence WHERE claim_id=${id}::uuid ORDER BY created_at,id LIMIT 100`,
        nextCursor: null,
      };
    });
  });
  app.get('/api/v1/claims/:id/evidence/:evidenceId', async (request, reply) => {
    const identity = getIdentity(request);
    requireScope(identity, 'claims:read');
    const params = z.object({ id: uuid, evidenceId: uuid }).parse(request.params);
    if (!options.evidenceProtection)
      throw new ApiError(
        503,
        'EVIDENCE_KEYS_UNAVAILABLE',
        'Managed private evidence encryption is not configured',
      );
    const stored = await withPrincipal(db, identity.userId, async (tx) => {
      await claim(tx, params.id, identity);
      const rows = await tx.$queryRaw<
        Array<{ envelope: EvidenceEnvelope; digest: string; scan_state: string }>
      >`SELECT envelope,digest,scan_state FROM claim_evidence WHERE id=${params.evidenceId}::uuid AND claim_id=${params.id}::uuid`;
      const row = rows[0];
      if (!row) throw new ApiError(404, 'NOT_FOUND', 'Evidence not found');
      if (row.scan_state !== 'CLEAN')
        throw new ApiError(403, 'EVIDENCE_QUARANTINED', 'Only clean-scanned evidence may be downloaded');
      await tx.$executeRaw`SELECT eb.claim_history_append(${params.id}::uuid,'EVIDENCE_ACCESSED',0,${JSON.stringify({ evidenceId: params.evidenceId })}::jsonb)`;
      return row;
    });
    const bytes = await options.evidenceProtection.decrypt(stored.envelope, {
      claimId: params.id,
      evidenceId: params.evidenceId,
    });
    if (createHash('sha256').update(bytes).digest('hex') !== stored.digest)
      throw new ApiError(409, 'EVIDENCE_INTEGRITY', 'Private evidence integrity check failed');
    return reply
      .header('content-type', 'application/octet-stream')
      .header('content-disposition', `attachment; filename="evidence-${params.evidenceId}"`)
      .header('x-content-type-options', 'nosniff')
      .send(bytes);
  });
  app.get('/api/v1/migration-providers', async (request) => {
    const identity = getIdentity(request);
    requireSession(identity);
    const p = pagination.parse(request.query);
    return withPrincipal(db, identity.userId, async (tx) => {
      const rows = await tx.$queryRaw<
        Array<{ id: string }>
      >`SELECT id,name FROM migration_providers WHERE (${p.cursor ?? null}::uuid IS NULL OR id>${p.cursor ?? null}::uuid) ORDER BY id LIMIT ${p.limit + 1}`;
      return {
        items: rows.slice(0, p.limit),
        nextCursor: rows.length > p.limit ? rows[p.limit - 1]?.id : null,
      };
    });
  });
  app.post('/api/v1/migrations', { schema: { body: jsonSchema(migrationInput) } }, async (request) => {
    const identity = getIdentity(request);
    requireScope(identity, 'migrations:write');
    requireStepUp(identity);
    const body = migrationInput.parse(request.body);
    return withPrincipal(db, identity.userId, async (tx) => {
      const authorize = async () => {
        const current = await claim(tx, body.claimId, identity);
        if ((await role(tx, current.policy.customerId)) !== 'customer_owner')
          throw new ApiError(403, 'FORBIDDEN', 'Customer owner authority required');
      };
      await authorize();
      const result = await idempotent(tx, request, identity, async () => {
        const c = await claim(tx, body.claimId, identity, true);
        if ((await role(tx, c.policy.customerId)) !== 'customer_owner')
          throw new ApiError(403, 'FORBIDDEN', 'Customer owner authority required');
        if (
          c.case_data.state !== 'FINAL' ||
          !c.case_data.decision?.approvedBy ||
          c.case_data.settlement === 'REVERTED'
        )
          throw new ApiError(
            409,
            'CLAIM_NOT_FINAL',
            'A final independently approved claim budget is required',
          );
        const agreement = await readAgreement(tx, c.agreement_id, identity),
          terms = termsSchema.parse(agreement.terms);
        if (
          BigInt(body.budgetUnits) <= 0n ||
          BigInt(body.budgetUnits) > BigInt(c.case_data.decision.amountUnits) ||
          new Set(body.allowedObjectIds).size !== body.allowedObjectIds.length ||
          body.allowedObjectIds.some((id) => !terms.scope.requiredObjectIds.includes(id))
        )
          throw new ApiError(
            400,
            'MIGRATION_SCOPE_OR_BUDGET',
            'Migration must remain within the accepted recovery objects and approved claim budget',
          );
        const id = randomUUID(),
          data: MigrationRequest = {
            id,
            claimId: c.id,
            customerId: c.policy.customerId,
            state: 'REQUESTED',
            revision: 1,
            allowedObjectIds: body.allowedObjectIds,
            approvedBudgetUnits: body.budgetUnits,
            spentUnits: '0',
          };
        await tx.$executeRaw`INSERT INTO migration_requests(id,claim_id,customer_id,request_data,reviewer_id,approver_id,created_by) VALUES(${id}::uuid,${c.id}::uuid,${c.policy.customerId}::uuid,${JSON.stringify(data)}::jsonb,${c.policy.backupReviewer}::uuid,${c.policy.decisionApprover}::uuid,${identity.userId}::uuid)`;
        await tx.$executeRaw`SELECT eb.migration_history_append(${id}::uuid,'REQUESTED',0,'{}'::jsonb)`;
        return migrationView(tx, await migration(tx, id, identity), identity);
      });
      await authorize();
      return result;
    });
  });
  app.get('/api/v1/migrations', async (request) => {
    const identity = getIdentity(request);
    requireScope(identity, 'migrations:read');
    const p = pagination.parse(request.query);
    return withPrincipal(db, identity.userId, async (tx) => {
      const rows = await tx.$queryRaw<
        MigrationRow[]
      >`SELECT * FROM migration_requests WHERE (${p.cursor ?? null}::uuid IS NULL OR id>${p.cursor ?? null}::uuid) AND (${identity.organizationId ?? null}::uuid IS NULL OR customer_id=${identity.organizationId ?? null}::uuid) ORDER BY id LIMIT ${p.limit + 1}`;
      return {
        items: await Promise.all(rows.slice(0, p.limit).map((row) => migrationView(tx, row, identity))),
        nextCursor: rows.length > p.limit ? rows[p.limit - 1]?.id : null,
      };
    });
  });
  app.get('/api/v1/migrations/:id', async (request) => {
    const identity = getIdentity(request);
    requireScope(identity, 'migrations:read');
    return withPrincipal(db, identity.userId, async (tx) =>
      migrationView(
        tx,
        await migration(tx, uuid.parse((request.params as { id: string }).id), identity),
        identity,
      ),
    );
  });
  app.post(
    '/api/v1/migrations/:id/commands',
    { schema: { body: jsonSchema(migrationCommandInput) } },
    async (request) => {
      const identity = getIdentity(request);
      requireScope(identity, 'migrations:write');
      requireStepUp(identity);
      const body = migrationCommandInput.parse(request.body),
        id = uuid.parse((request.params as { id: string }).id);
      try {
        return await withPrincipal(db, identity.userId, async (tx) => {
          await authorizeMigrationCommand(tx, id, identity, body.command.type);
          const result = await idempotent(tx, request, identity, async () => {
            const row = await migration(tx, id, identity, true),
              actor = await actorForMigration(tx, row, identity);
            let command: MigrationCommand;
            if (body.command.type === 'NOMINATE') {
              const provider = await tx.$queryRaw<
                Array<{ id: string }>
              >`SELECT id FROM migration_providers WHERE id=${body.command.providerId}::uuid`;
              command = { ...body.command, providerApprovedForControlledOnboarding: provider.length === 1 };
            } else if (body.command.type === 'GRANT')
              command = { ...body.command, expiresAt: Date.parse(body.command.expiresAt) };
            else command = body.command;
            const next = transitionMigration(
              row.request_data,
              command,
              actor,
              Date.now(),
              body.expectedRevision,
              row.reviewer_id,
              row.approver_id,
            );
            await tx.$executeRaw`UPDATE migration_requests SET request_data=${JSON.stringify(next)}::jsonb,provider_id=${next.providerId ?? null}::uuid,updated_at=now() WHERE id=${row.id}::uuid AND revision=${row.request_data.revision}`;
            await tx.$executeRaw`SELECT eb.migration_history_append(${row.id}::uuid,${command.type},${row.request_data.revision},'{}'::jsonb)`;
            return migrationView(
              tx,
              { ...row, request_data: next, provider_id: next.providerId ?? null },
              identity,
            );
          });
          await authorizeMigrationCommand(tx, id, identity, body.command.type);
          return result;
        });
      } catch (error) {
        asDomainError(error);
      }
    },
  );
  app.get('/api/v1/migrations/:id/access', async (request) => {
    const identity = getIdentity(request);
    requireSession(identity);
    const id = uuid.parse((request.params as { id: string }).id),
      query = z.object({ objectId: z.string().min(1).max(100) }).parse(request.query);
    return withPrincipal(db, identity.userId, async (tx) => {
      const row = await migration(tx, id, identity),
        actor = await actorForMigration(tx, row, identity);
      if (
        !actor.permissions.includes('migration:deliver') ||
        !actor.organizationId ||
        !row.request_data.grant ||
        !migrationCanRead(row.request_data, actor.organizationId, query.objectId, Date.now())
      )
        throw new ApiError(
          403,
          'MIGRATION_GRANT_DENIED',
          'The provider grant is absent, expired, revoked or excludes this object',
        );
      return {
        objectId: query.objectId,
        authorized: true,
        expiresAt: new Date(row.request_data.grant.expiresAt).toISOString(),
        artifactAccess: 'CUSTOMER_SCOPED_PACKAGE_REQUIRED',
        limitation:
          'This grant does not release customer decryption keys or provide unrestricted source or bucket access.',
      };
    });
  });
}
