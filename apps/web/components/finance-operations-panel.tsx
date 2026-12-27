'use client';
import { useCallback, useEffect, useId, useState } from 'react';

type Summary = {
  asset: string;
  environment: string;
  agreementId: string;
  financialStatus: string;
  finalizedAllocation: string;
  reserveCap: string;
  chainId: number | null;
  contract: string | null;
  codeHash: string | null;
  termsDigest: string;
  buckets: Record<string, string> | null;
  projectionAt: string | null;
  cursorBlock: string | null;
  cursorObservedAt: string | null;
  indexerHealth?: { state: string; errorCode: string | null };
};
type Check = {
  id: string;
  status: string;
  observedAt: string;
  blockNumber: string | null;
  errorCode: string | null;
  expectedBuckets: Record<string, string> | null;
  actualBuckets: Record<string, string> | null;
};
type Entry = {
  id: string;
  domain: string;
  asset: { symbol: string; chainId: number };
  postings: { account: string; units: string }[];
  reason: string;
  reverses: string | null;
  recordedAt: string;
};
type Event = {
  id: string;
  name: string;
  transactionHash: string;
  blockNumber: string;
  canonical: boolean;
  finality: string;
  activation: number;
};
async function get<T>(path: string) {
  const response = await fetch(`/api/v1${path}`, { credentials: 'same-origin' });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error?.message ?? 'Financial observations are unavailable');
  return result as T;
}
export default function FinanceOperationsPanel({ agreementId }: { agreementId: string }) {
  return <AgreementFinance key={agreementId} agreementId={agreementId} />;
}
function AgreementFinance({ agreementId }: { agreementId: string }) {
  const id = useId(),
    base = `/agreements/${agreementId}`,
    [summary, setSummary] = useState<Summary | null>(null),
    [checks, setChecks] = useState<Check[]>([]),
    [entries, setEntries] = useState<Entry[]>([]),
    [events, setEvents] = useState<Event[]>([]),
    [cursor, setCursor] = useState<string | null>(null),
    [eventCursor, setEventCursor] = useState<string | null>(null),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const refresh = useCallback(async () => {
    setBusy(true);
    setError('');
    try {
      const [finance, ledger, chain] = await Promise.all([
        get<{ summary: Summary; checks: Check[] }>(`${base}/finance`),
        get<{ items: Entry[]; nextCursor: string | null }>(`${base}/ledger`),
        get<{ items: Event[]; nextCursor: string | null }>(`${base}/settlement-events`),
      ]);
      setSummary(finance.summary);
      setChecks(finance.checks);
      setEntries(ledger.items);
      setCursor(ledger.nextCursor);
      setEvents(chain.items);
      setEventCursor(chain.nextCursor);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Financial records unavailable');
    } finally {
      setBusy(false);
    }
  }, [base]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  async function more(kind: 'ledger' | 'settlement-events') {
    setBusy(true);
    setError('');
    try {
      if (kind === 'ledger') {
        const result = await get<{ items: Entry[]; nextCursor: string | null }>(
          `${base}/ledger?cursor=${encodeURIComponent(cursor ?? '')}`,
        );
        setEntries((old) => [...old, ...result.items]);
        setCursor(result.nextCursor);
      } else {
        const result = await get<{ items: Event[]; nextCursor: string | null }>(
          `${base}/settlement-events?cursor=${encodeURIComponent(eventCursor ?? '')}`,
        );
        setEvents((old) => [...old, ...result.items]);
        setEventCursor(result.nextCursor);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'More records unavailable');
    } finally {
      setBusy(false);
    }
  }
  const fresh =
    summary?.indexerHealth?.state === 'HEALTHY' &&
    summary?.cursorObservedAt &&
    Date.now() - Date.parse(summary.cursorObservedAt) < 300000;
  return (
    <section className="stack" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>Settlement operations</h2>
      <p>
        Read-only evidence for this agreement. Company support or security titles alone do not grant access;
        non-party operators require an expiring, agreement-specific reviewed grant.
      </p>
      {error && (
        <p role="alert" className="notice">
          {error}
        </p>
      )}
      <button type="button" disabled={busy} onClick={() => void refresh()}>
        {busy ? 'Loading observations...' : 'Refresh observations'}
      </button>
      {summary && (
        <>
          <dl>
            <dt>Financial state</dt>
            <dd>{summary.financialStatus}</dd>
            <dt>Finalized allocation</dt>
            <dd>
              {summary.finalizedAllocation} {summary.asset} base units (6 decimals), {summary.environment}
            </dd>
            <dt>Reserve cap</dt>
            <dd>
              {summary.reserveCap} {summary.asset} base units
            </dd>
            <dt>Network</dt>
            <dd>{summary.chainId ?? 'No reviewed deployment binding'}</dd>
            <dt>Escrow</dt>
            <dd className="break-all">{summary.contract ?? 'Not bound'}</dd>
            <dt>Accepted terms digest</dt>
            <dd className="break-all">{summary.termsDigest}</dd>
            <dt>Indexed block</dt>
            <dd>{summary.cursorBlock ?? 'Not observed'}</dd>
            <dt>Indexer freshness</dt>
            <dd>
              {fresh ? 'Observed within the internal 5-minute freshness window' : 'STALE / NOT OBSERVED'}
              {summary.cursorObservedAt && ` - ${new Date(summary.cursorObservedAt).toLocaleString()}`}{' '}
              Health: {summary.indexerHealth?.state ?? 'UNKNOWN'}. {summary.indexerHealth?.errorCode}
            </dd>
          </dl>
          <p className="notice">
            Inclusion is not finality. Chain events are settlement authority; the database is an operational
            projection. A reconciliation match is neither legal approval nor proof of independent recovery.
          </p>
          <h3>
            {fresh
              ? 'Reconciled operational reserve buckets'
              : 'Last-known reserve buckets (not a current assertion)'}
          </h3>
          {summary.buckets ? (
            <dl>
              {Object.entries(summary.buckets).map(([key, value]) => (
                <div key={key}>
                  <dt>{key}</dt>
                  <dd>{value} base units</dd>
                </div>
              ))}
            </dl>
          ) : (
            <p>No indexed reserve events.</p>
          )}
          <h3>Finalized-block reconciliation</h3>
          {!checks.length ? (
            <p>NOT_RUN: no reconciliation evidence.</p>
          ) : (
            <ul>
              {checks.map((check) => (
                <li key={check.id}>
                  <strong>{check.status}</strong> at {new Date(check.observedAt).toLocaleString()}, block{' '}
                  {check.blockNumber ?? 'unknown'} {check.errorCode && <span>{check.errorCode}</span>}
                  {check.status === 'MISMATCH' && (
                    <details>
                      <summary>Compare exact units</summary>
                      <pre>
                        {JSON.stringify(
                          { indexed: check.expectedBuckets, observed: check.actualBuckets },
                          null,
                          2,
                        )}
                      </pre>
                    </details>
                  )}
                </li>
              ))}
            </ul>
          )}
          <h3>Append-only subledger</h3>
          {!entries.length ? (
            <p>No journal entries for this agreement.</p>
          ) : (
            <ul>
              {entries.map((entry) => (
                <li key={entry.id}>
                  <details>
                    <summary>
                      {entry.reason} - {entry.domain} - {new Date(entry.recordedAt).toLocaleString()}
                    </summary>
                    <p>
                      Asset: {entry.asset.symbol}, chain {entry.asset.chainId}.{' '}
                      {entry.reverses && `Compensates ${entry.reverses}`}
                    </p>
                    <pre>
                      {entry.postings
                        .map((posting) => `${posting.account}: ${posting.units} base units`)
                        .join('\n')}
                    </pre>
                  </details>
                </li>
              ))}
            </ul>
          )}
          {cursor && (
            <button type="button" disabled={busy} onClick={() => void more('ledger')}>
              More journal entries
            </button>
          )}
          <h3>Chain-event history</h3>
          {!events.length ? (
            <p>No chain events.</p>
          ) : (
            <ul>
              {events.map((event) => (
                <li key={event.id}>
                  {event.name}: block {event.blockNumber}, {event.canonical ? event.finality : 'ORPHANED'},
                  activation {event.activation}.{' '}
                  <a
                    href={`https://sepolia.basescan.org/tx/${event.transactionHash}`}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Inspect transaction
                  </a>
                </li>
              ))}
            </ul>
          )}
          {eventCursor && (
            <button type="button" disabled={busy} onClick={() => void more('settlement-events')}>
              More events
            </button>
          )}
          <p>
            There is no arbitrary balance edit or financial retry control. Unknown broadcasts, divergent
            observations and deeper reorganizations require documented operator investigation and the agreed
            approvals.
          </p>
        </>
      )}
    </section>
  );
}
