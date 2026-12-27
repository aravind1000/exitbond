export type AgreementAcceptance = 'DRAFT' | 'ACCEPTED';
export type FinancialStatus = 'UNFUNDED' | 'PENDING' | 'FINALIZED' | 'LOCAL_FINALIZED';
export interface ProtectionDimensions {
  acceptance: AgreementAcceptance;
  financialStatus: FinancialStatus;
  fundingEvidenceFresh: boolean;
  cap: bigint;
  finalizedAllocation: bigint;
  start: Date;
  end: Date;
  recoveryStatus: 'NOT_RUN' | 'HEALTHY' | 'DEGRADED' | 'STALE';
}
export function protectionState(
  d: ProtectionDimensions,
  now: Date,
):
  | 'AWAITING_ACCEPTANCE'
  | 'AWAITING_FUNDING'
  | 'SCHEDULED'
  | 'ACTIVE'
  | 'EXPIRED'
  | 'LOCAL_SIMULATION'
  | 'STALE_FINANCIAL_EVIDENCE'
  | 'LOCAL_SIMULATION_STALE_FINANCIAL_EVIDENCE' {
  if (d.financialStatus === 'LOCAL_FINALIZED')
    return d.fundingEvidenceFresh ? 'LOCAL_SIMULATION' : 'LOCAL_SIMULATION_STALE_FINANCIAL_EVIDENCE';
  if (d.acceptance !== 'ACCEPTED') return 'AWAITING_ACCEPTANCE';
  if (d.financialStatus === 'FINALIZED' && !d.fundingEvidenceFresh) return 'STALE_FINANCIAL_EVIDENCE';
  if (d.financialStatus !== 'FINALIZED' || d.finalizedAllocation < d.cap) return 'AWAITING_FUNDING';
  if (now < d.start) return 'SCHEDULED';
  if (now >= d.end) return 'EXPIRED';
  return 'ACTIVE';
}
export function canonicalTerms(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalTerms).join(',') + ']';
  const record = value as Record<string, unknown>;
  return (
    '{' +
    Object.keys(record)
      .sort()
      .map((key) => JSON.stringify(key) + ':' + canonicalTerms(record[key]))
      .join(',') +
    '}'
  );
}
