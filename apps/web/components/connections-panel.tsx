'use client';
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { ScrollRegion } from './scroll-region';

type Agreement = { id: string; service: string; vendorOrgId: string; customerOrgId: string };
type Connection = {
  id: string;
  name: string;
  kind: string;
  state: string;
  revision: number;
  baseUrl?: string;
  observedVersion?: string;
  lastCheckedAt?: string;
  lastError?: string;
};
type Profiles = {
  privateNetworks: string[];
  localStorage: string[];
  awsConfigured: boolean;
  aws: {
    platformPrincipals: Record<'export' | 'restore' | 'maintenance', string>;
    allowedRegions: string[];
  } | null;
};
type Binding = { agreementId: string; sourceId: string | null; storageId: string | null; revision: number };
type Page<T> = { items: T[]; nextCursor: string | null };
type Onboarding = { id: string; externalId: string; expiresAt: string };
type Verification = {
  batchId: string;
  revision: number;
  requestedAt: string;
  purpose: string;
  state: string;
  attempts: number;
  lastError?: string;
  checkedAt?: string;
};
type Membership = { organizationId: string; kind: 'VENDOR' | 'CUSTOMER'; role: string };
const timestamp = (value: string | undefined) =>
  value
    ? new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
    : 'Not checked';
function failure(error: unknown) {
  return error instanceof Error ? error.message : 'Connection operation failed. Refresh and retry safely.';
}
export function ConnectionsPanel({
  organizationId,
  agreements,
  csrfToken,
}: {
  organizationId: string;
  agreements: Agreement[];
  csrfToken: string;
}) {
  const [profiles, setProfiles] = useState<Profiles>({
      privateNetworks: [],
      localStorage: [],
      awsConfigured: false,
      aws: null,
    }),
    [membership, setMembership] = useState<Membership>(),
    [items, setItems] = useState<Connection[]>([]),
    [cursor, setCursor] = useState<string | null>(null),
    [busy, setBusy] = useState(false),
    [loading, setLoading] = useState(true),
    [error, setError] = useState(''),
    [message, setMessage] = useState('');
  const [selectedAgreement, setSelectedAgreement] = useState(''),
    [binding, setBinding] = useState<Binding>(),
    [connectionId, setConnectionId] = useState(''),
    [rotation, setRotation] = useState<Connection>(),
    [storageKind, setStorageKind] = useState<'LOCAL_DEV' | 'AWS_S3'>('LOCAL_DEV'),
    [onboarding, setOnboarding] = useState<Onboarding>(),
    [verificationHistory, setVerificationHistory] = useState<{
      connectionId: string;
      name: string;
      items: Verification[];
    }>();
  const sequence = useRef(0),
    formRef = useRef<HTMLFormElement>(null),
    creationKey = useRef<string | null>(null),
    onboardingKey = useRef<string | null>(null);
  const vendor = membership?.kind === 'VENDOR',
    kind = vendor ? 'source' : 'storage',
    manageable = membership && ['vendor_owner', 'vendor_admin', 'customer_owner'].includes(membership.role);
  const accessible = agreements.filter(
    (agreement) => agreement.vendorOrgId === organizationId || agreement.customerOrgId === organizationId,
  );
  const request = useCallback(
    async <T,>(path: string, method = 'GET', body?: unknown, key?: string): Promise<T> => {
      const response = await fetch('/api/v1' + path, {
        method,
        credentials: 'same-origin',
        cache: 'no-store',
        headers: {
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          'x-csrf-token': csrfToken,
          ...(method === 'GET' ? {} : { 'idempotency-key': key ?? crypto.randomUUID() }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (response.status === 204) return undefined as T;
      const result = await response.json();
      if (!response.ok)
        throw new Error(
          `${result.error?.code ?? 'REQUEST_FAILED'}: ${result.error?.message ?? 'Connection service unavailable'}`,
        );
      return result as T;
    },
    [csrfToken],
  );
  const reload = useCallback(async () => {
    const current = ++sequence.current;
    setLoading(true);
    try {
      const [me, p] = await Promise.all([
        request<{ memberships: Membership[] }>('/me'),
        request<Profiles>('/connection-profiles'),
      ]);
      const m = me.memberships.find((value) => value.organizationId === organizationId);
      if (current !== sequence.current) return;
      setMembership(m);
      setProfiles(p);
      if (!m || !['vendor_owner', 'vendor_admin', 'customer_owner'].includes(m.role)) {
        setItems([]);
        return;
      }
      const result = await request<Page<Connection>>(
        '/' +
          (m.kind === 'VENDOR' ? 'source' : 'storage') +
          '-connections?organizationId=' +
          encodeURIComponent(organizationId),
      );
      if (current !== sequence.current) return;
      setItems(result.items);
      setCursor(result.nextCursor);
      if (!p.localStorage.length) setStorageKind('AWS_S3');
    } finally {
      if (current === sequence.current) setLoading(false);
    }
  }, [organizationId, request]);
  useEffect(() => {
    setItems([]);
    setMembership(undefined);
    setError('');
    setMessage('');
    setRotation(undefined);
    setOnboarding(undefined);
    setVerificationHistory(undefined);
    onboardingKey.current = null;
    setBinding(undefined);
    setSelectedAgreement('');
    creationKey.current = null;
    formRef.current?.reset();
    void reload().catch((e) => setError(failure(e)));
    return () => {
      sequence.current++;
    };
  }, [reload]);
  useEffect(() => {
    let active = true;
    setBinding(undefined);
    if (selectedAgreement)
      void request<Binding>('/agreements/' + selectedAgreement + '/connections')
        .then((value) => {
          if (active) setBinding(value);
        })
        .catch((e) => {
          if (active) setError(failure(e));
        });
    return () => {
      active = false;
    };
  }, [selectedAgreement, request]);
  async function run(task: () => Promise<void>) {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await task();
    } catch (e) {
      setError(failure(e));
    } finally {
      setBusy(false);
    }
  }
  const credentials = (data: FormData) => ({
    token: String(data.get('token') ?? ''),
    probes: [
      { principal: String(data.get('allowPrincipal') ?? ''), token: String(data.get('allowToken') ?? '') },
      { principal: String(data.get('denyPrincipal') ?? ''), token: String(data.get('denyToken') ?? '') },
    ],
  });
  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget,
      data = new FormData(form);
    void run(async () => {
      creationKey.current ??= crypto.randomUUID();
      const body: Record<string, unknown> = { organizationId, name: String(data.get('name') ?? '') };
      if (vendor) {
        body.baseUrl = String(data.get('baseUrl') ?? '');
        if (data.get('networkPathId')) body.networkPathId = String(data.get('networkPathId'));
        body.credentials = credentials(data);
      } else {
        body.kind = storageKind;
        body.recipients = String(data.get('recipients') ?? '')
          .split(/\s+/)
          .filter(Boolean);
        if (storageKind === 'LOCAL_DEV') body.localProfileId = String(data.get('localProfileId'));
        else {
          if (!profiles.aws) throw new Error('AWS operator policy is unavailable');
          if (!onboarding || Date.parse(onboarding.expiresAt) <= Date.now())
            throw new Error('Begin fresh storage onboarding before saving');
          body.onboardingChallengeId = onboarding.id;
          body.configuration = {
            customerAccountId: String(data.get('customerAccountId')),
            region: String(data.get('region')),
            allowedRegions: profiles.aws.allowedRegions,
            platformPrincipals: profiles.aws.platformPrincipals,
            bucket: String(data.get('bucket')),
            kmsKeyArn: String(data.get('kmsKeyArn')),
            prefix: String(data.get('prefix')),
            externalId: onboarding.externalId,
            exportRoleArn: String(data.get('exportRoleArn')),
            restoreRoleArn: String(data.get('restoreRoleArn')),
            maintenanceRoleArn: String(data.get('maintenanceRoleArn')),
            maxObjectBytes: Number(data.get('maxObjectBytes') || 1073741824),
          };
        }
      }
      await request('/' + kind + '-connections', 'POST', body, creationKey.current);
      creationKey.current = null;
      setOnboarding(undefined);
      onboardingKey.current = null;
      form.reset();
      setMessage('Connection saved as UNVERIFIED. Run its real health check before binding it.');
      await reload();
    });
  }
  if (!organizationId)
    return (
      <section className="surface">
        <div className="surface-body">
          <p>Select an organization to manage its connections.</p>
        </div>
      </section>
    );
  return (
    <section className="surface" aria-label="Source and storage connections">
      <div className="surface-heading">
        <h2>Source & customer storage</h2>
        <a className="text-link" href="/auth/login?stepUp=true">
          Refresh MFA
        </a>
      </div>
      <div className="surface-body fields">
        <p className="muted">
          Vendor source credentials and customer storage authority remain separate. Connection health does not
          prove complete export, correct access recovery, or funded protection.
        </p>
        {error && (
          <p role="alert" className="notice error">
            {error} <a href="/auth/login?stepUp=true">Complete step-up authentication</a> if required.
          </p>
        )}
        {message && (
          <p role="status" className="notice success">
            {message}
          </p>
        )}
        <div className="button-row">
          <button
            type="button"
            className="button button-secondary button-small"
            disabled={busy || loading}
            onClick={() => void run(reload)}
          >
            Refresh connections
          </button>
          {loading && <span role="status">Loading authorized connections…</span>}
        </div>
        {!loading && !manageable && (
          <p className="notice">
            Your current role cannot manage this organization’s connections. An owner or authorized vendor
            administrator is required.
          </p>
        )}
        {manageable && (
          <>
            <form className="fields" ref={formRef} onSubmit={create}>
              <fieldset className="form-section fields" disabled={busy}>
                <legend>{vendor ? 'Connect BookStack' : 'Connect customer-controlled storage'}</legend>
                <label className="field">
                  Connection name
                  <input name="name" required minLength={2} maxLength={160} />
                </label>
                {vendor ? (
                  <>
                    <label className="field">
                      BookStack origin
                      <input name="baseUrl" type="url" placeholder="https://knowledge.example.com" required />
                    </label>
                    <label className="field">
                      Approved network path
                      <select name="networkPathId">
                        <option value="">Public HTTPS only</option>
                        {profiles.privateNetworks.map((id) => (
                          <option key={id} value={id}>
                            {id}
                          </option>
                        ))}
                      </select>
                      <small>A private address needs an explicitly approved operator path.</small>
                    </label>
                    <CredentialFields />
                  </>
                ) : (
                  <>
                    <label className="field">
                      Storage provider
                      <select
                        value={storageKind}
                        onChange={(e) => setStorageKind(e.target.value as 'LOCAL_DEV' | 'AWS_S3')}
                      >
                        <option value="AWS_S3">Customer AWS S3 + KMS</option>
                        {profiles.localStorage.length > 0 && (
                          <option value="LOCAL_DEV">Local development artifacts — not AWS</option>
                        )}
                      </select>
                    </label>
                    {storageKind === 'LOCAL_DEV' ? (
                      <label className="field">
                        Approved local artifact location
                        <select name="localProfileId" required>
                          {profiles.localStorage.map((id) => (
                            <option key={id} value={id}>
                              {id}
                            </option>
                          ))}
                        </select>
                        <small>Development only. No AWS ownership or KMS verification is implied.</small>
                      </label>
                    ) : (
                      <>
                        {!profiles.aws && (
                          <p className="notice">
                            AWS deployment identity is not configured. Setup remains blocked until the
                            operator supplies approved account and region policy.
                          </p>
                        )}
                        <label className="field">
                          Customer AWS account ID
                          <input name="customerAccountId" pattern="[0-9]{12}" required />
                        </label>
                        <label className="field">
                          Approved bucket region
                          <select name="region" required>
                            {profiles.aws?.allowedRegions.map((region) => (
                              <option key={region}>{region}</option>
                            ))}
                          </select>
                        </label>
                        <label className="field">
                          S3 bucket name
                          <input name="bucket" required minLength={3} maxLength={63} />
                        </label>
                        <label className="field">
                          Customer KMS key ARN
                          <input name="kmsKeyArn" required />
                        </label>
                        <label className="field">
                          Object prefix
                          <input name="prefix" placeholder="exitbond/customer-uuid" required />
                        </label>
                        <button
                          type="button"
                          className="button button-secondary button-small"
                          disabled={busy || !profiles.aws || Boolean(creationKey.current)}
                          onClick={() =>
                            void run(async () => {
                              onboardingKey.current ??= crypto.randomUUID();
                              const result = await request<Onboarding>(
                                '/storage-onboarding-challenges',
                                'POST',
                                { organizationId },
                                onboardingKey.current,
                              );
                              setOnboarding(result);
                              onboardingKey.current = null;
                              setMessage(
                                'Use this organization-bound external ID in the customer IAM trust policies. It is not a secret or proof of AWS verification.',
                              );
                            })
                          }
                        >
                          Begin storage onboarding
                        </button>
                        <label className="field">
                          Organization-bound trust external ID
                          <input
                            name="externalId"
                            aria-label="Organization-bound trust external ID"
                            aria-describedby={'external-id-help-' + organizationId}
                            value={onboarding?.externalId ?? ''}
                            readOnly
                            required
                            placeholder="Begin storage onboarding first"
                          />
                          <small id={'external-id-help-' + organizationId}>
                            {onboarding
                              ? 'Expires ' +
                                timestamp(onboarding.expiresAt) +
                                '. Single connection only; retained after disconnection.'
                              : 'Issued by the server, not supplied by another customer.'}
                          </small>
                        </label>
                        {(['export', 'restore', 'maintenance'] as const).map((purpose) => (
                          <label className="field" key={purpose}>
                            {purpose} IAM role ARN
                            <input name={purpose + 'RoleArn'} required />
                          </label>
                        ))}
                        <label className="field">
                          Maximum object bytes
                          <input
                            name="maxObjectBytes"
                            type="number"
                            min="1"
                            max="5368709120"
                            defaultValue="1073741824"
                            required
                          />
                        </label>
                        <p className="muted">
                          Purpose-bound platform principals:{' '}
                          {profiles.aws
                            ? Object.entries(profiles.aws.platformPrincipals)
                                .map(([purpose, arn]) => purpose + ': ' + arn)
                                .join('; ')
                            : 'Not configured'}
                          . Customer must retain independent admin and decrypt access.
                        </p>
                      </>
                    )}
                    <label className="field">
                      Customer public age recipient keys
                      <textarea
                        name="recipients"
                        placeholder="age1… (one public key per line)"
                        required
                        spellCheck={false}
                      />
                      <small>Public keys only. Never paste a private recovery identity.</small>
                    </label>
                  </>
                )}
                <button
                  type="submit"
                  className="button button-small"
                  disabled={busy || (!vendor && storageKind === 'AWS_S3' && (!profiles.aws || !onboarding))}
                >
                  {busy ? 'Saving…' : 'Save connection'}
                </button>
                <small>
                  On an unknown network outcome, retry the unchanged form; its idempotency key is retained.
                  Changing its payload after an unknown outcome requires refreshing the page.
                </small>
              </fieldset>
            </form>
            <ScrollRegion label="Authorized connections">
              <table>
                <caption>Authorized {vendor ? 'BookStack' : 'customer storage'} connections</caption>
                <thead>
                  <tr>
                    <th scope="col">Connection</th>
                    <th scope="col">State / last observation</th>
                    <th scope="col">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item) => (
                    <tr key={item.id}>
                      <td>
                        <strong>{item.name}</strong>
                        <br />
                        <small>
                          {item.kind}
                          {item.baseUrl ? ' · ' + item.baseUrl : ''}
                          {item.observedVersion ? ' · ' + item.observedVersion : ''}
                        </small>
                      </td>
                      <td>
                        {item.state}
                        <br />
                        <small>
                          {timestamp(item.lastCheckedAt)}
                          {item.lastError ? ' · ' + item.lastError : ''}
                        </small>
                      </td>
                      <td>
                        <div className="button-row">
                          <button
                            type="button"
                            className="button button-secondary button-small"
                            disabled={busy || item.state === 'REVOKED'}
                            onClick={() =>
                              void run(async () => {
                                const result = await request<{
                                  state: string;
                                  limitations: string;
                                  verificationState?: string;
                                }>('/' + kind + '-connections/' + item.id + '/verify', 'POST', {});
                                setMessage(
                                  `${result.state}${result.verificationState ? ' / ' + result.verificationState : ''}. ${result.limitations}`,
                                );
                                if (item.kind === 'AWS_S3') {
                                  const history = await request<{ items: Verification[] }>(
                                    '/storage-connections/' + item.id + '/verifications',
                                  );
                                  setVerificationHistory({
                                    connectionId: item.id,
                                    name: item.name,
                                    items: history.items,
                                  });
                                }
                                await reload();
                              })
                            }
                          >
                            Verify health
                          </button>
                          {vendor && (
                            <button
                              type="button"
                              className="button button-secondary button-small"
                              disabled={busy || item.state === 'REVOKED'}
                              onClick={() => setRotation(item)}
                            >
                              Rotate credentials
                            </button>
                          )}
                          {item.kind === 'AWS_S3' && (
                            <button
                              type="button"
                              className="button button-secondary button-small"
                              disabled={busy}
                              onClick={() =>
                                void run(async () => {
                                  const history = await request<{ items: Verification[] }>(
                                    '/storage-connections/' + item.id + '/verifications',
                                  );
                                  setVerificationHistory({
                                    connectionId: item.id,
                                    name: item.name,
                                    items: history.items,
                                  });
                                })
                              }
                            >
                              Verification history
                            </button>
                          )}
                          <button
                            type="button"
                            className="button button-danger button-small"
                            disabled={busy || item.state === 'REVOKED'}
                            onClick={() => {
                              if (
                                window.confirm(
                                  'Revoke this connection? Future exports will be blocked until a replacement is bound. Customer artifacts and financial obligations will remain.',
                                )
                              )
                                void run(async () => {
                                  await request('/' + kind + '-connections/' + item.id, 'DELETE');
                                  setMessage(
                                    'Connection revoked. Customer artifacts and financial obligations were preserved.',
                                  );
                                  await reload();
                                });
                            }}
                          >
                            Disconnect
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {!items.length && !loading && (
                <p className="empty">No connections configured for this organization.</p>
              )}
            </ScrollRegion>
            {verificationHistory && (
              <section aria-label="Purpose-isolated storage verification" className="form-section">
                <h3>{verificationHistory.name}: verification history</h3>
                <p>
                  Export runs first; restore and maintenance independently verify the same connection
                  revision. Enqueue is not AWS success. Only all three passing checks can make the connection
                  healthy; recovery verification remains separate.
                </p>
                <button
                  type="button"
                  className="button button-secondary button-small"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      const history = await request<{ items: Verification[] }>(
                        '/storage-connections/' + verificationHistory.connectionId + '/verifications',
                      );
                      setVerificationHistory({ ...verificationHistory, items: history.items });
                      await reload();
                    })
                  }
                >
                  Refresh verification history
                </button>
                <ScrollRegion label="Storage verification history">
                  <table>
                    <caption>Latest 90 purpose jobs; newest batches first</caption>
                    <thead>
                      <tr>
                        <th>Revision / requested</th>
                        <th>Purpose</th>
                        <th>State / attempts</th>
                        <th>Last result</th>
                      </tr>
                    </thead>
                    <tbody>
                      {verificationHistory.items.map((row) => (
                        <tr key={row.batchId + row.purpose}>
                          <td>
                            {row.revision} / {timestamp(row.requestedAt)}
                          </td>
                          <td>{row.purpose}</td>
                          <td>
                            {row.state} / {row.attempts}
                          </td>
                          <td>
                            {timestamp(row.checkedAt)}
                            {row.lastError ? ' / ' + row.lastError : ''}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </ScrollRegion>
                {!verificationHistory.items.length && (
                  <p>No verification requested. No AWS access is established by this empty history.</p>
                )}
              </section>
            )}
            {cursor && (
              <button
                type="button"
                className="button button-secondary"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const page = await request<Page<Connection>>(
                      '/' + kind + '-connections?organizationId=' + organizationId + '&cursor=' + cursor,
                    );
                    setItems((current) => [...current, ...page.items]);
                    setCursor(page.nextCursor);
                  })
                }
              >
                Load more connections
              </button>
            )}
            {rotation && (
              <form
                className="fields"
                onSubmit={(event) => {
                  event.preventDefault();
                  const form = event.currentTarget,
                    data = new FormData(form);
                  void run(async () => {
                    await request('/source-connections/' + rotation.id + '/rotate', 'POST', {
                      expectedRevision: rotation.revision,
                      credentials: credentials(data),
                    });
                    form.reset();
                    setRotation(undefined);
                    setMessage(
                      'Credentials rotated. Connection is UNVERIFIED until its next real health check.',
                    );
                    await reload();
                  });
                }}
              >
                <fieldset className="form-section fields" disabled={busy}>
                  <legend>Rotate {rotation.name}</legend>
                  <CredentialFields />
                  <div className="button-row">
                    <button type="submit" className="button button-small">
                      Rotate and require re-verification
                    </button>
                    <button
                      type="button"
                      className="button button-secondary button-small"
                      onClick={() => setRotation(undefined)}
                    >
                      Cancel rotation
                    </button>
                  </div>
                </fieldset>
              </form>
            )}
            <fieldset className="form-section fields" disabled={busy}>
              <legend>Bind your connection to an agreement</legend>
              <label className="field">
                Agreement
                <select
                  value={selectedAgreement}
                  onChange={(e) => {
                    setSelectedAgreement(e.target.value);
                    setConnectionId('');
                  }}
                >
                  <option value="">Select agreement</option>
                  {accessible.map((agreement) => (
                    <option key={agreement.id} value={agreement.id}>
                      {agreement.service} · {agreement.id.slice(0, 8)}
                    </option>
                  ))}
                </select>
              </label>
              {binding && (
                <p className="muted">
                  Binding revision {binding.revision}. Source: {binding.sourceId ?? 'not bound'}. Storage:{' '}
                  {binding.storageId ?? 'not bound'}. Only your organization’s side can be changed here.
                </p>
              )}
              <label className="field">
                Verified {vendor ? 'source' : 'storage'} connection
                <select value={connectionId} onChange={(e) => setConnectionId(e.target.value)}>
                  <option value="">Select a healthy connection</option>
                  {items
                    .filter((item) => item.state === 'HEALTHY')
                    .map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name}
                      </option>
                    ))}
                </select>
              </label>
              <button
                type="button"
                className="button button-small"
                disabled={!binding || !connectionId || busy}
                onClick={() =>
                  void run(async () => {
                    if (!binding) throw new Error('Refresh agreement binding first');
                    await request('/agreements/' + selectedAgreement + '/connections', 'POST', {
                      kind: vendor ? 'SOURCE' : 'STORAGE',
                      connectionId,
                      expectedRevision: binding.revision,
                    });
                    setBinding(await request<Binding>('/agreements/' + selectedAgreement + '/connections'));
                    setMessage(
                      'Your party’s connection is bound. Accepted terms continue to define the export scope.',
                    );
                  })
                }
              >
                Bind connection
              </button>
            </fieldset>
          </>
        )}
      </div>
    </section>
  );
}
function CredentialFields() {
  return (
    <>
      <p className="notice">
        Credentials are encrypted on the server and never returned. Use distinct grant and denial principals
        proven against the agreed scope. This form stores exactly two probes; the API supports up to eight.
      </p>
      <label className="field">
        Export API token
        <input name="token" type="password" autoComplete="off" required maxLength={512} />
      </label>
      <div className="field-row">
        <label className="field">
          Allowed principal identifier
          <input name="allowPrincipal" required pattern="[A-Za-z0-9][A-Za-z0-9:_-]{0,127}" />
        </label>
        <label className="field">
          Allowed principal API token
          <input name="allowToken" type="password" autoComplete="off" required maxLength={512} />
        </label>
      </div>
      <div className="field-row">
        <label className="field">
          Denied principal identifier
          <input name="denyPrincipal" required pattern="[A-Za-z0-9][A-Za-z0-9:_-]{0,127}" />
        </label>
        <label className="field">
          Denied principal API token
          <input name="denyToken" type="password" autoComplete="off" required maxLength={512} />
        </label>
      </div>
    </>
  );
}
