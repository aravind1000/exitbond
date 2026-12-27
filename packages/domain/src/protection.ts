import { unsignedUnits } from './finance.ts';
export type PublicProtectionInput = Readonly<{
  publicId: string;
  publicationConsent: boolean;
  allowedOrigins: readonly string[];
  scopeSummary: string;
  exclusions: readonly string[];
  acceptance: 'DRAFT' | 'ACCEPTED';
  coverageStartsAt: number;
  coverageEndsAt: number;
  noticeDeadline: number;
  capUnits: string;
  finalizedAllocationUnits: string;
  chainId: 8453 | 84532 | 31337;
  chainObservedAt: number | null;
  indexerHealth?: 'UNKNOWN' | 'VERIFYING' | 'UNHEALTHY' | 'HEALTHY';
  finality: 'UNKNOWN' | 'INCLUDED' | 'FINALIZED';
  recovery: 'NOT_RUN' | 'PASSED' | 'PASSED_WITH_WARNINGS' | 'FAILED' | 'EXPIRED';
  recoveryTestAt: number | null;
  outstandingClaim: boolean;
}>;
export function publicProtection(
  input: PublicProtectionInput,
  now: number,
  policy: { maxChainAgeMilliseconds: number; maxRecoveryAgeMilliseconds: number },
  requestOrigin?: string,
) {
  if (!input.publicationConsent) throw new Error('PUBLIC_PROOF_NOT_CONSENTED');
  if (requestOrigin && !input.allowedOrigins.includes(new URL(requestOrigin).origin))
    throw new Error('BADGE_ORIGIN_NOT_ALLOWED');
  if (
    !Number.isSafeInteger(now) ||
    now < 0 ||
    policy.maxChainAgeMilliseconds <= 0 ||
    policy.maxRecoveryAgeMilliseconds <= 0
  )
    throw new Error('INVALID_FRESHNESS_POLICY');
  const chainFresh =
    input.indexerHealth === 'HEALTHY' &&
    input.chainObservedAt !== null &&
    input.chainObservedAt <= now &&
    now - input.chainObservedAt < policy.maxChainAgeMilliseconds;
  const recoveryFresh =
    input.recoveryTestAt !== null &&
    input.recoveryTestAt <= now &&
    now - input.recoveryTestAt <= policy.maxRecoveryAgeMilliseconds;
  const funded =
    input.finality === 'FINALIZED' &&
    chainFresh &&
    unsignedUnits(input.finalizedAllocationUnits) >= unsignedUnits(input.capUnits) &&
    unsignedUnits(input.capUnits) > 0n;
  const datesActive = now >= input.coverageStartsAt && now < input.coverageEndsAt;
  const recoveryHealthy = ['PASSED', 'PASSED_WITH_WARNINGS'].includes(input.recovery) && recoveryFresh;
  // Only explicitly public fields are returned; no parties, emails, artifact keys, evidence or private terms URLs.
  return {
    version: 1,
    publicId: input.publicId,
    state:
      input.chainId === 31337
        ? 'LOCAL_SIMULATION'
        : input.acceptance !== 'ACCEPTED'
          ? 'PENDING_ACCEPTANCE'
          : !datesActive
            ? 'OUTSIDE_COVERAGE'
            : !funded
              ? 'FUNDING_UNVERIFIED'
              : !recoveryHealthy
                ? 'RECOVERY_DEGRADED'
                : input.outstandingClaim
                  ? 'CLAIM_OPEN'
                  : input.chainId === 84532
                    ? 'TESTNET_ONLY'
                    : 'ACTIVE',
    agreementAcceptance: input.acceptance,
    funding: {
      amountUnits: input.finalizedAllocationUnits,
      capUnits: input.capUnits,
      asset: input.chainId === 31337 ? 'TESTUSDC' : 'USDC',
      environment:
        input.chainId === 31337
          ? 'LOCAL_SIMULATION'
          : input.chainId === 84532
            ? 'BASE_SEPOLIA_EXTERNAL'
            : 'BASE_MAINNET',
      decimals: 6,
      chainId: input.chainId,
      finality: input.finality,
      observedAt: input.chainObservedAt,
      fresh: chainFresh,
      provenance: 'CHAIN_INDEX',
    },
    coverage: {
      startsAt: input.coverageStartsAt,
      endsAt: input.coverageEndsAt,
      noticeDeadline: input.noticeDeadline,
    },
    scopeSummary: input.scopeSummary,
    exclusions: input.exclusions,
    recovery: {
      result: input.recovery,
      testedAt: input.recoveryTestAt,
      fresh: recoveryFresh,
      provenance: 'OPERATOR_SIGNED_REPORT',
    },
    outstandingClaim: input.outstandingClaim,
    asOf: now,
  };
}
