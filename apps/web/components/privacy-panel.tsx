'use client';
import { useEffect, useId, useRef, useState } from 'react';
import {
  type AccountExportSection,
  accountExportSections,
  type PrivacyRequestPage,
} from '../../../packages/domain/src/privacy';
import { getAccountDataExportPage, listPrivacyRequests } from '../../../packages/sdk/src/privacy';
import { PrivacyReviewPanel } from './privacy-review-panel';

export function PrivacyPanel(props: { organizationId?: string; csrfToken: string }) {
  return <PrivacyWorkspace key={`${props.organizationId ?? 'account'}:${props.csrfToken}`} {...props} />;
}
function PrivacyWorkspace({ organizationId, csrfToken }: { organizationId?: string; csrfToken: string }) {
  const id = useId(),
    mounted = useRef(true),
    operation = useRef(false);
  const [section, setSection] = useState<AccountExportSection>('profile');
  const [next, setNext] = useState<string | null>(null),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState(''),
    [error, setError] = useState('');
  const [requests, setRequests] = useState<PrivacyRequestPage | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const request = async <T,>(path: string): Promise<T> => {
    const response = await fetch('/api/v1' + path, {
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      headers: { accept: 'application/json' },
    });
    const value = await response.json().catch(() => null);
    if (!mounted.current) throw Error('OBSOLETE');
    if (!response.ok) {
      if ([401, 403, 404].includes(response.status)) {
        setRequests(null);
        setNext(null);
        setNotice('');
      }
      throw Error(
        value?.error?.code === 'STEP_UP_REQUIRED'
          ? 'Sign in again with MFA before downloading account records.'
          : response.status === 401
            ? 'Your session is no longer active. Sign in again.'
            : response.status === 403
              ? 'These records are no longer authorized.'
              : response.status === 413
                ? 'A record exceeds the download limit. Request a reviewed export; no record was skipped.'
                : 'The request failed. Reload and retry after checking your access.',
      );
    }
    return value as T;
  };
  const run = async (action: () => Promise<void>) => {
    if (operation.current) return;
    operation.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : 'Request failed.');
    } finally {
      operation.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const download = (cursor?: string) =>
    run(async () => {
      const page = await getAccountDataExportPage(request, {
        section,
        ...(cursor ? { cursor } : {}),
        limit: 25,
      });
      if (!mounted.current) return;
      const url = URL.createObjectURL(
        new Blob([JSON.stringify(page, null, 2)], { type: 'application/json' }),
      );
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `exitbond-account-${section}.json`;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setNext(page.nextCursor);
      setNotice(
        `${page.items.length} authorized records downloaded. ${page.nextCursor ? 'Another page is available.' : 'No further records in this view.'} This does not fulfill a privacy request.`,
      );
    });
  return (
    <section aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`}>Your account records and privacy requests</h3>
      <p>
        Download account metadata as JSON after a fresh MFA sign-in. Each download checks your current access.
        Sessions include only the latest 100; departed organization records and a complete privacy export
        require review. Credentials, customer recovery contents and other people’s records are excluded.
      </p>
      <label htmlFor={`${id}-section`}>Record category</label>
      <select
        id={`${id}-section`}
        value={section}
        disabled={busy}
        onChange={(e) => {
          setSection(e.target.value as AccountExportSection);
          setNext(null);
          setNotice('');
        }}
      >
        {accountExportSections.map((value) => (
          <option key={value} value={value}>
            {value.replace(/([A-Z])/g, ' $1').replace(/^./, (letter) => letter.toUpperCase())}
          </option>
        ))}
      </select>
      <div className="actions">
        <button type="button" disabled={busy} onClick={() => void download()}>
          Download first page
        </button>
        {next && (
          <button type="button" disabled={busy} onClick={() => void download(next)}>
            Download next page
          </button>
        )}
      </div>
      {organizationId && (
        <>
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const page = await listPrivacyRequests(request, organizationId);
                if (mounted.current) setRequests(page);
              })
            }
          >
            Reload my privacy requests
          </button>
          {requests && (
            <>
              <p>
                Showing requests you submitted while your organization membership remains active. Review,
                deletion and offboarding require separate retained-record and obligation checks.
              </p>
              {requests.items.length === 0 ? (
                <p>No requests are visible in this page.</p>
              ) : (
                <ul>
                  {requests.items.map((item) => (
                    <li key={item.id}>
                      {item.kind.replaceAll('_', ' ')} — {item.state.replaceAll('_', ' ')}. Requested{' '}
                      {new Date(item.createdAt).toLocaleString()}. Reference: {item.id}
                    </li>
                  ))}
                </ul>
              )}
              {requests.nextCursor && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      const page = await listPrivacyRequests(request, organizationId, {
                        cursor: requests.nextCursor ?? undefined,
                      });
                      if (mounted.current) setRequests(page);
                    })
                  }
                >
                  Next request page
                </button>
              )}
            </>
          )}
        </>
      )}
      <p role="status" aria-live="polite">
        {busy ? 'Loading private records…' : notice}
      </p>
      {error && <p role="alert">{error}</p>}
      <PrivacyReviewPanel organizationId={organizationId} csrfToken={csrfToken} />
    </section>
  );
}
