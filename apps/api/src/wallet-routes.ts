import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { type Address, getAddress, type Hex } from 'viem';
import { createSiweMessage } from 'viem/siwe';
import { z } from 'zod';
import { type Database, type Transaction, withPrincipal } from '../../../packages/db/src/client.ts';
import type {
  WalletGateway,
  WalletObservation,
  WalletPreparation,
  WalletPreview,
} from '../../../packages/integrations/src/chain-wallet.ts';
import { ApiError, requireSession, requireStepUp } from './auth.ts';
import { jsonSchema, pagination, termsSchema, uuid } from './schemas.ts';
import { audit, getIdentity, idempotent, readAgreement } from './server.ts';
export interface WalletRouteOptions {
  gateway?: WalletGateway;
  publicOrigin?: string;
}
const address = z.string().regex(/^0x[a-fA-F0-9]{40}$/),
  hex = z.string().regex(/^0x[a-fA-F0-9]+$/);
const challengeInput = z.object({ organizationId: uuid, address, chainId: z.literal(84532) }).strict();
const verifyInput = z.object({ challengeId: uuid, signature: hex.max(32770) }).strict();
const prepareInput = z
  .object({
    organizationId: uuid,
    walletId: uuid,
    action: z.enum(['APPROVE_EXACT', 'FUND', 'CREDIT_REFUND', 'WITHDRAW_REFUND', 'WITHDRAW_PAYOUT']),
  })
  .strict();
const broadcastInput = z
  .object({
    status: z.enum(['REJECTED', 'SUBMITTED', 'BROADCAST_UNKNOWN', 'REPLACED', 'CANCELLED']),
    hash: z
      .string()
      .regex(/^0x[a-fA-F0-9]{64}$/)
      .optional(),
  })
  .strict();
type Challenge = {
  id: string;
  user_id: string;
  organization_id: string;
  address: Address;
  message: string;
  expires_at: Date;
  consumed_at: Date | null;
};
type Binding = {
  id: string;
  organization_id: string;
  address: Address;
  chain_id: number;
  revoked_at: Date | null;
};
type Intent = {
  id: string;
  organization_id: string;
  agreement_id: string;
  wallet_id: string;
  preview: WalletPreview;
  submission: string;
  transaction_hash: Hex | null;
  replacement_hash: Hex | null;
  expires_at: Date;
};
async function member(tx: Transaction, organizationId: string, owner = false) {
  const found = await tx.$queryRaw<
    Array<{ role: string | null }>
  >`SELECT eb.role(${organizationId}::uuid) AS role`;
  const role = found[0]?.role;
  if (!role || (owner && !['vendor_owner', 'vendor_admin', 'customer_owner'].includes(role)))
    throw new ApiError(
      403,
      'FORBIDDEN',
      'Current organization authority is required independently of wallet control',
    );
  return role;
}
function errorFromGateway(error: unknown): never {
  if (error instanceof ApiError || error instanceof z.ZodError) throw error;
  const message = error instanceof Error ? error.message : '';
  if (/^[A-Z_]{3,80}$/.test(message))
    throw new ApiError(
      409,
      message,
      'Wallet verification or transaction preflight could not be satisfied; no transaction was broadcast',
    );
  throw new ApiError(
    503,
    'SETTLEMENT_UNAVAILABLE',
    'Independent settlement observations are unavailable; no transaction was broadcast',
  );
}
export async function installWalletRoutes(
  app: FastifyInstance,
  db: Database,
  options: WalletRouteOptions = {},
) {
  const gateway = () => {
    if (!options.gateway)
      throw new ApiError(
        503,
        'SETTLEMENT_UNCONFIGURED',
        'Independent Base Sepolia RPC verification is not configured',
      );
    return options.gateway;
  };
  app.get('/api/v1/wallets', async (request) => {
    const identity = getIdentity(request);
    requireSession(identity);
    const p = pagination.parse(request.query);
    return withPrincipal(db, identity.userId, async (tx) => {
      const rows = await tx.$queryRaw<
        Array<{ id: string }>
      >`SELECT id,organization_id AS "organizationId",chain_id AS "chainId",address,verified_at AS "verifiedAt",revoked_at AS "revokedAt" FROM wallet_bindings WHERE (${p.cursor ?? null}::uuid IS NULL OR id>${p.cursor ?? null}::uuid) ORDER BY id LIMIT ${p.limit + 1}`;
      return {
        items: rows.slice(0, p.limit),
        nextCursor: rows.length > p.limit ? rows[p.limit - 1]?.id : null,
      };
    });
  });
  app.post(
    '/api/v1/wallets/challenges',
    {
      schema: { body: jsonSchema(challengeInput) },
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    },
    async (request) => {
      const identity = getIdentity(request);
      requireStepUp(identity);
      const body = challengeInput.parse(request.body);
      if (!options.publicOrigin)
        throw new ApiError(
          503,
          'WALLET_ORIGIN_UNCONFIGURED',
          'The approved public application origin must be configured',
        );
      const origin = new URL(options.publicOrigin);
      if (origin.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(origin.hostname))
        throw new ApiError(
          503,
          'WALLET_ORIGIN_UNSAFE',
          'Wallet proof requires the approved application origin',
        );
      return withPrincipal(db, identity.userId, (tx) =>
        idempotent(tx, request, identity, async () => {
          await member(tx, body.organizationId);
          const id = randomUUID(),
            nonce = randomBytes(24).toString('hex'),
            expiresAt = new Date(Date.now() + 300000),
            wallet = getAddress(body.address);
          const message = createSiweMessage({
            address: wallet,
            chainId: 84532,
            domain: origin.host,
            uri: origin.origin,
            version: '1',
            nonce,
            issuedAt: new Date(),
            expirationTime: expiresAt,
            statement:
              'Prove wallet control for ExitBond. This does not authorize funds or change any agreed beneficiary.',
            resources: [
              `urn:exitbond:organization:${body.organizationId}`,
              `urn:exitbond:user:${identity.userId}`,
              `urn:exitbond:challenge:${id}`,
            ],
          });
          await tx.$executeRaw`INSERT INTO wallet_challenges(id,user_id,organization_id,chain_id,address,message,nonce,expires_at) VALUES(${id}::uuid,${identity.userId}::uuid,${body.organizationId}::uuid,84532,${wallet.toLowerCase()},${message},${nonce},${expiresAt})`;
          return {
            id,
            message,
            expiresAt,
            chainId: 84532,
            address: wallet,
            organizationId: body.organizationId,
            purpose: 'OWNERSHIP_ONLY_NOT_SPENDING_AUTHORIZATION',
          };
        }),
      );
    },
  );
  app.post(
    '/api/v1/wallets/verify',
    { schema: { body: jsonSchema(verifyInput) }, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request) => {
      const identity = getIdentity(request);
      requireStepUp(identity);
      const body = verifyInput.parse(request.body),
        verifier = gateway();
      const proof = await withPrincipal(db, identity.userId, async (tx) => {
        const rows = await tx.$queryRaw<
          Challenge[]
        >`SELECT * FROM wallet_challenges WHERE id=${body.challengeId}::uuid`;
        const row = rows[0];
        if (!row || row.consumed_at || row.expires_at.getTime() <= Date.now())
          throw new ApiError(
            409,
            'WALLET_PROOF_EXPIRED',
            'The ownership challenge is absent, expired or already used',
          );
        await member(tx, row.organization_id);
        return row;
      });
      let valid: boolean;
      try {
        valid = await verifier.verifyOwnership(
          getAddress(proof.address),
          proof.message,
          body.signature as Hex,
        );
      } catch (error) {
        errorFromGateway(error);
      }
      if (!valid) throw new ApiError(403, 'WALLET_SIGNATURE_INVALID', 'Wallet control was not proven');
      return withPrincipal(db, identity.userId, async (tx) => {
        const consumed = await tx.$queryRaw<
          Array<{ id: string }>
        >`UPDATE wallet_challenges SET consumed_at=now() WHERE id=${proof.id}::uuid AND consumed_at IS NULL AND expires_at>now() RETURNING id`;
        if (!consumed[0])
          throw new ApiError(
            409,
            'WALLET_PROOF_EXPIRED',
            'The ownership challenge is absent, expired or already used',
          );
        await member(tx, proof.organization_id);
        const id = randomUUID();
        await tx.$executeRaw`INSERT INTO wallet_bindings(id,user_id,organization_id,chain_id,address,proof_challenge,proof_signature) VALUES(${id}::uuid,${identity.userId}::uuid,${proof.organization_id}::uuid,84532,${proof.address.toLowerCase()},${proof.id}::uuid,${body.signature})`;
        await audit(tx, proof.organization_id, 'wallet.ownership_verified', id, {
          chainId: 84532,
          address: proof.address,
        });
        return {
          id,
          organizationId: proof.organization_id,
          chainId: 84532,
          address: proof.address,
          status: 'OWNERSHIP_VERIFIED_NOT_FINANCIAL_AUTHORIZATION',
        };
      });
    },
  );
  app.delete('/api/v1/wallets/:id', async (request, reply) => {
    const identity = getIdentity(request);
    requireStepUp(identity);
    const id = uuid.parse((request.params as { id: string }).id);
    await withPrincipal(db, identity.userId, async (tx) => {
      const rows = await tx.$queryRaw<
        Array<{ organization_id: string }>
      >`UPDATE wallet_bindings SET revoked_at=now() WHERE id=${id}::uuid AND revoked_at IS NULL RETURNING organization_id`;
      if (!rows[0]) throw new ApiError(404, 'NOT_FOUND', 'Wallet binding not found');
      await audit(tx, rows[0].organization_id, 'wallet.binding_revoked', id, {
        lockedBeneficiariesUnchanged: true,
      });
    });
    return reply.code(204).send();
  });
  app.post(
    '/api/v1/agreements/:id/settlement/prepare',
    { schema: { body: jsonSchema(prepareInput) } },
    async (request) => {
      const identity = getIdentity(request);
      requireStepUp(identity);
      const body = prepareInput.parse(request.body),
        agreementId = uuid.parse((request.params as { id: string }).id),
        service = gateway();
      const input = await withPrincipal(db, identity.userId, async (tx) => {
        await member(tx, body.organizationId, true);
        const agreement = await readAgreement(tx, agreementId, identity);
        if (
          agreement.acceptance !== 'ACCEPTED' ||
          ![agreement.vendor_id, agreement.customer_id].includes(body.organizationId)
        )
          throw new ApiError(403, 'AGREEMENT_AUTHORITY', 'Accepted exact party authority is required');
        const rows = await tx.$queryRaw<
          Binding[]
        >`SELECT * FROM wallet_bindings WHERE id=${body.walletId}::uuid AND organization_id=${body.organizationId}::uuid AND revoked_at IS NULL`;
        if (!rows[0])
          throw new ApiError(
            403,
            'WALLET_OWNERSHIP_REQUIRED',
            'Prove wallet control separately for this organization',
          );
        const bindings = await tx.$queryRaw<
          Array<{ chain_id: number; contract: Address; onchain_agreement: Hex; code_hash: Hex }>
        >`SELECT * FROM eb.agreement_settlement_binding(${agreement.id}::uuid)`;
        const binding = bindings[0];
        if (binding?.chain_id !== 84532)
          throw new ApiError(
            409,
            'REVIEWED_SETTLEMENT_REQUIRED',
            'A reviewed Base Sepolia deployment binding is required; mainnet is disabled',
          );
        const terms = termsSchema.parse(agreement.terms),
          execution = terms.reviewerArrangement.execution;
        if (!execution)
          throw new ApiError(
            409,
            'REVIEWER_ARRANGEMENT_REQUIRED',
            'Explicit exact-version reviewer execution terms are required',
          );
        const preparation: WalletPreparation = {
          chainId: 84532,
          escrow: getAddress(binding.contract),
          escrowCodeHash: binding.code_hash,
          onchainAgreement: binding.onchain_agreement,
          termsDigest: agreement.terms_digest,
          version: agreement.version,
          capUnits: agreement.reserve_cap,
          beneficiary: getAddress(terms.beneficiary),
          organizationRole: body.organizationId === agreement.vendor_id ? 'VENDOR' : 'CUSTOMER',
          wallet: getAddress(rows[0].address),
          action: body.action,
          coverageStart: agreement.coverage_start.getTime(),
          coverageEnd: agreement.coverage_end.getTime(),
          noticeDeadline: agreement.notice_deadline.getTime(),
          cureHours: terms.cureHours,
          challengeHours: terms.challengeHours,
          appealHours: terms.appealHours,
          reviewerTimeoutHours: execution.reviewerTimeoutHours,
        };
        return preparation;
      });
      let preview: WalletPreview;
      try {
        preview = await service.prepare(input);
      } catch (error) {
        errorFromGateway(error);
      }
      return withPrincipal(db, identity.userId, (tx) =>
        idempotent(tx, request, identity, async () => {
          await member(tx, body.organizationId, true);
          await readAgreement(tx, agreementId, identity);
          const binding = await tx.$queryRaw<
            Binding[]
          >`SELECT * FROM wallet_bindings WHERE id=${body.walletId}::uuid AND revoked_at IS NULL`;
          if (!binding[0])
            throw new ApiError(403, 'WALLET_REVOKED', 'Wallet control was revoked during preflight');
          const id = randomUUID();
          await tx.$executeRaw`INSERT INTO wallet_intents(id,user_id,organization_id,agreement_id,wallet_id,action,preview,expires_at) VALUES(${id}::uuid,${identity.userId}::uuid,${body.organizationId}::uuid,${agreementId}::uuid,${body.walletId}::uuid,${body.action},${JSON.stringify(preview)}::jsonb,${new Date(preview.expiresAt)})`;
          await audit(tx, body.organizationId, 'wallet.transaction_prepared', id, {
            action: body.action,
            agreementId,
          });
          return { id, ...preview, status: 'UNSIGNED_NOT_SUBMITTED' };
        }),
      );
    },
  );
  app.get('/api/v1/wallet-transactions', async (request) => {
    const identity = getIdentity(request);
    requireSession(identity);
    const p = pagination.parse(request.query);
    return withPrincipal(db, identity.userId, async (tx) => {
      const rows = await tx.$queryRaw<
        Array<{ id: string }>
      >`SELECT id,agreement_id AS "agreementId",action,preview,submission,transaction_hash AS "transactionHash",replacement_hash AS "replacementHash",created_at AS "createdAt",expires_at AS "expiresAt" FROM wallet_intents WHERE (${p.cursor ?? null}::uuid IS NULL OR id>${p.cursor ?? null}::uuid) ORDER BY id LIMIT ${p.limit + 1}`;
      return {
        items: rows.slice(0, p.limit),
        nextCursor: rows.length > p.limit ? rows[p.limit - 1]?.id : null,
      };
    });
  });
  app.post(
    '/api/v1/wallet-transactions/:id/broadcast',
    { schema: { body: jsonSchema(broadcastInput) } },
    async (request) => {
      const identity = getIdentity(request);
      requireSession(identity);
      const id = uuid.parse((request.params as { id: string }).id),
        body = broadcastInput.parse(request.body);
      return withPrincipal(db, identity.userId, async (tx) => {
        const rows = await tx.$queryRaw<
          Intent[]
        >`SELECT * FROM wallet_intents WHERE id=${id}::uuid FOR UPDATE`;
        const intent = rows[0];
        if (!intent) throw new ApiError(404, 'NOT_FOUND', 'Transaction intent not found');
        await member(tx, intent.organization_id, true);
        if (intent.submission === 'BROADCAST_UNKNOWN' && body.status !== 'SUBMITTED')
          throw new ApiError(
            409,
            'RECONCILE_BEFORE_RETRY',
            'An unknown broadcast cannot be relabeled as a rejected signature; locate its wallet transaction hash first',
          );
        if (['SUBMITTED', 'REPLACED', 'CANCELLED'].includes(body.status) && !body.hash)
          throw new ApiError(
            400,
            'TRANSACTION_HASH_REQUIRED',
            'The wallet-reported transaction hash is required',
          );
        if (['REPLACED', 'CANCELLED'].includes(body.status)) {
          if (!intent.transaction_hash)
            throw new ApiError(
              409,
              'ORIGINAL_TRANSACTION_REQUIRED',
              'Record the original wallet transaction first',
            );
          await tx.$executeRaw`UPDATE wallet_intents SET submission=${body.status},replacement_hash=${body.hash},updated_at=now() WHERE id=${id}::uuid`;
        } else {
          if (!['PREPARED', 'REJECTED', 'BROADCAST_UNKNOWN'].includes(intent.submission))
            throw new ApiError(
              409,
              'RECONCILE_BEFORE_RETRY',
              'An existing broadcast must be reconciled, not replaced by a new claim of submission',
            );
          await tx.$executeRaw`UPDATE wallet_intents SET submission=${body.status},transaction_hash=${body.hash ?? null},updated_at=now() WHERE id=${id}::uuid`;
        }
        await audit(tx, intent.organization_id, 'wallet.broadcast_reported', id, {
          status: body.status,
          authoritative: false,
        });
        return { id, submission: body.status, chainState: 'NOT_OBSERVED', authoritative: false };
      });
    },
  );
  app.post('/api/v1/wallet-transactions/:id/reconcile', async (request) => {
    const identity = getIdentity(request);
    requireSession(identity);
    const id = uuid.parse((request.params as { id: string }).id);
    const intent = await withPrincipal(db, identity.userId, async (tx) => {
      const rows = await tx.$queryRaw<Intent[]>`SELECT * FROM wallet_intents WHERE id=${id}::uuid`;
      if (!rows[0]) throw new ApiError(404, 'NOT_FOUND', 'Transaction intent not found');
      return rows[0];
    });
    const hash = intent.replacement_hash ?? intent.transaction_hash;
    if (!hash)
      throw new ApiError(
        409,
        'BROADCAST_HASH_UNKNOWN',
        'Inspect wallet history for the original broadcast; this API will not resubmit automatically',
      );
    let observation: WalletObservation;
    try {
      observation = await gateway().observe(
        intent.preview,
        hash,
        intent.replacement_hash ? (intent.transaction_hash ?? undefined) : undefined,
      );
    } catch (error) {
      errorFromGateway(error);
    }
    await withPrincipal(db, identity.userId, async (tx) => {
      const exists = await tx.$queryRaw<Intent[]>`SELECT * FROM wallet_intents WHERE id=${id}::uuid`;
      if (!exists[0]) throw new ApiError(404, 'NOT_FOUND', 'Transaction intent not found');
      await tx.$executeRaw`INSERT INTO wallet_observations(intent_id,transaction_hash,chain_state,block_number,block_hash) VALUES(${id}::uuid,${hash},${observation.state},${observation.blockNumber ?? null},${observation.blockHash ?? null})`;
    });
    return {
      id,
      ...observation,
      observedAt: new Date().toISOString(),
      financialProjection: 'REQUIRES_INDEPENDENT_INDEXER_RECONCILIATION',
    };
  });
}
