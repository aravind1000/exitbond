'use client';
import { useEffect, useId, useRef, useState } from 'react';
import type { LegalHoldPage, PrivacyReviewDetail } from '../../../packages/domain/src/privacy';
import { PrivacyReviewOperations } from '../../../packages/sdk/src/privacy';

/** Optional reviewed-runtime surface. A missing route is an explicit unavailable state, never a bypass. */
export function PrivacyReviewPanel({
  organizationId,
  csrfToken,
}: {
  organizationId?: string;
  csrfToken: string;
}) {
  const id = useId(),
    mounted = useRef(true),
    active = useRef(false),
    keys = useRef(new Map<string, string>());
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [notice, setNotice] = useState('');
  const [org, setOrg] = useState(organizationId ?? ''),
    [requestId, setRequestId] = useState('');
  const [queue, setQueue] = useState<Awaited<ReturnType<PrivacyReviewOperations['queue']>> | null>(null);
  const [holds, setHolds] = useState<LegalHoldPage | null>(null),
    [detail, setDetail] = useState<PrivacyReviewDetail | null>(null);
  const [reference, setReference] = useState(''),
    [reason, setReason] = useState(''),
    [placeConfirmed, setPlaceConfirmed] = useState(false);
  const [releaseReference, setReleaseReference] = useState(''),
    [releaseConfirmed, setReleaseConfirmed] = useState(false);
  const [reviewReference, setReviewReference] = useState(''),
    [reviewState, setReviewState] = useState<'UNDER_REVIEW' | 'HELD' | 'WITHDRAWN'>('HELD');
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const clear = () => {
    setQueue(null);
    setHolds(null);
    setDetail(null);
    setNotice('');
    setRequestId('');
    setOrg(organizationId ?? '');
    setReference('');
    setReason('');
    setPlaceConfirmed(false);
    setReleaseReference('');
    setReleaseConfirmed(false);
    setReviewReference('');
    keys.current.clear();
  };
  const operations = new PrivacyReviewOperations(
    async <T,>(
      path: string,
      init?: { method?: string; body?: unknown; idempotencyKey?: string },
    ): Promise<T> => {
      const response = await fetch('/api/v1' + path, {
        method: init?.method ?? 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        headers: {
          accept: 'application/json',
          ...(init?.body === undefined
            ? {}
            : { 'content-type': 'application/json', 'x-csrf-token': csrfToken }),
          ...(init?.idempotencyKey ? { 'idempotency-key': init.idempotencyKey } : {}),
        },
        ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
      const value = await response.json().catch(() => null);
      if (!mounted.current) throw Error('OBSOLETE');
      if (!response.ok) {
        if ([401, 403, 404].includes(response.status)) clear();
        throw Error(
          response.status === 404
            ? 'Reviewed privacy controls are unavailable on this runtime, or the record is no longer accessible.'
            : response.status === 401
              ? 'Sign in again to load private review records.'
              : value?.error?.code === 'STEP_UP_REQUIRED'
                ? 'Sign in again with MFA to review privacy records.'
                : response.status === 403
                  ? 'Your current assignment does not authorize this review action.'
                  : response.status === 409
                    ? 'The record changed or a legal hold prevents this action. Reload before reviewing again.'
                    : 'The review request failed. Reload to inspect its recorded outcome before retrying.',
        );
      }
      return value as T;
    },
  );
  const run = async (action: () => Promise<void>) => {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : 'Request failed.');
    } finally {
      active.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const key = (action: string, body: unknown) => {
    const fingerprint = action + JSON.stringify(body),
      existing = keys.current.get(fingerprint);
    if (existing) return existing;
    const value = crypto.randomUUID();
    keys.current.set(fingerprint, value);
    return value;
  };
  const loadDetail = async (target: string) => {
    const result = await operations.detail(target);
    if (mounted.current) {
      setDetail(result);
      setRequestId(target);
    }
  };
  return (
    <details>
      <summary>Reviewed privacy requests and legal holds</summary>
      <p>
        These controls require the reviewed privacy runtime. Security actions require a current assigned
        security operator and fresh MFA. A review records decisions and blockers; it cannot complete deletion
        or offboarding.
      </p>
      <button
        type="button"
        disabled={busy}
        onClick={() =>
          void run(async () => {
            const result = await operations.queue();
            if (mounted.current) setQueue(result);
          })
        }
      >
        Load assigned security review queue
      </button>
      {queue && (
        <>
          {queue.items.length ? (
            <ul>
              {queue.items.map((item) => (
                <li key={item.id}>
                  <button type="button" disabled={busy} onClick={() => void run(() => loadDetail(item.id))}>
                    {item.kind.replaceAll('_', ' ')} · {item.state.replaceAll('_', ' ')} · {item.id}
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p>No requests in this queue page.</p>
          )}
          {queue.nextCursor && (
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const result = await operations.queue({ cursor: queue.nextCursor ?? undefined });
                  if (mounted.current) setQueue(result);
                })
              }
            >
              Next review queue page
            </button>
          )}
        </>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(() => loadDetail(requestId));
        }}
      >
        <label htmlFor={`${id}-request`}>Privacy request reference</label>
        <input
          id={`${id}-request`}
          value={requestId}
          onChange={(e) => setRequestId(e.target.value)}
          disabled={busy}
          required
        />
        <button type="submit" disabled={busy}>
          Load request review
        </button>
      </form>
      {detail && (
        <>
          <p>
            {detail.request.kind.replaceAll('_', ' ')}: {detail.request.state.replaceAll('_', ' ')}. Revision{' '}
            {detail.request.revision}. {detail.request.reason}
          </p>
          <p>Customer artifacts and financial obligations remain unchanged.</p>
          {detail.blockers && (
            <ul>
              {detail.blockers.map((blocker) => (
                <li key={blocker}>{blocker.replaceAll('_', ' ')}</li>
              ))}
            </ul>
          )}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                const body = {
                  expectedRevision: detail.request.revision,
                  state: reviewState,
                  reference: reviewReference,
                };
                await operations.review(detail.request.id, body, key('review:' + detail.request.id, body));
                await loadDetail(detail.request.id);
                if (mounted.current)
                  setNotice('Review recorded. No export, deletion or offboarding was marked fulfilled.');
              });
            }}
          >
            <label htmlFor={`${id}-state`}>Review action</label>
            <select
              id={`${id}-state`}
              value={reviewState}
              onChange={(e) => setReviewState(e.target.value as typeof reviewState)}
              disabled={busy}
            >
              <option value="HELD">Record retention hold (security operator)</option>
              <option value="UNDER_REVIEW">Under review (security operator)</option>
              <option value="WITHDRAWN">Withdraw my request (requester)</option>
            </select>
            <label htmlFor={`${id}-review-ref`}>Actual review reference</label>
            <input
              id={`${id}-review-ref`}
              minLength={10}
              maxLength={300}
              value={reviewReference}
              onChange={(e) => setReviewReference(e.target.value)}
              disabled={busy}
              required
            />
            <button type="submit" disabled={busy}>
              Record review action
            </button>
          </form>
          <p>Showing at most the latest {detail.historyLimit} review entries.</p>
          <ul>
            {detail.history.map((entry) => (
              <li key={entry.id}>
                Revision {entry.revision}: {entry.state.replaceAll('_', ' ')} ·{' '}
                {new Date(entry.createdAt).toLocaleString()} · {entry.reviewReference}
              </li>
            ))}
          </ul>
        </>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            const result = await operations.holds(org);
            if (mounted.current) setHolds(result);
          });
        }}
      >
        <label htmlFor={`${id}-org`}>Organization reference for legal holds</label>
        <input
          id={`${id}-org`}
          value={org}
          onChange={(e) => {
            setOrg(e.target.value);
            setHolds(null);
          }}
          disabled={busy}
          required
        />
        <button type="submit" disabled={busy}>
          Load legal holds
        </button>
      </form>
      {holds && (
        <>
          {holds.items.length ? (
            <ul>
              {holds.items.map((hold) => (
                <li key={hold.id}>
                  {hold.reference} ·{' '}
                  {hold.releasedAt ? 'Released ' + new Date(hold.releasedAt).toLocaleString() : 'Active'} ·
                  revision {hold.revision}. {hold.reason}
                  {queue && !hold.releasedAt && (
                    <button
                      type="button"
                      disabled={busy || !releaseConfirmed || releaseReference.trim().length < 10}
                      onClick={() =>
                        void run(async () => {
                          const body = {
                            expectedRevision: hold.revision,
                            reference: releaseReference,
                            confirmation: 'RELEASE_REFERENCED_LEGAL_HOLD' as const,
                          };
                          await operations.releaseHold(hold.id, body, key('release:' + hold.id, body));
                          const result = await operations.holds(org);
                          if (mounted.current) {
                            setHolds(result);
                            setReleaseConfirmed(false);
                            setNotice(
                              'Referenced legal hold released. Other retention and financial protections remain.',
                            );
                          }
                        })
                      }
                    >
                      Release this hold
                    </button>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p>No legal holds in this page.</p>
          )}
          {holds.nextCursor && (
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const result = await operations.holds(org, holds.nextCursor ?? undefined);
                  if (mounted.current) setHolds(result);
                })
              }
            >
              Next legal hold page
            </button>
          )}
        </>
      )}
      {queue && (
        <>
          <label htmlFor={`${id}-release-ref`}>Actual release authority reference</label>
          <input
            id={`${id}-release-ref`}
            minLength={10}
            maxLength={300}
            value={releaseReference}
            onChange={(e) => setReleaseReference(e.target.value)}
            disabled={busy}
          />
          <label>
            <input
              type="checkbox"
              checked={releaseConfirmed}
              onChange={(e) => setReleaseConfirmed(e.target.checked)}
              disabled={busy}
            />{' '}
            I confirm the referenced authority permits release of the selected hold.
          </label>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                if (!placeConfirmed) return;
                const body = { reference, reason, confirmation: 'PLACE_REFERENCED_LEGAL_HOLD' as const };
                await operations.placeHold(org, body, key('place:' + org, body));
                const result = await operations.holds(org);
                if (mounted.current) {
                  setHolds(result);
                  setPlaceConfirmed(false);
                  setNotice('Legal hold recorded and snapshot tombstone protection applied.');
                }
              });
            }}
          >
            <label htmlFor={`${id}-hold-ref`}>Actual hold authority reference</label>
            <input
              id={`${id}-hold-ref`}
              minLength={10}
              maxLength={300}
              value={reference}
              onChange={(e) => setReference(e.target.value)}
              disabled={busy}
              required
            />
            <label htmlFor={`${id}-reason`}>Hold reason</label>
            <textarea
              id={`${id}-reason`}
              minLength={20}
              maxLength={1000}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              disabled={busy}
              required
            />
            <label>
              <input
                type="checkbox"
                checked={placeConfirmed}
                onChange={(e) => setPlaceConfirmed(e.target.checked)}
                disabled={busy}
              />{' '}
              I confirm this hold has an actual authority reference.
            </label>
            <button type="submit" disabled={busy || !placeConfirmed || !org}>
              Place referenced legal hold
            </button>
          </form>
        </>
      )}
      <p role="status" aria-live="polite">
        {busy ? 'Loading privacy review…' : notice}
      </p>
      {error && <p role="alert">{error}</p>}
    </details>
  );
}
