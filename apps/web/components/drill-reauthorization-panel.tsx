'use client';
import { useRef, useState } from 'react';

type Metadata = {
  jobId: string;
  snapshotId: string;
  termsDigest: string;
  manifestDigest: string;
  recipientFingerprint: string;
  dispatchExists: boolean;
  state: string;
};
type Draft = {
  jobId: string;
  state: 'DRAFT';
  binding: {
    grantId: string;
    snapshotId: string;
    termsDigest: string;
    manifestDigest: string;
    recipientFingerprint: string;
    expiresAt: string;
  };
  wrappingKey: { keyArn: string; fingerprint: string; publicKeySpkiBase64: string };
};
const failure = (value: unknown) =>
  value instanceof Error ? value.message : 'Request failed. Refresh the original job and retry.';
function download(name: string, value: unknown) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(value, null, 2) + '\n'], { type: 'application/json' }),
  );
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}
export function DrillReauthorizationPanel({
  jobId,
  csrfToken,
  onComplete,
}: {
  jobId: string;
  csrfToken: string;
  onComplete: () => Promise<void>;
}) {
  const [metadata, setMetadata] = useState<Metadata | null>(null),
    [draft, setDraft] = useState<Draft | null>(null),
    [ciphertext, setCiphertext] = useState('');
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [message, setMessage] = useState(''),
    [confirmed, setConfirmed] = useState(false);
  const keys = useRef(new Map<string, string>());
  async function request<T>(suffix: string, body?: unknown): Promise<T> {
    const path = `/api/v1/recovery-drill-jobs/${jobId}/reauthorization${suffix}`;
    const operation = path + JSON.stringify(body ?? null);
    if (body !== undefined && !keys.current.has(operation)) keys.current.set(operation, crypto.randomUUID());
    const response = await fetch(path, {
      method: body === undefined ? 'GET' : 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers:
        body === undefined
          ? {}
          : {
              'content-type': 'application/json',
              'x-csrf-token': csrfToken,
              'idempotency-key': keys.current.get(operation)!,
            },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = await response.json();
    if (!response.ok)
      throw new Error(
        `${result.error?.code ?? 'REQUEST_FAILED'}: ${result.error?.message ?? 'Recovery authorization unavailable'}`,
      );
    keys.current.delete(operation);
    return result as T;
  }
  async function act(operation: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await operation();
    } catch (value) {
      setError(failure(value));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="fields" aria-label={`Restore authorization for recovery job ${jobId}`}>
      <p>
        The original accepted recovery job needs fresh customer authorization. Financial obligations and
        independent customer recovery are unchanged. A launched or uncertain task must be reconciled before a
        replacement can be authorized.
      </p>
      <a href="/auth/login">Sign in with fresh MFA</a>
      {error && <p role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
      <button
        type="button"
        disabled={busy}
        onClick={() =>
          void act(async () => {
            setMetadata(await request<Metadata>(''));
            setDraft(null);
            setCiphertext('');
            setConfirmed(false);
          })
        }
      >
        Review original recovery job
      </button>
      {metadata && (
        <div className="stack">
          <p>
            Snapshot: <code>{metadata.snapshotId}</code>. Exact terms: <code>{metadata.termsDigest}</code>.
            Manifest: <code>{metadata.manifestDigest}</code>. Distinct drill recipient:{' '}
            <code>{metadata.recipientFingerprint}</code>.
          </p>
          {metadata.dispatchExists ? (
            <p role="status">
              A prior task exists. Contact the operator for reconciliation; no new launch is authorized here.
            </p>
          ) : (
            <button
              type="button"
              disabled={busy || metadata.state !== 'WAITING_DEPENDENCY'}
              onClick={() =>
                void act(async () => {
                  const value = await request<Draft>('', {});
                  if (
                    value.jobId !== jobId ||
                    value.binding.snapshotId !== metadata.snapshotId ||
                    value.binding.termsDigest !== metadata.termsDigest ||
                    value.binding.manifestDigest !== metadata.manifestDigest ||
                    value.binding.recipientFingerprint !== metadata.recipientFingerprint
                  )
                    throw new Error('BINDING_CHANGED: reload the original job');
                  setDraft(value);
                  setCiphertext('');
                  setConfirmed(false);
                })
              }
            >
              Prepare replacement consent
            </button>
          )}
        </div>
      )}
      {draft && (
        <fieldset className="form-section fields">
          <legend>Authorize this original job only</legend>
          <p>
            New grant: <code>{draft.binding.grantId}</code>. Expires{' '}
            <time dateTime={draft.binding.expiresAt}>
              {new Date(draft.binding.expiresAt).toLocaleString()}
            </time>
            . This does not extend the expired grant or change the artifact.
          </p>
          <p>
            Wrapping key: <code>{draft.wrappingKey.keyArn}</code>. SPKI fingerprint:{' '}
            <code>{draft.wrappingKey.fingerprint}</code>. Verify this full key and fingerprint independently
            before sealing.
          </p>
          <button type="button" disabled={busy} onClick={() => download('drill-binding.json', draft.binding)}>
            Download exact grant binding
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => download('drill-public-key-verify-pin.json', draft.wrappingKey)}
          >
            Download public wrapping key
          </button>
          <p>
            On your computer run the documented drill-grant CLI with your distinct drill identity, the
            downloaded binding and independently pinned public key. Never upload an AGE private identity or
            the independent customer recovery key.
          </p>
          <code>
            pnpm drill:grant seal DISTINCT_DRILL_IDENTITY drill-binding.json PINNED_KEY.json approval.json
          </code>
          <label>
            Encrypted CLI approval file
            <input
              type="file"
              accept="application/json,.json"
              disabled={busy}
              onChange={(event) => {
                const file = event.target.files?.[0];
                setCiphertext('');
                setConfirmed(false);
                void act(async () => {
                  if (!file || file.size > 2048)
                    throw new Error('Choose the bounded encrypted approval JSON, not a private key');
                  const value: unknown = JSON.parse(await file.text());
                  if (!value || typeof value !== 'object' || Array.isArray(value))
                    throw new Error('Invalid encrypted approval file');
                  const v = value as Record<string, unknown>;
                  if (
                    Object.keys(v).sort().join(',') !== 'ciphertextBase64,confirmation' ||
                    v.confirmation !== 'AUTHORIZE_DISTINCT_DRILL_KEY_NOT_CUSTOMER_RECOVERY_KEY' ||
                    typeof v.ciphertextBase64 !== 'string' ||
                    !/^[A-Za-z0-9+/]{683}=$/.test(v.ciphertextBase64)
                  )
                    throw new Error('Only the exact encrypted drill-grant CLI output is accepted');
                  setCiphertext(v.ciphertextBase64);
                });
              }}
            />
          </label>
          <label>
            <input
              type="checkbox"
              checked={confirmed}
              disabled={busy || !ciphertext}
              onChange={(event) => setConfirmed(event.target.checked)}
            />
            I verified the exact original job, terms, artifact, expiry and wrapping-key pin, and authorize
            only the distinct drill key.
          </label>
          <button
            type="button"
            disabled={busy || !confirmed || !ciphertext}
            onClick={() =>
              void act(async () => {
                await request(`/${draft.binding.grantId}/approve`, {
                  ciphertextBase64: ciphertext,
                  confirmation: 'AUTHORIZE_REPLACEMENT_DISTINCT_DRILL_KEY_FOR_ORIGINAL_JOB',
                });
                setCiphertext('');
                setConfirmed(false);
                setDraft(null);
                setMessage(
                  'Replacement consent recorded for the same original job. Resource inspection is still pending; recovery is not yet verified.',
                );
                await onComplete();
              })
            }
          >
            Authorize replacement for original job
          </button>
        </fieldset>
      )}
    </section>
  );
}
