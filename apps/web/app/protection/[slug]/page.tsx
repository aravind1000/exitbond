import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import type { publicProof } from '../../../../../packages/domain/src/public-proof';
import { Brand } from '../../../components/brand';
import { ProofFreshness } from '../../../components/proof-freshness';
import { ScrollRegion } from '../../../components/scroll-region';
import { ThemeControl } from '../../../components/theme-control';
export const dynamic = 'force-dynamic';
export const metadata: Metadata = {
  title: 'Consented protection evidence | ExitBond',
  robots: { index: false, follow: false },
};
export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (!/^[A-Za-z0-9_-]{32}$/.test(slug)) notFound();
  const response = await fetch(
    (process.env.EXITBOND_API_ORIGIN ?? 'http://127.0.0.1:4310') + '/api/v1/public-proofs/' + slug,
    { cache: 'no-store', signal: AbortSignal.timeout(5000), redirect: 'error' },
  ).catch(() => null);
  if (response?.status === 404) notFound();
  if (!response?.ok)
    return (
      <main id="main" className="page-shell">
        <div className="auth-panel-header">
          <Brand />
          <ThemeControl />
        </div>
        <h1>Protection evidence is unavailable</h1>
        <p>
          No current coverage or funding assertion can be made from this page. Check the agreed contract
          independently; an application outage does not cancel its obligations.
        </p>
        <Link href={'/protection/' + slug}>Retry evidence lookup</Link>
      </main>
    );
  const proof = (await response.json()) as ReturnType<typeof publicProof>;
  return (
    <main id="main" className="page-shell">
      <div className="auth-panel-header">
        <Brand />
        <ThemeControl />
      </div>
      <p className="eyebrow">Customer-consented public evidence</p>
      <h1>{proof.label}</h1>
      <p className="lede">{proof.scopeSummary}</p>
      <p>Label and description above are customer-provided, not an independent statement of scope.</p>
      {proof.acceptedScope ? (
        <p>
          Accepted terms version {proof.acceptedScope.termsVersion}: {proof.acceptedScope.profile}, source{' '}
          {proof.acceptedScope.sourceVersion}; {proof.acceptedScope.bookCount} selected books,{' '}
          {proof.acceptedScope.pageCount} selected pages, {proof.acceptedScope.requiredObjectCount} mandatory
          objects. {proof.acceptedScope.capability}. Mandatory accepted exclusions are included below.
        </p>
      ) : (
        <p>Accepted scope metadata is unavailable; the description alone does not verify scope.</p>
      )}
      <p className="notice">
        {proof.state.replaceAll('_', ' ')}. This is an evidence summary, not an insurance,
        legal-enforceability or recovery guarantee.
      </p>
      <ProofFreshness refreshAfter={proof.refreshAfter} generatedAt={proof.generatedAt} />
      <section className="surface">
        <ScrollRegion label="Protection evidence dimensions">
          <table>
            <thead>
              <tr>
                <th>Dimension</th>
                <th>Observed state</th>
                <th>Basis</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>Agreement acceptance</td>
                <td>{proof.dimensions.acceptance}</td>
                <td>Authenticated acceptances recorded by ExitBond</td>
              </tr>
              <tr>
                <td>Financial allocation</td>
                <td>{proof.dimensions.funding}</td>
                <td>
                  Last-known allocation {proof.finalizedAllocation} {proof.asset} base units (6 decimals);
                  agreed cap {proof.reserveCap}. Current reserve evidence: {proof.reserves.state}.
                  Operator-indexed chain evidence, not a live wallet balance.
                </td>
              </tr>
              <tr>
                <td>Coverage dates</td>
                <td>{proof.dimensions.coverage}</td>
                <td>
                  {proof.coverageStart} to {proof.coverageEnd}, end exclusive. Notice deadline{' '}
                  {proof.noticeDeadline}.
                </td>
              </tr>
              <tr>
                <td>Snapshot availability</td>
                <td>{proof.dimensions.snapshot}</td>
                <td>{proof.snapshot?.createdAt ?? 'No available snapshot recorded'}</td>
              </tr>
              <tr>
                <td>Recovery verification</td>
                <td>
                  {proof.dimensions.recovery} · current health {proof.recoveryHealth}
                </td>
                <td>
                  Test completed {proof.snapshot?.completedAt ?? 'not recorded'}; expires{' '}
                  {proof.snapshot?.expiresAt ?? 'not recorded'}. A prior success does not hide a later failed
                  export.
                </td>
              </tr>
              <tr>
                <td>Workflow-open cases</td>
                <td>{proof.dimensions.workflowOpenCases ?? 'Unknown'}</td>
                <td>
                  Business-workflow count, not an on-chain liability count. FINAL means the decision/appeal
                  workflow is final, not that a payout was withdrawn.
                </td>
              </tr>
              <tr>
                <td>Canonical claim encumbrance</td>
                <td>{proof.dimensions.encumberedClaimUnits ?? 'Unknown'} base units</td>
                <td>Current finalized, reconciled reserve bucket; independent of workflow-open cases.</td>
              </tr>
              <tr>
                <td>Unwithdrawn payout credits</td>
                <td>{proof.dimensions.unwithdrawnPayoutCreditUnits ?? 'Unknown'} base units</td>
                <td>Beneficiary entitlement awaiting withdrawal, not necessarily unresolved adjudication.</td>
              </tr>
            </tbody>
          </table>
        </ScrollRegion>
      </section>
      {proof.reserves.lastKnown ? (
        <p>
          Last-known reserve reconciliation: block {proof.reserves.lastKnown.blockNumber}, hash{' '}
          {proof.reserves.lastKnown.blockHash}, observed {proof.reserves.lastKnown.observedAt}; canonical{' '}
          {String(proof.reserves.lastKnown.canonical)}. It is not a current assertion when evidence is stale
          or unknown.
        </p>
      ) : null}
      <h2>Exclusions</h2>
      <ul>
        {proof.exclusions.map((value) => (
          <li key={value}>{value}</li>
        ))}
      </ul>
      <h2>Verify independently</h2>
      {proof.chain ? (
        <div className="stack">
          <p>
            Network {proof.chain.chainId}
            {proof.chain.chainId === 31337
              ? ' - LOCAL SIMULATION with TESTUSDC; no real-money protection.'
              : ''}
            {proof.chain.chainId === 84532 ? ' — Base Sepolia testnet, not real-money protection.' : ''}
          </p>
          <dl>
            <dt>Escrow contract</dt>
            <dd className="mono">{proof.chain.contract}</dd>
            <dt>{proof.chain.chainId === 31337 ? 'Local test token' : 'Native network token'}</dt>
            <dd className="mono">{proof.chain.token}</dd>
            <dt>On-chain agreement reference</dt>
            <dd className="mono">{proof.chain.agreementReference}</dd>
            <dt>Last indexer observation</dt>
            <dd>{proof.chain.observedAt ?? 'Not observed'}</dd>
          </dl>
          <p>
            Use the independent settlement CLI with a separately trusted RPC. Check chain ID, bytecode, token,
            accepted terms and current buckets; this operator index may become stale or reorganize.
          </p>
        </div>
      ) : (
        <p>No reviewed chain binding is recorded. There is no independent funding proof available here.</p>
      )}
      <ul>
        {proof.limitations.map((value) => (
          <li key={value}>{value}</li>
        ))}
      </ul>
      <p>
        <Link href="/docs">Independent verification documentation</Link>
      </p>
      <p className="muted">
        Public descriptions were consented by the customer owner at {proof.consentedAt}. Source content,
        private identities, full terms, report tests and storage URLs are not published.
      </p>
    </main>
  );
}
