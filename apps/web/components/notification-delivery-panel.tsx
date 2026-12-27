'use client';

import { useEffect, useId, useRef, useState } from 'react';
import {
  type NotificationDeliveryPage,
  notificationDeliveryQueryString,
  parseNotificationDeliveryPage,
} from '../../../packages/domain/src/notification-delivery.ts';

type Delivery = NotificationDeliveryPage['items'][number];
type Sample = { page: NotificationDeliveryPage; receivedAt: string; pageNumber: number };
type View = {
  state: 'IDLE' | 'LOADING' | 'READY' | 'ERROR' | 'DENIED' | 'UNAVAILABLE';
  sample: Sample | null;
  message: string;
};
const descriptions: Record<Delivery['state'], { title: string; detail: string }> = {
  QUEUED: {
    title: 'Queued',
    detail: 'No transport acceptance is recorded. A worker must process this notice.',
  },
  LEASED: {
    title: 'Worker reserved',
    detail: 'A worker has reserved the notice; this is not proof of sending.',
  },
  SENDING: {
    title: 'Attempt in progress',
    detail: 'The transport outcome is not yet recorded. Do not resend.',
  },
  ACCEPTED: {
    title: 'Accepted by email transport',
    detail: 'Transport acceptance is recorded. Mailbox delivery and reading are not confirmed.',
  },
  RETRY_WAIT: {
    title: 'Scheduled retry',
    detail:
      'A definitive retryable failure was recorded. Any further attempt is subject to the worker policy.',
  },
  OUTCOME_UNKNOWN: {
    title: 'Outcome unknown — review required',
    detail:
      'Acceptance may have occurred. No automatic resend is allowed; provider reconciliation is required.',
  },
  DEAD_LETTER: {
    title: 'Delivery stopped',
    detail: 'No further worker retry is scheduled. Operator review is required.',
  },
  BLOCKED: {
    title: 'Blocked',
    detail: 'A delivery prerequisite is unmet. No transport acceptance is recorded.',
  },
  SUPPRESSED: {
    title: 'Optional reminder suppressed',
    detail: 'This reminder was withheld under notification preferences.',
  },
  CANCELLED: {
    title: 'Cancelled',
    detail: 'The delivery was cancelled; this does not cancel the agreement or its obligations.',
  },
};

function reason(code: Delivery['errorCode']): string | null {
  if (!code) return null;
  switch (code) {
    case 'EMAIL_VERIFICATION_REQUIRED':
      return 'A current verified-email assertion is required. Sign in through the identity provider and verify your email.';
    case 'AUTHORITY_REVOKED':
      return 'The recipient no longer had the required agreement access when dispatch was checked.';
    case 'OPTIONAL_PREFERENCE':
      return 'Optional email or recovery reminder preferences prevented this reminder.';
    case 'SEND_LEASE_EXPIRED':
      return 'The sending lease expired without a recorded outcome. Do not resend without reconciliation.';
    default:
      // Never reflect raw provider errors, addresses, document contents or unknown database text.
      return 'A delivery issue was recorded. Ask support to review the delivery reference.';
  }
}

function Timestamp({ value }: { value: string }) {
  return (
    <time dateTime={value} title={`UTC: ${value}`}>
      {new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'long' }).format(new Date(value))}
    </time>
  );
}

/** Read-only, manual requests only. Every page is an observation, never current delivery authority. */
export function NotificationDeliveryPanel() {
  const id = useId();
  const active = useRef<AbortController | null>(null);
  const [view, setView] = useState<View>({ state: 'IDLE', sample: null, message: '' });
  const [cursors, setCursors] = useState<Array<string | null>>([null]);
  const busy = view.state === 'LOADING';

  useEffect(() => {
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, []);

  async function load(cursor: string | null, history: Array<string | null>) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    let timedOut = false;
    const timeout = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 15000);
    setView((previous) => ({ ...previous, state: 'LOADING', message: '' }));
    try {
      const queryInput = { limit: 25, ...(cursor ? { cursor } : {}) };
      const query = notificationDeliveryQueryString(queryInput);
      const response = await fetch(`/api/v1/notification-deliveries?${query}`, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        headers: { accept: 'application/json' },
        signal: controller.signal,
      });
      if (active.current !== controller) return;
      if (response.status === 401 || response.status === 403) {
        setCursors([null]);
        setView({
          state: 'DENIED',
          sample: null,
          message:
            response.status === 401
              ? 'Sign in again to view recovery-notice deliveries. Previously displayed records have been cleared.'
              : 'Your current account is not authorized to view these deliveries. Previously displayed records have been cleared.',
        });
        return;
      }
      if (response.status === 503 || response.status === 404 || response.status === 501) {
        setCursors([null]);
        setView({
          state: 'UNAVAILABLE',
          sample: null,
          message:
            'Recovery-notice delivery history is unavailable in this environment. This is not an empty delivery history or proof that no notices are pending.',
        });
        return;
      }
      if (!response.ok) {
        setView((previous) => ({
          ...previous,
          state: 'ERROR',
          message:
            response.status === 429
              ? 'Too many read requests. Wait before choosing Refresh; no request will be retried automatically.'
              : 'Delivery history could not be refreshed. No current authorization or delivery status is established by this failure.',
        }));
        return;
      }
      const payload: unknown = await response.json();
      if (active.current !== controller) return;
      let page: NotificationDeliveryPage;
      try {
        page = parseNotificationDeliveryPage(payload, queryInput);
      } catch {
        setView((previous) => ({
          ...previous,
          state: 'ERROR',
          message:
            'The delivery response could not be validated. No new records or provider status are displayed.',
        }));
        return;
      }
      setCursors(history);
      setView({
        state: 'READY',
        sample: { page, receivedAt: new Date().toISOString(), pageNumber: history.length },
        message: '',
      });
    } catch {
      if (active.current !== controller) return;
      setView((previous) => ({
        ...previous,
        state: 'ERROR',
        message: timedOut
          ? 'The read request timed out. No automatic retry or resend was attempted.'
          : 'Delivery history could not be read. Check your connection and choose Refresh when ready.',
      }));
    } finally {
      window.clearTimeout(timeout);
      if (active.current === controller) active.current = null;
    }
  }

  const sample = view.sample;
  return (
    <section className="stack" aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`}>Recovery-notice delivery history</h3>
      <p>
        Successful reads return recovery-failure notices you were authorized to view at request time, across
        agreements and not just the selected organization. This view excludes document contents and recipient
        addresses. Reading or refreshing this view does not send a notice.
      </p>
      <button
        type="button"
        disabled={busy}
        onClick={() => void load(null, [null])}
        aria-controls={`${id}-records`}
      >
        {view.state === 'IDLE' ? 'Load delivery history' : 'Refresh delivery history from first page'}
      </button>
      <p role="status" aria-live="polite" aria-atomic="true">
        {busy
          ? 'Loading authorized delivery records…'
          : view.state === 'IDLE'
            ? 'Delivery history has not been loaded. No background requests or automatic polling are used.'
            : view.state === 'READY' && sample
              ? `Page ${sample.pageNumber}: ${sample.page.items.length} observed records. This is not a live feed.`
              : ''}
      </p>
      {view.message && (
        <p className="notice" role="alert">
          {view.message}
        </p>
      )}
      {view.state === 'DENIED' && <a href="/auth/login">Sign in again</a>}
      <div id={`${id}-records`} aria-busy={busy} className="stack">
        {sample && (
          <>
            <h4>
              {view.state === 'READY' ? 'Last observed sample' : 'Historical sample — refresh not confirmed'}
            </h4>
            <p>
              Server sampled at <Timestamp value={sample.page.sampledAt} />. Received by this browser at{' '}
              <Timestamp value={sample.receivedAt} />. Times are shown in your local timezone. These records
              may be stale and do not establish continuing access or current provider health.
            </p>
            <p>
              Provider configuration observed with this sample:{' '}
              {sample.page.provider.mode === 'UNCONFIGURED'
                ? 'No email provider configured. Queued notices await configuration; no sending is implied.'
                : sample.page.provider.mode === 'LOCAL_CAPTURE'
                  ? 'Local email capture only. This is not external mailbox delivery.'
                  : 'SES email transport configured. Configuration alone does not prove availability or delivery.'}
            </p>
            <p>
              Transport ACCEPTED does not mean delivered or read. Unknown acceptance outcomes require provider
              reconciliation; this panel has no resend control and never retries a send.
            </p>
            {sample.page.items.length === 0 ? (
              <p>
                No records were returned for this authorized page at the sampled time. This does not prove
                that all notices were delivered.
              </p>
            ) : (
              <ol className="stack" aria-label={`Observed delivery records, page ${sample.pageNumber}`}>
                {sample.page.items.map((delivery) => (
                  <li key={delivery.id}>
                    <article style={{ overflowWrap: 'anywhere' }}>
                      <h4>
                        {delivery.eventType === 'recovery.export_failed'
                          ? 'Export failure'
                          : 'Recovery verification failure'}
                        {' — '}
                        {delivery.ordinal === 0
                          ? 'Initial safety notice'
                          : `Optional reminder ${delivery.ordinal}`}
                      </h4>
                      <p>
                        <strong>{descriptions[delivery.state].title}</strong>.{' '}
                        {descriptions[delivery.state].detail}
                      </p>
                      {reason(delivery.errorCode) && <p>{reason(delivery.errorCode)}</p>}
                      <dl>
                        <dt>Delivery reference</dt>
                        <dd>{delivery.id}</dd>
                        <dt>Agreement reference</dt>
                        <dd>{delivery.agreementId}</dd>
                        <dt>Recorded organization reference</dt>
                        <dd>{delivery.organizationId}</dd>
                        <dt>Failure observed</dt>
                        <dd>
                          <Timestamp value={delivery.observedAt} />
                        </dd>
                        <dt>Recorded attempts</dt>
                        <dd>{delivery.attempts}</dd>
                        {(delivery.state === 'QUEUED' || delivery.state === 'RETRY_WAIT') && (
                          <>
                            <dt>Eligible no earlier than</dt>
                            <dd>
                              <Timestamp value={delivery.availableAt} /> — not a promised send time
                            </dd>
                          </>
                        )}
                        {delivery.acceptedAt && (
                          <>
                            <dt>Transport acceptance recorded</dt>
                            <dd>
                              <Timestamp value={delivery.acceptedAt} />
                            </dd>
                          </>
                        )}
                      </dl>
                    </article>
                  </li>
                ))}
              </ol>
            )}
            <nav aria-label="Delivery history pages">
              <button
                type="button"
                disabled={view.state !== 'READY' || cursors.length <= 1}
                onClick={() => {
                  const history = cursors.slice(0, -1);
                  void load(history.at(-1) ?? null, history);
                }}
              >
                Previous page
              </button>{' '}
              <button
                type="button"
                disabled={view.state !== 'READY' || !sample.page.nextCursor}
                onClick={() => {
                  const cursor = sample.page.nextCursor;
                  if (cursor) void load(cursor, [...cursors, cursor]);
                }}
              >
                Next page
              </button>
            </nav>
            <p>
              Each page holds at most 25 records. Pages are separate observations, not a point-in-time total.
            </p>
          </>
        )}
      </div>
    </section>
  );
}
