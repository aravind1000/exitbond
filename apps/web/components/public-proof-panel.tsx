'use client';
import { useCallback, useEffect, useRef, useState } from 'react';

type Publication = {
  slug: string;
  label: string;
  scopeSummary: string;
  exclusions: string[];
  allowedOrigins: string[];
  state: string;
};
export function PublicProofPanel({
  agreementId,
  termsDigest,
  csrfToken,
  isCustomerOwner,
}: {
  agreementId: string;
  termsDigest: string;
  csrfToken: string;
  isCustomerOwner: boolean;
}) {
  const [publication, setPublication] = useState<Publication | null>(null),
    [error, setError] = useState(''),
    [message, setMessage] = useState(''),
    [busy, setBusy] = useState(false);
  const [label, setLabel] = useState(''),
    [scope, setScope] = useState(''),
    [exclusions, setExclusions] = useState(''),
    [origins, setOrigins] = useState(''),
    [ack, setAck] = useState(false);
  const pending = useRef(new Map<string, string>());
  const request = useCallback(
    async (path: string, method = 'GET', body?: unknown) => {
      const headers: Record<string, string> = { 'x-csrf-token': csrfToken };
      if (body !== undefined) headers['content-type'] = 'application/json';
      if (method === 'POST') {
        const identity = agreementId + JSON.stringify(body);
        let key = pending.current.get(identity);
        if (!key) {
          key = crypto.randomUUID();
          pending.current.set(identity, key);
        }
        headers['idempotency-key'] = key;
      }
      const r = await fetch('/api/v1/agreements/' + agreementId + '/public-proof' + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        cache: 'no-store',
      });
      const value = r.status === 204 ? undefined : await r.json();
      if (!r.ok) throw Error(value?.error?.message ?? 'Publication request failed');
      if (method === 'DELETE') pending.current.clear();
      return value;
    },
    [agreementId, csrfToken],
  );
  useEffect(() => {
    let active = true;
    void request('')
      .then((value) => {
        if (active) setPublication(value.publication);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [request]);
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Request failed');
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="surface">
      <div className="surface-heading">
        <h2>Public proof & badge</h2>
      </div>
      <div className="surface-body fields">
        {error && (
          <p role="alert" className="notice error">
            {error}
          </p>
        )}
        {message && (
          <p role="status" className="notice">
            {message}
          </p>
        )}
        <p>
          Private by default. Only the customer owner can publish a minimal, version-bound projection.
          Publication exposes the selected label, scope, exclusions, reserve cap/amount and public contract
          reference, never document contents. Public URLs can be copied; origin restrictions are an embedding
          control, not secrecy.
        </p>
        {publication?.state === 'PUBLISHED' ? (
          <>
            <p>
              <a href={'/protection/' + publication.slug} target="_blank" rel="noreferrer">
                Open consented public proof
              </a>
            </p>
            <label>
              Badge markup (use your deployed ExitBond HTTPS origin)
              <textarea
                readOnly
                rows={4}
                value={
                  '<a href="' +
                  location.origin +
                  '/protection/' +
                  publication.slug +
                  '" rel="noopener"><img src="' +
                  location.origin +
                  '/api/v1/public-proofs/' +
                  publication.slug +
                  '/badge.svg" alt="ExitBond evidence — inspect all dimensions" /></a>'
                }
              />
            </label>
            {isCustomerOwner && (
              <button
                type="button"
                className="button button-secondary"
                disabled={busy}
                onClick={() => {
                  if (
                    confirm(
                      'Withdraw public visibility now? Existing copies cannot be recalled. Agreement and financial obligations remain unchanged.',
                    )
                  )
                    void run(async () => {
                      await request('', 'DELETE');
                      setPublication(null);
                      setMessage('Public visibility revoked. The old URL no longer returns evidence.');
                    });
                }}
              >
                Revoke public visibility
              </button>
            )}
          </>
        ) : isCustomerOwner ? (
          <form
            className="fields"
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                await request('', 'POST', {
                  label,
                  scopeSummary: scope,
                  exclusions: exclusions.split('\n').filter(Boolean),
                  allowedOrigins: origins.split('\n').filter(Boolean),
                  termsDigest,
                  publishFinancialReference: true,
                  noPrivateContentAcknowledged: ack,
                });
                setPublication((await request('')).publication);
                setMessage(
                  'Consented public projection published. Read its dimensions; publication does not establish funded protection.',
                );
              });
            }}
          >
            <label>
              Non-identifying public label
              <input
                required
                minLength={3}
                maxLength={80}
                value={label}
                onChange={(e) => setLabel(e.target.value)}
              />
            </label>
            <label>
              Customer-provided public description (accepted scope is shown separately)
              <textarea
                required
                minLength={20}
                maxLength={600}
                value={scope}
                onChange={(e) => setScope(e.target.value)}
              />
            </label>
            <label>
              Exclusions, one per line; include every exact accepted exclusion
              <textarea required value={exclusions} onChange={(e) => setExclusions(e.target.value)} />
            </label>
            <label>
              Approved embedding HTTPS origins, one per line
              <textarea
                required
                value={origins}
                onChange={(e) => setOrigins(e.target.value)}
                placeholder="https://vendor.example"
              />
            </label>
            <label className="check-row">
              <input required type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />I
              reviewed this exact terms version and approve publishing these descriptions and financial
              references, without confidential or personal information.
            </label>
            <button type="submit" className="button" disabled={!ack || busy}>
              Consent and publish
            </button>
          </form>
        ) : (
          <p>No active public projection. Customer-owner consent is required.</p>
        )}
      </div>
    </section>
  );
}
