'use client';

import { useEffect, useId, useRef, useState } from 'react';
import {
  type NotificationFeedbackPage,
  notificationFeedbackQueryString,
  parseNotificationFeedbackPage,
} from '../../../packages/domain/src/notification-feedback.ts';

type Feedback = NotificationFeedbackPage['items'][number];
type Sample = { page: NotificationFeedbackPage; receivedAt: string; pageNumber: number };
type View = {
  state: 'IDLE' | 'LOADING' | 'READY' | 'ERROR' | 'DENIED' | 'UNAVAILABLE';
  sample: Sample | null;
  message: string;
};
const smtpOutcome: Record<NonNullable<Feedback['smtp']['attemptOutcome']>, string> = {
  ACCEPTED: 'Accepted by SMTP transport, not proof of mailbox delivery or reading',
  RETRY_WAIT: 'Definitive retryable failure recorded for this attempt',
  DEAD_LETTER: 'Further automatic transport attempts stopped',
  OUTCOME_UNKNOWN: 'SMTP acceptance unknown; no automatic resend',
};
const deliveryState: Record<Feedback['smtp']['currentDeliveryState'], string> = {
  QUEUED: 'Queued',
  LEASED: 'Worker reserved',
  SENDING: 'Attempt in progress',
  ACCEPTED: 'Accepted by transport, not confirmed delivered',
  RETRY_WAIT: 'Scheduled retry',
  OUTCOME_UNKNOWN: 'Acceptance unknown; reconciliation required',
  DEAD_LETTER: 'Delivery stopped',
  BLOCKED: 'Blocked',
  SUPPRESSED: 'Optional reminder suppressed',
  CANCELLED: 'Cancelled',
};

function Timestamp({ value }: { value: string }) {
  return (
    <time dateTime={value} title={`UTC: ${value}`}>
      {new Date(value).toLocaleString(undefined, { timeZoneName: 'short' })}
    </time>
  );
}

export function NotificationProviderFeedbackPanel() {
  const id = useId();
  const active = useRef<AbortController | null>(null);
  const [view, setView] = useState<View>({ state: 'IDLE', sample: null, message: '' });
  const [cursors, setCursors] = useState<Array<string | null>>([null]);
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
      const query = notificationFeedbackQueryString(queryInput);
      const response = await fetch(`/api/v1/notification-provider-feedback?${query}`, {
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
            'Current session access to provider feedback is not authorized. Previously displayed feedback has been cleared.',
        });
        return;
      }
      if ([404, 501, 503].includes(response.status)) {
        setCursors([null]);
        setView({
          state: 'UNAVAILABLE',
          sample: null,
          message:
            'Provider-feedback history is unavailable in this environment. This is not proof that no feedback, bounces or complaints exist.',
        });
        return;
      }
      if (!response.ok) {
        setView((previous) => ({
          ...previous,
          state: 'ERROR',
          message:
            response.status === 429
              ? 'Too many read requests. Wait before manually refreshing; there is no automatic retry.'
              : 'Provider feedback could not be refreshed. Any previous sample is historical, not current authorization or delivery evidence.',
        }));
        return;
      }
      const payload: unknown = await response.json();
      if (active.current !== controller) return;
      let page: NotificationFeedbackPage;
      try {
        page = parseNotificationFeedbackPage(payload, queryInput);
      } catch {
        setView((previous) => ({
          ...previous,
          state: 'ERROR',
          message: 'The provider-feedback response could not be validated. No new feedback is displayed.',
        }));
        return;
      }
      setCursors(history);
      setView({
        state: 'READY',
        message: '',
        sample: { page, receivedAt: new Date().toISOString(), pageNumber: history.length },
      });
    } catch {
      if (active.current !== controller) return;
      setView((previous) => ({
        ...previous,
        state: 'ERROR',
        message: timedOut
          ? 'The provider-feedback read timed out. No automatic retry or resend was attempted.'
          : 'Provider feedback could not be read. Check your connection before manually refreshing.',
      }));
    } finally {
      window.clearTimeout(timeout);
      if (active.current === controller) active.current = null;
    }
  }

  const sample = view.sample;
  const busy = view.state === 'LOADING';
  return (
    <section className="stack" aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`}>Email provider feedback</h3>
      <p>
        This is a separate view of provider-reported evidence for attempts you are authorized to inspect at
        request time, across agreements. It does not replace the SMTP history above. A recipient-mail-server
        delivery report does not prove inbox placement or that anyone read a notice.
      </p>
      <button
        type="button"
        disabled={busy}
        aria-controls={`${id}-records`}
        onClick={() => void load(null, [null])}
      >
        {view.state === 'IDLE' ? 'Load provider feedback' : 'Refresh provider feedback from first page'}
      </button>
      <p role="status" aria-live="polite" aria-atomic="true">
        {busy
          ? 'Loading authorized provider-feedback records…'
          : view.state === 'IDLE'
            ? 'Provider feedback has not been loaded. No background requests or polling are used.'
            : view.state === 'READY' && sample
              ? `Page ${sample.pageNumber}: ${sample.page.items.length} observed attempt records.`
              : ''}
      </p>
      {view.message && (
        <p role="alert" className="notice">
          {view.message}
        </p>
      )}
      {view.state === 'DENIED' && <a href="/auth/login">Sign in again</a>}
      <div id={`${id}-records`} className="stack" aria-busy={busy}>
        {sample && (
          <>
            <h4>
              {view.state === 'READY'
                ? 'Last observed feedback sample'
                : 'Historical feedback — refresh not confirmed'}
            </h4>
            <p>
              Server sampled at <Timestamp value={sample.page.sampledAt} />; received by this browser at{' '}
              <Timestamp value={sample.receivedAt} />. Times use your local timezone. Samples may be stale and
              do not establish ongoing authorization or current provider health.
            </p>
            <p>
              Provider reports may arrive late or out of order. The listed observations are retained
              separately, including adverse reports. Provider evidence does not rewrite an unknown SMTP
              outcome or authorize a resend.
            </p>
            {sample.page.items.length === 0 ? (
              <p>
                No authorized attempt records were returned for this page at the sampled time. This is not
                proof of successful delivery or absence of provider incidents.
              </p>
            ) : (
              <ol
                className="stack"
                aria-label={`Observed provider-feedback records, page ${sample.pageNumber}`}
              >
                {sample.page.items.map((item) => (
                  <li key={item.sendId}>
                    <article style={{ overflowWrap: 'anywhere' }}>
                      <h4>
                        Attempt {item.attempt}:{' '}
                        {item.ordinal === 0 ? 'initial safety notice' : `optional reminder ${item.ordinal}`}
                      </h4>
                      <p>
                        SMTP attempt outcome:{' '}
                        {item.smtp.attemptOutcome === null
                          ? 'No completion recorded for this attempt'
                          : smtpOutcome[item.smtp.attemptOutcome]}
                        . Current delivery workflow in this sample:{' '}
                        {deliveryState[item.smtp.currentDeliveryState]}.
                      </p>
                      {item.provider.state === 'NO_FEEDBACK' && (
                        <p>
                          No provider feedback is recorded for this attempt in this sample. Its outcome is not
                          assumed successful or failed.
                        </p>
                      )}
                      <dl>
                        <dt>Delivery reference</dt>
                        <dd>{item.deliveryId}</dd>
                        <dt>Agreement reference</dt>
                        <dd>{item.agreementId}</dd>
                        <dt>Attempt started</dt>
                        <dd>
                          <Timestamp value={item.startedAt} />
                        </dd>
                        <dt>Database read observation</dt>
                        <dd>
                          <Timestamp value={item.observedAt} /> — not provider receipt time
                        </dd>
                        {item.smtp.completedAt && (
                          <>
                            <dt>SMTP completion recorded</dt>
                            <dd>
                              <Timestamp value={item.smtp.completedAt} />
                            </dd>
                          </>
                        )}
                        {item.provider.acceptanceObservedAt && (
                          <>
                            <dt>Provider acceptance evidence observed</dt>
                            <dd>
                              <Timestamp value={item.provider.acceptanceObservedAt} /> — not an exact provider
                              send or acceptance time
                            </dd>
                          </>
                        )}
                        {item.provider.mailServerDeliveryAt && (
                          <>
                            <dt>Recipient-mail-server delivery reported</dt>
                            <dd>
                              <Timestamp value={item.provider.mailServerDeliveryAt} /> — not proof of inbox
                              placement or reading
                            </dd>
                          </>
                        )}
                        {item.provider.hardBounceAt && (
                          <>
                            <dt>Permanent bounce reported</dt>
                            <dd>
                              <Timestamp value={item.provider.hardBounceAt} />
                            </dd>
                          </>
                        )}
                        {item.provider.transientBounceAt && (
                          <>
                            <dt>Transient bounce reported</dt>
                            <dd>
                              <Timestamp value={item.provider.transientBounceAt} />
                            </dd>
                          </>
                        )}
                        {item.provider.undeterminedBounceAt && (
                          <>
                            <dt>Unclassified bounce reported</dt>
                            <dd>
                              <Timestamp value={item.provider.undeterminedBounceAt} />
                            </dd>
                          </>
                        )}
                        {item.provider.complaintAt && (
                          <>
                            <dt>Complaint reported</dt>
                            <dd>
                              <Timestamp value={item.provider.complaintAt} />
                            </dd>
                          </>
                        )}
                      </dl>
                    </article>
                  </li>
                ))}
              </ol>
            )}
            <nav aria-label="Provider feedback pages">
              <button
                type="button"
                disabled={view.state !== 'READY' || cursors.length <= 1}
                onClick={() => {
                  const history = cursors.slice(0, -1);
                  void load(history.at(-1) ?? null, history);
                }}
              >
                Previous feedback page
              </button>{' '}
              <button
                type="button"
                disabled={view.state !== 'READY' || !sample.page.nextCursor}
                onClick={() => {
                  const cursor = sample.page.nextCursor;
                  if (cursor) void load(cursor, [...cursors, cursor]);
                }}
              >
                Next feedback page
              </button>
            </nav>
            <p>
              At most 25 attempts per page. Separate pages are not a point-in-time total. No resend or
              outcome-editing action is available here.
            </p>
          </>
        )}
      </div>
    </section>
  );
}
