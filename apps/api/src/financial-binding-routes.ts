import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { type Address, encodeFunctionData, getAddress, type Hex } from 'viem';
import { createSiweMessage } from 'viem/siwe';
import { z } from 'zod';
import { type Database, type Transaction, withPrincipal } from '../../../packages/db/src/client.ts';
import { sqlState } from '../../../packages/db/src/errors.ts';
import type { ClaimCase } from '../../../packages/domain/src/claims.ts';
import { erc20Abi, escrowAbi, settlementNetwork } from '../../../packages/integrations/src/chain.ts';
import {
  acceptanceTypedData,
  bindingAbi,
  exactSeconds,
  type FinancialBindingGateway,
  type FinancialTerms,
  jsonFinancial,
} from '../../../packages/integrations/src/chain-binding.ts';
import {
  type EnvelopeBinding,
  readOriginalEnvelope,
  retainVerifiedEnvelope,
} from '../../../packages/integrations/src/chain-envelope-store.ts';
import { ApiError, requireSession, requireStepUp } from './auth.ts';
import { jsonSchema, pagination, termsSchema, uuid } from './schemas.ts';
import { audit, getIdentity, idempotent, readAgreement } from './server.ts';

export interface FinancialBindingOptions {
  gateway?: FinancialBindingGateway;
  financePool?: Pool;
  publicOrigin?: string;
}
const seats = z.enum(['VENDOR', 'CUSTOMER', 'REVIEWER', 'BACKUP', 'APPROVER']);
type Seat = z.infer<typeof seats>;
const address = z.string().regex(/^0x[a-fA-F0-9]{40}$/);
const signature = z
  .string()
  .regex(/^0x[a-fA-F0-9]+$/)
  .max(32770);
const hash = z.string().regex(/^0x[a-fA-F0-9]{64}$/);
const challengeInput = z.object({ seat: seats, address }).strict();
const proofInput = z.object({ challengeId: uuid, signature }).strict();
const registrationInput = z.object({ consentExpiry: z.iso.datetime() }).strict();
const consentInput = z.object({ seat: z.enum(['VENDOR', 'CUSTOMER']), signature }).strict();
const prepareInput = z
  .object({
    seat: seats,
    action: z.enum([
      'REGISTER',
      'APPROVE_EXACT',
      'FUND',
      'NOTICE',
      'CHALLENGE',
      'PROPOSE',
      'CONFIRM',
      'APPEAL',
      'FINALIZE',
      'WITHDRAW_PAYOUT',
      'CREDIT_REFUND',
      'WITHDRAW_REFUND',
    ]),
    claimId: uuid.optional(),
  })
  .strict();
const broadcastInput = z
  .object({
    status: z.enum(['REJECTED', 'SUBMITTED', 'BROADCAST_UNKNOWN', 'REPLACED', 'CANCELLED']),
    hash: hash.optional(),
  })
  .strict();
type TermsRecord = {
  id: string;
  vendorId: string;
  customerId: string;
  terms: z.infer<typeof termsSchema>;
  termsDigest: string;
  version: number;
  acceptance: string;
  capUnits: string;
  coverageStart: string;
  coverageEnd: string;
  noticeDeadline: string;
};
type Proof = { seat: Seat; user_id: string; address: Address; chain_id: number; terms_digest: string };
type Registration = {
  id: string;
  agreement_id: string;
  chain_id: number;
  contract: Address;
  onchain_terms: FinancialTerms;
  terms_hash: Hex;
};
type Intent = {
  id: string;
  agreement_id: string;
  user_id: string;
  seat: Seat;
  action: string;
  preview: { from: Address; to: Address; data: Hex; value: '0'; chainId: number };
  submission: string;
  transaction_hash: Hex | null;
  replacement_hash: Hex | null;
};
async function seatAuthority(tx: Transaction, id: string, seat: Seat) {
  const rows = await tx.$queryRaw<
    Array<{ allowed: boolean }>
  >`SELECT eb.financial_seat(${id}::uuid,${seat}) AS allowed`;
  if (!rows[0]?.allowed)
    throw new ApiError(
      403,
      'FINANCIAL_SEAT_DENIED',
      'A current owner or independently assigned reviewer is required',
    );
}
async function termsRecord(tx: Transaction, id: string) {
  const rows = await tx.$queryRaw<
    Array<{ value: TermsRecord | null }>
  >`SELECT eb.financial_terms_v1(${id}::uuid) AS value`;
  const record = rows[0]?.value;
  if (!record) throw new ApiError(404, 'NOT_FOUND', 'Financial agreement not found');
  record.terms = termsSchema.parse(record.terms);
  return record;
}
async function registration(tx: Transaction, id: string) {
  const rows = await tx.$queryRaw<
    Registration[]
  >`SELECT * FROM financial_registrations WHERE agreement_id=${id}::uuid`;
  if (!rows[0])
    throw new ApiError(
      409,
      'REGISTRATION_NOT_PREPARED',
      'Complete exact wallet proofs and prepare registration first',
    );
  return rows[0];
}
function gatewayError(error: unknown): never {
  if (error instanceof ApiError || error instanceof z.ZodError) throw error;
  if (sqlState(error) === 'P0001')
    throw new ApiError(
      409,
      'FINANCIAL_CONFLICT',
      'Reconcile an existing financial request before creating another; exact immutable authorization is required',
    );
  const code =
    error instanceof Error && /^[A-Z_]{3,80}$/.test(error.message)
      ? error.message
      : 'CHAIN_OBSERVATION_UNAVAILABLE';
  throw new ApiError(
    409,
    code,
    'Financial preconditions or independent observations failed; the server did not broadcast any transaction',
  );
}
export function installFinancialBindingRoutes(
  app: FastifyInstance,
  db: Database,
  options: FinancialBindingOptions = {},
  environment = 'production',
) {
  const service = () => {
    if (!options.gateway)
      throw new ApiError(
        503,
        'SETTLEMENT_UNCONFIGURED',
        'A reviewed network-specific settlement adapter is required',
      );
    if (options.gateway.config.chainId === 31337 && !['test', 'development'].includes(environment))
      throw new ApiError(
        403,
        'LOCAL_NETWORK_FORBIDDEN',
        'Local test assets cannot be enabled in external environments',
      );
    return options.gateway;
  };
  const safe = <T>(action: () => Promise<T>) => action().catch(gatewayError);
  const financeAuthority = async () => {
    if (!options.financePool)
      throw new ApiError(
        503,
        'FINANCE_PROJECTOR_UNCONFIGURED',
        'Dedicated non-bypass finance authority is required',
      );
    const role = (
      await options.financePool.query<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean }>(
        'SELECT rolname,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user',
      )
    ).rows[0];
    if (role?.rolname !== 'exitbond_finance' || role.rolsuper || role.rolbypassrls)
      throw new ApiError(
        503,
        'DEDICATED_FINANCE_ROLE_REQUIRED',
        'Financial observations require a separately scoped database identity',
      );
    return options.financePool;
  };
  app.get('/api/v1/financial-assignments', async (request) => {
    const identity = getIdentity(request);
    requireSession(identity);
    const p = pagination.parse(request.query);
    return withPrincipal(db, identity.userId, async (tx) => {
      const rows = await tx.$queryRaw<
        Array<{ agreementId: string; termsVersion: number; seats: Seat[] }>
      >`SELECT agreement_id AS "agreementId",terms_version AS "termsVersion",seats FROM eb.financial_assignments_v1(${p.cursor ?? null}::uuid,${p.limit + 1})`;
      return {
        items: rows.slice(0, p.limit),
        nextCursor: rows.length > p.limit ? rows[p.limit - 1]?.agreementId : null,
      };
    });
  });
  app.get('/api/v1/agreements/:id/financial-transactions', async (request) => {
    const identity = getIdentity(request);
    requireSession(identity);
    const id = uuid.parse((request.params as { id: string }).id),
      p = pagination.parse(request.query);
    return withPrincipal(db, identity.userId, async (tx) => {
      await termsRecord(tx, id);
      const rows = await tx.$queryRaw<
        Array<{ id: string }>
      >`SELECT i.id,i.action,i.seat,i.preview,i.submission,i.transaction_hash AS "transactionHash",i.replacement_hash AS "replacementHash",i.created_at AS "createdAt",(SELECT jsonb_build_object('state',o.state,'observedAt',o.observed_at,'blockNumber',o.block_number,'blockHash',o.block_hash) FROM financial_transaction_observations o WHERE o.intent_id=i.id ORDER BY o.id DESC LIMIT 1) AS observation FROM financial_transaction_intents i WHERE agreement_id=${id}::uuid AND (${p.cursor ?? null}::uuid IS NULL OR i.id>${p.cursor ?? null}::uuid) ORDER BY i.id LIMIT ${p.limit + 1}`;
      return {
        items: rows.slice(0, p.limit),
        nextCursor: rows.length > p.limit ? rows[p.limit - 1]?.id : null,
      };
    });
  });
  app.get('/api/v1/agreements/:id/financial-binding', async (request) => {
    const identity = getIdentity(request);
    requireSession(identity);
    const id = uuid.parse((request.params as { id: string }).id);
    return withPrincipal(db, identity.userId, async (tx) => {
      const a = await termsRecord(tx, id),
        config = service().config;
      const proofs = await tx.$queryRaw<
        Array<Record<string, unknown>>
      >`SELECT seat,address,chain_id AS "chainId",created_at AS "verifiedAt" FROM financial_wallet_proofs WHERE agreement_id=${id}::uuid ORDER BY seat`;
      const rows = await tx.$queryRaw<
        Registration[]
      >`SELECT * FROM financial_registrations WHERE agreement_id=${id}::uuid`;
      const r = rows[0];
      const consents = r
        ? await tx.$queryRaw<
            Array<{ seat: string }>
          >`SELECT seat FROM financial_consents WHERE registration_id=${r.id}::uuid ORDER BY seat`
        : [];
      const observations = r
        ? await tx.$queryRaw`SELECT state,transaction_hash AS "transactionHash",block_number::text AS "blockNumber",block_hash AS "blockHash",observed_at AS "observedAt" FROM financial_registration_observations WHERE registration_id=${r.id}::uuid ORDER BY id DESC LIMIT 30`
        : [];
      const allowedSeats: Seat[] = [];
      for (const seat of seats.options) {
        const allowed = await tx.$queryRaw<
          Array<{ allowed: boolean }>
        >`SELECT eb.financial_seat(${id}::uuid,${seat}) AS allowed`;
        if (allowed[0]?.allowed) allowedSeats.push(seat);
      }
      if (a.terms.chainId !== config.chainId)
        throw new ApiError(
          409,
          'WRONG_CONFIGURED_NETWORK',
          'This agreement requires a separately configured reviewed network',
        );
      return {
        agreementId: id,
        termsDigest: a.termsDigest,
        terms: a.terms,
        allowedSeats,
        network: jsonFinancial(settlementNetwork(config)),
        chainId: config.chainId,
        escrow: config.escrow,
        proofs,
        registration: r
          ? {
              id: r.id,
              terms: r.onchain_terms,
              typedData: jsonFinancial(acceptanceTypedData(r.chain_id, r.contract, r.onchain_terms)),
              consents,
              observations,
            }
          : null,
        independence:
          config.chainId === 31337
            ? 'ONE_LOCAL_ANVIL_PROCESS_TWO_READ_PATHS_NOT_EXTERNAL_FINALITY'
            : 'TWO_CONFIGURED_RPC_READ_PATHS',
        mainnetWrites: 'DISABLED_PENDING_GENUINE_HUMAN_APPROVAL',
      };
    });
  });
  app.get('/api/v1/agreements/:id/financial-escape-kit', async (request, reply) => {
    const identity = getIdentity(request);
    requireSession(identity);
    requireStepUp(identity);
    const id = uuid.parse((request.params as { id: string }).id),
      gateway = service();
    const after = z.object({ claimAfter: uuid.optional() }).parse(request.query).claimAfter;
    const kit = await withPrincipal(db, identity.userId, async (tx) => {
      await seatAuthority(tx, id, 'CUSTOMER');
      const a = await termsRecord(tx, id),
        r = await registration(tx, id);
      const source = await readAgreement(tx, id, identity);
      const consent =
        await tx.$queryRaw`SELECT seat,wallet,signature,created_at AS "consentedAt" FROM financial_consents WHERE registration_id=${r.id}::uuid ORDER BY seat`;
      const observations =
        await tx.$queryRaw`SELECT state,transaction_hash AS "transactionHash",block_hash AS "blockHash",block_number::text AS "blockNumber" FROM financial_registration_observations WHERE registration_id=${r.id}::uuid ORDER BY id DESC LIMIT 10`;
      const claims = await tx.$queryRaw<
        Array<{
          id: string;
          onchain_id: string;
          notice_salt: Buffer;
          commitment_format: string;
          notice_commitment: string | null;
          case_data: ClaimCase;
        }>
      >`SELECT id,onchain_id,notice_salt,commitment_format,notice_commitment,case_data FROM claims WHERE agreement_id=${id}::uuid AND (${after ?? null}::uuid IS NULL OR id>${after ?? null}::uuid) ORDER BY id LIMIT 101`;
      await audit(tx, a.customerId, 'financial.escape_kit_downloaded', id, {
        termsDigest: a.termsDigest,
        claimOpeningPageAfter: after ?? null,
      });
      return {
        format: 'exitbond-customer-settlement-v1',
        environment: settlementNetwork(gateway.config).label,
        terms: a.terms,
        acceptedAgreement: {
          vendorOrgId: a.vendorId,
          customerOrgId: a.customerId,
          service: source.service,
          protectedAccount: source.protected_account,
          terms: a.terms,
          version: a.version,
        },
        termsDigest: a.termsDigest,
        onchainTerms: r.onchain_terms,
        termsHash: r.terms_hash,
        consents: consent,
        registrationObservations: observations,
        customerConfiguration: {
          chainId: r.chain_id,
          escrow: r.contract,
          expectedEscrowCodeHash: gateway.config.expectedEscrowCodeHash,
          rpcUrl: 'CUSTOMER_SELECTED_TRUSTED_RPC_REQUIRED',
          ...(gateway.config.localSimulation ? { localSimulation: gateway.config.localSimulation } : {}),
        },
        asset: {
          symbol: settlementNetwork(gateway.config).symbol,
          token: settlementNetwork(gateway.config).token,
          decimals: 6,
        },
        privateClaimOpenings: claims.slice(0, 100).map((c) => ({
          claimId: c.onchain_id,
          format: c.commitment_format,
          noticeSaltHex: c.notice_salt.toString('hex'),
          noticeCommitment: c.notice_commitment,
          evidenceDigests: c.case_data.evidenceDigests,
          incidentAt: c.case_data.incidentAt,
        })),
        nextClaimOpeningCursor: claims.length > 100 ? claims[99]?.id : null,
        instructions: [
          'PRIVATE: retain encrypted with customer-controlled access. Salt/terms/evidence hashes must not be published.',
          'Select a trusted network-specific RPC independently; no company RPC credentials are included.',
          'Run the separately downloaded customer-settlement.mjs verify-kit before relying on accepted terms.',
          'Retain every opening page and the CLI/runtime before an outage. This JSON contains no document contents or wallet private keys.',
          'Existing notice and beneficiary withdrawals do not require platform approval flags. Network/token/independent reviewers remain dependencies.',
        ],
      };
    });
    return reply
      .header('content-type', 'application/json')
      .header('content-disposition', `attachment; filename="exitbond-settlement-${id}.json"`)
      .header('cache-control', 'private, no-store')
      .send(kit);
  });
  app.post(
    '/api/v1/agreements/:id/financial-wallet-challenges',
    { schema: { body: jsonSchema(challengeInput) } },
    async (request) => {
      const identity = getIdentity(request);
      requireSession(identity);
      requireStepUp(identity);
      const id = uuid.parse((request.params as { id: string }).id),
        body = challengeInput.parse(request.body),
        gateway = service(),
        origin = new URL(options.publicOrigin ?? 'http://localhost:4311');
      return withPrincipal(db, identity.userId, async (tx) => {
        await seatAuthority(tx, id, body.seat);
        const a = await termsRecord(tx, id);
        if (a.acceptance !== 'ACCEPTED' || a.terms.chainId !== gateway.config.chainId)
          throw new ApiError(
            409,
            'EXACT_ACCEPTED_NETWORK_REQUIRED',
            'Accept the exact terms for the configured network',
          );
        return idempotent(tx, request, identity, async () => {
          const challengeId = randomUUID(),
            expires = new Date(Date.now() + 300000),
            wallet = getAddress(body.address);
          const message = createSiweMessage({
            address: wallet,
            chainId: gateway.config.chainId,
            domain: origin.host,
            uri: origin.origin,
            version: '1',
            nonce: randomBytes(24).toString('hex'),
            issuedAt: new Date(),
            expirationTime: expires,
            statement: `ExitBond ${body.seat} wallet proof for private agreement ${id}; exact terms ${a.termsDigest}. Ownership proof does not spend funds or change organization membership.`,
          });
          await tx.$executeRaw`INSERT INTO financial_wallet_challenges(id,agreement_id,user_id,seat,chain_id,address,message,terms_digest,expires_at) VALUES(${challengeId}::uuid,${id}::uuid,${identity.userId}::uuid,${body.seat},${gateway.config.chainId},${wallet.toLowerCase()},${message},${a.termsDigest},${expires})`;
          return {
            id: challengeId,
            message,
            expiresAt: expires,
            chainId: gateway.config.chainId,
            seat: body.seat,
          };
        });
      });
    },
  );
  app.post(
    '/api/v1/agreements/:id/financial-wallet-proofs',
    { schema: { body: jsonSchema(proofInput) } },
    async (request) => {
      const identity = getIdentity(request);
      requireSession(identity);
      requireStepUp(identity);
      const id = uuid.parse((request.params as { id: string }).id),
        body = proofInput.parse(request.body),
        gateway = service();
      const challenge = await withPrincipal(db, identity.userId, async (tx) => {
        const rows = await tx.$queryRaw<
          Array<{
            id: string;
            seat: Seat;
            address: Address;
            message: string;
            terms_digest: string;
            chain_id: number;
            expires_at: Date;
            consumed_at: Date | null;
          }>
        >`SELECT * FROM financial_wallet_challenges WHERE id=${body.challengeId}::uuid AND agreement_id=${id}::uuid`;
        if (!rows[0] || rows[0].expires_at.getTime() <= Date.now() || rows[0].consumed_at)
          throw new ApiError(409, 'PROOF_CHALLENGE_EXPIRED', 'Wallet challenge expired or was already used');
        return rows[0];
      });
      if (
        !(await safe(() =>
          gateway.verifyMessage(challenge.address, challenge.message, body.signature as Hex),
        ))
      )
        throw new ApiError(403, 'WALLET_SIGNATURE_INVALID', 'Signature does not control this exact wallet');
      return withPrincipal(db, identity.userId, async (tx) => {
        await seatAuthority(tx, id, challenge.seat);
        const used =
          await tx.$executeRaw`UPDATE financial_wallet_challenges SET consumed_at=now() WHERE id=${challenge.id}::uuid AND consumed_at IS NULL AND expires_at>now()`;
        if (used !== 1)
          throw new ApiError(409, 'PROOF_CHALLENGE_USED', 'Challenge can only be consumed once');
        await tx.$executeRaw`INSERT INTO financial_wallet_proofs(agreement_id,seat,user_id,chain_id,address,challenge_id,signature,terms_digest) VALUES(${id}::uuid,${challenge.seat},${identity.userId}::uuid,${challenge.chain_id},${challenge.address},${challenge.id}::uuid,${body.signature},${challenge.terms_digest})`;
        return {
          seat: challenge.seat,
          address: challenge.address,
          termsDigest: challenge.terms_digest,
          status: 'OWNERSHIP_PROVEN_NOT_FINANCIAL_CONSENT',
        };
      });
    },
  );
  app.post(
    '/api/v1/agreements/:id/financial-registration',
    { schema: { body: jsonSchema(registrationInput) } },
    async (request) => {
      const identity = getIdentity(request);
      requireSession(identity);
      requireStepUp(identity);
      const id = uuid.parse((request.params as { id: string }).id),
        body = registrationInput.parse(request.body),
        gateway = service();
      if (gateway.config.chainId === 8453)
        throw new ApiError(
          403,
          'MAINNET_REGISTRATION_DISABLED',
          'Genuine business, security and deployment approvals are required',
        );
      await safe(() => gateway.ready());
      return withPrincipal(db, identity.userId, (tx) =>
        idempotent(tx, request, identity, async () => {
          const a = await termsRecord(tx, id),
            t = a.terms;
          const roles = await tx.$queryRaw<
            Array<{ allowed: boolean }>
          >`SELECT eb.financial_seat(${id}::uuid,'VENDOR') OR eb.financial_seat(${id}::uuid,'CUSTOMER') AS allowed`;
          if (!roles[0]?.allowed)
            throw new ApiError(
              403,
              'PARTY_OWNER_REQUIRED',
              'Only an authorized party owner may prepare registration',
            );
          if (
            a.acceptance !== 'ACCEPTED' ||
            !t.commitment ||
            t.commitment.format !== 'exitbond-private-terms-v1'
          )
            throw new ApiError(
              409,
              'ACCEPTED_SALTED_VERSION_REQUIRED',
              'New registration requires explicit acceptance of a nonce-bound terms version; existing obligations are unchanged',
            );
          const starts = exactSeconds(a.coverageStart),
            ends = exactSeconds(a.coverageEnd),
            deadline = exactSeconds(a.noticeDeadline),
            expiry = exactSeconds(body.consentExpiry);
          if (
            starts <= BigInt(Math.floor(Date.now() / 1000)) ||
            expiry <= BigInt(Math.floor(Date.now() / 1000)) ||
            expiry > starts
          )
            throw new ApiError(
              409,
              'REGISTRATION_WINDOW',
              'Registration consent must expire in the future no later than the accepted funding start',
            );
          if (t.chainId !== gateway.config.chainId)
            throw new ApiError(409, 'WRONG_NETWORK', 'Agreement and deployment network must match');
          const deployments = await tx.$queryRaw<
            Array<{ value: { code_hash: string; token: string } | null }>
          >`SELECT eb.financial_deployment_v1(${gateway.config.chainId},${gateway.config.escrow.toLowerCase()}) AS value`;
          if (
            deployments[0]?.value?.code_hash !== gateway.config.expectedEscrowCodeHash ||
            deployments[0]?.value?.token !== settlementNetwork(gateway.config).token.toLowerCase()
          )
            throw new ApiError(
              409,
              'REVIEWED_DEPLOYMENT_REQUIRED',
              'An exact reviewed deployment record is required',
            );
          const proofs = await tx.$queryRaw<
            Proof[]
          >`SELECT * FROM financial_wallet_proofs WHERE agreement_id=${id}::uuid`;
          const wallet = (seat: Seat) => {
            const p = proofs.find((p) => p.seat === seat);
            if (!p || p.chain_id !== gateway.config.chainId || p.terms_digest !== a.termsDigest)
              throw new ApiError(
                409,
                'ALL_WALLET_PROOFS_REQUIRED',
                'Both parties and all three independent reviewers must prove their wallets',
              );
            return getAddress(p.address);
          };
          if (!t.reviewerArrangement.execution)
            throw new ApiError(
              409,
              'REVIEWER_ARRANGEMENT_REQUIRED',
              'Explicit independent reviewer execution terms are required',
            );
          const terms: FinancialTerms = {
            agreementId: `0x${randomBytes(32).toString('hex')}`,
            termsDigest: `0x${a.termsDigest}`,
            version: a.version,
            vendor: wallet('VENDOR'),
            customer: wallet('CUSTOMER'),
            beneficiary: getAddress(t.beneficiary),
            reviewer: wallet('REVIEWER'),
            backupReviewer: wallet('BACKUP'),
            decisionApprover: wallet('APPROVER'),
            cap: a.capUnits,
            startsAt: starts.toString(),
            endsAt: ends.toString(),
            noticeDeadline: deadline.toString(),
            curePeriod: String(t.cureHours * 3600),
            challengePeriod: String(t.challengeHours * 3600),
            appealPeriod: String(t.appealHours * 3600),
            reviewerTimeout: String(t.reviewerArrangement.execution.reviewerTimeoutHours * 3600),
            nonce: BigInt(`0x${randomBytes(32).toString('hex')}`).toString(),
            consentExpiry: expiry.toString(),
          };
          const typedData = acceptanceTypedData(gateway.config.chainId, gateway.config.escrow, terms),
            rid = randomUUID();
          await tx.$executeRaw`INSERT INTO financial_registrations(id,agreement_id,chain_id,contract,onchain_terms,terms_hash,created_by) VALUES(${rid}::uuid,${id}::uuid,${gateway.config.chainId},${gateway.config.escrow.toLowerCase()},${JSON.stringify(terms)}::jsonb,${typedData.message.termsHash},${identity.userId}::uuid)`;
          return {
            id: rid,
            terms,
            typedData: jsonFinancial(typedData),
            status: 'AWAITING_BOTH_WALLET_CONSENTS',
          };
        }),
      ).catch(gatewayError);
    },
  );
  app.post(
    '/api/v1/agreements/:id/financial-consents',
    { schema: { body: jsonSchema(consentInput) } },
    async (request) => {
      const identity = getIdentity(request);
      requireSession(identity);
      requireStepUp(identity);
      const id = uuid.parse((request.params as { id: string }).id),
        body = consentInput.parse(request.body),
        gateway = service();
      const r = await withPrincipal(db, identity.userId, async (tx) => {
        await seatAuthority(tx, id, body.seat);
        return registration(tx, id);
      });
      const wallet = body.seat === 'VENDOR' ? r.onchain_terms.vendor : r.onchain_terms.customer;
      if (!(await safe(() => gateway.verifyConsent(wallet, r.onchain_terms, body.signature as Hex))))
        throw new ApiError(
          403,
          'INVALID_FINANCIAL_CONSENT',
          'Consent must bind the exact chain, deployment, accepted terms, amount, wallets, nonce and expiry',
        );
      return withPrincipal(db, identity.userId, (tx) =>
        idempotent(tx, request, identity, async () => {
          await seatAuthority(tx, id, body.seat);
          await tx.$executeRaw`INSERT INTO financial_consents(registration_id,seat,user_id,wallet,signature) VALUES(${r.id}::uuid,${body.seat},${identity.userId}::uuid,${wallet.toLowerCase()},${body.signature})`;
          return { registrationId: r.id, seat: body.seat, status: 'CONSENT_RECORDED_NOT_REGISTERED' };
        }),
      );
    },
  );
  app.post(
    '/api/v1/agreements/:id/financial-transactions',
    { schema: { body: jsonSchema(prepareInput) } },
    async (request) => {
      const identity = getIdentity(request);
      requireSession(identity);
      requireStepUp(identity);
      const id = uuid.parse((request.params as { id: string }).id),
        body = prepareInput.parse(request.body),
        gateway = service();
      const input = await withPrincipal(db, identity.userId, async (tx) => {
        await seatAuthority(tx, id, body.seat);
        const r = await registration(tx, id);
        const proofs = await tx.$queryRaw<
          Proof[]
        >`SELECT * FROM financial_wallet_proofs WHERE agreement_id=${id}::uuid AND seat=${body.seat} AND user_id=${identity.userId}::uuid`;
        if (!proofs[0])
          throw new ApiError(
            403,
            'EXACT_WALLET_PROOF_REQUIRED',
            'This seat is bound to its original proven wallet',
          );
        const consents = await tx.$queryRaw<
          Array<{ seat: 'VENDOR' | 'CUSTOMER'; signature: Hex }>
        >`SELECT seat,signature FROM financial_consents WHERE registration_id=${r.id}::uuid`;
        const rows = body.claimId
          ? await tx.$queryRaw<
              Array<{
                id: string;
                agreement_id: string;
                onchain_id: Hex;
                case_data: ClaimCase;
                notice_commitment: Hex | null;
                notice_salt: Buffer;
                commitment_format: string;
              }>
            >`SELECT * FROM claims WHERE id=${body.claimId}::uuid`
          : [];
        const claim = rows[0];
        if (body.claimId && (!claim || claim.agreement_id !== id))
          throw new ApiError(404, 'NOT_FOUND', 'Scoped claim not found');
        return { r, wallet: getAddress(proofs[0].address), consents, claim };
      });
      const t = input.r.onchain_terms,
        c = input.claim?.case_data;
      const allowed = (values: Seat[]) => {
        if (!values.includes(body.seat))
          throw new ApiError(
            403,
            'ACTION_SEAT_DENIED',
            'This financial action belongs to a different independently authorized seat',
          );
      };
      const commitment = (kind: string, digest: string) => {
        if (!input.claim) throw new ApiError(409, 'CLAIM_REQUIRED', 'A scoped claim is required');
        const payload =
          input.claim.commitment_format === 'LEGACY_V1'
            ? {
                version: 1,
                kind,
                termsDigest: t.termsDigest,
                claimId: input.claim.onchain_id,
                digest,
                amount: c?.decision?.amountUnits ?? '0',
              }
            : {
                domain: 'exitbond.claim.' + kind,
                version: 2,
                termsDigest: t.termsDigest,
                claimId: input.claim.onchain_id,
                digest,
                amount: c?.decision?.amountUnits ?? '0',
              };
        return `0x${createHash('sha256').update(input.claim.notice_salt).update(JSON.stringify(payload)).digest('hex')}` as Hex;
      };
      let preview: Record<string, unknown>;
      if (body.action === 'REGISTER') {
        allowed(['VENDOR', 'CUSTOMER']);
        const vendor = input.consents.find((x) => x.seat === 'VENDOR'),
          customer = input.consents.find((x) => x.seat === 'CUSTOMER');
        if (!vendor || !customer)
          throw new ApiError(
            409,
            'BOTH_CONSENTS_REQUIRED',
            'Both independently authorized wallet consents are required',
          );
        preview = await safe(() =>
          gateway.registrationRequest(
            t,
            { vendor: vendor.signature, customer: customer.signature },
            input.wallet,
          ),
        );
      } else {
        let data: Hex;
        switch (body.action) {
          case 'APPROVE_EXACT':
            allowed(['VENDOR']);
            data = encodeFunctionData({
              abi: erc20Abi,
              functionName: 'approve',
              args: [gateway.config.escrow, BigInt(t.cap)],
            });
            break;
          case 'FUND':
            allowed(['VENDOR']);
            data = encodeFunctionData({ abi: escrowAbi, functionName: 'fund', args: [t.agreementId] });
            break;
          case 'NOTICE':
            allowed(['CUSTOMER']);
            if (c?.state !== 'SUBMITTED' || !input.claim?.notice_commitment)
              throw new ApiError(
                409,
                'CLAIM_NOT_SUBMITTED',
                'Submit private scanned evidence before this platform notice path',
              );
            data = encodeFunctionData({
              abi: escrowAbi,
              functionName: 'notice',
              args: [
                t.agreementId,
                input.claim.onchain_id,
                exactSeconds(c.incidentAt),
                input.claim.notice_commitment,
              ],
            });
            break;
          case 'PROPOSE':
            allowed(['REVIEWER', 'BACKUP']);
            if (c?.state !== 'PROPOSED' || c.decision?.reviewer !== identity.userId)
              throw new ApiError(
                409,
                'EXACT_BUSINESS_PROPOSAL_REQUIRED',
                'Record the independently authorized business proposal first',
              );
            data = encodeFunctionData({
              abi: bindingAbi,
              functionName: 'proposeDecision',
              args: [
                t.agreementId,
                BigInt(c.decision.amountUnits),
                commitment('decision', c.decision.reasonDigest),
              ],
            });
            break;
          case 'CONFIRM':
            allowed(['APPROVER']);
            if (c?.state !== 'DECIDED' || c.decision?.approvedBy !== identity.userId)
              throw new ApiError(
                409,
                'EXACT_DUAL_DECISION_REQUIRED',
                'Separate business approval is required',
              );
            data = encodeFunctionData({
              abi: bindingAbi,
              functionName: 'confirmDecision',
              args: [t.agreementId, commitment('decision', c.decision.reasonDigest)],
            });
            break;
          case 'CHALLENGE':
            allowed(['VENDOR', 'CUSTOMER']);
            if (!c?.challengeDigest)
              throw new ApiError(409, 'RECORDED_CHALLENGE_REQUIRED', 'Record a scoped challenge first');
            data = encodeFunctionData({
              abi: bindingAbi,
              functionName: 'challenge',
              args: [t.agreementId, commitment('challenge', c.challengeDigest)],
            });
            break;
          case 'APPEAL':
            allowed(['VENDOR', 'CUSTOMER']);
            if (c?.state !== 'APPEALED' || !c.appealDigest)
              throw new ApiError(409, 'RECORDED_APPEAL_REQUIRED', 'Record a timely scoped appeal first');
            data = encodeFunctionData({
              abi: bindingAbi,
              functionName: 'appeal',
              args: [t.agreementId, commitment('appeal', c.appealDigest)],
            });
            break;
          case 'FINALIZE':
            allowed(['VENDOR', 'CUSTOMER', 'REVIEWER', 'BACKUP', 'APPROVER']);
            if (c?.state !== 'FINAL')
              throw new ApiError(
                409,
                'FINAL_BUSINESS_DECISION_REQUIRED',
                'Business appeal handling must complete first',
              );
            data = encodeFunctionData({
              abi: bindingAbi,
              functionName: 'finalizeDecision',
              args: [t.agreementId],
            });
            break;
          case 'WITHDRAW_PAYOUT':
            allowed(['CUSTOMER']);
            data = encodeFunctionData({
              abi: escrowAbi,
              functionName: 'withdrawPayout',
              args: [t.agreementId],
            });
            break;
          case 'CREDIT_REFUND':
            allowed(['VENDOR']);
            data = encodeFunctionData({
              abi: escrowAbi,
              functionName: 'creditRefund',
              args: [t.agreementId],
            });
            break;
          case 'WITHDRAW_REFUND':
            allowed(['VENDOR']);
            data = encodeFunctionData({
              abi: escrowAbi,
              functionName: 'withdrawRefund',
              args: [t.agreementId],
            });
            break;
        }
        if (body.action === 'APPROVE_EXACT') {
          preview = await safe(() =>
            gateway.preview(input.wallet, data, settlementNetwork(gateway.config).token),
          );
        } else {
          const existingRights = !['FUND', 'REGISTER', 'APPROVE_EXACT'].includes(body.action);
          if (existingRights) {
            const bindings = await withPrincipal(
              db,
              identity.userId,
              (tx) =>
                tx.$queryRaw<
                  Array<{ binding: boolean }>
                >`SELECT EXISTS(SELECT 1 FROM financial_registration_observations WHERE registration_id=${input.r.id}::uuid AND state='FINALIZED') AS binding`,
            );
            if (!bindings[0]?.binding)
              throw new ApiError(
                409,
                'FINALIZED_EXISTING_BINDING_REQUIRED',
                'Reconcile actual registration before requesting existing financial rights',
              );
          }
          preview = await safe(() => gateway.preview(input.wallet, data, undefined, existingRights));
        }
      }
      const reserve = body.action === 'REGISTER' ? null : await safe(() => gateway.reserve(t.agreementId));
      const amount = ['REGISTER', 'APPROVE_EXACT', 'FUND'].includes(body.action)
        ? t.cap
        : ['PROPOSE', 'CONFIRM', 'FINALIZE'].includes(body.action)
          ? (c?.decision?.amountUnits ?? '0')
          : body.action === 'WITHDRAW_PAYOUT'
            ? (reserve?.payoutCredits.toString() ?? '0')
            : body.action === 'WITHDRAW_REFUND'
              ? (reserve?.refundCredits.toString() ?? '0')
              : ['NOTICE', 'CREDIT_REFUND'].includes(body.action)
                ? (reserve?.availableLocked.toString() ?? '0')
                : (reserve?.claimEncumbered.toString() ?? '0');
      preview = {
        ...preview,
        action: body.action,
        termsDigest: t.termsDigest,
        asset: settlementNetwork(gateway.config).symbol,
        amountUnits: amount,
        beneficiary: body.action.includes('REFUND') ? t.vendor : t.beneficiary,
        tokenAddress: settlementNetwork(gateway.config).token,
        escrow: gateway.config.escrow,
      };
      return withPrincipal(db, identity.userId, (tx) =>
        idempotent(tx, request, identity, async () => {
          await seatAuthority(tx, id, body.seat);
          const intentId = randomUUID();
          await tx.$executeRaw`INSERT INTO financial_transaction_intents(id,agreement_id,user_id,seat,action,claim_id,preview) VALUES(${intentId}::uuid,${id}::uuid,${identity.userId}::uuid,${body.seat},${body.action},${body.claimId ?? null}::uuid,${JSON.stringify(preview)}::jsonb)`;
          return { id: intentId, ...preview };
        }),
      ).catch(gatewayError);
    },
  );
  app.post(
    '/api/v1/financial-transactions/:id/broadcast',
    { schema: { body: jsonSchema(broadcastInput) } },
    async (request) => {
      const identity = getIdentity(request);
      requireSession(identity);
      const id = uuid.parse((request.params as { id: string }).id),
        body = broadcastInput.parse(request.body);
      return withPrincipal(db, identity.userId, async (tx) => {
        const rows = await tx.$queryRaw<
            Intent[]
          >`SELECT * FROM financial_transaction_intents WHERE id=${id}::uuid FOR UPDATE`,
          intent = rows[0];
        if (!intent) throw new ApiError(404, 'NOT_FOUND', 'Financial intent not found');
        if (intent.submission === 'BROADCAST_UNKNOWN' && body.status !== 'SUBMITTED')
          throw new ApiError(
            409,
            'RECONCILE_BEFORE_RETRY',
            'Locate the original wallet transaction; unknown outcomes cannot become rejected signatures',
          );
        if (['SUBMITTED', 'REPLACED', 'CANCELLED'].includes(body.status) && !body.hash)
          throw new ApiError(400, 'HASH_REQUIRED', 'Wallet transaction hash is required');
        if (['REPLACED', 'CANCELLED'].includes(body.status)) {
          if (!intent.transaction_hash)
            throw new ApiError(409, 'ORIGINAL_HASH_REQUIRED', 'Original broadcast is required');
          await tx.$executeRaw`UPDATE financial_transaction_intents SET submission=${body.status},replacement_hash=${body.hash} WHERE id=${id}::uuid`;
        } else {
          if (!['PREPARED', 'REJECTED', 'BROADCAST_UNKNOWN'].includes(intent.submission))
            throw new ApiError(409, 'RECONCILE_BEFORE_RETRY', 'Existing broadcast cannot be overwritten');
          await tx.$executeRaw`UPDATE financial_transaction_intents SET submission=${body.status},transaction_hash=${body.hash ?? null} WHERE id=${id}::uuid`;
        }
        return { id, submission: body.status, authoritative: false };
      });
    },
  );
  app.post('/api/v1/financial-transactions/:id/reconcile', async (request) => {
    const identity = getIdentity(request);
    requireSession(identity);
    const id = uuid.parse((request.params as { id: string }).id),
      gateway = service();
    const input = await withPrincipal(db, identity.userId, async (tx) => {
      const rows = await tx.$queryRaw<
        Intent[]
      >`SELECT * FROM financial_transaction_intents WHERE id=${id}::uuid`;
      if (!rows[0]) throw new ApiError(404, 'NOT_FOUND', 'Financial intent not found');
      return { intent: rows[0], registration: await registration(tx, rows[0].agreement_id) };
    });
    const txhash = input.intent.replacement_hash ?? input.intent.transaction_hash;
    if (!txhash)
      throw new ApiError(
        409,
        'BROADCAST_HASH_UNKNOWN',
        'Inspect wallet history; never automatically resubmit',
      );
    const financial = await financeAuthority();
    const envelopeBinding: EnvelopeBinding = {
      chainId: gateway.config.chainId,
      contract: gateway.config.escrow,
      intentId: input.intent.id,
      agreementId: input.intent.agreement_id,
      action: input.intent.action,
      originalHash: input.intent.transaction_hash ?? txhash,
    };
    const retainedOriginal = input.intent.replacement_hash
      ? await readOriginalEnvelope(financial, envelopeBinding)
      : undefined;
    const observed = await safe(() =>
      gateway.observeTransaction(
        input.intent.preview,
        txhash,
        input.intent.replacement_hash ? (input.intent.transaction_hash ?? undefined) : undefined,
        retainedOriginal,
      ),
    );
    if (observed.envelope) await retainVerifiedEnvelope(financial, envelopeBinding, observed.envelope);
    if (observed.originalEnvelope)
      await retainVerifiedEnvelope(financial, envelopeBinding, observed.originalEnvelope);
    await financial.query('SELECT eb.record_financial_transaction_observation($1,$2,$3,$4,$5)', [
      id,
      txhash.toLowerCase(),
      observed.state,
      observed.blockNumber ?? null,
      observed.blockHash?.toLowerCase() ?? null,
    ]);
    if (input.intent.action === 'REGISTER' && observed.state === 'FINALIZED') {
      if (!options.financePool)
        throw new ApiError(
          503,
          'FINANCE_PROJECTOR_UNCONFIGURED',
          'Dedicated non-bypass finance authority is required',
        );
      const registrationObservation = await safe(() =>
        gateway.observeRegistration(input.registration.onchain_terms, txhash),
      );
      await financial.query('SELECT eb.confirm_financial_registration($1,$2,$3,$4,$5,$6)', [
        input.registration.id,
        txhash.toLowerCase(),
        registrationObservation.blockNumber,
        registrationObservation.blockHash.toLowerCase(),
        registrationObservation.state,
        registrationObservation.termsHash,
      ]);
    }
    return {
      ...observed,
      environment: settlementNetwork(gateway.config).label,
      displayState:
        gateway.config.chainId === 31337 && observed.state === 'FINALIZED'
          ? 'FINALIZED_LOCAL_SIMULATION'
          : observed.state,
      financialProjection: 'REQUIRES_CANONICAL_EVENT_INDEXING_AND_RECONCILIATION',
    };
  });
}
