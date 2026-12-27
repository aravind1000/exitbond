export type ClaimSettlementView = {
  settlement: string;
  paidUnits: string;
  settlementProjection?: {
    historicalSettlement: string;
    historicalPaidUnits: string;
    historicalPayoutTransaction: string | null;
    observedAt: string | null;
    fresh: boolean;
    automaticRebroadcast: false;
    indexerHealth?: { state: string; errorCode: string | null };
    paidUnitsMeaning?: string;
  };
};
export function ClaimSettlementSummary({ claim }: { claim: ClaimSettlementView }) {
  return (
    <>
      <div className="metric">
        <span>Current settlement</span>
        <strong style={{ fontSize: 20 }}>{claim.settlement.replaceAll('_', ' ')}</strong>
        <small>Only current canonical finalized events establish payment</small>
      </div>
      <div className="metric">
        <span>Currently verifiable indexed paid units</span>
        <strong style={{ fontSize: 24 }}>{claim.paidUnits}</strong>
        <small>
          Zero when uncertain is not proof that no transfer occurred; inspect retained history and network.
        </small>
      </div>
      {claim.settlementProjection && (
        <div className="notice">
          <p>
            Historical record: {claim.settlementProjection.historicalSettlement},{' '}
            {claim.settlementProjection.historicalPaidUnits} base units. This is retained history, not the
            current payment assertion.
          </p>
          <p>
            Indexer observation: {claim.settlementProjection.observedAt ?? 'Unavailable'}. Fresh:{' '}
            {String(claim.settlementProjection.fresh)}. No automatic transaction rebroadcast. Indexer health:{' '}
            {claim.settlementProjection.indexerHealth?.state ?? 'UNKNOWN'}.{' '}
            {claim.settlementProjection.indexerHealth?.errorCode}
          </p>
          {claim.settlementProjection.historicalPayoutTransaction && (
            <code>{claim.settlementProjection.historicalPayoutTransaction}</code>
          )}
        </div>
      )}
    </>
  );
}
