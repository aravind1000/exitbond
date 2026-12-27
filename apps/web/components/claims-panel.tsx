'use client';
import { useCallback, useEffect, useState } from 'react';
import type { Membership } from './agreement-form';
import { ClaimSettlementSummary, type ClaimSettlementView } from './claim-settlement-summary';
import type { ConsoleRequest } from './organization-operations';
import { ScrollRegion } from './scroll-region';

type Page<T> = { items: T[]; nextCursor: string | null };
type AgreementRef = {
  id: string;
  customerOrgId: string;
  vendorOrgId: string;
  service: string;
  protectedAccount: string;
  acceptance: string;
};
type Case = {
  id: string;
  agreementId: string;
  state: string;
  settlement: string;
  revision: number;
  incidentAt: number;
  noticeAt?: number;
  noticeDeadline: string;
  termsDigest: string;
  onchainClaimId: string;
  reviewer: string;
  backupReviewer: string;
  decisionApprover: string;
  evidenceDigests: string[];
  appealUsed: boolean;
  decision?: {
    amountUnits: string;
    reasonDigest: string;
    reviewer: string;
    approvedBy?: string;
    appealDeadline?: number;
  };
  paidUnits: string;
  settlementProjection?: ClaimSettlementView['settlementProjection'];
};
type Evidence = {
  id: string;
  digest: string;
  contentType: string;
  byteSize: number;
  scanState: string;
  createdAt: string;
  previousVersion?: string;
};
type History = { id: string; actorId: string; action: string; priorRevision: number; createdAt: string };
const date = (value: number | string | undefined) =>
  value === undefined ? 'Not recorded' : new Date(value).toLocaleString();
async function encodeFile(file: File) {
  if (file.size > 65536) throw new Error('Evidence exceeds the documented64KiB per-file limit.');
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 4096) binary += String.fromCharCode(...bytes.subarray(i, i + 4096));
  return btoa(binary);
}
export function ClaimsPanel({
  request,
  userId,
  memberships,
  agreements,
}: {
  request: ConsoleRequest;
  userId: string;
  memberships: Membership[];
  agreements: AgreementRef[];
}) {
  const [list, setList] = useState<Page<Case>>({ items: [], nextCursor: null }),
    [selected, setSelected] = useState<Case | null>(null),
    [evidence, setEvidence] = useState<Evidence[]>([]),
    [history, setHistory] = useState<History[]>([]);
  const [busy, setBusy] = useState(false),
    [loading, setLoading] = useState(true),
    [error, setError] = useState(''),
    [message, setMessage] = useState(''),
    [query, setQuery] = useState('');
  const reload = useCallback(async () => {
    setList(await request<Page<Case>>('/claims'));
  }, [request]);
  useEffect(() => {
    let live = true;
    void request<Page<Case>>('/claims')
      .then((value) => {
        if (live) setList(value);
      })
      .catch((e) => {
        if (live) setError(e instanceof Error ? e.message : 'Claims unavailable');
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [request]);
  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The request failed. Refresh before retrying a transition.');
    } finally {
      setBusy(false);
    }
  }
  async function open(id: string) {
    const [record, files, events] = await Promise.all([
      request<Case>('/claims/' + id),
      request<Page<Evidence>>('/claims/' + id + '/evidence'),
      request<Page<History>>('/claims/' + id + '/history'),
    ]);
    setSelected(record);
    setEvidence(files.items);
    setHistory(events.items);
  }
  const customers = agreements.filter(
    (a) =>
      a.acceptance === 'ACCEPTED' &&
      memberships.some((m) => m.organizationId === a.customerOrgId && m.role === 'customer_owner'),
  );
  const agreement = agreements.find((a) => a.id === selected?.agreementId),
    customer = Boolean(
      agreement &&
        memberships.some((m) => m.organizationId === agreement.customerOrgId && m.role === 'customer_owner'),
    );
  const party =
    customer ||
    Boolean(
      agreement &&
        memberships.some(
          (m) =>
            m.organizationId === agreement.vendorOrgId && ['vendor_owner', 'vendor_admin'].includes(m.role),
        ),
    );
  const reviewer = selected && [selected.reviewer, selected.backupReviewer].includes(userId),
    approver = selected?.decisionApprover === userId;
  const actions: Array<{
    type: string;
    label: string;
    reason?: boolean;
    amount?: boolean;
    confirm?: string;
  }> = [];
  if (selected?.state === 'DRAFT' && customer) {
    actions.push(
      {
        type: 'SUBMIT',
        label: 'Submit claim',
        confirm:
          'Submit this claim? You must also lodge a timely on-chain notice; this submission alone does not encumber the reserve.',
      },
      {
        type: 'WITHDRAW_DRAFT',
        label: 'Withdraw draft',
        confirm: 'Withdraw this draft? This does not withdraw any independent on-chain notice.',
      },
    );
  }
  if (selected?.state === 'CURE' && party)
    actions.push({ type: 'CHALLENGE', label: 'Challenge claim', reason: true });
  if (selected?.state === 'CURE' && reviewer)
    actions.push({ type: 'START_REVIEW', label: 'Start review after agreed deadlines' });
  if (selected && ['REVIEW', 'APPEALED'].includes(selected.state) && reviewer)
    actions.push({ type: 'PROPOSE', label: 'Propose reasoned decision', amount: true, reason: true });
  if (selected?.state === 'PROPOSED' && approver)
    actions.push({
      type: 'APPROVE',
      label: 'Independently approve proposed decision',
      confirm: 'Approve the exact proposed amount and reason? This is a business decision, not a payout.',
    });
  if (selected?.state === 'DECIDED' && party && !selected.appealUsed)
    actions.push({ type: 'APPEAL', label: 'Appeal decision', reason: true });
  if (selected?.state === 'DECIDED' && (customer || approver))
    actions.push({
      type: 'FINALIZE',
      label: 'Finalize after appeal deadline',
      confirm:
        'Finalize the business decision after the appeal window? On-chain authorization and finality are still required.',
    });
  async function command(type: string, fields: Record<string, unknown>) {
    if (!selected) return;
    await request('/claims/' + selected.id + '/commands', 'POST', {
      expectedRevision: selected.revision,
      command: { type, ...fields },
    });
    await open(selected.id);
    await reload();
    setMessage('Transition recorded. Settlement state is displayed separately.');
  }
  return (
    <div className="fields">
      <div className="notice">
        A submitted or approved claim is not a paid claim. On-chain notice deadlines and network availability
        still apply. Private evidence is reviewed, not assumed to be true.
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
              <h2>Claims you may access</h2>
              <button
                className="button button-secondary"
                type="button"
                disabled={busy}
                onClick={() => void run(reload)}
              >
                Refresh claims
              </button>
            </div>
            <div className="surface-body fields">
              <label>
                Filter loaded claims
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Claim ID or state"
                />
              </label>
              {loading ? (
                <p role="status">Loading claims…</p>
              ) : list.items.length ? (
                <ScrollRegion label="Accessible claims">
                  <table>
                    <thead>
                      <tr>
                        <th>Claim</th>
                        <th>Business decision</th>
                        <th>Settlement</th>
                        <th>Incident time</th>
                        <th>Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {list.items
                        .filter((c) =>
                          (c.id + c.state + c.settlement).toLowerCase().includes(query.toLowerCase()),
                        )
                        .map((c) => (
                          <tr key={c.id}>
                            <td className="mono">{c.id}</td>
                            <td>
                              <span className="chip">{c.state}</span>
                            </td>
                            <td>
                              <span className="chip chip-warning">{c.settlement.replaceAll('_', ' ')}</span>
                            </td>
                            <td>{date(c.incidentAt)}</td>
                            <td>
                              <button
                                className="inline-button"
                                type="button"
                                disabled={busy}
                                onClick={() => void run(() => open(c.id))}
                              >
                                Open claim
                              </button>
                            </td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                </ScrollRegion>
              ) : (
                <p>No accessible claims. Assigned reviewers see only their currently authorized cases.</p>
              )}
              {list.nextCursor && (
                <button
                  className="button button-secondary"
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      const next = await request<Page<Case>>('/claims?cursor=' + list.nextCursor);
                      setList({ items: [...list.items, ...next.items], nextCursor: next.nextCursor });
                    })
                  }
                >
                  Load more claims
                </button>
              )}
            </div>
          </section>
          {customers.length > 0 && (
            <section className="surface">
              <div className="surface-heading">
                <h2>Start a claim draft</h2>
              </div>
              <form
                className="surface-body fields"
                onSubmit={(event) => {
                  event.preventDefault();
                  const form = new FormData(event.currentTarget);
                  void run(async () => {
                    const record = await request<Case>('/claims', 'POST', {
                      agreementId: form.get('agreementId'),
                      incidentAt: new Date(String(form.get('incidentAt'))).toISOString(),
                      ...(form.get('onchainClaimId') ? { onchainClaimId: form.get('onchainClaimId') } : {}),
                    });
                    await open(record.id);
                    await reload();
                    setMessage(
                      'Draft created. Upload private evidence, then submit and lodge the required on-chain notice.',
                    );
                  });
                }}
              >
                <label>
                  Accepted customer agreement
                  <select name="agreementId" required>
                    <option value="">Choose an agreement</option>
                    {customers.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.service} · {a.protectedAccount}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Incident time (your local timezone)
                  <input name="incidentAt" type="datetime-local" required step="1" />
                </label>
                <label>
                  Independent on-chain claim ID (optional)
                  <input
                    name="onchainClaimId"
                    pattern="0x[a-f0-9]{64}"
                    placeholder="Import an existing direct notice"
                  />
                </label>
                <p className="muted">
                  An exact accepted reviewer arrangement and current controlled reviewers are required.
                  Missing arrangements are not filled with defaults.
                </p>
                <button className="button" type="submit" disabled={busy}>
                  Create claim draft
                </button>
              </form>
            </section>
          )}
        </>
      ) : (
        <>
          <button
            className="inline-button"
            type="button"
            onClick={() => {
              setSelected(null);
              setEvidence([]);
              setHistory([]);
              setMessage('');
            }}
          >
            ← All claims
          </button>
          <section className="surface">
            <div className="surface-heading">
              <h2>
                Claim <span className="mono">{selected.id}</span>
              </h2>
              <button
                className="button button-secondary"
                type="button"
                disabled={busy}
                onClick={() => void run(() => open(selected.id))}
              >
                Refresh case
              </button>
            </div>
            <div className="surface-body fields">
              <div className="metrics">
                <div className="metric">
                  <span>Business state</span>
                  <strong style={{ fontSize: 24 }}>{selected.state}</strong>
                  <small>Revision {selected.revision}</small>
                </div>
                <ClaimSettlementSummary claim={selected} />
              </div>
              <dl>
                <dt>Incident</dt>
                <dd>{date(selected.incidentAt)}</dd>
                <dt>On-chain notice deadline (inclusive)</dt>
                <dd>{date(selected.noticeDeadline)}</dd>
                <dt>Accepted terms digest</dt>
                <dd className="mono">{selected.termsDigest}</dd>
                <dt>Independent claim ID</dt>
                <dd className="mono">{selected.onchainClaimId}</dd>
              </dl>
              {selected.decision && (
                <div className="notice">
                  <h3>Proposed / approved decision</h3>
                  <p>
                    {selected.decision.amountUnits} agreed asset base units. Reason commitment:{' '}
                    <span className="mono">{selected.decision.reasonDigest}</span>.
                  </p>
                  <p>
                    Reviewer: {selected.decision.reviewer}. Independent approver:{' '}
                    {selected.decision.approvedBy ?? 'Pending'}.
                  </p>
                  <p>Appeal deadline: {date(selected.decision.appealDeadline)}.</p>
                </div>
              )}
              <div className="button-row">
                <button
                  className="button button-secondary"
                  disabled={busy}
                  type="button"
                  onClick={() =>
                    void run(async () => {
                      await request('/claims/' + selected.id + '/sync', 'POST', {});
                      await open(selected.id);
                      setMessage(
                        'Reconciled with available canonical indexed events. No transaction was broadcast.',
                      );
                    })
                  }
                >
                  Reconcile indexed settlement
                </button>
                {customer && (
                  <a
                    className="text-link"
                    href={'/api/v1/claims/' + selected.id + '/transaction-request?action=notice'}
                    download
                  >
                    Download unsigned notice request ↗
                  </a>
                )}
                {customer && selected.settlement === 'CREDIT_FINALIZED' && (
                  <a
                    className="text-link"
                    href={'/api/v1/claims/' + selected.id + '/transaction-request?action=payout'}
                    download
                  >
                    Download unsigned withdrawal request ↗
                  </a>
                )}
              </div>
            </div>
          </section>
          <section className="surface">
            <div className="surface-heading">
              <h2>Private evidence & provenance</h2>
            </div>
            <div className="surface-body fields">
              <p>
                Only clean, authorized evidence may support a decision. Scanner/key outages leave files
                unavailable or quarantined. A file hash does not establish truth.
              </p>
              <form
                className="fields"
                onSubmit={(event) => {
                  event.preventDefault();
                  const form = event.currentTarget,
                    data = new FormData(form);
                  void run(async () => {
                    const file = data.get('file');
                    if (!(file instanceof File) || !file.size)
                      throw new Error('Choose a non-empty evidence file.');
                    await request('/claims/' + selected.id + '/evidence', 'POST', {
                      contentType: file.type,
                      contentBase64: await encodeFile(file),
                      ...(data.get('previousVersion')
                        ? { previousVersion: data.get('previousVersion') }
                        : {}),
                    });
                    form.reset();
                    await open(selected.id);
                    setMessage('Evidence stored. Check its scanning state before relying on it.');
                  });
                }}
              >
                <label>
                  Evidence file (text, PDF, PNG or JPEG; max64KiB)
                  <input
                    name="file"
                    type="file"
                    accept="text/plain,application/pdf,image/png,image/jpeg"
                    required
                  />
                </label>
                <label>
                  Superseded evidence version ID (optional)
                  <input name="previousVersion" pattern="[0-9a-fA-F-]{36}" />
                </label>
                <button className="button button-secondary" type="submit" disabled={busy}>
                  Upload private evidence
                </button>
              </form>
              {evidence.length > 0 ? (
                <ScrollRegion label="Claim evidence versions">
                  <table>
                    <thead>
                      <tr>
                        <th>Version</th>
                        <th>Digest</th>
                        <th>Scan state</th>
                        <th>Bytes</th>
                        <th>Access</th>
                      </tr>
                    </thead>
                    <tbody>
                      {evidence.map((item) => (
                        <tr key={item.id}>
                          <td className="mono">{item.id}</td>
                          <td className="mono">{item.digest}</td>
                          <td>{item.scanState}</td>
                          <td>{String(item.byteSize)}</td>
                          <td>
                            {item.scanState === 'CLEAN' ? (
                              <a
                                className="text-link"
                                href={'/api/v1/claims/' + selected.id + '/evidence/' + item.id}
                                download
                              >
                                Download
                              </a>
                            ) : (
                              'Access blocked'
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </ScrollRegion>
              ) : (
                <p>No evidence versions yet.</p>
              )}
            </div>
          </section>
          {actions.length > 0 && (
            <section className="surface">
              <div className="surface-heading">
                <h2>Authorized next actions</h2>
              </div>
              <div className="surface-body fields">
                <p>
                  Current server authority, exact revision, mandatory evidence and agreed deadlines are
                  rechecked on every action. Recent MFA is required.
                </p>
                {actions.map((action) => (
                  <form
                    className="fields"
                    key={action.type}
                    onSubmit={(event) => {
                      event.preventDefault();
                      const data = new FormData(event.currentTarget);
                      if (action.confirm && !window.confirm(action.confirm)) return;
                      void run(() =>
                        command(action.type, {
                          ...(action.reason ? { reasonDigest: data.get('reasonDigest') } : {}),
                          ...(action.amount ? { amountUnits: data.get('amountUnits') } : {}),
                          ...(action.type === 'APPROVE'
                            ? { reasonDigest: selected.decision?.reasonDigest }
                            : {}),
                        }),
                      );
                    }}
                  >
                    {action.reason && (
                      <label>
                        Clean evidence supporting {action.label.toLowerCase()}
                        <select name="reasonDigest" required>
                          <option value="">Choose a reviewed reason</option>
                          {evidence
                            .filter((e) => e.scanState === 'CLEAN')
                            .map((e) => (
                              <option key={e.id} value={e.digest}>
                                {e.id} · {e.digest}
                              </option>
                            ))}
                        </select>
                      </label>
                    )}
                    {action.amount && (
                      <label>
                        Approved amount (agreed asset integer base units; zero rejects payment)
                        <input
                          name="amountUnits"
                          pattern="(0|[1-9][0-9]{0,77})"
                          required
                          inputMode="numeric"
                        />
                      </label>
                    )}
                    <button className="button button-secondary" type="submit" disabled={busy}>
                      {action.label}
                    </button>
                  </form>
                ))}
              </div>
            </section>
          )}
          <section className="surface">
            <div className="surface-heading">
              <h2>Case history</h2>
            </div>
            <div className="surface-body">
              {history.length ? (
                <ScrollRegion label="Claim case history">
                  <table>
                    <thead>
                      <tr>
                        <th>Time</th>
                        <th>Action</th>
                        <th>Actor</th>
                        <th>Prior revision</th>
                      </tr>
                    </thead>
                    <tbody>
                      {history.map((event) => (
                        <tr key={event.id}>
                          <td>{date(event.createdAt)}</td>
                          <td>{event.action}</td>
                          <td className="mono">{event.actorId}</td>
                          <td>{event.priorRevision}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </ScrollRegion>
              ) : (
                <p>No recorded transitions.</p>
              )}
            </div>
          </section>
        </>
      )}
    </div>
  );
}
