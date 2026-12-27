'use client';
import { useEffect, useId, useRef, useState } from 'react';
import {
  type GeneralNotificationPage,
  type GeneralNotificationPreferences,
  generalNotificationPreferencesSchema,
  parseGeneralNotificationPage,
} from '../../../packages/domain/src/general-notifications';
import { notificationMessage } from '../../../packages/domain/src/notification-presentation';

type Props = { csrfToken: string; organizationId?: string };
type Category = keyof GeneralNotificationPreferences['categories'];
const optionalCategories: Array<[Category, string]> = [
  ['recovery', 'Recovery updates'],
  ['billing', 'Billing receipts'],
  ['support', 'Support'],
  ['digest', 'Activity digest'],
];
const labels = {
  QUEUED: 'Queued',
  LEASED: 'Worker reserved',
  SENDING: 'Attempt in progress',
  ACCEPTED: 'Accepted by email transport',
  RETRY_WAIT: 'Scheduled retry',
  OUTCOME_UNKNOWN: 'Outcome unknown — review required',
  DEAD_LETTER: 'Delivery stopped — review required',
  BLOCKED: 'Delivery prerequisite blocked',
  SUPPRESSED: 'Optional email suppressed',
  CANCELLED: 'Notice cancelled',
};
const categoryLabels: Record<string, string> = {
  security: 'SECURITY',
  recovery: 'RECOVERY',
  claim: 'CLAIM',
  agreement: 'AGREEMENT',
  billing: 'BILLING',
  support: 'SUPPORT',
  activity: 'ACTIVITY',
};
class RequestFailure extends Error {
  constructor(readonly status: number) {
    super('NOTIFICATION_REQUEST_FAILED');
  }
}
function Time({ value }: { value: string }) {
  return (
    <time dateTime={value} title={`UTC: ${value}`}>
      {new Date(value).toLocaleString()}
    </time>
  );
}

/** Parent and local keys clear private state immediately when session/organization changes. */
export function GeneralNotificationsPanel(props: Props) {
  return (
    <GeneralNotificationsWorkspace
      key={`${props.csrfToken}:${props.organizationId ?? 'account'}`}
      {...props}
    />
  );
}
function GeneralNotificationsWorkspace({ csrfToken }: Props) {
  const id = useId(),
    active = useRef<AbortController | null>(null);
  const [page, setPage] = useState<GeneralNotificationPage | null>(null),
    [preferences, setPreferences] = useState<GeneralNotificationPreferences | null>(null);
  const [busy, setBusy] = useState(false),
    [loaded, setLoaded] = useState(false),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [cursors, setCursors] = useState<Array<string | null>>([null]);
  useEffect(
    () => () => {
      active.current?.abort();
      active.current = null;
    },
    [],
  );
  function clearPrivate() {
    setPage(null);
    setPreferences(null);
    setCursors([null]);
  }
  async function request(path: string, controller: AbortController, body?: GeneralNotificationPreferences) {
    const response = await fetch(`/api/v1${path}`, {
      method: body ? 'POST' : 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      signal: controller.signal,
      headers: {
        accept: 'application/json',
        ...(body ? { 'content-type': 'application/json', 'x-csrf-token': csrfToken } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) throw new RequestFailure(response.status);
    return response.json() as Promise<unknown>;
  }
  async function operation(action: (controller: AbortController) => Promise<void>) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError('');
    setNotice('');
    const timer = window.setTimeout(() => controller.abort(), 15000);
    try {
      await action(controller);
    } catch (failure) {
      if (active.current !== controller) return;
      clearPrivate();
      setError(
        failure instanceof RequestFailure && [401, 403].includes(failure.status)
          ? 'Access is no longer authorized. Private notification records were cleared. Sign in again and reload.'
          : failure instanceof RequestFailure && [404, 501, 503].includes(failure.status)
            ? 'Service notifications are unavailable in this environment. This does not mean that there are no notices.'
            : 'The request could not be completed. Reload to check current state before retrying; no email was resent.',
      );
    } finally {
      window.clearTimeout(timer);
      if (active.current === controller) {
        active.current = null;
        setBusy(false);
      }
    }
  }
  async function load(cursor: string | null = null, history: Array<string | null> = [null]) {
    await operation(async (controller) => {
      clearPrivate();
      setLoaded(true);
      const input = { limit: 25, ...(cursor ? { cursor } : {}) },
        query = new URLSearchParams({ limit: '25', ...(cursor ? { cursor } : {}) });
      const [rawPage, rawPreferences] = await Promise.all([
        request('/general-notification-deliveries?' + query, controller),
        request('/general-notification-preferences', controller),
      ]);
      const nextPage = parseGeneralNotificationPage(rawPage, input),
        nextPreferences = generalNotificationPreferencesSchema.parse(rawPreferences);
      if (active.current !== controller || controller.signal.aborted) return;
      setPage(nextPage);
      setPreferences(nextPreferences);
      setCursors(history);
    });
  }
  async function save() {
    if (!preferences) return;
    const body = generalNotificationPreferencesSchema.parse(preferences);
    await operation(async (controller) => {
      const result = generalNotificationPreferencesSchema.parse(
        await request('/general-notification-preferences', controller, body),
      );
      if (active.current !== controller || controller.signal.aborted) return;
      setPreferences(result);
      setNotice('Notification preferences saved.');
    });
  }
  function update(category: Category, channel: 'email' | 'inApp', value: string) {
    setPreferences((previous) => {
      if (!previous) return previous;
      const settings = { ...previous.categories[category] };
      if (value === 'inherit') delete settings[channel];
      else settings[channel] = value === 'true';
      return { ...previous, categories: { ...previous.categories, [category]: settings } };
    });
  }
  return (
    <section className="stack" aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`}>Service notifications</h3>
      <p>
        Review notices available to your current account across organizations and choose optional channels.
        Required security, recovery-failure, claim, expiry and billing-failure notices remain enabled.
      </p>
      <button type="button" disabled={busy} onClick={() => void load()}>
        {loaded ? 'Refresh service notifications' : 'Load service notifications'}
      </button>
      <p role="status" aria-live="polite">
        {busy ? 'Loading notification state…' : notice}
      </p>
      {error && (
        <p role="alert" className="notice">
          {error}
        </p>
      )}
      {preferences && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
          className="stack"
        >
          <h4>Optional channel preferences</h4>
          <p>
            Use existing preference preserves your prior setting. Activity digests require explicit opt-in.
            These choices never override current access, email verification or provider suppression.
          </p>
          {optionalCategories.map(([category, label]) => (
            <fieldset key={category} disabled={busy}>
              <legend>{label}</legend>
              {(['email', 'inApp'] as const).map((channel) => (
                <label key={channel}>
                  {label} {channel === 'email' ? 'email' : 'in-app'}
                  <select
                    aria-label={`${label} ${channel === 'email' ? 'email' : 'in-app'}`}
                    value={
                      preferences.categories[category]?.[channel] === undefined
                        ? 'inherit'
                        : String(preferences.categories[category]?.[channel])
                    }
                    onChange={(event) => update(category, channel, event.target.value)}
                  >
                    <option value="inherit">Use existing preference</option>
                    <option value="true">Enabled</option>
                    <option value="false">Disabled</option>
                  </select>
                </label>
              ))}
            </fieldset>
          ))}
          <button type="submit" disabled={busy}>
            Save notification preferences
          </button>
        </form>
      )}
      {page && (
        <div className="stack" aria-busy={busy}>
          <h4>Email submission history</h4>
          <p>
            Observed <Time value={page.sampledAt} />. Times use your local timezone.{' '}
            {page.provider === 'UNCONFIGURED'
              ? 'No email provider is configured. Queued notices have not been sent.'
              : 'An email provider is configured; configuration is not proof of delivery.'}
          </p>
          <p>
            Transport acceptance is not mailbox delivery or reading. Unknown outcomes require review and are
            never automatically resent. Viewing this history sends no email.
          </p>
          {page.items.length === 0 ? (
            <p>No records were returned for this authorized page.</p>
          ) : (
            <ol className="stack">
              {page.items.map((item) => (
                <li key={item.id} style={{ overflowWrap: 'anywhere' }}>
                  <p>
                    {notificationMessage(
                      categoryLabels[item.eventType.split('.')[0]!] ?? '',
                      `general:${item.eventType}:${item.eventId}:${item.ordinal}`,
                    )}
                  </p>
                  <p>
                    <strong>{labels[item.state]}</strong>
                  </p>
                  <dl>
                    <dt>Notification reference</dt>
                    <dd>{item.id}</dd>
                    <dt>Observation</dt>
                    <dd>
                      <Time value={item.observedAt} />
                    </dd>
                    <dt>Recorded attempts</dt>
                    <dd>{item.attempts}</dd>
                    {item.deadlineAt && (
                      <>
                        <dt>Recorded deadline</dt>
                        <dd>
                          <Time value={item.deadlineAt} />
                        </dd>
                      </>
                    )}
                  </dl>
                  {item.feedback && (
                    <div>
                      <p>
                        Authenticated provider acceptance observed{' '}
                        <Time value={item.feedback.acceptanceObservedAt} />. Original SMTP history remains
                        separate.
                      </p>
                      {item.feedback.mailServerDeliveryAt && (
                        <p>
                          Recipient mail-server acceptance reported{' '}
                          <Time value={item.feedback.mailServerDeliveryAt} />; inbox placement and reading are
                          unconfirmed.
                        </p>
                      )}
                      {item.feedback.complaintAt && (
                        <p>
                          A provider complaint was reported. The reported address is suppressed; no resend is
                          authorized.
                        </p>
                      )}
                      {item.feedback.hardBounceAt && (
                        <p>A permanent bounce was reported. The reported address is suppressed.</p>
                      )}
                      {(item.feedback.transientBounceAt || item.feedback.undeterminedBounceAt) && (
                        <p>
                          A provider delivery failure was reported. Review is required before any further
                          send.
                        </p>
                      )}
                    </div>
                  )}
                </li>
              ))}
            </ol>
          )}
          <nav aria-label="Service notification history pages">
            <button
              type="button"
              disabled={busy || cursors.length < 2}
              onClick={() => {
                const previous = cursors.slice(0, -1);
                void load(previous.at(-1) ?? null, previous);
              }}
            >
              Previous page
            </button>{' '}
            <button
              type="button"
              disabled={busy || !page.nextCursor}
              onClick={() => {
                if (page.nextCursor) void load(page.nextCursor, [...cursors, page.nextCursor]);
              }}
            >
              Next page
            </button>
          </nav>
        </div>
      )}
    </section>
  );
}
