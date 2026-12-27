'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { StandingConsent } from '../../../packages/domain/src/standing-drill.ts';
import type { Agreement } from '../../../packages/sdk/src/index.ts';
import {
  httpsOrigin,
  type PreparedStandingCredential,
  prepareStandingCredential,
  type StandingAutomationBinding,
  type StandingPreviewFields,
  standingAutomationConfiguration,
  standingPreviewInput,
} from '../lib/standing-drill-client.ts';

interface Authority {
  id: string;
  state: string;
  revision: number;
  consent: StandingConsent;
  consentDigest: string;
  approvedBy: string;
  createdAt: string;
  expiresAt: string;
  consumedRuns: number;
  slotCount: number;
  reservedTransportBytes: string;
  accountedTransportBytes: string;
}
interface Page<T> {
  items: T[];
  nextCursor?: string | null;
}
interface DrillRequest {
  id: string;
  slot: number;
  state: string;
  dueAt: string;
  executionNotAfter: string;
  snapshotId: string | null;
  jobId: string | null;
  grantId: string | null;
  leaseAttempt: number;
  errorCode: string | null;
  reservedTransportBytes: string;
  accountedTransportBytes: string;
}
interface AutomationKey {
  id: string;
  prefix: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
}
interface Preview extends StandingAutomationBinding {
  warning: string;
}
interface PreparedDownload {
  authorityId: string;
  credential: PreparedStandingCredential;
  body: { tokenHash: string; prefix: string };
  idempotencyKey: string;
  config: string;
  downloaded: boolean;
  outcome: 'NOT_SUBMITTED' | 'UNKNOWN' | 'ACKNOWLEDGED';
  attempted: boolean;
  keyId?: string;
}
class ApiFailure extends Error {
  readonly uncertain: boolean;
  constructor(
    readonly status: number,
    code: string,
  ) {
    super(
      code +
        (status === 401 || status === 403
          ? '. Sign in again with MFA if required; customer-owner permission is enforced by the server.'
          : '. Refresh the current state and review the error before retrying.'),
    );
    this.uncertain = status === 408 || status >= 500;
  }
}
function date(value: string | null): string {
  if (!value) return 'Not recorded';
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime())
    ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'long' }).format(parsed)
    : 'Invalid timestamp — refresh required';
}
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'The request failed. Refresh and retry safely.';
}
function append<T extends { id: string }>(existing: T[], incoming: T[]): T[] {
  const entries = new Map(existing.map((value) => [value.id, value]));
  for (const value of incoming) entries.set(value.id, value);
  return [...entries.values()];
}
function ConsentDetails({ consent, digest }: { consent: StandingConsent; digest: string }) {
  return (
    <div>
      <dl>
        <dt>Finite authority</dt>
        <dd>
          {date(consent.startsAt)} to {date(consent.expiresAt)} (expiry excluded)
        </dd>
        <dt>Scheduled slots / run ceiling</dt>
        <dd>
          {consent.slots.length} actual slots / {consent.maxRuns} maximum runs
        </dd>
        <dt>Accepted cadence and anchor</dt>
        <dd>
          Every {consent.cadenceHours} hours, anchored at {date(consent.dueAnchor)}
        </dd>
        <dt>Per-run / total application JSON transport limit</dt>
        <dd>
          {consent.perRunTransportBudget} / {consent.totalTransportBudget} bytes
        </dd>
        <dt>Authorization-check ceiling</dt>
        <dd>{consent.maximumAuthorizationChecks} per run</dd>
        <dt>Baseline snapshot</dt>
        <dd>{consent.baselineSnapshotId}</dd>
        <dt>Baseline observed / expires</dt>
        <dd>
          {date(consent.baselineAssessment.snapshotObservedEnd)} /{' '}
          {date(consent.baselineAssessment.snapshotExpiresAt)}
        </dd>
        <dt>Resource admission baseline</dt>
        <dd>
          {consent.baselineAssessment.objectCount} objects, {consent.baselineAssessment.encryptedBytes}{' '}
          encrypted bytes, {consent.baselineAssessment.logicalBytes} logical bytes
        </dd>
        <dt>Profile limits</dt>
        <dd>
          {consent.maximumEncryptedArtifactBytes} encrypted bytes; {consent.maximumLogicalBytes} logical
          bytes; {consent.maximumReportBytes} report bytes; {consent.maximumReportTests} report tests
        </dd>
      </dl>
      <p>
        Transport accounting is request JSON plus the greater of the response or denial JSON envelope. It
        excludes HTTP headers and TLS overhead; it is not a measurement of network or ciphertext bytes.
      </p>
      <p>
        Missed slots consume the finite schedule. Unknown launch outcomes retain their transport reservation.
        Execution deadlines are operational cutoffs, not legal claim deadlines or recovery-report expiry.
        There is no automatic renewal, catch-up burst, or recall of plaintext already processed.
      </p>
      <details>
        <summary>Exact consent bindings</summary>
        <dl>
          <dt>Consent digest</dt>
          <dd>
            <code>{digest}</code>
          </dd>
          <dt>Terms version / digest</dt>
          <dd>
            {consent.termsVersion} / <code>{consent.termsDigest}</code>
          </dd>
          <dt>Scope digest</dt>
          <dd>
            <code>{consent.scopeDigest}</code>
          </dd>
          <dt>Distinct drill key fingerprint</dt>
          <dd>
            <code>{consent.recipientFingerprint}</code>
          </dd>
          <dt>Independent customer key fingerprint</dt>
          <dd>
            <code>{consent.customerRecipientFingerprint}</code>
          </dd>
          <dt>All accepted recipient fingerprints</dt>
          <dd>
            <ul>
              {consent.acceptedRecipientFingerprints.map((value) => (
                <li key={value}>
                  <code>{value}</code>
                </li>
              ))}
            </ul>
          </dd>
          <dt>Wrapping key ARN / fingerprint</dt>
          <dd>
            <code>{consent.wrappingKeyArn}</code> / <code>{consent.wrappingKeyFingerprint}</code>
          </dd>
          <dt>Baseline manifest digest</dt>
          <dd>
            <code>{consent.baselineManifestDigest}</code>
          </dd>
          <dt>Resource / transport profiles</dt>
          <dd>
            {consent.profileId} / {consent.transportMeasure}
          </dd>
        </dl>
      </details>
      <details>
        <summary>Every authorized slot ({consent.slots.length})</summary>
        <ol>
          {consent.slots.map((slot) => (
            <li key={slot.index}>
              Slot {slot.index + 1}: {date(slot.dueAt)} — execute before {date(slot.executionNotAfter)}
              <br />
              <small>
                UTC: {slot.dueAt} → {slot.executionNotAfter}
              </small>
            </li>
          ))}
        </ol>
      </details>
    </div>
  );
}
export function StandingDrillPanel(props: { agreement: Pick<Agreement, 'id'>; csrfToken: string }) {
  return <StandingDrillPanelBody key={props.agreement.id} {...props} />;
}
function StandingDrillPanelBody({
  agreement,
  csrfToken,
}: {
  agreement: Pick<Agreement, 'id'>;
  csrfToken: string;
}) {
  const headingId = useId();
  const base = '/api/v1/agreements/' + encodeURIComponent(agreement.id) + '/standing-drills';
  const [fields, setFields] = useState<StandingPreviewFields>({
    startsAt: '',
    expiresAt: '',
    maxRuns: '3',
    recipientFingerprint: '',
    customerRecipientFingerprint: '',
    perRunTransportBudget: '268435456',
    totalTransportBudget: '805306368',
  });
  const [preview, setPreview] = useState<Preview | null>(null);
  const [consentConfirmed, setConsentConfirmed] = useState(false);
  const [authorities, setAuthorities] = useState<Authority[]>([]);
  const [authorityCursor, setAuthorityCursor] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState('');
  const [selectedRecord, setSelectedRecord] = useState<Authority | null>(null);
  const [requests, setRequests] = useState<DrillRequest[]>([]);
  const [requestCursor, setRequestCursor] = useState<string | null>(null);
  const [keys, setKeys] = useState<AutomationKey[]>([]);
  const [busy, setBusy] = useState('');
  const [loading, setLoading] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [listError, setListError] = useState('');
  const [detailError, setDetailError] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [refreshedAt, setRefreshedAt] = useState<string | null>(null);
  const [detailsAt, setDetailsAt] = useState<string | null>(null);
  const [unknownAuthority, setUnknownAuthority] = useState(false);
  const [apiOrigin, setApiOrigin] = useState('');
  const [identityPath, setIdentityPath] = useState('');
  const [prepared, setPrepared] = useState<PreparedDownload | null>(null);
  const [savedConfirmed, setSavedConfirmed] = useState(false);
  const [replaceConfirmed, setReplaceConfirmed] = useState(false);
  const [revokeAuthorityConfirmed, setRevokeAuthorityConfirmed] = useState(false);
  const [revokeKeyId, setRevokeKeyId] = useState<string | null>(null);
  const busyRef = useRef(false);
  const pendingAuthority = useRef<{ body: object; key: string } | null>(null);
  const mutationKeys = useRef(new Map<string, string>());
  const selectedRef = useRef(selectedId);
  const listGeneration = useRef(0);
  const detailGeneration = useRef(0);
  const live = useRef(true);
  const selected = selectedRecord?.id === selectedId ? selectedRecord : null;
  useEffect(() => {
    selectedRef.current = selectedId;
  }, [selectedId]);
  useEffect(() => {
    live.current = true;
    if (window.location.protocol === 'https:') setApiOrigin(window.location.origin);
    return () => {
      live.current = false;
      listGeneration.current += 1;
      detailGeneration.current += 1;
    };
  }, []);
  useEffect(() => {
    if (!prepared && !unknownAuthority) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [prepared, unknownAuthority]);
  const request = useCallback(
    async <T,>(
      path: string,
      options?: { method: 'POST' | 'DELETE'; body?: object; key?: string },
    ): Promise<T> => {
      const headers: Record<string, string> = {};
      if (options) headers['x-csrf-token'] = csrfToken;
      if (options?.body) headers['content-type'] = 'application/json';
      if (options?.key) headers['idempotency-key'] = options.key;
      const response = await fetch(path, {
        method: options?.method ?? 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers,
        ...(options?.body ? { body: JSON.stringify(options.body) } : {}),
      });
      if (!response.ok) {
        const data: unknown = await response.json().catch(() => null);
        let code = 'HTTP_' + response.status;
        if (
          data &&
          typeof data === 'object' &&
          'error' in data &&
          data.error &&
          typeof data.error === 'object' &&
          'code' in data.error &&
          typeof data.error.code === 'string' &&
          /^[A-Z0-9_:-]{1,120}$/u.test(data.error.code)
        ) {
          code = data.error.code;
        }
        throw new ApiFailure(response.status, code);
      }
      if (response.status === 204) return undefined as T;
      return (await response.json()) as T;
    },
    [csrfToken],
  );
  const loadAuthorities = useCallback(
    async (after?: string) => {
      const generation = ++listGeneration.current;
      setLoading(true);
      setListError('');
      try {
        const data = await request<Page<Authority>>(
          base + '?limit=25' + (after ? '&after=' + encodeURIComponent(after) : ''),
        );
        if (!live.current || generation !== listGeneration.current) return;
        setAuthorities((current) => (after ? append(current, data.items) : data.items));
        setAuthorityCursor(data.nextCursor ?? null);
        setRefreshedAt(new Date().toISOString());
      } catch (failure) {
        if (live.current && generation === listGeneration.current) setListError(errorMessage(failure));
      } finally {
        if (live.current && generation === listGeneration.current) setLoading(false);
      }
    },
    [base, request],
  );
  const loadDetails = useCallback(
    async (id: string, after?: string) => {
      const generation = ++detailGeneration.current;
      setDetailLoading(true);
      setDetailError('');
      const prefix = '/api/v1/standing-drills/' + encodeURIComponent(id);
      const results = await Promise.allSettled([
        request<Page<DrillRequest>>(
          prefix + '/requests?limit=25' + (after ? '&after=' + encodeURIComponent(after) : ''),
        ),
        request<Page<AutomationKey>>(prefix + '/automation-keys'),
        request<Authority>(prefix),
      ]);
      if (!live.current || generation !== detailGeneration.current || selectedRef.current !== id) return;
      const failures: string[] = [];
      const authorityResult = results[2];
      if (authorityResult.status === 'fulfilled' && authorityResult.value.id === id)
        setSelectedRecord(authorityResult.value);
      else {
        setSelectedRecord(null);
        failures.push(
          'Authority: ' +
            (authorityResult.status === 'rejected'
              ? errorMessage(authorityResult.reason)
              : 'Unexpected resource binding.'),
        );
      }
      const runs = results[0];
      if (runs.status === 'fulfilled') {
        setRequests((current) => (after ? append(current, runs.value.items) : runs.value.items));
        setRequestCursor(runs.value.nextCursor ?? null);
      } else failures.push('Requests: ' + errorMessage(runs.reason));
      const keyResult = results[1];
      if (keyResult.status === 'fulfilled') setKeys(keyResult.value.items);
      else failures.push('Keys: ' + errorMessage(keyResult.reason));
      setDetailError(failures.join(' '));
      setDetailsAt(failures.length ? null : new Date().toISOString());
      setDetailLoading(false);
    },
    [request],
  );
  useEffect(() => {
    void loadAuthorities();
  }, [loadAuthorities]);
  useEffect(() => {
    setSelectedRecord(null);
    setRequests([]);
    setKeys([]);
    setRequestCursor(null);
    setDetailsAt(null);
    setRevokeAuthorityConfirmed(false);
    setRevokeKeyId(null);
    if (selectedId) void loadDetails(selectedId);
    else {
      detailGeneration.current += 1;
      setDetailLoading(false);
      setDetailError('');
    }
  }, [selectedId, loadDetails]);
  function changeField(name: keyof StandingPreviewFields, value: string) {
    setFields((current) => ({ ...current, [name]: value }));
    setPreview(null);
    setConsentConfirmed(false);
  }
  async function perform(name: string, action: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(name);
    setError('');
    setNotice('');
    try {
      await action();
    } catch (failure) {
      if (live.current) setError(errorMessage(failure));
    } finally {
      busyRef.current = false;
      if (live.current) setBusy('');
    }
  }
  async function getPreview() {
    await perform('preview', async () => {
      setPreview(null);
      setConsentConfirmed(false);
      const data = await request<Preview>(base + '/preview', {
        method: 'POST',
        body: standingPreviewInput(fields),
      });
      if (live.current) setPreview(data);
    });
  }
  async function authorize() {
    await perform('authorize', async () => {
      if (!pendingAuthority.current) {
        if (!preview || !consentConfirmed)
          throw new Error('Review and confirm the exact consent before authorization.');
        pendingAuthority.current = {
          body: {
            consent: preview.consent,
            consentDigest: preview.consentDigest,
            confirmation: 'AUTHORIZE_FINITE_DISTINCT_DRILL_KEY_SCHEDULE',
          },
          key: crypto.randomUUID(),
        };
      }
      const pending = pendingAuthority.current;
      try {
        const created = await request<{ id: string }>(base, {
          method: 'POST',
          body: pending.body,
          key: pending.key,
        });
        if (!created || typeof created.id !== 'string' || !/^[0-9a-f-]{36}$/iu.test(created.id)) {
          throw new Error('Unexpected acknowledgement. Retry the retained authorization request.');
        }
        pendingAuthority.current = null;
        setUnknownAuthority(false);
        setPreview(null);
        setConsentConfirmed(false);
        await loadAuthorities();
        if (live.current) {
          setSelectedId(created.id);
          setNotice(
            'Finite drill authority recorded. No automation credential has been installed. Financial obligations are unchanged.',
          );
        }
      } catch (failure) {
        if (failure instanceof ApiFailure && !failure.uncertain) {
          pendingAuthority.current = null;
          setUnknownAuthority(false);
        } else setUnknownAuthority(true);
        throw failure;
      }
    });
  }
  async function changeState(state: 'ACTIVE' | 'PAUSED' | 'REVOKED') {
    if (!selected) return;
    await perform('state', async () => {
      if (state === 'REVOKED' && !revokeAuthorityConfirmed)
        throw new Error('Confirm the consequences of revocation.');
      const path = '/api/v1/standing-drills/' + encodeURIComponent(selected.id) + '/state';
      const body = { state, revision: selected.revision };
      const identity = path + JSON.stringify(body);
      let key = mutationKeys.current.get(identity);
      if (!key) {
        key = crypto.randomUUID();
        mutationKeys.current.set(identity, key);
      }
      await request(path, { method: 'POST', body, key });
      mutationKeys.current.delete(identity);
      await loadAuthorities();
      await loadDetails(selected.id);
      setRevokeAuthorityConfirmed(false);
      setNotice(
        'Authority state updated. Existing financial obligations and customer-owned recovery artifacts are unchanged. Already processed plaintext cannot be recalled.',
      );
    });
  }
  async function prepareDownload() {
    if (!selected || prepared) return;
    await perform('prepare-key', async () => {
      const origin = httpsOrigin(apiOrigin);
      if (!window.isSecureContext)
        throw new Error('A secure browser context is required to generate an automation credential.');
      const binding = await request<StandingAutomationBinding>(
        '/api/v1/standing-drills/' + encodeURIComponent(selected.id) + '/automation-configuration',
      );
      const credential = await prepareStandingCredential(crypto);
      const config = standingAutomationConfiguration({
        authorityId: selected.id,
        binding,
        prepared: credential,
        apiOrigin: origin,
        identityPath,
      });
      setPrepared({
        authorityId: selected.id,
        credential,
        body: { tokenHash: credential.tokenHash, prefix: credential.prefix },
        idempotencyKey: crypto.randomUUID(),
        config: JSON.stringify(config, null, 2) + '\n',
        downloaded: false,
        outcome: 'NOT_SUBMITTED',
        attempted: false,
      });
      setSavedConfirmed(false);
      setReplaceConfirmed(false);
      setNotice(
        'Credential generated only in this browser. Download and secure the file before installing its hash.',
      );
    });
  }
  function downloadPrepared() {
    if (!prepared) return;
    try {
      const url = URL.createObjectURL(new Blob([prepared.config], { type: 'application/json' }));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'exitbond-standing-' + prepared.authorityId + '.json';
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setPrepared((current) => (current ? { ...current, downloaded: true } : current));
      setNotice(
        'Download requested. Confirm that you saved the private file before installing the credential hash.',
      );
    } catch {
      setError(
        'The browser could not start the download. The same credential remains in memory; retry the download.',
      );
    }
  }
  async function installCredential() {
    if (!prepared) return;
    await perform('install-key', async () => {
      if (!prepared.downloaded || !savedConfirmed || !replaceConfirmed) {
        throw new Error('Download, secure and confirm the configuration before installing the hash.');
      }
      setPrepared((current) => (current ? { ...current, attempted: true } : current));
      try {
        const result = await request<{ id: string; authorityId: string; tokenStoredByPlatform: false }>(
          '/api/v1/standing-drills/' + encodeURIComponent(prepared.authorityId) + '/automation-keys',
          { method: 'POST', body: prepared.body, key: prepared.idempotencyKey },
        );
        if (
          !result ||
          typeof result.id !== 'string' ||
          !/^[0-9a-f-]{36}$/iu.test(result.id) ||
          result.authorityId !== prepared.authorityId ||
          result.tokenStoredByPlatform !== false
        ) {
          throw new Error(
            'Unexpected acknowledgement. Retry the same request and inspect key metadata; do not generate another credential.',
          );
        }
        setPrepared((current) =>
          current ? { ...current, outcome: 'ACKNOWLEDGED', keyId: result.id } : current,
        );
        await loadDetails(prepared.authorityId);
        setNotice(
          'Automation credential hash installed; previous keys revoked. The daemon is not started by this page. Use the saved configuration with the documented customer-run CLI.',
        );
      } catch (failure) {
        if (!(failure instanceof ApiFailure) || failure.uncertain) {
          setPrepared((current) => (current ? { ...current, outcome: 'UNKNOWN' } : current));
        } else {
          setPrepared((current) => (current ? { ...current, attempted: false } : current));
        }
        throw failure;
      }
    });
  }
  async function revokeKey() {
    if (!revokeKeyId || !selected) return;
    await perform('revoke-key', async () => {
      await request('/api/v1/standing-drill-keys/' + encodeURIComponent(revokeKeyId), { method: 'DELETE' });
      setRevokeKeyId(null);
      await loadDetails(selected.id);
      setNotice(
        'Automation key revoked. This does not revoke the independent customer recovery key or recall plaintext.',
      );
    });
  }
  return (
    <section className="fields" aria-labelledby={headingId}>
      <h2 id={headingId}>Finite customer-authorized recovery drills</h2>
      <p>
        Customer owners can authorize a bounded schedule using a distinct drill key. Recent MFA is required.
        Recovery health, reserve funding and legal coverage remain separate. No independent recovery private
        key is uploaded here.
      </p>
      <p>
        Dates use your browser time zone; the consent also lists UTC deadlines. A prepared credential stays
        only in this tab. Navigation or reload can discard it. Keep the downloaded file private; if it is lost
        after installation, revoke the listed key and explicitly prepare a replacement.
      </p>
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
      <fieldset className="form-section fields" disabled={Boolean(busy) || unknownAuthority}>
        <legend>Preview a new finite authorization</legend>
        <label>
          Start (browser local time)
          <input
            type="datetime-local"
            value={fields.startsAt}
            onChange={(event) => changeField('startsAt', event.target.value)}
            required
          />
        </label>
        <label>
          Expiry (browser local time)
          <input
            type="datetime-local"
            value={fields.expiresAt}
            onChange={(event) => changeField('expiresAt', event.target.value)}
            required
          />
        </label>
        <label>
          Run ceiling (1–100)
          <input
            type="text"
            inputMode="numeric"
            value={fields.maxRuns}
            onChange={(event) => changeField('maxRuns', event.target.value)}
            required
          />
        </label>
        <label>
          Accepted distinct drill key fingerprint
          <input
            type="text"
            value={fields.recipientFingerprint}
            onChange={(event) => changeField('recipientFingerprint', event.target.value)}
            autoComplete="off"
            spellCheck={false}
            maxLength={64}
            required
          />
        </label>
        <label>
          Accepted independent customer key fingerprint
          <input
            type="text"
            value={fields.customerRecipientFingerprint}
            onChange={(event) => changeField('customerRecipientFingerprint', event.target.value)}
            autoComplete="off"
            spellCheck={false}
            maxLength={64}
            required
          />
        </label>
        <label>
          Per-run transport budget (application JSON bytes)
          <input
            type="text"
            inputMode="numeric"
            value={fields.perRunTransportBudget}
            onChange={(event) => changeField('perRunTransportBudget', event.target.value)}
            required
          />
        </label>
        <label>
          Total transport budget (application JSON bytes)
          <input
            type="text"
            inputMode="numeric"
            value={fields.totalTransportBudget}
            onChange={(event) => changeField('totalTransportBudget', event.target.value)}
            required
          />
        </label>
        <p>
          The displayed byte budgets are editable defaults, not a guarantee of capacity. The server verifies
          the accepted cadence, all key and scope bindings, finite slots, and current eligible snapshot
          resource limits.
        </p>
        <button type="button" onClick={() => void getPreview()}>
          Preview exact consent
        </button>
      </fieldset>
      {preview && (
        <section className="stack" aria-label="Consent preview">
          <h3>Review before authorization</h3>
          {preview.warning && <p>{preview.warning}</p>}
          <ConsentDetails consent={preview.consent} digest={preview.consentDigest} />
          <label>
            <input
              type="checkbox"
              checked={consentConfirmed}
              disabled={Boolean(busy) || unknownAuthority}
              onChange={(event) => setConsentConfirmed(event.target.checked)}
            />
            I authorize these exact finite slots, keys, limits and expiry, and understand that already
            processed plaintext cannot be recalled.
          </label>
          <button
            type="button"
            disabled={Boolean(busy) || !consentConfirmed}
            onClick={() => void authorize()}
          >
            {unknownAuthority ? 'Retry the same authorization request' : 'Authorize finite schedule'}
          </button>
        </section>
      )}
      {unknownAuthority && (
        <p role="alert">
          Authorization outcome is unknown. The exact consent and request identity have been retained. Retry
          the same request; do not create a new schedule to resolve uncertainty.
        </p>
      )}
      <section className="stack" aria-label="Existing drill authorities">
        <h3>Authorities</h3>
        <button type="button" disabled={loading || Boolean(busy)} onClick={() => void loadAuthorities()}>
          Refresh authorities
        </button>
        <p>Last successful list refresh: {date(refreshedAt)}. Values are not a live execution guarantee.</p>
        {loading && <p role="status">Loading authorities…</p>}
        {listError && <p role="alert">Authority list unavailable or stale: {listError}</p>}
        {!loading && !listError && authorities.length === 0 && (
          <p>No finite drill authorities have been recorded for this agreement.</p>
        )}
        <ul>
          {authorities.map((value) => (
            <li key={value.id}>
              <button
                type="button"
                aria-pressed={selectedId === value.id}
                disabled={Boolean(busy) || Boolean(prepared && prepared.authorityId !== value.id)}
                onClick={() => setSelectedId(value.id)}
              >
                Inspect {value.id}
              </button>{' '}
              {value.state}; {value.consumedRuns} consumed / {value.slotCount} scheduled slots; expires{' '}
              {date(value.expiresAt)}
            </li>
          ))}
        </ul>
        {authorityCursor && (
          <button
            type="button"
            disabled={loading || Boolean(busy)}
            onClick={() => void loadAuthorities(authorityCursor)}
          >
            Load more authorities
          </button>
        )}
      </section>
      {selectedId && !selected && (
        <div>
          {detailLoading && <p role="status">Loading the selected authority…</p>}
          {detailError && <p role="alert">{detailError}</p>}
          <button
            type="button"
            disabled={detailLoading || Boolean(busy)}
            onClick={() => void loadDetails(selectedId)}
          >
            Retry selected authority
          </button>
        </div>
      )}
      {selected && (
        <section className="stack" aria-label="Selected drill authority">
          <h3>Authority {selected.id}</h3>
          <p>
            State: {selected.state}; revision {selected.revision}. Expiry: {date(selected.expiresAt)}. The
            server checks current ownership, MFA, revocation and expiry on every sensitive action.
          </p>
          <p>
            Consumed {selected.consumedRuns} / {selected.slotCount} scheduled slots. Accounted transport:{' '}
            {selected.accountedTransportBytes} bytes; reserved: {selected.reservedTransportBytes} bytes. These
            are application JSON counters, not financial balances.
          </p>
          <ConsentDetails consent={selected.consent} digest={selected.consentDigest} />
          <fieldset className="form-section fields" disabled={Boolean(busy) || Boolean(listError)}>
            <legend>Schedule controls</legend>
            <button
              type="button"
              disabled={selected.state !== 'ACTIVE'}
              onClick={() => void changeState('PAUSED')}
            >
              Pause authority
            </button>
            <button
              type="button"
              disabled={selected.state !== 'PAUSED'}
              onClick={() => void changeState('ACTIVE')}
            >
              Resume original authority
            </button>
            <p>
              Resume retains the original expiry, slots, counters and bindings. It never renews the authority.
              A new MFA sign-in performed after the pause is required, even if this session previously used
              MFA.
            </p>
            {selected.state === 'PAUSED' && !prepared && (
              <p>
                <a href="/auth/login?stepUp=true">Perform fresh MFA before resuming</a>. After sign-in, return
                to this agreement and select the paused authority. No schedule resumes automatically.
              </p>
            )}
            {selected.state === 'PAUSED' && prepared && (
              <p>
                Save and resolve the pending credential preparation before leaving this page for a new MFA
                sign-in.
              </p>
            )}
            <label>
              <input
                type="checkbox"
                checked={revokeAuthorityConfirmed}
                onChange={(event) => setRevokeAuthorityConfirmed(event.target.checked)}
              />
              Revoke future access and request cancellation of dependent work. Already processed plaintext
              cannot be recalled.
            </label>
            <button
              type="button"
              disabled={selected.state === 'REVOKED' || !revokeAuthorityConfirmed}
              onClick={() => void changeState('REVOKED')}
            >
              Revoke authority
            </button>
          </fieldset>
          <button
            type="button"
            disabled={detailLoading || Boolean(busy)}
            onClick={() => void loadDetails(selected.id)}
          >
            Refresh requests and keys
          </button>
          <p>Last complete detail refresh: {date(detailsAt)}</p>
          {detailLoading && <p role="status">Loading requests and credential metadata…</p>}
          {detailError && <p role="alert">Details are partial or stale: {detailError}</p>}
          <h4>Scheduled requests</h4>
          {!detailLoading && !detailError && requests.length === 0 && (
            <p>No due requests have been recorded.</p>
          )}
          <ul>
            {requests.map((value) => (
              <li key={value.id}>
                Slot {value.slot + 1}: {value.state}; due {date(value.dueAt)}; execution cutoff{' '}
                {date(value.executionNotAfter)}. Snapshot: {value.snapshotId ?? 'Not selected'}; job:{' '}
                {value.jobId ?? 'Not accepted'}; grant: {value.grantId ?? 'Not issued'}. Lease attempt{' '}
                {value.leaseAttempt}; accounted {value.accountedTransportBytes} bytes; reserved{' '}
                {value.reservedTransportBytes} bytes.
                {value.errorCode && <strong> Failure: {value.errorCode}.</strong>}
              </li>
            ))}
          </ul>
          {requestCursor && (
            <button
              type="button"
              disabled={detailLoading || Boolean(busy)}
              onClick={() => void loadDetails(selected.id, requestCursor)}
            >
              Load more requests
            </button>
          )}
          <h4>Customer-run automation</h4>
          <p>
            This page does not start a daemon or upload private keys. The downloaded configuration contains a
            secret credential. Store it with restrictive local permissions and run the documented
            customer-held tooling. Local HTTP testing does not verify an externally deployed HTTPS automation
            service.
          </p>
          <fieldset
            className="form-section fields"
            disabled={Boolean(busy) || Boolean(prepared) || Boolean(listError) || selected.state !== 'ACTIVE'}
          >
            <legend>Prepare a private configuration</legend>
            <label>
              Exact deployed HTTPS API origin
              <input
                type="url"
                value={apiOrigin}
                onChange={(event) => setApiOrigin(event.target.value)}
                autoComplete="off"
                placeholder="https://your-deployed-origin"
                required
              />
            </label>
            <label>
              Local path to the distinct drill identity file
              <input
                type="text"
                value={identityPath}
                onChange={(event) => setIdentityPath(event.target.value)}
                autoComplete="off"
                spellCheck={false}
                required
              />
            </label>
            <p>
              The path is written only into your downloaded file; never paste key contents. The entered API
              origin is not contacted by this page. Verify that it belongs to your intended deployment.
            </p>
            <button type="button" onClick={() => void prepareDownload()}>
              Prepare one credential and configuration
            </button>
          </fieldset>
          {prepared && prepared.authorityId === selected.id && (
            <div>
              <p>
                Credential prefix: <code>{prepared.credential.prefix}</code>. Outcome: {prepared.outcome}.
                {prepared.keyId && <> Key record: {prepared.keyId}.</>}
              </p>
              <button type="button" disabled={Boolean(busy)} onClick={downloadPrepared}>
                Download the same private configuration
              </button>
              <label>
                <input
                  type="checkbox"
                  checked={savedConfirmed}
                  disabled={Boolean(busy)}
                  onChange={(event) => setSavedConfirmed(event.target.checked)}
                />
                I have saved this exact configuration privately and understand the platform cannot recover its
                credential.
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={replaceConfirmed}
                  disabled={Boolean(busy)}
                  onChange={(event) => setReplaceConfirmed(event.target.checked)}
                />
                Installing this credential hash revokes all previous automation keys for this authority.
              </label>
              <button
                type="button"
                disabled={
                  Boolean(busy) ||
                  !prepared.downloaded ||
                  !savedConfirmed ||
                  !replaceConfirmed ||
                  prepared.outcome === 'ACKNOWLEDGED'
                }
                onClick={() => void installCredential()}
              >
                {prepared.outcome === 'UNKNOWN'
                  ? 'Retry the same credential installation'
                  : 'Install credential hash'}
              </button>
              {prepared.outcome === 'UNKNOWN' && (
                <p role="alert">
                  Installation may already have succeeded. Only retry this same credential and request. Do not
                  generate another key to resolve an unknown outcome. Metadata below can be refreshed.
                </p>
              )}
              <button
                type="button"
                disabled={Boolean(busy) || prepared.attempted || prepared.outcome !== 'NOT_SUBMITTED'}
                onClick={() => {
                  setPrepared(null);
                  setSavedConfirmed(false);
                  setReplaceConfirmed(false);
                  setNotice(
                    'Unsubmitted preparation discarded. No credential hash was installed; any downloaded file from this preparation is inactive.',
                  );
                }}
              >
                Discard unsubmitted preparation
              </button>
              <button
                type="button"
                disabled={Boolean(busy) || !savedConfirmed || prepared.outcome !== 'ACKNOWLEDGED'}
                onClick={() => {
                  setPrepared(null);
                  setSavedConfirmed(false);
                  setReplaceConfirmed(false);
                  setNotice(
                    'Configuration reference cleared from this view. This is not a guarantee of secure browser-memory erasure; the installed key remains active until revoked or expired.',
                  );
                }}
              >
                I saved the file — close credential preparation
              </button>
            </div>
          )}
          <h4>Automation key metadata</h4>
          {!detailLoading && !detailError && keys.length === 0 && <p>No automation keys recorded.</p>}
          <ul>
            {keys.map((value) => (
              <li key={value.id}>
                <code>{value.prefix}</code>; created {date(value.createdAt)}; expires {date(value.expiresAt)};{' '}
                last used {date(value.lastUsedAt)};{' '}
                {value.revokedAt ? 'revoked ' + date(value.revokedAt) : 'not recorded as revoked'}.
                <button
                  type="button"
                  disabled={Boolean(busy) || Boolean(value.revokedAt)}
                  onClick={() => setRevokeKeyId(value.id)}
                >
                  Review key revocation
                </button>
              </li>
            ))}
          </ul>
          {revokeKeyId && (
            <div role="alertdialog" aria-modal="false" aria-label="Confirm automation key revocation">
              <p>
                Revoke automation key {revokeKeyId}? The customer daemon will lose access. Independent
                recovery artifacts and keys are unchanged.
              </p>
              <button type="button" disabled={Boolean(busy)} onClick={() => void revokeKey()}>
                Confirm key revocation
              </button>
              <button type="button" disabled={Boolean(busy)} onClick={() => setRevokeKeyId(null)}>
                Keep key
              </button>
            </div>
          )}
        </section>
      )}
    </section>
  );
}
