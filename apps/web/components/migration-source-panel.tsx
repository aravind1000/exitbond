'use client';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { MigrationDeliveryGrant } from '../../../packages/domain/src/migration-delivery';
import { MigrationOperations } from '../../../packages/sdk/src/migrations';
import type { ConsoleRequest } from './organization-operations';

export type MigrationSourcePanelProps = {
  request: ConsoleRequest;
  migrationId: string;
  revision: number;
  canManage: boolean;
  canDeliver: boolean;
};

type Descriptor = Awaited<ReturnType<MigrationOperations['sourceDescriptor']>>;
type Binding = Awaited<ReturnType<MigrationOperations['sourceBinding']>>;
type Source = Descriptor | Binding;
const digestPattern = /^[a-f0-9]{64}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The containing console owns the session key; all migration/role changes remount private state. */
export function MigrationSourcePanel(props: MigrationSourcePanelProps) {
  return (
    <MigrationSourceWorkspace
      key={`${props.migrationId}:${props.revision}:${props.canManage}:${props.canDeliver}`}
      {...props}
    />
  );
}

function MigrationSourceWorkspace({
  request,
  migrationId,
  revision,
  canManage,
  canDeliver,
}: MigrationSourcePanelProps) {
  const titleId = useId();
  const api = useMemo(
    () => new MigrationOperations((path, init) => request<unknown>(path, init?.method, init?.body)),
    [request],
  );
  const epoch = useRef(0),
    live = useRef(false),
    running = useRef(false);
  const requestIdentity = useRef(request);
  const [source, setSource] = useState<Source | null>(null),
    [snapshotId, setSnapshotId] = useState(''),
    [recipient, setRecipient] = useState('');
  const [bindingId, setBindingId] = useState(''),
    [packageDigest, setPackageDigest] = useState('');
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [message, setMessage] = useState('');
  const binding = source && 'id' in source ? source : null;
  const validInput = uuidPattern.test(snapshotId) && /^age1[0-9a-z]{58}$/.test(recipient);

  const clearPrivate = useCallback(() => {
    setSource(null);
    setSnapshotId('');
    setRecipient('');
    setBindingId('');
    setPackageDigest('');
  }, []);
  useEffect(() => {
    requestIdentity.current = request;
    live.current = true;
    epoch.current++;
    running.current = false;
    clearPrivate();
    setError('');
    setMessage('');
    setBusy(false);
    return () => {
      live.current = false;
      epoch.current++;
      running.current = false;
    };
  }, [request, clearPrivate]);

  async function run<T>(action: () => Promise<T>, apply: (value: T) => void) {
    if (running.current) return;
    running.current = true;
    const current = ++epoch.current;
    setBusy(true);
    setError('');
    setMessage('');
    setSource(null);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        action(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Error('SOURCE_REQUEST_TIMEOUT')), 15000);
        }),
      ]);
      if (!live.current || epoch.current !== current || requestIdentity.current !== request) return;
      apply(result);
    } catch (failure) {
      if (!live.current || epoch.current !== current || requestIdentity.current !== request) return;
      clearPrivate();
      const reason = failure instanceof Error ? failure.message : '';
      setError(
        /MIGRATION_DELIVERY_STORAGE_UNAVAILABLE|operations041/i.test(reason)
          ? 'Stored source bindings are unavailable in this environment; they require the reviewed operations041 runtime. The current035 descriptor and customer-managed CLI handoff remain separate, unrecorded options.'
          : /DENIED|FORBIDDEN|UNAUTHORIZED|Sign in|Current.*required|session|MFA/i.test(reason)
            ? 'Source access is no longer authorized or fresh MFA is required. Private source details were cleared. Sign in again and reload the current migration.'
            : 'Source request could not be completed. Private details were cleared. Reload the exact binding and current migration before retrying; an interrupted response is not proof that a write failed.',
      );
    } finally {
      clearTimeout(timer);
      if (live.current && epoch.current === current) {
        running.current = false;
        setBusy(false);
      }
    }
  }

  function checked<T extends Source>(value: T, expectedBinding?: string): T {
    if (
      value.grant.migrationId !== migrationId ||
      value.grant.migrationRevision > revision ||
      (expectedBinding && (!('id' in value) || value.id !== expectedBinding))
    )
      throw Error('SOURCE_CONTEXT_CHANGED');
    if (Date.now() >= Date.parse(value.grant.expiresAt)) throw Error('SOURCE_GRANT_EXPIRED');
    return value;
  }
  function accept(value: Source) {
    setSource(value);
    setPackageDigest('');
    if ('id' in value) setBindingId(value.id);
  }
  function describe() {
    if (!canManage || !validInput) return;
    void run(async () => {
      const result = checked(
        await api.sourceDescriptor(migrationId, {
          expectedRevision: revision,
          snapshotId,
          providerRecipient: recipient,
        }),
      );
      if (
        result.grant.snapshotRecordId !== snapshotId ||
        result.grant.providerRecipient !== recipient ||
        result.grant.migrationRevision !== revision
      )
        throw Error('SOURCE_CONTEXT_CHANGED');
      return result;
    }, accept);
  }
  function approve() {
    if (
      !canManage ||
      !validInput ||
      !window.confirm(
        'Approve this exact snapshot, existing object scope and provider public recipient as an immutable source binding? This does not transmit files or approve work/payment.',
      )
    )
      return;
    void run(
      async () => {
        const result = checked(
          await api.bindSource(migrationId, {
            expectedRevision: revision,
            snapshotId,
            providerRecipient: recipient,
          }),
        );
        if (
          result.grant.snapshotRecordId !== snapshotId ||
          result.grant.providerRecipient !== recipient ||
          result.grant.migrationRevision !== revision
        )
          throw Error('SOURCE_CONTEXT_CHANGED');
        return result;
      },
      (value) => {
        accept(value);
        setMessage('Immutable source binding recorded. No package was transmitted.');
      },
    );
  }
  function load() {
    if ((!canManage && !canDeliver) || !uuidPattern.test(bindingId)) return;
    void run(async () => checked(await api.sourceBinding(migrationId, bindingId), bindingId), accept);
  }
  function commit() {
    if (
      !canManage ||
      !binding ||
      binding.packageDigest ||
      !digestPattern.test(packageDigest) ||
      !window.confirm(
        'Record the SHA-256 digest of the actual locally prepared source package against this exact grant? The commitment is immutable and does not attest transmission.',
      )
    )
      return;
    const selected = binding;
    void run(
      async () =>
        checked(
          await api.commitSourcePackage(migrationId, selected.id, {
            grantDigest: selected.grantDigest,
            packageDigest,
          }),
          selected.id,
        ),
      (value) => {
        accept(value);
        setMessage('Package commitment recorded - transmission is not attested');
      },
    );
  }
  function acknowledge() {
    if (
      !canDeliver ||
      !binding ||
      !binding.packageDigest ||
      binding.sourceReceived ||
      packageDigest !== binding.packageDigest ||
      !window.confirm(
        'Confirm you are the assigned provider and have received, decrypted and verified the exact package and full grant locally. This acknowledges source receipt only, not completed migration work, customer acceptance or payment.',
      )
    )
      return;
    const selected = binding;
    void run(
      async () =>
        checked(
          await api.acknowledgeSource(migrationId, selected.id, {
            grantDigest: selected.grantDigest,
            packageDigest,
          }),
          selected.id,
        ),
      accept,
    );
  }
  function download() {
    if (!source || busy) return;
    if (Date.now() >= Date.parse(source.grant.expiresAt)) {
      clearPrivate();
      setError(
        'The source grant has expired. Reload current authority before preparing or sharing any package.',
      );
      return;
    }
    const blob = new Blob([JSON.stringify(source.grant, null, 2) + '\n'], { type: 'application/json' }),
      url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `migration-source-grant-${source.grant.migrationId}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <section className="surface" aria-labelledby={titleId}>
      <div className="surface-heading">
        <h2 id={titleId}>Migration source handoff</h2>
      </div>
      <div className="surface-body fields">
        <p>
          This is customer-managed source input, not provider work delivery. Files and private keys stay
          outside this page. Revoking access cannot recall downloaded or offline copies. Source receipt never
          completes migration work, accepts an invoice or executes payment.
        </p>
        <p>
          Descriptor generation is available on current035; immutable bindings and receipt records require the
          explicitly reviewed operations041 runtime. Every operation rechecks live access and fresh MFA on the
          server.
        </p>
        {error && (
          <p className="notice error" role="alert">
            {error}
          </p>
        )}
        <p role="status" aria-live="polite">
          {busy ? 'Checking current source authority...' : message}
        </p>
        {canManage && (
          <fieldset disabled={busy} className="fields">
            <legend>Customer source selection</legend>
            <label>
              Exact snapshot record ID
              <input
                value={snapshotId}
                onChange={(event) => setSnapshotId(event.target.value.trim())}
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <label>
              Provider age public recipient
              <input
                value={recipient}
                onChange={(event) => setRecipient(event.target.value.trim())}
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <p>
              Use the provider's public encryption recipient, distinct from the original recovery recipients.
              Never paste an age private identity or customer master key.
            </p>
            <button
              className="button button-secondary"
              type="button"
              disabled={!validInput}
              onClick={describe}
            >
              Build source descriptor
            </button>
            <button
              className="button button-secondary"
              type="button"
              disabled={!validInput}
              onClick={approve}
            >
              Approve immutable source binding
            </button>
          </fieldset>
        )}
        {(canManage || canDeliver) && (
          <fieldset disabled={busy} className="fields">
            <legend>Existing immutable binding</legend>
            <label>
              Existing source binding ID
              <input
                value={bindingId}
                onChange={(event) => setBindingId(event.target.value.trim())}
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <button
              className="button button-secondary"
              type="button"
              disabled={!uuidPattern.test(bindingId)}
              onClick={load}
            >
              Load source binding
            </button>
          </fieldset>
        )}
        {!canManage && !canDeliver && (
          <p>Current customer-owner or assigned-provider authority is required to view source details.</p>
        )}
        {source && (
          <div className="fields" style={{ overflowWrap: 'anywhere' }}>
            <h3>{binding ? 'Recorded source binding' : 'Descriptor only - not recorded'}</h3>
            {binding && (
              <dl>
                <dt>Binding ID</dt>
                <dd className="mono">{binding.id}</dd>
                <dt>Package SHA-256 commitment</dt>
                <dd className="mono">{binding.packageDigest ?? 'Not committed'}</dd>
              </dl>
            )}
            <dl>
              <dt>Grant SHA-256 digest</dt>
              <dd className="mono">{source.grantDigest}</dd>
            </dl>
            <GrantDetails grant={source.grant} />
            <button className="button button-secondary" type="button" disabled={busy} onClick={download}>
              Download source grant
            </button>
            <p>
              Download contains only the exact grant JSON for the offline migration CLI. Prepare and verify
              the scoped encrypted package locally; transfer it through an independently authorized
              customer/provider channel. This page uploads and hosts no source package.
            </p>
            {binding?.sourceReceived && (
              <p className="notice" role="status">
                Source received - migration work is not completed
              </p>
            )}
            {binding && !binding.sourceReceived && <p>Provider source receipt has not been recorded.</p>}
            {canManage && binding && !binding.packageDigest && (
              <fieldset disabled={busy} className="fields">
                <legend>Commit locally prepared source package</legend>
                <label>
                  Prepared package SHA-256 digest
                  <input
                    value={packageDigest}
                    onChange={(event) => setPackageDigest(event.target.value.trim())}
                    autoComplete="off"
                    spellCheck={false}
                  />
                </label>
                <button
                  className="button button-secondary"
                  type="button"
                  disabled={!digestPattern.test(packageDigest)}
                  onClick={commit}
                >
                  Commit source package digest
                </button>
              </fieldset>
            )}
            {canDeliver && binding?.packageDigest && !binding.sourceReceived && (
              <fieldset disabled={busy} className="fields">
                <legend>Assigned provider source verification</legend>
                <p>
                  Independently compare the full grant, object IDs, recipient and locally verified package
                  digest before acknowledging. A matching typed hash is not a substitute for local
                  verification.
                </p>
                <label>
                  Verified received package SHA-256 digest
                  <input
                    value={packageDigest}
                    onChange={(event) => setPackageDigest(event.target.value.trim())}
                    autoComplete="off"
                    spellCheck={false}
                  />
                </label>
                <button
                  className="button button-secondary"
                  type="button"
                  disabled={!digestPattern.test(packageDigest) || packageDigest !== binding.packageDigest}
                  onClick={acknowledge}
                >
                  Acknowledge verified source receipt
                </button>
              </fieldset>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

function GrantDetails({ grant }: { grant: MigrationDeliveryGrant }) {
  const fields: Array<[string, string | number]> = [
    ['Migration ID', grant.migrationId],
    ['Approved migration revision', grant.migrationRevision],
    ['Claim ID', grant.claimId],
    ['Customer organization ID', grant.customerId],
    ['Provider ID', grant.providerId],
    ['Agreement ID', grant.agreementId],
    ['Terms SHA-256 digest', grant.termsDigest],
    ['Snapshot record ID', grant.snapshotRecordId],
    ['Source export snapshot ID', grant.snapshotId],
    ['Source manifest SHA-256 digest', grant.sourceManifestDigest],
    ['Provider public recipient', grant.providerRecipient],
    ['Provider recipient SHA-256 fingerprint', grant.providerRecipientFingerprint],
    ['Issued at (UTC)', grant.issuedAt],
    ['Expires at (UTC)', grant.expiresAt],
  ];
  return (
    <>
      <dl>
        {fields.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd className="mono">{value}</dd>
          </div>
        ))}
      </dl>
      <h4>Exact granted object IDs</h4>
      <ul>
        {grant.objectIds.map((object) => (
          <li className="mono" key={object}>
            {object}
          </li>
        ))}
      </ul>
    </>
  );
}
