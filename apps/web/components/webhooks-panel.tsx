'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ScrollRegion } from './scroll-region';

type Endpoint = {
  id: string;
  url: string;
  events: string[];
  state: string;
  keyVersion: number;
  revision: number;
};
type Delivery = {
  id: string;
  eventId: string;
  state: string;
  attempts: number;
  replays: number;
  lastStatus: number | null;
  lastError: string | null;
  createdAt: string;
};
type Page<T> = { items: T[]; nextCursor: string | null };
const events = [
  'agreement.drafted.v1',
  'agreement.accepted.v1',
  'recovery.requested.v1',
  'claim.transitioned.v1',
  'migration.transitioned.v1',
];
export function WebhooksPanel({ organizationId, csrfToken }: { organizationId: string; csrfToken: string }) {
  const [endpoints, setEndpoints] = useState<Page<Endpoint>>({ items: [], nextCursor: null });
  const [deliveries, setDeliveries] = useState<Page<Delivery>>({ items: [], nextCursor: null });
  const [selected, setSelected] = useState<Endpoint | null>(null),
    [url, setUrl] = useState(''),
    [secret, setSecret] = useState('');
  const [eventTypes, setEventTypes] = useState<string[]>(['agreement.accepted.v1']),
    [overlap, setOverlap] = useState('300');
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [message, setMessage] = useState('');
  const generation = useRef(0),
    pending = useRef(new Map<string, string>());
  const request = useCallback(
    async function request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
      const headers: Record<string, string> = {};
      if (method !== 'GET') {
        headers['x-csrf-token'] = csrfToken;
        const fingerprint = method + path + JSON.stringify(body ?? {});
        let key = pending.current.get(fingerprint);
        if (!key) {
          key = crypto.randomUUID();
          pending.current.set(fingerprint, key);
        }
        headers['idempotency-key'] = key;
      }
      if (body !== undefined) headers['content-type'] = 'application/json';
      const response = await fetch('/api/v1' + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        cache: 'no-store',
      });
      const value = response.status === 204 ? undefined : await response.json();
      if (!response.ok)
        throw Error(value?.error?.message ?? 'Webhook request failed. Retry after checking your session.');
      return value as T;
    },
    [csrfToken],
  );
  const load = useCallback(
    async (cursor?: string) => {
      const current = generation.current;
      const value = await request<Page<Endpoint>>(
        '/webhooks?organizationId=' +
          encodeURIComponent(organizationId) +
          (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
      );
      if (current === generation.current)
        setEndpoints((old) => (cursor ? { ...value, items: [...old.items, ...value.items] } : value));
    },
    [organizationId, request],
  );
  useEffect(() => {
    generation.current++;
    setSelected(null);
    setSecret('');
    setError('');
    setMessage('');
    setEndpoints({ items: [], nextCursor: null });
    setDeliveries({ items: [], nextCursor: null });
    pending.current.clear();
    void load().catch((e) => setError(e.message));
    return () => {
      generation.current++;
    };
  }, [load]);
  useEffect(() => {
    if (!secret) return;
    const timer = setTimeout(() => setSecret(''), 300000);
    return () => clearTimeout(timer);
  }, [secret]);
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
  async function history(endpoint: Endpoint, cursor?: string) {
    const current = generation.current;
    const value = await request<Page<Delivery>>(
      '/webhooks/' + endpoint.id + '/deliveries' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''),
    );
    if (current === generation.current) {
      setSelected(endpoint);
      setDeliveries((old) => (cursor ? { ...value, items: [...old.items, ...value.items] } : value));
    }
  }
  function generate() {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    setSecret(
      btoa(String.fromCharCode(...bytes))
        .replaceAll('+', '-')
        .replaceAll('/', '_')
        .replaceAll('=', ''),
    );
    bytes.fill(0);
  }
  return (
    <section className="stack" aria-labelledby="webhook-title">
      <div>
        <p className="eyebrow">Signed delivery</p>
        <h2 id="webhook-title">Webhooks</h2>
        <p className="muted">
          At least once, with stable event IDs. Verify the timestamp and HMAC over the original body, then
          deduplicate in your own transaction. URLs must be public HTTPS without credentials, query strings or
          redirects.
        </p>
      </div>
      {error && (
        <p role="alert" className="alert alert-error">
          {error}
        </p>
      )}
      {message && (
        <p role="status" className="alert">
          {message}
        </p>
      )}
      <form
        className="panel stack"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            await request('/webhooks', 'POST', { organizationId, url, events: eventTypes, secret });
            setSecret('');
            setUrl('');
            await load();
            setMessage(
              'Endpoint registered. Delivery requires the configured managed-key worker; registration is not delivery confirmation.',
            );
          });
        }}
      >
        <h3>Register an endpoint</h3>
        <label className="field">
          Receiver HTTPS URL
          <input
            type="url"
            required
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://receiver.example/webhooks/exitbond"
            maxLength={2048}
          />
        </label>
        <fieldset className="form-section fields">
          <legend>Event subscriptions</legend>
          {events.map((event) => (
            <label key={event} className="check-row">
              <input
                type="checkbox"
                checked={eventTypes.includes(event)}
                onChange={(e) =>
                  setEventTypes((old) =>
                    e.target.checked ? [...old, event] : old.filter((v) => v !== event),
                  )
                }
              />
              {event}
            </label>
          ))}
        </fieldset>
        <label className="field">
          Signing secret (32 bytes, base64url)
          <input
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            pattern="[A-Za-z0-9_-]{43}"
            required
            aria-describedby="webhook-secret-help"
          />
        </label>
        <p id="webhook-secret-help" className="muted">
          Generate locally, copy to your receiver's secret manager, then register. ExitBond never returns the
          secret. This field clears after five minutes and on navigation.
        </p>
        <div className="actions">
          <button type="button" className="button secondary" disabled={busy} onClick={generate}>
            Generate secret locally
          </button>
          <button
            type="button"
            className="button secondary"
            disabled={!secret || busy}
            onClick={() =>
              void run(async () => {
                await navigator.clipboard.writeText(secret);
                setMessage('Copied. Store securely and clear your clipboard after use.');
              })
            }
          >
            Copy secret
          </button>
          <button type="submit" className="button" disabled={busy || eventTypes.length === 0}>
            Register endpoint
          </button>
        </div>
      </form>
      <div className="panel">
        <div className="section-heading">
          <h3>Registered endpoints</h3>
          <button
            type="button"
            className="button secondary"
            disabled={busy}
            onClick={() => void run(() => load())}
          >
            Refresh endpoints
          </button>
        </div>
        {endpoints.items.length === 0 ? (
          <p className="muted">No endpoints are visible for this organization.</p>
        ) : (
          <ScrollRegion label="Registered webhook endpoints">
            <table>
              <thead>
                <tr>
                  <th>URL / events</th>
                  <th>State</th>
                  <th>Key version</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {endpoints.items.map((endpoint) => (
                  <tr key={endpoint.id}>
                    <td>
                      <span className="mono">{endpoint.url}</span>
                      <br />
                      {endpoint.events.join(', ')}
                    </td>
                    <td>{endpoint.state}</td>
                    <td>{endpoint.keyVersion}</td>
                    <td>
                      <div className="actions">
                        <button
                          type="button"
                          className="button secondary"
                          disabled={busy}
                          onClick={() => void run(() => history(endpoint))}
                        >
                          Delivery history
                        </button>
                        {endpoint.state === 'ACTIVE' && (
                          <button
                            type="button"
                            className="button secondary"
                            disabled={busy}
                            onClick={() => {
                              if (
                                confirm(
                                  'Revoke this endpoint and stop future deliveries? Previously delivered data cannot be recalled.',
                                )
                              )
                                void run(async () => {
                                  await request('/webhooks/' + endpoint.id, 'DELETE');
                                  await load();
                                  setSelected(null);
                                  setSecret('');
                                  setMessage('Endpoint revoked.');
                                });
                            }}
                          >
                            Revoke endpoint
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollRegion>
        )}
        {endpoints.nextCursor && (
          <button
            type="button"
            className="button secondary"
            disabled={busy}
            onClick={() => void run(() => load(endpoints.nextCursor ?? undefined))}
          >
            More endpoints
          </button>
        )}
      </div>
      {selected && (
        <div className="panel stack">
          <h3>Delivery history · {selected.url}</h3>
          <p className="muted">
            A timeout can occur after your receiver commits. A replay keeps the event ID and may cause another
            delivery, not another business effect when your receiver deduplicates.
          </p>
          {deliveries.items.length === 0 ? (
            <p>No deliveries recorded.</p>
          ) : (
            <ScrollRegion label="Webhook delivery history">
              <table>
                <thead>
                  <tr>
                    <th>Event / time</th>
                    <th>State</th>
                    <th>Attempts</th>
                    <th>Last outcome</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {deliveries.items.map((delivery) => (
                    <tr key={delivery.id}>
                      <td>
                        <span className="mono">{delivery.eventId}</span>
                        <br />
                        {new Date(delivery.createdAt).toLocaleString()}
                      </td>
                      <td>{delivery.state}</td>
                      <td>{delivery.attempts}</td>
                      <td>{delivery.lastStatus ?? delivery.lastError ?? 'Not recorded'}</td>
                      <td>
                        {delivery.state === 'DEAD' && delivery.replays < 5 && selected.state === 'ACTIVE' && (
                          <button
                            type="button"
                            className="button secondary"
                            disabled={busy}
                            onClick={() => {
                              if (confirm('Replay this dead delivery with the same event ID?'))
                                void run(async () => {
                                  await request(
                                    '/webhooks/' + selected.id + '/deliveries/' + delivery.id + '/replay',
                                    'POST',
                                    {},
                                  );
                                  await history(selected);
                                  setMessage('Replay queued. Delivery has not yet been confirmed.');
                                });
                            }}
                          >
                            Replay delivery
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </ScrollRegion>
          )}
          {deliveries.nextCursor && (
            <button
              type="button"
              className="button secondary"
              disabled={busy}
              onClick={() => void run(() => history(selected, deliveries.nextCursor ?? undefined))}
            >
              More deliveries
            </button>
          )}
          {selected.state === 'ACTIVE' && (
            <form
              className="stack"
              onSubmit={(e) => {
                e.preventDefault();
                if (
                  confirm(
                    'Rotate the endpoint key? Configure the receiver for both keys during the overlap first.',
                  )
                )
                  void run(async () => {
                    await request('/webhooks/' + selected.id + '/rotate', 'POST', {
                      expectedRevision: selected.revision,
                      secret,
                      overlapSeconds: Number(overlap),
                    });
                    setSecret('');
                    setSelected(null);
                    await load();
                    setMessage('Key rotated. The previous key is accepted only for the configured overlap.');
                  });
              }}
            >
              <h3>Rotate signing key</h3>
              <p>
                Use the signing-secret field above for the replacement key. Rotation requires fresh MFA.
                Configure your receiver before rotating.
              </p>
              <label className="field">
                Overlap in seconds
                <input
                  type="number"
                  min={0}
                  max={3600}
                  required
                  value={overlap}
                  onChange={(e) => setOverlap(e.target.value)}
                />
              </label>
              <button
                type="submit"
                className="button secondary"
                disabled={busy || !/^[A-Za-z0-9_-]{43}$/.test(secret)}
              >
                Rotate key
              </button>
            </form>
          )}
        </div>
      )}
    </section>
  );
}
