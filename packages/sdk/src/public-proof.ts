/** Public version2 evidence keeps business workflow and canonical financial obligations distinct. */
export interface PublicProtectionProof {
  version: 2;
  sourceProjectionVersion: number | null;
  slug: string;
  label: string;
  scopeSummary: string;
  exclusions: string[];
  state: string;
  asset: 'USDC' | 'TESTUSDC';
  generatedAt: string;
  refreshAfter: string;
  finalizedAllocation: string;
  reserveCap: string;
  workflow: { openCases: string | null; state: string; semantics: string };
  reserves: {
    state: 'CURRENT' | 'STALE' | 'UNKNOWN' | 'UNSUPPORTED_SCHEMA';
    current: PublicReserveEvidence | null;
    lastKnown: PublicReserveEvidence | null;
    units: 'INTEGER_BASE_UNITS';
  };
  dimensions: {
    acceptance: string;
    funding: string;
    indexerHealth: string;
    coverage: string;
    snapshot: string;
    recovery: string;
    workflowOpenCases: string | null;
    encumberedClaimUnits: string | null;
    unwithdrawnPayoutCreditUnits: string | null;
  };
  limitations: string[];
}
export interface PublicReserveEvidence {
  buckets: Record<
    | 'funded'
    | 'availableLocked'
    | 'claimEncumbered'
    | 'payoutCredits'
    | 'refundCredits'
    | 'paid'
    | 'refunded',
    string
  >;
  blockNumber: string;
  blockHash: string;
  observedAt: string;
  canonical: boolean;
  finality: string;
  asset: { chainId: number; token: string; decimals: number };
  termsVersion: number;
  exactBinding: boolean;
}
