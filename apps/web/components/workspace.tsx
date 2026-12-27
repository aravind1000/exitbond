'use client';
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AgreementForm, type Membership } from './agreement-form';
import { AuditPanel } from './audit-panel';
import BillingPanel from './billing-panel';
import { Brand } from './brand';
import { ClaimsPanel } from './claims-panel';
import { ConnectionsPanel } from './connections-panel';
import FinanceOperationsPanel from './finance-operations-panel';
import { FinancialAssignmentsPanel, FinancialBindingPanel } from './financial-binding-panel';
import { MigrationsPanel } from './migrations-panel';
import { OrganizationOperations } from './organization-operations';
import { PublicProofPanel } from './public-proof-panel';
import { RecoveryPanel } from './recovery-panel';
import { ScrollRegion } from './scroll-region';
import { StandingDrillPanel } from './standing-drill-panel';
import { SupportPanel } from './support-panel';
import { ThemeControl } from './theme-control';
import { WalletPanel } from './wallet-panel';
import { WebhooksPanel } from './webhooks-panel';
import { WorkspaceNavigation } from './workspace-navigation';

type Me = {
  user: { id: string; email: string };
  memberships: Membership[];
  csrfToken: string | null;
  authentication: { method: string; mfa: boolean };
};
type Agreement = {
  id: string;
  vendorOrgId: string;
  customerOrgId: string;
  service: string;
  protectedAccount: string;
  terms: Record<string, unknown>;
  termsDigest: string;
  version: number;
  acceptance: string;
  financialStatus: string;
  currentFundingStatus: string;
  asset: 'USDC' | 'TESTUSDC';
  chainId: number;
  financialEnvironment: string;
  reserveCap: string;
  finalizedAllocation: string;
  recoveryStatus: string;
  coverageStart: string;
  coverageEnd: string;
  noticeDeadline: string;
  createdAt: string;
  revision: number;
  protectionState: string;
  acceptances: { organizationId: string; userId: string; acceptedAt: string; termsDigest: string }[];
};
type Organization = { id: string; name: string; kind: string; role: string; createdAt: string };
type List<T> = { items: T[]; nextCursor: string | null };
type Tab =
  | 'overview'
  | 'organizations'
  | 'agreements'
  | 'connections'
  | 'claims'
  | 'migrations'
  | 'wallets'
  | 'keys'
  | 'webhooks'
  | 'billing'
  | 'support'
  | 'audit'
  | 'sessions';
type Key = {
  id: string;
  name: string;
  scopes: string[];
  expires_at?: string;
  expiresAt?: string;
  revoked_at?: string;
  last_used_at?: string;
  created_at?: string;
};
type Session = {
  id: string;
  created_at: string;
  expires_at: string;
  user_agent: string;
  revoked_at?: string;
  mfa?: boolean;
};
const blankList = <T,>(): List<T> => ({ items: [], nextCursor: null });
const stamp = (value: string | undefined) =>
  value
    ? new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
    : 'Not recorded';
function usdc(value: string) {
  if (!/^\d+$/.test(value)) return 'Unavailable';
  const padded = value.padStart(7, '0');
  const whole = padded.slice(0, -6);
  const fraction = padded.slice(-6).replace(/0+$/, '');
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (fraction ? '.' + fraction : '');
}
function Chip({ value }: { value: string }) {
  return (
    <span
      className={
        'chip ' +
        (['UNFUNDED', 'NOT_RUN', 'DRAFT', 'STALE', 'QUEUED', 'BLOCKED'].includes(value)
          ? 'chip-warning'
          : ['FAILED', 'DEGRADED'].includes(value)
            ? 'chip-danger'
            : '')
      }
    >
      {value.replaceAll('_', ' ')}
    </span>
  );
}
function Empty({ title, body, children }: { title: string; body: string; children?: React.ReactNode }) {
  return (
    <div className="empty">
      <span className="empty-symbol" aria-hidden="true">
        ↗
      </span>
      <h3>{title}</h3>
      <p>{body}</p>
      {children}
    </div>
  );
}
export function Workspace() {
  const [me, setMe] = useState<Me | null>(null),
    [tab, setTab] = useState<Tab>('overview'),
    [busy, setBusy] = useState(false),
    [loading, setLoading] = useState(true),
    [message, setMessage] = useState(''),
    [error, setError] = useState('');
  const [organizations, setOrganizations] = useState<List<Organization>>(blankList),
    [agreements, setAgreements] = useState<List<Agreement>>(blankList),
    [keys, setKeys] = useState<List<Key>>(blankList),
    [sessions, setSessions] = useState<List<Session>>(blankList);
  const [selectedOrg, setSelectedOrg] = useState(''),
    [selected, setSelected] = useState<Agreement | null>(null),
    [creating, setCreating] = useState(false),
    [query, setQuery] = useState(''),
    [newKey, setNewKey] = useState(''),
    [refreshedAt, setRefreshedAt] = useState<string | null>(null);
  const pendingKeys = useRef(new Map<string, string>());
  const [walletAgreement, setWalletAgreement] = useState('');
  const sessionRef = useRef<Me | null>(null);
  const [navigationOpen, setNavigationOpen] = useState(false);
  const navigationTriggerRef = useRef<HTMLButtonElement>(null);
  const request = useCallback(async function request<T>(
    path: string,
    method = 'GET',
    body?: unknown,
  ): Promise<T> {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (method !== 'GET') {
      if (sessionRef.current?.csrfToken) headers['x-csrf-token'] = sessionRef.current.csrfToken;
      const identity = path + JSON.stringify(body ?? {});
      let key = pendingKeys.current.get(identity);
      if (!key) {
        key = crypto.randomUUID();
        pendingKeys.current.set(identity, key);
      }
      headers['Idempotency-Key'] = key;
    }
    const response = await fetch('/api/v1' + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store',
      credentials: 'same-origin',
    });
    if (response.status === 204) return undefined as T;
    const value = await response.json().catch(() => null);
    if (response.status === 401) {
      sessionRef.current = null;
      setMe(null);
      setOrganizations(blankList());
      setAgreements(blankList());
      setSelected(null);
      setNewKey('');
      pendingKeys.current.clear();
    }
    if (!response.ok)
      throw new Error(value?.error?.message || 'The request failed (' + response.status + '). Please retry.');
    return value as T;
  }, []);
  const reload = useCallback(async () => {
    setError('');
    setLoading(true);
    try {
      const profile = await request<Me>('/me');
      sessionRef.current = profile;
      setMe(profile);
      const [orgs, list] = await Promise.all([
        request<List<Organization>>('/organizations'),
        request<List<Agreement>>('/agreements'),
      ]);
      setOrganizations(orgs);
      setAgreements(list);
      setRefreshedAt(new Date().toISOString());
      setSelectedOrg((current) => current || profile.memberships[0]?.organizationId || '');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The workspace is unavailable.');
    } finally {
      setLoading(false);
    }
  }, [request]);
  useEffect(() => {
    void reload();
  }, [reload]);
  async function action(run: () => Promise<void>) {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await run();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The operation could not be completed.');
      throw e;
    } finally {
      setBusy(false);
    }
  }
  function safely(run: () => Promise<void>) {
    void action(run).catch(() => undefined);
  }
  async function go(next: Tab) {
    setTab(next);
    setCreating(false);
    setSelected(null);
    setQuery('');
    setNewKey('');
    setError('');
    if (next === 'keys') safely(async () => setKeys(await request<List<Key>>('/api-keys')));
    if (next === 'sessions') safely(async () => setSessions(await request<List<Session>>('/sessions')));
  }
  const selectedName = (id: string) => me?.memberships.find((m) => m.organizationId === id)?.name || id;
  const filtered = agreements.items.filter((a) =>
    (a.service + ' ' + a.protectedAccount).toLowerCase().includes(query.toLowerCase()),
  );
  const navigation: [Tab, string, string][] = [
    ['overview', 'Overview', '◫'],
    ['organizations', 'Organizations', '◇'],
    ['agreements', 'Agreements', '▤'],
    ['connections', 'Connections', '⇄'],
    ['claims', 'Claims & decisions', '◈'],
    ['migrations', 'Migrations', '⇄'],
    ['wallets', 'Wallets & reserves', '◇'],
    ['keys', 'API access', '⌘'],
    ['webhooks', 'Webhooks', '↗'],
    ['billing', 'Platform billing', '$'],
    ['support', 'Support & notifications', '?'],
    ['audit', 'Audit history', '≡'],
    ['sessions', 'Sessions', '◎'],
  ];
  const finalizedCount = agreements.items.filter((a) =>
    ['FINALIZED', 'LOCAL_FINALIZED'].includes(a.currentFundingStatus),
  ).length;
  if (!me)
    return (
      <main id="main">
        <div className="auth-panel">
          <div className="auth-panel-header">
            <Brand />
            <ThemeControl />
          </div>
          <h1>{loading ? 'Opening your workspace…' : 'Your continuity workspace'}</h1>
          <p>
            Sign in through your identity provider to access your organizations and agreements. A wallet does
            not grant access to private recovery data.
          </p>
          {error && (
            <p role="alert" className="notice error">
              {error}
            </p>
          )}
          <div className="button-row">
            <a className="button" href="/auth/login">
              Sign in securely ↗
            </a>
            <a className="button button-secondary" href="/auth/login?action=register">
              Create an account
            </a>
          </div>
          <p className="quiet">If identity is unavailable, access stays closed.</p>
          <Link className="text-link" href="/">
            Return to ExitBond
          </Link>
        </div>
      </main>
    );
  function table(list: Agreement[]) {
    return (
      <ScrollRegion label="Protected agreements">
        <table>
          <thead>
            <tr>
              <th>Protected account</th>
              <th>Terms</th>
              <th>Funding</th>
              <th>Recovery</th>
              <th>Coverage ends</th>
              <th>
                <span className="sr-only">Open agreement</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {list.map((a) => (
              <tr key={a.id}>
                <td>
                  <strong>{a.service}</strong>
                  <small>{a.protectedAccount}</small>
                </td>
                <td>
                  <Chip value={a.acceptance} />
                </td>
                <td>
                  <Chip value={a.currentFundingStatus} />
                  <small>
                    {usdc(a.finalizedAllocation)} / {usdc(a.reserveCap)} {a.asset} - {a.financialEnvironment}
                  </small>
                </td>
                <td>
                  <Chip value={a.recoveryStatus} />
                </td>
                <td>{stamp(a.coverageEnd)}</td>
                <td>
                  <button
                    className="inline-button"
                    type="button"
                    onClick={() =>
                      safely(async () => {
                        setSelected(await request<Agreement>('/agreements/' + a.id));
                        setTab('agreements');
                      })
                    }
                  >
                    Review <span className="sr-only">{a.service}</span> ↗
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollRegion>
    );
  }
  return (
    <div className="console-shell">
      <WorkspaceNavigation
        navigation={navigation}
        currentTab={tab}
        onNavigate={(next) => void go(next)}
        open={navigationOpen}
        onDismiss={() => setNavigationOpen(false)}
        triggerRef={navigationTriggerRef}
      />
      <div className="console-main">
        <header className="console-top">
          <div className="console-top-context">
            <p className="eyebrow">CONTINUITY CONTROL CENTER</p>
            <strong>{navigation.find((n) => n[0] === tab)?.[1]}</strong>
          </div>
          <div className="console-top-actions">
            <span className="account-email">{me.user.email}</span>
            <ThemeControl />
            <button
              ref={navigationTriggerRef}
              type="button"
              className="workspace-navigation-trigger"
              aria-label="Open workspace navigation"
              aria-haspopup="dialog"
              aria-expanded={navigationOpen}
              onClick={() => setNavigationOpen(true)}
            >
              <span aria-hidden="true">☰</span> Menu
            </button>
          </div>
        </header>
        <main id="main" className="workspace">
          <div className="workspace-heading">
            <div>
              <h1>
                {selected
                  ? 'Agreement review'
                  : creating
                    ? 'New agreement'
                    : navigation.find((n) => n[0] === tab)?.[1]}
              </h1>
              <p>
                {selected
                  ? 'Review each dimension before taking action.'
                  : refreshedAt
                    ? 'Data refreshed ' + stamp(refreshedAt)
                    : 'Authenticated organization data'}
              </p>
            </div>
            <button
              type="button"
              className="button button-secondary"
              disabled={busy || loading}
              onClick={() => void reload()}
            >
              {loading ? 'Refreshing…' : 'Refresh ↻'}
            </button>
          </div>
          {error && (
            <div role="alert" className="notice error">
              {error}
            </div>
          )}
          {message && (
            <div role="status" className="notice success">
              {message}
            </div>
          )}
          {!me.authentication.mfa && (
            <div className="notice">
              Sensitive changes require recent multi-factor authentication.{' '}
              <a className="text-link" href="/auth/login?stepUp=true">
                Verify your identity ↗
              </a>
            </div>
          )}
          {tab === 'overview' && (
            <>
              <section className="metrics" aria-label="Agreement metrics on this page">
                <div className="metric">
                  <span>Visible agreements</span>
                  <strong>{agreements.items.length}</strong>
                  <small>Current page only{agreements.nextCursor ? ' · more available' : ''}</small>
                </div>
                <div className="metric">
                  <span>Accepted terms</span>
                  <strong>{agreements.items.filter((a) => a.acceptance === 'ACCEPTED').length}</strong>
                  <small>Acceptance does not confirm funding</small>
                </div>
                <div className="metric">
                  <span>Finalized financial records</span>
                  <strong style={{ fontSize: 25 }}>{finalizedCount}</strong>
                  <small>
                    Includes explicitly labeled local simulations; no mixed-network monetary total
                  </small>
                </div>
                <div className="metric">
                  <span>Recovery verified</span>
                  <strong>{agreements.items.filter((a) => a.recoveryStatus === 'HEALTHY').length}</strong>
                  <small>Healthy records on this page</small>
                </div>
              </section>
              <section className="surface">
                <div className="surface-heading">
                  <h2>Your protected accounts</h2>
                  <button className="inline-button" type="button" onClick={() => void go('agreements')}>
                    View agreements →
                  </button>
                </div>
                {agreements.items.length ? (
                  table(agreements.items)
                ) : (
                  <Empty
                    title="Begin with a defined agreement"
                    body="Create a vendor organization, connect the customer’s separate organization, and record the recovery scope and financial terms."
                  >
                    <button className="button" onClick={() => void go('organizations')} type="button">
                      Set up an organization ↗
                    </button>
                  </Empty>
                )}
              </section>
              <div className="notice">
                No active protection is inferred from these counts. Accepted terms, finalized funding,
                coverage dates, snapshots, recovery freshness and open claims must each be verified.
              </div>
            </>
          )}
          {tab === 'organizations' && (
            <>
              <section className="surface">
                <div className="surface-heading">
                  <h2>Your organizations</h2>
                </div>
                {organizations.items.length ? (
                  <ScrollRegion label="Organizations">
                    <table>
                      <thead>
                        <tr>
                          <th>Organization</th>
                          <th>Type</th>
                          <th>Your role</th>
                          <th>Organization ID</th>
                        </tr>
                      </thead>
                      <tbody>
                        {organizations.items.map((o) => (
                          <tr key={o.id}>
                            <td>
                              <strong>{o.name}</strong>
                            </td>
                            <td>{o.kind}</td>
                            <td>{o.role.replaceAll('_', ' ')}</td>
                            <td className="mono">{o.id}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </ScrollRegion>
                ) : (
                  <Empty
                    title="No organizations yet"
                    body="Vendor and customer organizations remain separate, even when a person belongs to both."
                  />
                )}
              </section>
              <section className="surface">
                <div className="surface-heading">
                  <h2>Create an organization</h2>
                </div>
                <form
                  className="surface-body fields"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const data = new FormData(event.currentTarget);
                    safely(async () => {
                      await request('/organizations', 'POST', {
                        name: data.get('name'),
                        kind: data.get('kind'),
                      });
                      await reload();
                      setMessage('Organization created. You are its owner.');
                    });
                  }}
                >
                  <div className="field-row">
                    <label>
                      Name
                      <input name="name" required minLength={2} maxLength={160} />
                    </label>
                    <label>
                      Organization type
                      <select name="kind">
                        <option value="VENDOR">Vendor</option>
                        <option value="CUSTOMER">Customer</option>
                      </select>
                    </label>
                  </div>
                  <button className="button" type="submit" disabled={busy}>
                    Create organization
                  </button>
                </form>
              </section>
              {organizations.nextCursor && (
                <button
                  className="button button-secondary"
                  type="button"
                  onClick={() =>
                    safely(async () => {
                      const next = await request<List<Organization>>(
                        '/organizations?cursor=' + organizations.nextCursor,
                      );
                      setOrganizations({
                        items: [...organizations.items, ...next.items],
                        nextCursor: next.nextCursor,
                      });
                    })
                  }
                >
                  Load more organizations
                </button>
              )}
              <OrganizationOperations
                memberships={me.memberships}
                userId={me.user.id}
                request={request}
                onRefresh={reload}
              />
            </>
          )}
          {tab === 'connections' && (
            <section className="surface">
              <div className="surface-body fields">
                <label>
                  Organization
                  <select value={selectedOrg} onChange={(event) => setSelectedOrg(event.target.value)}>
                    <option value="">Choose your organization</option>
                    {me.memberships.map((m) => (
                      <option value={m.organizationId} key={m.organizationId}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                </label>
                {selectedOrg && me.csrfToken ? (
                  <ConnectionsPanel
                    key={selectedOrg}
                    organizationId={selectedOrg}
                    agreements={agreements.items}
                    csrfToken={me.csrfToken}
                  />
                ) : (
                  <p>
                    Select your organization to manage scoped source and customer-owned storage connections.
                  </p>
                )}
              </div>
            </section>
          )}
          {tab === 'claims' && (
            <ClaimsPanel
              request={request}
              userId={me.user.id}
              memberships={me.memberships}
              agreements={agreements.items}
            />
          )}
          {tab === 'migrations' && (
            <MigrationsPanel request={request} userId={me.user.id} memberships={me.memberships} />
          )}
          {tab === 'wallets' && (
            <>
              {me.csrfToken && <FinancialAssignmentsPanel csrfToken={me.csrfToken} />}
              <section className="surface">
                <div className="surface-heading">
                  <h2>Wallet ownership & reserve transactions</h2>
                </div>
                <div className="surface-body fields wallet-controls">
                  <label>
                    Organization
                    <select
                      value={selectedOrg}
                      onChange={(event) => {
                        setSelectedOrg(event.target.value);
                        setWalletAgreement('');
                      }}
                    >
                      <option value="">Choose your organization</option>
                      {me.memberships.map((m) => (
                        <option value={m.organizationId} key={m.organizationId}>
                          {m.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Agreement
                    <select
                      value={walletAgreement}
                      onChange={(event) => setWalletAgreement(event.target.value)}
                    >
                      <option value="">Connect and prove wallet ownership first</option>
                      {agreements.items
                        .filter((a) => [a.vendorOrgId, a.customerOrgId].includes(selectedOrg))
                        .map((a) => (
                          <option value={a.id} key={a.id}>
                            {a.service} · {a.protectedAccount}
                          </option>
                        ))}
                    </select>
                  </label>
                  {walletAgreement && me.csrfToken ? (
                    <FinancialBindingPanel agreementId={walletAgreement} csrfToken={me.csrfToken} />
                  ) : selectedOrg && me.csrfToken ? (
                    <WalletPanel
                      key={selectedOrg + '|' + walletAgreement}
                      organizationId={selectedOrg}
                      agreementId={walletAgreement || undefined}
                      csrfToken={me.csrfToken}
                      onObservation={() => void reload()}
                    />
                  ) : (
                    <p>
                      Select a current organization membership. Wallet possession never grants private
                      organization access.
                    </p>
                  )}
                </div>
              </section>
            </>
          )}
          {tab === 'agreements' && !selected && !creating && (
            <section className="surface">
              <div className="surface-heading">
                <h2>Agreements</h2>
                <button className="button button-small" type="button" onClick={() => setCreating(true)}>
                  New agreement +
                </button>
              </div>
              <div className="toolbar">
                <label className="sr-only" htmlFor="agreement-filter">
                  Filter loaded agreements
                </label>
                <input
                  id="agreement-filter"
                  placeholder="Filter service or account…"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                <span className="quiet">Filters loaded records only</span>
              </div>
              {filtered.length ? (
                table(filtered)
              ) : (
                <Empty
                  title={query ? 'No matching accounts' : 'No agreements yet'}
                  body={
                    query
                      ? 'Try a different filter or load more records.'
                      : 'Create a draft with an exact scope. Both parties must independently review and accept the same terms version.'
                  }
                />
              )}
              <div className="pagination">
                <span className="quiet">{agreements.items.length} loaded</span>
                {agreements.nextCursor && (
                  <button
                    className="button button-small button-secondary"
                    type="button"
                    onClick={() =>
                      safely(async () => {
                        const next = await request<List<Agreement>>(
                          '/agreements?cursor=' + agreements.nextCursor,
                        );
                        setAgreements({
                          items: [...agreements.items, ...next.items],
                          nextCursor: next.nextCursor,
                        });
                      })
                    }
                  >
                    Load more
                  </button>
                )}
              </div>
            </section>
          )}
          {tab === 'agreements' && creating && (
            <AgreementForm
              memberships={me.memberships}
              busy={busy}
              onCancel={() => setCreating(false)}
              onSave={(body) =>
                action(async () => {
                  await request('/relationships', 'POST', {
                    vendorOrgId: body.vendorOrgId,
                    customerOrgId: body.customerOrgId,
                  });
                  const created = await request<Agreement>('/agreements', 'POST', body);
                  setCreating(false);
                  setSelected(created);
                  await reload();
                  setMessage(
                    'Draft saved. It does not authorize wallet spending or create funded protection.',
                  );
                })
              }
            />
          )}
          {tab === 'agreements' && selected && (
            <>
              <button className="inline-button" type="button" onClick={() => setSelected(null)}>
                ← All agreements
              </button>
              <section className="surface">
                <div className="surface-heading">
                  <div>
                    <h2>
                      {selected.service} · {selected.protectedAccount}
                    </h2>
                    <span className="mono">{selected.id}</span>
                  </div>
                  <Chip value={selected.acceptance} />
                </div>
                <div className="surface-body">
                  <dl className="detail-grid">
                    <div>
                      <dt>Vendor</dt>
                      <dd>{selectedName(selected.vendorOrgId)}</dd>
                    </div>
                    <div>
                      <dt>Customer</dt>
                      <dd>{selectedName(selected.customerOrgId)}</dd>
                    </div>
                    <div>
                      <dt>Terms version</dt>
                      <dd>
                        {String(selected.terms.termsVersion)} · revision {selected.version}
                      </dd>
                    </div>
                    <div>
                      <dt>Funding · finalized allocation</dt>
                      <dd>
                        <Chip value={selected.currentFundingStatus} />
                        <small>
                          Last indexed status: {selected.financialStatus}; stored amounts remain historical
                          when current evidence is stale.
                        </small>
                        <br />
                        {usdc(selected.finalizedAllocation)} / {usdc(selected.reserveCap)} {selected.asset} -{' '}
                        {selected.financialEnvironment}
                      </dd>
                    </div>
                    <div>
                      <dt>Coverage interval</dt>
                      <dd>
                        {stamp(selected.coverageStart)}
                        <br />
                        to {stamp(selected.coverageEnd)} (exclusive)
                      </dd>
                    </div>
                    <div>
                      <dt>Last notice · inclusive</dt>
                      <dd>{stamp(selected.noticeDeadline)}</dd>
                    </div>
                    <div>
                      <dt>Recovery health</dt>
                      <dd>
                        <Chip value={selected.recoveryStatus} />
                      </dd>
                    </div>
                    <div>
                      <dt>Snapshot availability</dt>
                      <dd>Not yet verified in this view</dd>
                    </div>
                    <div>
                      <dt>Outstanding claims</dt>
                      <dd>Claim index not available</dd>
                    </div>
                  </dl>
                  <p className="muted" style={{ marginTop: 20 }}>
                    Terms digest
                  </p>
                  <p className="mono">{selected.termsDigest}</p>
                  <details>
                    <summary className="text-link">Inspect exact versioned terms</summary>
                    <pre>{JSON.stringify(selected.terms, null, 2)}</pre>
                  </details>
                  <h3 style={{ fontSize: 16, marginTop: 25 }}>Acceptance evidence</h3>
                  {selected.acceptances.length ? (
                    <ul>
                      {selected.acceptances.map((a) => (
                        <li className="muted" key={a.organizationId}>
                          {selectedName(a.organizationId)} · {stamp(a.acceptedAt)} · signatory {a.userId}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="muted">Neither party has accepted this version.</p>
                  )}
                  {selected.acceptance !== 'ACCEPTED' && (
                    <form
                      className="fields"
                      onSubmit={(event) => {
                        event.preventDefault();
                        const data = new FormData(event.currentTarget);
                        safely(async () => {
                          const updated = await request<Agreement>(
                            '/agreements/' + selected.id + '/accept',
                            'POST',
                            { organizationId: data.get('organizationId'), termsDigest: selected.termsDigest },
                          );
                          setSelected(updated);
                          await reload();
                          setMessage(
                            'Acceptance recorded for this exact draft version. No finalized funding is implied.',
                          );
                        });
                      }}
                    >
                      <label>
                        Accept on behalf of
                        <select name="organizationId" required>
                          <option value="">Select an authorized signatory organization</option>
                          {me.memberships
                            .filter(
                              (m) =>
                                [selected.vendorOrgId, selected.customerOrgId].includes(m.organizationId) &&
                                ['vendor_owner', 'customer_owner'].includes(m.role) &&
                                !selected.acceptances.some((a) => a.organizationId === m.organizationId),
                            )
                            .map((m) => (
                              <option key={m.organizationId} value={m.organizationId}>
                                {m.name}
                              </option>
                            ))}
                        </select>
                      </label>
                      <label style={{ display: 'flex', alignItems: 'flex-start', fontWeight: 400 }}>
                        <input type="checkbox" required style={{ width: 18, minHeight: 18, marginTop: 4 }} />I
                        reviewed the exact scope, exclusions, deadlines, beneficiary and reviewer rules above.
                        I understand this development acceptance is not approved live legal coverage.
                      </label>
                      <button className="button" type="submit" disabled={busy}>
                        Accept this terms digest
                      </button>
                    </form>
                  )}
                </div>
              </section>
              <section className="surface">
                <div className="surface-body">
                  {me.csrfToken ? (
                    <>
                      <RecoveryPanel agreementId={selected.id} csrfToken={me.csrfToken} />
                      <StandingDrillPanel agreement={selected} csrfToken={me.csrfToken} />
                    </>
                  ) : (
                    <p>A server session is required for recovery commands.</p>
                  )}
                </div>
              </section>
              <section className="surface">
                <div className="surface-body">
                  <FinanceOperationsPanel agreementId={selected.id} />
                  {me.csrfToken && (
                    <FinancialBindingPanel agreementId={selected.id} csrfToken={me.csrfToken} />
                  )}
                </div>
              </section>
            </>
          )}
          {tab === 'agreements' && selected && me.csrfToken && (
            <PublicProofPanel
              key={selected.id}
              agreementId={selected.id}
              termsDigest={selected.termsDigest}
              csrfToken={me.csrfToken}
              isCustomerOwner={me.memberships.some(
                (m) => m.organizationId === selected.customerOrgId && m.role === 'customer_owner',
              )}
            />
          )}
          {tab === 'support' && (
            <section className="surface">
              <div className="surface-body fields">
                <label>
                  Support organization
                  <select value={selectedOrg} onChange={(event) => setSelectedOrg(event.target.value)}>
                    <option value="">All authorized / assigned cases</option>
                    {me.memberships.map((m) => (
                      <option key={m.organizationId} value={m.organizationId}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                </label>
                {me.csrfToken ? (
                  <SupportPanel organizationId={selectedOrg || undefined} csrfToken={me.csrfToken} />
                ) : (
                  <p>Use a server login session to access private support.</p>
                )}
              </div>
            </section>
          )}
          {tab === 'billing' && (
            <section className="surface">
              <div className="surface-body fields">
                <label>
                  Billing organization
                  <select value={selectedOrg} onChange={(event) => setSelectedOrg(event.target.value)}>
                    <option value="">Choose your organization</option>
                    {me.memberships.map((m) => (
                      <option value={m.organizationId} key={m.organizationId}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                </label>
                {selectedOrg && me.csrfToken ? (
                  <BillingPanel key={selectedOrg} organizationId={selectedOrg} csrfToken={me.csrfToken} />
                ) : (
                  <p>Select your organization. Platform fees and protected customer reserves are separate.</p>
                )}
              </div>
            </section>
          )}
          {tab === 'webhooks' && (
            <section className="surface">
              <div className="surface-body fields">
                <label>
                  Organization
                  <select value={selectedOrg} onChange={(event) => setSelectedOrg(event.target.value)}>
                    <option value="">Choose your organization</option>
                    {me.memberships.map((m) => (
                      <option value={m.organizationId} key={m.organizationId}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                </label>
                {selectedOrg && me.csrfToken ? (
                  <WebhooksPanel key={selectedOrg} organizationId={selectedOrg} csrfToken={me.csrfToken} />
                ) : (
                  <p>Select your organization to manage signed event delivery.</p>
                )}
              </div>
            </section>
          )}
          {tab === 'keys' && (
            <>
              <section className="surface">
                <div className="surface-heading">
                  <h2>Scoped API keys</h2>
                </div>
                {keys.items.length ? (
                  <ScrollRegion label="Scoped API keys">
                    <table>
                      <thead>
                        <tr>
                          <th>Name</th>
                          <th>Scopes</th>
                          <th>Expires</th>
                          <th>Last used</th>
                          <th>Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {keys.items.map((k) => (
                          <tr key={k.id}>
                            <td>{k.name}</td>
                            <td>{k.scopes.join(', ')}</td>
                            <td>{stamp(k.expiresAt || k.expires_at)}</td>
                            <td>{stamp(k.last_used_at)}</td>
                            <td>
                              {k.revoked_at ? (
                                'Revoked'
                              ) : (
                                <button
                                  className="inline-button"
                                  type="button"
                                  onClick={() => {
                                    if (
                                      window.confirm(
                                        'Revoke this API key immediately? Clients using it will lose access.',
                                      )
                                    )
                                      safely(async () => {
                                        await request('/api-keys/' + k.id, 'DELETE');
                                        setKeys(await request<List<Key>>('/api-keys'));
                                        setMessage('Key revoked.');
                                      });
                                  }}
                                >
                                  Revoke
                                </button>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </ScrollRegion>
                ) : (
                  <Empty
                    title="No API keys"
                    body="Create a short-lived, scoped key for your integration. API keys never authorize wallet spending."
                  />
                )}
              </section>
              <section className="surface">
                <div className="surface-heading">
                  <h2>Create a scoped key</h2>
                </div>
                <form
                  className="surface-body fields"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const data = new FormData(event.currentTarget);
                    safely(async () => {
                      const result = await request<{ token: string }>('/api-keys', 'POST', {
                        organizationId: data.get('organizationId'),
                        name: data.get('name'),
                        scopes: data.getAll('scopes'),
                        expiresAt: new Date(String(data.get('expiresAt'))).toISOString(),
                      });
                      setNewKey(result.token);
                      setKeys(await request<List<Key>>('/api-keys'));
                      setMessage('Copy the new key now. It will not be shown again.');
                    });
                  }}
                >
                  <label>
                    Organization
                    <select name="organizationId" required>
                      <option value="">Select organization</option>
                      {me.memberships
                        .filter((m) => ['vendor_owner', 'vendor_admin', 'customer_owner'].includes(m.role))
                        .map((m) => (
                          <option key={m.organizationId} value={m.organizationId}>
                            {m.name}
                          </option>
                        ))}
                    </select>
                  </label>
                  <div className="field-row">
                    <label>
                      Key name
                      <input name="name" required minLength={2} maxLength={100} />
                    </label>
                    <label>
                      Expires at (local time)
                      <input name="expiresAt" type="datetime-local" required />
                    </label>
                  </div>
                  <fieldset className="form-section">
                    <legend>Allowed actions</legend>
                    {[
                      'agreements:read',
                      'agreements:write',
                      'recovery:read',
                      'recovery:write',
                      'audit:read',
                    ].map((scope) => (
                      <label
                        key={scope}
                        style={{ display: 'flex', gap: 10, alignItems: 'center', marginBottom: 7 }}
                      >
                        <input
                          type="checkbox"
                          name="scopes"
                          value={scope}
                          style={{ width: 17, minHeight: 17 }}
                        />
                        {scope}
                      </label>
                    ))}
                  </fieldset>
                  <button className="button" disabled={busy} type="submit">
                    Create API key
                  </button>
                  {newKey && (
                    <label>
                      One-time API key
                      <input
                        readOnly
                        value={newKey}
                        className="mono"
                        autoComplete="off"
                        onFocus={(e) => e.target.select()}
                      />
                      <span className="quiet">
                        Store this in your secret manager. Do not paste it into logs or support messages.
                      </span>
                    </label>
                  )}
                </form>
              </section>
            </>
          )}
          {tab === 'audit' && <AuditPanel key={me.user.id} memberships={me.memberships} />}
          {tab === 'sessions' && (
            <section className="surface">
              <div className="surface-heading">
                <h2>Signed-in sessions</h2>
                <a className="text-link" href="/auth/account">
                  Identity account settings ↗
                </a>
              </div>
              {sessions.items.length ? (
                <ScrollRegion label="Signed-in sessions">
                  <table>
                    <thead>
                      <tr>
                        <th>Device</th>
                        <th>Created</th>
                        <th>Expires</th>
                        <th>Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sessions.items.map((s) => (
                        <tr key={s.id}>
                          <td style={{ whiteSpace: 'normal', maxWidth: 300 }}>
                            {s.user_agent || 'Device details unavailable'}
                          </td>
                          <td>{stamp(s.created_at)}</td>
                          <td>{stamp(s.expires_at)}</td>
                          <td>
                            {s.revoked_at ? (
                              'Revoked'
                            ) : (
                              <button
                                className="inline-button"
                                type="button"
                                onClick={() => {
                                  if (
                                    window.confirm(
                                      'Revoke this session immediately? If this is your current session, you will need to sign in again.',
                                    )
                                  )
                                    safely(async () => {
                                      await request('/sessions/' + s.id, 'DELETE');
                                      setSessions(await request<List<Session>>('/sessions'));
                                      setMessage('Session revoked.');
                                    });
                                }}
                              >
                                Revoke
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </ScrollRegion>
              ) : (
                <Empty
                  title="No active session records"
                  body="Refresh or sign in again to view current device sessions."
                />
              )}
              <div className="surface-body">
                <button
                  className="button button-secondary"
                  type="button"
                  onClick={() =>
                    safely(async () => {
                      const response = await fetch('/auth/logout', {
                        method: 'POST',
                        headers: { 'x-csrf-token': me.csrfToken || '' },
                        credentials: 'same-origin',
                      });
                      if (!response.ok) throw new Error('Logout failed. Retry or revoke this session.');
                      setMe(null);
                      setMessage('');
                      setError('');
                    })
                  }
                >
                  Sign out of this session
                </button>
              </div>
            </section>
          )}
        </main>
      </div>
    </div>
  );
}
