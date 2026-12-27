'use client';
import { useCallback, useEffect, useState } from 'react';
import type { Membership } from './agreement-form';
import { MigrationSourcePanel } from './migration-source-panel';
import type { ConsoleRequest } from './organization-operations';
import { ScrollRegion } from './scroll-region';

type Page<T> = { items: T[]; nextCursor: string | null };
type Migration = {
  id: string;
  claimId: string;
  customerId: string;
  providerId?: string;
  state: string;
  revision: number;
  allowedObjectIds: string[];
  approvedBudgetUnits: string;
  spentUnits: string;
  grant?: { objectIds: string[]; expiresAt: number; revokedAt?: number };
  proposal?: { scopeDigest: string; amountUnits: string; submittedBy: string };
  deliveryDigest?: string;
  disputeDigest?: string;
  reviewedAmountUnits?: string;
  paymentApprovedBy?: string;
  paymentTransaction?: string;
  capabilities?: { manage: boolean; deliver: boolean; review: boolean; pay: boolean };
};
type Claim = {
  id: string;
  state: string;
  agreementId: string;
  decision?: { amountUnits: string };
  reviewer: string;
  decisionApprover: string;
};
type Provider = { id: string; name: string };
const ids = (value: FormDataEntryValue | null) =>
  String(value ?? '')
    .split(/[\r\n,]+/)
    .map((v) => v.trim())
    .filter(Boolean);
export function MigrationsPanel({
  request,
  memberships,
  userId,
}: {
  request: ConsoleRequest;
  memberships: Membership[];
  userId: string;
}) {
  const [list, setList] = useState<Page<Migration>>({ items: [], nextCursor: null }),
    [claims, setClaims] = useState<Claim[]>([]),
    [providers, setProviders] = useState<Provider[]>([]),
    [selected, setSelected] = useState<Migration | null>(null);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [message, setMessage] = useState(''),
    [loading, setLoading] = useState(true);
  const load = useCallback(async () => {
    const [requests, cases, directory] = await Promise.all([
      request<Page<Migration>>('/migrations'),
      request<Page<Claim>>('/claims'),
      request<Page<Provider>>('/migration-providers'),
    ]);
    setList(requests);
    setClaims(cases.items);
    setProviders(directory.items);
  }, [request]);
  useEffect(() => {
    void load()
      .catch((e) => setError(e instanceof Error ? e.message : 'Migrations unavailable'))
      .finally(() => setLoading(false));
  }, [load]);
  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The action failed. Refresh before retrying.');
    } finally {
      setBusy(false);
    }
  }
  async function open(id: string) {
    setSelected(await request<Migration>('/migrations/' + id));
  }
  // Capabilities come from the current migration assignment, not the parent claim's primary reviewer.
  const owner = selected?.capabilities?.manage === true,
    provider = selected?.capabilities?.deliver === true,
    reviewer = selected?.capabilities?.review === true,
    approver = selected?.capabilities?.pay === true;
  const actions: Array<{
    type: string;
    label: string;
    fields?: Array<{ name: string; label: string; type?: string }>;
    confirm?: string;
  }> = [];
  if (selected) {
    if (owner && selected.state === 'REQUESTED')
      actions.push({
        type: 'NOMINATE',
        label: 'Nominate controlled provider',
        fields: [{ name: 'providerId', label: 'Approved provider', type: 'provider' }],
      });
    if (owner && selected.state === 'NOMINATED')
      actions.push({
        type: 'GRANT',
        label: 'Grant scoped, expiring access',
        fields: [
          { name: 'objectIds', label: 'Exact permitted object IDs (one per line)', type: 'objects' },
          { name: 'expiresAt', label: 'Grant expires (local timezone)', type: 'datetime-local' },
        ],
      });
    // Assigned provider authority is not organization membership; the server validates controlled assignment.
    if (provider && selected.state === 'ACCESS_GRANTED')
      actions.push({
        type: 'PROPOSE',
        label: 'Submit provider proposal',
        fields: [
          { name: 'scopeDigest', label: 'Proposal document SHA-256 digest' },
          { name: 'amountUnits', label: 'Proposal amount in agreed asset base units' },
        ],
      });
    if (owner && selected.state === 'PROPOSED')
      actions.push({
        type: 'ACCEPT',
        label: 'Accept the exact proposal',
        confirm:
          'Accept this provider, scoped work and exact proposed budget? This does not grant additional source access.',
      });
    if (provider && selected.state === 'ACCEPTED')
      actions.push({
        type: 'DELIVER',
        label: 'Record delivery commitment',
        fields: [{ name: 'deliveryDigest', label: 'Customer-delivered package SHA-256 digest' }],
      });
    if (owner && selected.state === 'DELIVERED')
      actions.push({
        type: 'REVIEW',
        label: 'Record customer delivery review',
        fields: [{ name: 'amountUnits', label: 'Accepted invoice amount in agreed asset base units' }],
      });
    if (owner && ['DELIVERED', 'REVIEWED'].includes(selected.state))
      actions.push({
        type: 'DISPUTE',
        label: 'Dispute delivery',
        fields: [{ name: 'reasonDigest', label: 'Private reason evidence SHA-256 digest' }],
      });
    if (reviewer && selected.state === 'DISPUTED')
      actions.push({
        type: 'RESOLVE_DISPUTE',
        label: 'Resolve delivery dispute',
        fields: [
          { name: 'reasonDigest', label: 'Reasoned decision SHA-256 digest' },
          { name: 'amountUnits', label: 'Permitted invoice amount in agreed asset base units' },
        ],
      });
    if (approver && selected.state === 'REVIEWED')
      actions.push({
        type: 'AUTHORIZE_PAYMENT',
        label: 'Independently authorize payment',
        confirm:
          'Authorize only this reviewed amount? This does not sign a wallet transaction or mark the provider paid.',
      });
    if (owner && selected.grant && !selected.grant.revokedAt)
      actions.push({
        type: 'REVOKE_ACCESS',
        label: 'Revoke provider access',
        confirm:
          'Immediately revoke this grant? Existing payment obligations are not cancelled by revocation.',
      });
    if (owner && ['REQUESTED', 'NOMINATED', 'ACCESS_GRANTED', 'PROPOSED'].includes(selected.state))
      actions.push({
        type: 'CANCEL',
        label: 'Cancel migration request',
        confirm: 'Cancel this pre-acceptance request and revoke its grant?',
      });
  }
  return (
    <div className="fields">
      <div className="notice">
        Controlled provider workflow, not an open marketplace. Grants never expose customer master keys.
        Payment authorization is separate from a finalized payment. Customer-held tooling can prepare a scoped
        source package; source receipt is not provider work delivery or payment. Those remaining delivery and
        settlement requirements stay release-blocked.
      </div>
      {error && (
        <p className="notice error" role="alert">
          {error}
        </p>
      )}
      {message && (
        <p className="notice success" role="status">
          {message}
        </p>
      )}
      {!selected ? (
        <>
          <section className="surface">
            <div className="surface-heading">
              <h2>Migration requests</h2>
              <button
                className="button button-secondary"
                disabled={busy}
                type="button"
                onClick={() => void run(load)}
              >
                Refresh migrations
              </button>
            </div>
            <div className="surface-body">
              {loading ? (
                <p role="status">Loading requests…</p>
              ) : list.items.length ? (
                <ScrollRegion label="Authorized migration requests">
                  <table>
                    <thead>
                      <tr>
                        <th>Request</th>
                        <th>State</th>
                        <th>Budget (agreed asset base units)</th>
                        <th>Finalized spent</th>
                        <th>Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {list.items.map((item) => (
                        <tr key={item.id}>
                          <td className="mono">{item.id}</td>
                          <td>{item.state.replaceAll('_', ' ')}</td>
                          <td>{item.approvedBudgetUnits}</td>
                          <td>{item.spentUnits}</td>
                          <td>
                            <button
                              className="inline-button"
                              disabled={busy}
                              type="button"
                              onClick={() => void run(() => open(item.id))}
                            >
                              Open migration
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </ScrollRegion>
              ) : (
                <p>No migration requests you are authorized to access.</p>
              )}
              {list.nextCursor && (
                <button
                  className="button button-secondary"
                  disabled={busy}
                  type="button"
                  onClick={() =>
                    void run(async () => {
                      const next = await request<Page<Migration>>('/migrations?cursor=' + list.nextCursor);
                      setList({ items: [...list.items, ...next.items], nextCursor: next.nextCursor });
                    })
                  }
                >
                  Load more migrations
                </button>
              )}
            </div>
          </section>
          {memberships.some((m) => m.role === 'customer_owner') && (
            <section className="surface">
              <div className="surface-heading">
                <h2>Request migration support</h2>
              </div>
              <form
                className="surface-body fields"
                onSubmit={(event) => {
                  event.preventDefault();
                  const form = new FormData(event.currentTarget);
                  void run(async () => {
                    const item = await request<Migration>('/migrations', 'POST', {
                      claimId: form.get('claimId'),
                      allowedObjectIds: ids(form.get('objectIds')),
                      budgetUnits: form.get('budgetUnits'),
                    });
                    setSelected(item);
                    await load();
                    setMessage('Request created within the approved claim scope and budget.');
                  });
                }}
              >
                <label>
                  Final approved claim
                  <select name="claimId" required>
                    <option value="">Choose a finalized business decision</option>
                    {claims
                      .filter((c) => c.state === 'FINAL' && BigInt(c.decision?.amountUnits ?? '0') > 0n)
                      .map((c) => (
                        <option value={c.id} key={c.id}>
                          {c.id} · {c.decision?.amountUnits} base units
                        </option>
                      ))}
                  </select>
                </label>
                <label>
                  Allowed recovery object IDs (one per line)
                  <textarea name="objectIds" required />
                </label>
                <label>
                  Budget (agreed asset integer base units)
                  <input name="budgetUnits" required pattern="[1-9][0-9]{0,77}" inputMode="numeric" />
                </label>
                <button className="button" type="submit" disabled={busy}>
                  Create migration request
                </button>
              </form>
            </section>
          )}
        </>
      ) : (
        <>
          <button className="inline-button" type="button" onClick={() => setSelected(null)}>
            ← All migration requests
          </button>
          <section className="surface">
            <div className="surface-heading">
              <h2>
                Migration <span className="mono">{selected.id}</span>
              </h2>
              <button
                className="button button-secondary"
                type="button"
                disabled={busy}
                onClick={() => void run(() => open(selected.id))}
              >
                Refresh request
              </button>
            </div>
            <div className="surface-body fields">
              <div className="metrics">
                <div className="metric">
                  <span>Workflow</span>
                  <strong style={{ fontSize: 22 }}>{selected.state.replaceAll('_', ' ')}</strong>
                  <small>Revision {selected.revision}</small>
                </div>
                <div className="metric">
                  <span>Approved budget</span>
                  <strong style={{ fontSize: 22 }}>{selected.approvedBudgetUnits}</strong>
                  <small>Agreed asset integer base units; inspect the claim network</small>
                </div>
                <div className="metric">
                  <span>Finalized spent</span>
                  <strong style={{ fontSize: 22 }}>{selected.spentUnits}</strong>
                  <small>Not inferred from approval</small>
                </div>
              </div>
              <dl>
                <dt>Provider</dt>
                <dd>
                  {providers.find((p) => p.id === selected.providerId)?.name ??
                    selected.providerId ??
                    'Not nominated'}
                </dd>
                <dt>Permitted objects</dt>
                <dd className="mono">{selected.allowedObjectIds.join(', ')}</dd>
                <dt>Grant</dt>
                <dd>
                  {selected.grant
                    ? selected.grant.revokedAt
                      ? 'Revoked at ' + new Date(selected.grant.revokedAt).toLocaleString()
                      : Date.now() >= selected.grant.expiresAt
                        ? 'Expired'
                        : 'Expires ' + new Date(selected.grant.expiresAt).toLocaleString()
                    : 'Not granted'}
                </dd>
                <dt>Proposal</dt>
                <dd>
                  {selected.proposal
                    ? selected.proposal.amountUnits + ' base units · ' + selected.proposal.scopeDigest
                    : 'Not proposed'}
                </dd>
                <dt>Delivery commitment</dt>
                <dd className="mono">{selected.deliveryDigest ?? 'Not delivered'}</dd>
                <dt>Reviewed invoice</dt>
                <dd>{selected.reviewedAmountUnits ?? 'Not reviewed'}</dd>
              </dl>
              {selected.state === 'PAYMENT_AUTHORIZED' && (
                <div className="notice">
                  Payment is authorized but has not been executed or finalized. No payment confirmation is
                  available from this record.
                </div>
              )}
            </div>
          </section>
          {(owner || provider) && selected.grant && (
            <MigrationSourcePanel
              key={`${userId}:${selected.id}:${selected.revision}`}
              request={request}
              migrationId={selected.id}
              revision={selected.revision}
              canManage={owner}
              canDeliver={provider}
            />
          )}
          {actions.length > 0 && (
            <section className="surface">
              <div className="surface-heading">
                <h2>Workflow actions</h2>
              </div>
              <div className="surface-body fields">
                {actions.map((action) => (
                  <form
                    key={action.type}
                    className="fields"
                    onSubmit={(event) => {
                      event.preventDefault();
                      const form = new FormData(event.currentTarget);
                      if (action.confirm && !window.confirm(action.confirm)) return;
                      void run(async () => {
                        const command: Record<string, unknown> = { type: action.type };
                        for (const field of action.fields ?? [])
                          command[field.name] =
                            field.type === 'objects'
                              ? ids(form.get(field.name))
                              : field.type === 'datetime-local'
                                ? new Date(String(form.get(field.name))).toISOString()
                                : String(form.get(field.name));
                        await request('/migrations/' + selected.id + '/commands', 'POST', {
                          expectedRevision: selected.revision,
                          command,
                        });
                        await open(selected.id);
                        await load();
                        setMessage(
                          'Workflow transition recorded with current authorization and revision checks.',
                        );
                      });
                    }}
                  >
                    <h3>{action.label}</h3>
                    {action.fields?.map((field) => (
                      <label key={field.name} htmlFor={action.type + '-' + field.name}>
                        {field.label}
                        {field.type === 'provider' ? (
                          <select id={action.type + '-' + field.name} name={field.name} required>
                            <option value="">Choose a currently approved provider</option>
                            {providers.map((p) => (
                              <option value={p.id} key={p.id}>
                                {p.name}
                              </option>
                            ))}
                          </select>
                        ) : field.type === 'objects' ? (
                          <textarea id={action.type + '-' + field.name} name={field.name} required />
                        ) : (
                          <input
                            id={action.type + '-' + field.name}
                            name={field.name}
                            required
                            type={field.type ?? 'text'}
                            pattern={
                              field.name.endsWith('Digest')
                                ? '[a-f0-9]{64}'
                                : field.name === 'amountUnits'
                                  ? '(0|[1-9][0-9]{0,77})'
                                  : undefined
                            }
                          />
                        )}
                      </label>
                    ))}
                    <button className="button button-secondary" disabled={busy} type="submit">
                      {action.label}
                    </button>
                  </form>
                ))}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}
