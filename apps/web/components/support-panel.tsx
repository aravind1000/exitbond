'use client';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { notificationMessage } from '../../../packages/domain/src/notification-presentation';
import { GeneralNotificationsPanel } from './general-notifications-panel';
import { NotificationDeliveryPanel } from './notification-delivery-panel';
import { NotificationProviderFeedbackPanel } from './notification-provider-feedback-panel';
import { PrivacyPanel } from './privacy-panel';

type Case = { id: string; organizationId: string | null; subject: string; state: string; createdAt: string };
type Message = { id: string; authorId: string; body: string; createdAt: string };
type Detail = Case & {
  message: string;
  messages: Message[];
  nextMessageCursor: string | null;
  access: { userId: string; expiresAt: string; revokedAt: string | null }[];
};
type Alert = {
  id: string;
  category: string;
  resourceType: string;
  resourceId: string;
  messageKey: string;
  createdAt: string;
  readAt: string | null;
};
type Lifecycle = { state: string; revision: number; reason?: string; changedAt?: string };
class SupportRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
class ObsoleteSupportRequest extends Error {}
async function supportRequest<T>(path: string, csrf: string, body?: unknown): Promise<T> {
  const response = await fetch(`/api/v1${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers:
      body === undefined
        ? {}
        : {
            'content-type': 'application/json',
            'x-csrf-token': csrf,
            'idempotency-key': crypto.randomUUID(),
          },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const value = await response.json().catch(() => null);
  if (!response.ok)
    throw new SupportRequestError(
      response.status,
      response.status === 401
        ? 'Sign in again. Previously displayed private support records have been cleared.'
        : response.status === 403
          ? value?.error?.code === 'STEP_UP_REQUIRED'
            ? 'Fresh MFA sign-in is required for this action. Reload support records after signing in.'
            : 'This action is not currently authorized. Reload support records before continuing.'
          : response.status === 404
            ? 'The requested record is unavailable or no longer accessible. Reload support records.'
            : response.status === 409
              ? 'The record changed or the action conflicts with its current state. Reload before deciding what to do next.'
              : response.status === 400
                ? 'The request was not accepted. Check the fields and reload if the record changed.'
                : 'The support request failed. No automatic retry was attempted; check recorded outcomes before resubmitting.',
    );
  return value as T;
}
const at = (value: string) => new Date(value).toLocaleString();
export function SupportPanel({ organizationId, csrfToken }: { organizationId?: string; csrfToken: string }) {
  return (
    <SupportWorkspace
      key={`${organizationId ?? 'assigned'}:${csrfToken}`}
      organizationId={organizationId}
      csrfToken={csrfToken}
    />
  );
}
function SupportWorkspace({ organizationId, csrfToken }: { organizationId?: string; csrfToken: string }) {
  const generation = useRef(0);
  const mounted = useRef(true);
  const operation = useRef(false);
  const id = useId(),
    [cases, setCases] = useState<Case[]>([]),
    [caseCursor, setCaseCursor] = useState<string | null>(null),
    [detail, setDetail] = useState<Detail | null>(null),
    [alerts, setAlerts] = useState<Alert[]>([]),
    [alertCursor, setAlertCursor] = useState<string | null>(null),
    [busy, setBusy] = useState(true),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [recordsReady, setRecordsReady] = useState(false),
    [deliveryEpoch, setDeliveryEpoch] = useState(0);
  const [subject, setSubject] = useState(''),
    [message, setMessage] = useState(''),
    [reply, setReply] = useState(''),
    [state, setState] = useState(''),
    [closeConfirmed, setCloseConfirmed] = useState(false),
    [staff, setStaff] = useState(''),
    [expires, setExpires] = useState(''),
    [grantConfirmed, setGrantConfirmed] = useState(false);
  const [optionalEmail, setOptionalEmail] = useState(false),
    [reminders, setReminders] = useState(true),
    [lifecycle, setLifecycle] = useState<Lifecycle | null>(null),
    [lifecycleAction, setLifecycleAction] = useState(''),
    [lifecycleReason, setLifecycleReason] = useState(''),
    [lifecycleConfirmed, setLifecycleConfirmed] = useState(false),
    [privacyKind, setPrivacyKind] = useState(''),
    [privacyReason, setPrivacyReason] = useState('');
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      generation.current++;
    };
  }, []);
  const clearPrivateRecords = useCallback(() => {
    generation.current++;
    setRecordsReady(false);
    setCases([]);
    setCaseCursor(null);
    setDetail(null);
    setAlerts([]);
    setAlertCursor(null);
    setLifecycle(null);
    setOptionalEmail(false);
    setReminders(false);
    setNotice('');
    setSubject('');
    setMessage('');
    setReply('');
    setState('');
    setCloseConfirmed(false);
    setStaff('');
    setExpires('');
    setGrantConfirmed(false);
    setLifecycleAction('');
    setLifecycleReason('');
    setLifecycleConfirmed(false);
    setPrivacyKind('');
    setPrivacyReason('');
    setDeliveryEpoch((value) => value + 1);
  }, []);
  const request = useCallback(
    async <T,>(path: string, csrf: string, body?: unknown): Promise<T> => {
      const startedGeneration = generation.current;
      try {
        const value = await supportRequest<T>(path, csrf, body);
        if (!mounted.current || startedGeneration !== generation.current) throw new ObsoleteSupportRequest();
        return value;
      } catch (error) {
        if (!mounted.current || startedGeneration !== generation.current) throw new ObsoleteSupportRequest();
        if (error instanceof SupportRequestError && [401, 403, 404].includes(error.status))
          clearPrivateRecords();
        throw error;
      }
    },
    [clearPrivateRecords],
  );
  const casePath = useCallback(
    (cursor?: string | null) =>
      `/support-cases?limit=25${organizationId ? `&organizationId=${organizationId}` : ''}${cursor ? `&cursor=${cursor}` : ''}`,
    [organizationId],
  );
  const reload = useCallback(async () => {
    const [casePage, alertPage, prefs] = await Promise.all([
      request<{ items: Case[]; nextCursor: string | null }>(casePath(), csrfToken),
      request<{ items: Alert[]; nextCursor: string | null }>('/notifications', csrfToken),
      request<{ optionalEmail: boolean; recoveryReminders: boolean }>('/notification-preferences', csrfToken),
    ]);
    setCases(casePage.items);
    setCaseCursor(casePage.nextCursor);
    setAlerts(alertPage.items);
    setAlertCursor(alertPage.nextCursor);
    setOptionalEmail(prefs.optionalEmail);
    setReminders(prefs.recoveryReminders);
    setRecordsReady(true);
  }, [casePath, csrfToken, request]);
  useEffect(() => {
    void reload()
      .catch((e) => {
        if (mounted.current && !(e instanceof ObsoleteSupportRequest))
          setError(e instanceof Error ? e.message : 'Support records unavailable');
      })
      .finally(() => {
        if (mounted.current) setBusy(false);
      });
  }, [reload]);
  async function refresh() {
    // A refreshed list cannot attest that a previously opened case or owner-only record is still visible.
    setDetail(null);
    setLifecycle(null);
    setReply('');
    setCloseConfirmed(false);
    setGrantConfirmed(false);
    setLifecycleConfirmed(false);
    await reload();
  }
  async function run(action: () => Promise<void>) {
    if (operation.current) return;
    operation.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
    } catch (e) {
      if (mounted.current && !(e instanceof ObsoleteSupportRequest))
        setError(e instanceof Error ? e.message : 'The operation failed');
    } finally {
      operation.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  async function openCase(caseId: string) {
    const value = await request<Detail>(`/support-cases/${caseId}`, csrfToken);
    setDetail(value);
    setReply('');
    setState(value.state);
    setCloseConfirmed(false);
  }
  async function moreCases() {
    await run(async () => {
      const page = await request<{ items: Case[]; nextCursor: string | null }>(
        casePath(caseCursor),
        csrfToken,
      );
      setCases((old) => [...old, ...page.items]);
      setCaseCursor(page.nextCursor);
    });
  }
  async function moreAlerts() {
    await run(async () => {
      const page = await request<{ items: Alert[]; nextCursor: string | null }>(
        `/notifications?cursor=${alertCursor}`,
        csrfToken,
      );
      setAlerts((old) => [...old, ...page.items]);
      setAlertCursor(page.nextCursor);
    });
  }
  async function loadLifecycle() {
    if (!organizationId) return;
    const value = await request<{ lifecycle: Lifecycle }>(
      `/organizations/${organizationId}/lifecycle`,
      csrfToken,
    );
    setLifecycle(value.lifecycle);
  }
  return (
    <section className="stack" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>Private support and notifications</h2>
      <p>
        Only the requester, organization owners and currently authorized case-specific support staff can view
        a private case. Do not paste recovery content, passwords, private keys or provider credentials into
        support messages.
      </p>
      {error && (
        <p role="alert" className="notice">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="notice">
          {notice}
        </p>
      )}
      <button type="button" disabled={busy} onClick={() => void run(refresh)}>
        Refresh support records
      </button>
      <div className="support-layout">
        <div className="support-main stack">
          {organizationId && (
            <form
              className="stack"
              onSubmit={(e) => {
                e.preventDefault();
                void run(async () => {
                  const result = await request<{ id: string }>('/support-cases', csrfToken, {
                    organizationId,
                    subject,
                    message,
                  });
                  setSubject('');
                  setMessage('');
                  await reload();
                  await openCase(result.id);
                  setNotice('Private support case recorded. No external email delivery is claimed.');
                });
              }}
            >
              <h3>Open a private case</h3>
              <label htmlFor={`${id}-subject`}>Subject</label>
              <input
                id={`${id}-subject`}
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                minLength={5}
                maxLength={200}
                required
              />
              <label htmlFor={`${id}-message`}>Description</label>
              <textarea
                id={`${id}-message`}
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                minLength={10}
                maxLength={4000}
                required
              />
              <button type="submit" disabled={busy}>
                Create private case
              </button>
            </form>
          )}
          <h3>{organizationId ? 'Organization cases' : 'Authorized assigned cases'}</h3>
          {!recordsReady ? (
            <p>
              Support records have not been confirmed for the current session. Refresh to request an
              authorized view.
            </p>
          ) : !cases.length ? (
            <p>No authorized support cases in this view.</p>
          ) : (
            <ul>
              {cases.map((c) => (
                <li key={c.id}>
                  <button type="button" disabled={busy} onClick={() => void run(() => openCase(c.id))}>
                    {c.subject} - {c.state}
                  </button>{' '}
                  <time dateTime={c.createdAt}>{at(c.createdAt)}</time>
                </li>
              ))}
            </ul>
          )}
          {caseCursor && (
            <button type="button" disabled={busy} onClick={() => void moreCases()}>
              More cases
            </button>
          )}
          {detail && (
            <section className="stack" aria-labelledby={`${id}-case-title`}>
              <h3 id={`${id}-case-title`}>{detail.subject}</h3>
              <p>
                Reference: {detail.id}. State: {detail.state}.
              </p>
              <p className="preserve-whitespace">{detail.message}</p>
              <ol>
                {detail.messages.map((m) => (
                  <li key={m.id}>
                    <time dateTime={m.createdAt}>{at(m.createdAt)}</time>
                    <p className="preserve-whitespace">{m.body}</p>
                  </li>
                ))}
              </ol>
              {detail.nextMessageCursor && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      const next = await request<{ items: Message[]; nextCursor: string | null }>(
                        `/support-cases/${detail.id}/messages?cursor=${detail.nextMessageCursor}`,
                        csrfToken,
                      );
                      setDetail({
                        ...detail,
                        messages: [...detail.messages, ...next.items],
                        nextMessageCursor: next.nextCursor,
                      });
                    })
                  }
                >
                  More messages
                </button>
              )}
              <form
                className="stack"
                onSubmit={(e) => {
                  e.preventDefault();
                  void run(async () => {
                    await request(`/support-cases/${detail.id}/messages`, csrfToken, { message: reply });
                    await openCase(detail.id);
                    await reload();
                    setNotice(
                      'Reply recorded in the private case. In-app notifications are created for the requester when appropriate.',
                    );
                  });
                }}
              >
                <label htmlFor={`${id}-reply`}>Reply</label>
                <textarea
                  id={`${id}-reply`}
                  value={reply}
                  onChange={(e) => setReply(e.target.value)}
                  required
                  minLength={1}
                  maxLength={4000}
                  disabled={detail.state === 'CLOSED'}
                />
                <button type="submit" disabled={busy || detail.state === 'CLOSED'}>
                  Send private reply
                </button>
              </form>
              <form
                className="stack"
                onSubmit={(e) => {
                  e.preventDefault();
                  void run(async () => {
                    if (state === 'CLOSED' && !closeConfirmed)
                      throw new Error('Confirm closing the support case');
                    await request(`/support-cases/${detail.id}/state`, csrfToken, { state });
                    await openCase(detail.id);
                    await reload();
                    setNotice('Support case state updated; financial claims and agreements are unchanged.');
                  });
                }}
              >
                <label htmlFor={`${id}-state`}>Case state</label>
                <select
                  id={`${id}-state`}
                  value={state}
                  onChange={(e) => {
                    setState(e.target.value);
                    setCloseConfirmed(false);
                  }}
                >
                  <option value="OPEN">Open</option>
                  <option value="IN_PROGRESS">In progress</option>
                  <option value="CLOSED">Closed</option>
                </select>
                {state === 'CLOSED' && (
                  <label>
                    <input
                      type="checkbox"
                      checked={closeConfirmed}
                      onChange={(e) => setCloseConfirmed(e.target.checked)}
                    />{' '}
                    Confirm closing this support case. This does not close an agreement or claim.
                  </label>
                )}
                <button type="submit" disabled={busy || (state === 'CLOSED' && !closeConfirmed)}>
                  Update case state
                </button>
              </form>
              {detail.organizationId && (
                <>
                  <h4>Owner-controlled staff access</h4>
                  <p>
                    An owner with recent MFA can authorize an already onboarded support operator for this
                    case, for no more than seven days. A staff role alone is insufficient.
                  </p>
                  <form
                    className="stack"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void run(async () => {
                        if (!grantConfirmed) throw new Error('Confirm the case-specific access grant');
                        await request(`/support-cases/${detail.id}/access`, csrfToken, {
                          staffUserId: staff,
                          expiresAt: new Date(expires).toISOString(),
                          revoke: false,
                        });
                        setGrantConfirmed(false);
                        await openCase(detail.id);
                        setNotice('Case-specific staff grant recorded.');
                      });
                    }}
                  >
                    <label htmlFor={`${id}-staff`}>Verified support staff user ID</label>
                    <input
                      id={`${id}-staff`}
                      value={staff}
                      onChange={(e) => setStaff(e.target.value)}
                      required
                    />
                    <label htmlFor={`${id}-expiry`}>Expiry in your local timezone</label>
                    <input
                      id={`${id}-expiry`}
                      type="datetime-local"
                      value={expires}
                      onChange={(e) => setExpires(e.target.value)}
                      required
                    />
                    <label>
                      <input
                        type="checkbox"
                        checked={grantConfirmed}
                        onChange={(e) => setGrantConfirmed(e.target.checked)}
                      />{' '}
                      I authorize this staff user to read and reply to this case until the chosen expiry.
                    </label>
                    <button type="submit" disabled={busy || !grantConfirmed}>
                      Grant scoped access
                    </button>
                  </form>
                  <ul>
                    {detail.access.map((g) => (
                      <li key={g.userId}>
                        {g.userId}: {g.revokedAt ? 'Revoked' : `Expires ${at(g.expiresAt)}`}
                        {!g.revokedAt && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => {
                              if (
                                !window.confirm(
                                  'Revoke this staff user access to the support case immediately?',
                                )
                              )
                                return;
                              void run(async () => {
                                await request(`/support-cases/${detail.id}/access`, csrfToken, {
                                  staffUserId: g.userId,
                                  expiresAt: g.expiresAt,
                                  revoke: true,
                                });
                                await openCase(detail.id);
                                setNotice('Staff access revoked immediately.');
                              });
                            }}
                          >
                            Revoke this grant
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </section>
          )}
        </div>
        <div className="support-aside stack">
          <h3>In-app notifications</h3>
          {!recordsReady ? (
            <p>In-app notifications have not been confirmed for the current session.</p>
          ) : !alerts.length ? (
            <p>No visible in-app notifications.</p>
          ) : (
            <ul>
              {alerts.map((a) => (
                <li key={a.id}>
                  {notificationMessage(a.category, a.messageKey)} - {at(a.createdAt)}{' '}
                  {a.resourceType === 'CASE' && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void run(() => openCase(a.resourceId))}
                    >
                      Open case
                    </button>
                  )}
                  {!a.readAt && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          await request(`/notifications/${a.id}/read`, csrfToken, {});
                          setAlerts((old) =>
                            old.map((item) =>
                              item.id === a.id ? { ...item, readAt: new Date().toISOString() } : item,
                            ),
                          );
                        })
                      }
                    >
                      Mark read
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {alertCursor && (
            <button type="button" disabled={busy} onClick={() => void moreAlerts()}>
              More notifications
            </button>
          )}
          <NotificationDeliveryPanel key={deliveryEpoch} />
          <NotificationProviderFeedbackPanel key={`feedback:${deliveryEpoch}`} />
          <GeneralNotificationsPanel key={`general:${deliveryEpoch}`} csrfToken={csrfToken} />
          <PrivacyPanel
            key={`privacy:${deliveryEpoch}`}
            organizationId={organizationId}
            csrfToken={csrfToken}
          />
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                await request('/notification-preferences', csrfToken, {
                  optionalEmail,
                  recoveryReminders: reminders,
                });
                setNotice(
                  'Notification preferences saved. Saving preferences does not send an email or confirm that delivery is available.',
                );
              });
            }}
          >
            <h3>Notification preferences</h3>
            <label>
              <input
                type="checkbox"
                checked={optionalEmail}
                disabled={!recordsReady || busy}
                onChange={(e) => setOptionalEmail(e.target.checked)}
              />{' '}
              Allow optional email notifications when the delivery capability is available
            </label>
            <label>
              <input
                type="checkbox"
                checked={reminders}
                disabled={!recordsReady || busy}
                onChange={(e) => setReminders(e.target.checked)}
              />{' '}
              Recovery reminders
            </label>
            <p>
              Security and required legal notices cannot be opted out. Where recovery-notice delivery is
              enabled, optional reminders require both optional email and recovery reminders to be selected;
              initial safety notices are separate. These preferences do not enable an unavailable delivery
              capability. Support replies have in-app delivery; no general email-delivery guarantee is
              implied.
            </p>
            <button type="submit" disabled={busy || !recordsReady}>
              Save preferences
            </button>
          </form>
        </div>
      </div>
      {organizationId && (
        <div className="support-lifecycle stack">
          <h3>Organization lifecycle and privacy requests</h3>
          <button type="button" disabled={busy} onClick={() => void run(loadLifecycle)}>
            Load owner lifecycle controls
          </button>
          {lifecycle && (
            <>
              <p>
                Current state: {lifecycle.state}; revision {lifecycle.revision}.
              </p>
              <form
                className="stack"
                onSubmit={(e) => {
                  e.preventDefault();
                  void run(async () => {
                    if (!lifecycleConfirmed) throw new Error('Confirm the lifecycle change');
                    await request(`/organizations/${organizationId}/lifecycle`, csrfToken, {
                      state: lifecycleAction,
                      expectedRevision: lifecycle.revision,
                      reason: lifecycleReason,
                    });
                    await loadLifecycle();
                    setLifecycleConfirmed(false);
                    setNotice(
                      'Lifecycle changed. Existing agreements, claim rights, reserves and customer-owned artifacts remain intact.',
                    );
                  });
                }}
              >
                <label htmlFor={`${id}-lifecycle`}>Requested lifecycle state</label>
                <select
                  id={`${id}-lifecycle`}
                  required
                  value={lifecycleAction}
                  onChange={(e) => {
                    setLifecycleAction(e.target.value);
                    setLifecycleConfirmed(false);
                  }}
                >
                  <option value="">Select a state</option>
                  <option value="ACTIVE">Allow new enrollment</option>
                  <option value="NEW_ENROLLMENT_SUSPENDED">Suspend new enrollment</option>
                  <option value="OFFBOARDING_REQUESTED">Request offboarding and stop new enrollment</option>
                </select>
                <label htmlFor={`${id}-lifecycle-reason`}>Reason</label>
                <textarea
                  id={`${id}-lifecycle-reason`}
                  value={lifecycleReason}
                  onChange={(e) => setLifecycleReason(e.target.value)}
                  required
                  minLength={10}
                  maxLength={1000}
                />
                <label>
                  <input
                    type="checkbox"
                    checked={lifecycleConfirmed}
                    onChange={(e) => setLifecycleConfirmed(e.target.checked)}
                  />{' '}
                  I confirm this change. Offboarding is a request, not fulfilled deletion, and does not cancel
                  existing protection.
                </label>
                <button type="submit" disabled={busy || !lifecycleConfirmed}>
                  Submit lifecycle change
                </button>
              </form>
            </>
          )}
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                const result = await request<{ id: string; state: string; notice: string }>(
                  `/organizations/${organizationId}/privacy-requests`,
                  csrfToken,
                  { kind: privacyKind, reason: privacyReason },
                );
                setNotice(`Request ${result.id}: ${result.state}. ${result.notice}`);
              });
            }}
          >
            <label htmlFor={`${id}-privacy`}>Privacy request type</label>
            <select
              id={`${id}-privacy`}
              value={privacyKind}
              onChange={(e) => setPrivacyKind(e.target.value)}
              required
            >
              <option value="">Select a review request</option>
              <option value="DATA_EXPORT">Request account data export</option>
              <option value="DELETION_REVIEW">Request deletion review</option>
              <option value="OFFBOARDING">Request offboarding review</option>
            </select>
            <label htmlFor={`${id}-privacy-reason`}>Request details</label>
            <textarea
              id={`${id}-privacy-reason`}
              value={privacyReason}
              onChange={(e) => setPrivacyReason(e.target.value)}
              required
              minLength={10}
              maxLength={1000}
            />
            <p>
              Requests are recorded for review, not automatically fulfilled. Legal holds, active obligations,
              customer-owned assets and immutable ledger history are preserved.
            </p>
            <button type="submit" disabled={busy}>
              Record privacy request
            </button>
          </form>
        </div>
      )}
    </section>
  );
}
