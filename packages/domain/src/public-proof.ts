import { assertReserve, unsignedUnits } from './finance.ts';
export type PublicReserveBuckets = Record<
  'funded' | 'availableLocked' | 'claimEncumbered' | 'payoutCredits' | 'refundCredits' | 'paid' | 'refunded',
  string
>;
export interface CanonicalLiabilityEvidence {
  buckets: PublicReserveBuckets;
  blockNumber: string;
  blockHash: string;
  observedAt: string;
  canonical: boolean;
  finality: string;
  asset: { chainId: number; token: string; decimals: number };
  termsVersion: number;
  exactBinding: boolean;
}
export interface ProofProjection {
  projectionVersion?: number;
  workflowOpenCases?: string;
  canonicalLiabilities?: CanonicalLiabilityEvidence | null;
  asset?: 'USDC' | 'TESTUSDC';
  networkEnvironment?: 'LOCAL_SIMULATION' | 'BASE_SEPOLIA_EXTERNAL' | 'BASE_MAINNET';
  acceptedScope?: {
    termsVersion: number;
    profile: string;
    sourceVersion: string;
    bookCount: number;
    pageCount: number;
    requiredObjectCount: number;
    exclusionCount: number;
    capability: string;
  };
  recoveryHealth: string;
  slug: string;
  label: string;
  scopeSummary: string;
  exclusions: string[];
  allowedOrigins: string[];
  consentedAt: string;
  acceptance: string;
  financialStatus: string;
  reserveCap: string;
  finalizedAllocation: string;
  coverageStart: string;
  coverageEnd: string;
  noticeDeadline: string;
  chain: null | {
    chainId: number;
    contract: string;
    agreementReference: string;
    token: string;
    observedAt: string | null;
    indexedBlock: string;
    indexedBlockHash: string;
    health?: {
      state: 'UNKNOWN' | 'VERIFYING' | 'UNHEALTHY' | 'HEALTHY';
      lastSuccessAt: string | null;
      lastFailureAt: string | null;
      errorCode: string | null;
    };
  };
  snapshot: null | {
    state: string;
    createdAt: string;
    reportResult: string | null;
    completedAt: string | null;
    expiresAt: string | null;
    signed: boolean;
  };
  openClaims: string;
}
export function publicProof(projection: ProofProjection, now = new Date()) {
  const {
    allowedOrigins: _,
    canonicalLiabilities: _rawLiabilities,
    workflowOpenCases: _rawWorkflow,
    openClaims: _legacyCount,
    ...safe
  } = projection;
  const workflowOpenCases =
    typeof projection.workflowOpenCases === 'string' && /^(0|[1-9][0-9]*)$/.test(projection.workflowOpenCases)
      ? projection.workflowOpenCases
      : null;
  const supported = projection.projectionVersion === 2 && workflowOpenCases !== null;
  const freshTime = (value: string | null | undefined) => {
    const instant = Date.parse(value ?? '');
    return Number.isFinite(instant) && instant <= now.getTime() && now.getTime() - instant < 300000;
  };
  const observed = Date.parse(projection.chain?.observedAt ?? '');
  const chainFresh =
    projection.chain?.health?.state === 'HEALTHY' &&
    freshTime(projection.chain.health.lastSuccessAt) &&
    Number.isFinite(observed) &&
    observed <= now.getTime() &&
    now.getTime() - observed < 300000;
  let lastKnown: CanonicalLiabilityEvidence | null = null;
  try {
    const candidate = projection.canonicalLiabilities;
    if (candidate) {
      const buckets = Object.fromEntries(
        [
          'funded',
          'availableLocked',
          'claimEncumbered',
          'payoutCredits',
          'refundCredits',
          'paid',
          'refunded',
        ].map((key) => [key, unsignedUnits(candidate.buckets[key as keyof PublicReserveBuckets])]),
      ) as Parameters<typeof assertReserve>[0];
      assertReserve(buckets);
      if (
        !/^(0|[1-9][0-9]*)$/.test(candidate.blockNumber) ||
        !/^0x[a-f0-9]{64}$/.test(candidate.blockHash) ||
        !Number.isFinite(Date.parse(candidate.observedAt)) ||
        !Number.isInteger(candidate.termsVersion) ||
        !candidate.asset ||
        !Number.isInteger(candidate.asset.chainId) ||
        !/^0x[a-f0-9]{40}$/.test(candidate.asset.token) ||
        candidate.asset.decimals !== 6
      )
        throw Error('INVALID_PUBLIC_EVIDENCE');
      lastKnown = candidate;
    }
  } catch {
    lastKnown = null;
  }
  const exactAsset =
    lastKnown?.asset.chainId === projection.chain?.chainId &&
    lastKnown?.asset.token === projection.chain?.token &&
    lastKnown?.asset.decimals === 6 &&
    lastKnown?.termsVersion === projection.acceptedScope?.termsVersion;
  const current =
    supported &&
    chainFresh &&
    lastKnown?.canonical === true &&
    lastKnown.finality === 'FINALIZED' &&
    lastKnown.exactBinding === true &&
    exactAsset &&
    freshTime(lastKnown.observedAt) &&
    Date.parse(lastKnown.observedAt) <= Date.parse(projection.chain?.health?.lastSuccessAt ?? '')
      ? lastKnown
      : null;
  const reserveState = !supported
    ? 'UNSUPPORTED_SCHEMA'
    : current
      ? 'CURRENT'
      : lastKnown
        ? 'STALE'
        : 'UNKNOWN';
  const report = projection.snapshot;
  const testTime = Date.parse(report?.completedAt ?? ''),
    expires = Date.parse(report?.expiresAt ?? '');
  const recovery =
    report?.state === 'VERIFIED' &&
    report.signed &&
    Number.isFinite(testTime) &&
    testTime <= now.getTime() &&
    Number.isFinite(expires)
      ? expires <= now.getTime()
        ? 'EXPIRED'
        : (report.reportResult ?? 'NOT_RUN')
      : 'NOT_RUN';
  const coverage =
    now.getTime() < Date.parse(projection.coverageStart)
      ? 'SCHEDULED'
      : now.getTime() >= Date.parse(projection.coverageEnd)
        ? 'EXPIRED'
        : 'IN_PERIOD';
  const funding =
    ['FINALIZED', 'LOCAL_FINALIZED'].includes(projection.financialStatus) && !current
      ? 'STALE'
      : projection.financialStatus;
  const fullyAllocated = current !== null && BigInt(current.buckets.funded) >= BigInt(projection.reserveCap);
  const state = !supported
    ? 'UNSUPPORTED_EVIDENCE_SCHEMA'
    : projection.chain?.chainId === 31337 || projection.networkEnvironment === 'LOCAL_SIMULATION'
      ? funding === 'STALE'
        ? 'LOCAL_SIMULATION_STALE_FINANCIAL_EVIDENCE'
        : 'LOCAL_SIMULATION'
      : coverage === 'EXPIRED'
        ? 'EXPIRED'
        : projection.acceptance !== 'ACCEPTED'
          ? 'AWAITING_ACCEPTANCE'
          : funding === 'STALE'
            ? 'STALE_FINANCIAL_EVIDENCE'
            : funding !== 'FINALIZED' || !fullyAllocated
              ? 'AWAITING_FINALIZED_FUNDING'
              : projection.chain?.chainId === 84532
                ? 'TESTNET_ONLY'
                : projection.chain?.chainId === 8453
                  ? 'EVIDENCE_AVAILABLE'
                  : 'NETWORK_UNVERIFIED';
  return {
    ...safe,
    asset:
      projection.chain?.chainId === 31337 || projection.networkEnvironment === 'LOCAL_SIMULATION'
        ? 'TESTUSDC'
        : (projection.asset ?? 'USDC'),
    version: 2,
    sourceProjectionVersion: projection.projectionVersion ?? null,
    generatedAt: now.toISOString(),
    refreshAfter: new Date(now.getTime() + 60000).toISOString(),
    state,
    workflow: {
      openCases: supported ? workflowOpenCases : null,
      state: supported ? 'RECORDED_BUSINESS_WORKFLOW' : 'UNSUPPORTED_SCHEMA',
      semantics:
        'Excludes DRAFT, WITHDRAWN and FINAL. FINAL is decision/appeal finality, not payment or absence of a withdrawal credit.',
    },
    reserves: { state: reserveState, current, lastKnown, units: 'INTEGER_BASE_UNITS' },
    dimensions: {
      acceptance: projection.acceptance,
      funding,
      indexerHealth: projection.chain?.health?.state ?? 'UNKNOWN',
      coverage,
      snapshot: report?.state ?? 'UNAVAILABLE',
      recovery,
      workflowOpenCases: supported ? workflowOpenCases : null,
      encumberedClaimUnits: current?.buckets.claimEncumbered ?? null,
      unwithdrawnPayoutCreditUnits: current?.buckets.payoutCredits ?? null,
    },
    provenance: {
      labelAndDescription: 'CUSTOMER_PROVIDED_NOT_INDEPENDENT_VERIFICATION',
      scope: 'SERVER_DERIVED_ACCEPTED_TERMS_PROFILE_COUNTS_AND_MANDATORY_EXCLUSIONS',
      funding: 'OPERATOR_INDEX_OF_CHAIN_EVENTS',
      recovery: 'OPERATOR_SIGNED_REPORT_WHEN_VERIFIED',
      claims: 'BUSINESS_WORKFLOW_NOT_A_PAYMENT',
      reserveBuckets: 'EXACT_ASSET_AND_ACCEPTED_TERMS_BOUND_RECONCILIATION_AT_CANONICAL_FINALIZED_BLOCK',
      finalityFreshnessPolicySeconds: 300,
    },
    limitations: [
      'A hash is an artifact commitment, not proof of source completeness or business failure.',
      'Financial obligations do not disappear when a recovery test fails.',
      'Network, token and agreed independent adjudication remain dependencies.',
      'Stored allocation is last-known evidence; stale or unhealthy indexing withholds a current funding assertion without cancelling obligations.',
      'Unknown current units are null, not evidence that a transfer never occurred. A final business decision may leave an unwithdrawn on-chain credit.',
    ],
  };
}
export function proofBadge(proof: ReturnType<typeof publicProof>): string {
  const label = `ExitBond · ${proof.state.replaceAll('_', ' ')} · View six dimensions`;
  const escaped = label
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="540" height="36" viewBox="0 0 540 36" role="img" aria-label="${escaped}"><title>${escaped}</title><rect width="540" height="36" rx="8" fill="#203b34"/><text x="14" y="23" fill="#fff" font-family="sans-serif" font-size="12">${escaped}</text></svg>`;
}
