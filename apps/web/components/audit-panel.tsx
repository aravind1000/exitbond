'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  type AuditExportPage,
  auditPageCsv,
  parseAuditExportPage,
} from '../../../packages/domain/src/audit-export';
import { ScrollRegion } from './scroll-region';

type AuditMembership = { organizationId: string; name: string; role: string };
const auditRoles = new Set(['vendor_owner', 'vendor_admin', 'customer_owner']);
class AuditReadError extends Error {
  constructor(
    readonly kind: 'HTTP' | 'INVALID_RESPONSE',
    readonly status?: number,
  ) {
    super('AUDIT_READ_FAILED');
  }
}
function describe(error: unknown): string {
  // Parser/transport exceptions can contain response bytes; only locally defined codes are presentable.
  if (!(error instanceof AuditReadError)) return 'Audit history could not be loaded. Retry this page.';
  if (error.kind === 'INVALID_RESPONSE')
    return 'INVALID_AUDIT_EXPORT_RESPONSE. Audit history response could not be validated. Retry this page.';
  if (error.status === 401) return 'Your session expired. Sign in again before reading audit history.';
  if (error.status === 403)
    return 'Your current role or session cannot read this organization. Refresh your memberships.';
  if (error.status === 413)
    return 'This page contains an event beyond the safe export bound. No event was skipped; contact support.';
  return 'Audit history is unavailable. Retry this page.';
}

export function AuditPanel({ memberships }: { memberships: AuditMembership[] }) {
  const eligible = memberships.filter((membership) => auditRoles.has(membership.role));
  const [organizationId, setOrganizationId] = useState(eligible[0]?.organizationId ?? '');
  const selected = eligible.find((membership) => membership.organizationId === organizationId);
  return (
    <section className="surface audit-surface">
      <div className="surface-heading">
        <h2>Organization audit history</h2>
      </div>
      <div className="toolbar">
        <label htmlFor="audit-org">Audit organization</label>
        <select
          id="audit-org"
          value={selected?.organizationId ?? ''}
          onChange={(event) => setOrganizationId(event.target.value)}
        >
          <option value="">Select organization</option>
          {eligible.map((membership) => (
            <option key={membership.organizationId} value={membership.organizationId}>
              {membership.name}
            </option>
          ))}
        </select>
      </div>
      <p>
        Private, page-bounded history. Each read and download rechecks current permissions. Downloads contain
        sensitive audit details; keep them in approved storage.
      </p>
      {selected ? (
        <OrganizationAudit key={selected.organizationId} organizationId={selected.organizationId} />
      ) : (
        <p role="status">Choose an organization where your current role allows audit access.</p>
      )}
    </section>
  );
}

function OrganizationAudit({ organizationId }: { organizationId: string }) {
  const [page, setPage] = useState<AuditExportPage | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [loginNeeded, setLoginNeeded] = useState(false);
  const [retryCursor, setRetryCursor] = useState<string | undefined>();
  const [retryFormat, setRetryFormat] = useState<'json' | 'csv' | undefined>();
  const active = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const urls = useRef(new Set<string>());

  const load = useCallback(
    async (cursor?: string, format?: 'json' | 'csv') => {
      if (active.current) return;
      const controller = new AbortController();
      active.current = controller;
      setBusy(true);
      setError('');
      setMessage('');
      setLoginNeeded(false);
      setRetryCursor(cursor);
      setRetryFormat(format);
      try {
        const query = new URLSearchParams({ organizationId, limit: '25' });
        if (cursor) query.set('cursor', cursor);
        const response = await fetch('/api/v1/audit/export?' + query.toString(), {
          credentials: 'same-origin',
          cache: 'no-store',
          redirect: 'error',
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
          headers: { accept: 'application/json' },
        });
        if (!response.ok) {
          if (response.status === 401 && mounted.current) setLoginNeeded(true);
          if (response.status === 401 || response.status === 403) setPage(null);
          throw new AuditReadError('HTTP', response.status);
        }
        let next: AuditExportPage;
        try {
          const value: unknown = await response.json();
          next = parseAuditExportPage(value, organizationId, cursor);
        } catch {
          throw new AuditReadError('INVALID_RESPONSE');
        }
        if (!mounted.current || controller.signal.aborted) return;
        setPage(next);
        if (format) {
          const content = format === 'csv' ? auditPageCsv(next) : JSON.stringify(next);
          const url = URL.createObjectURL(
            new Blob([content], {
              type: format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json;charset=utf-8',
            }),
          );
          urls.current.add(url);
          const link = document.createElement('a');
          link.href = url;
          link.download = `exitbond-audit-${organizationId}-${next.afterSequence}.${format}`;
          document.body.appendChild(link);
          link.click();
          link.remove();
          setTimeout(() => {
            URL.revokeObjectURL(url);
            urls.current.delete(url);
          }, 1000);
          setMessage(
            `Downloaded this page: ${next.items.length} events. ${next.nextCursor ? 'More events remain; choose Next page explicitly.' : 'End of this observed sequence window.'}`,
          );
        }
      } catch (failure) {
        if (mounted.current && !controller.signal.aborted) {
          // An error never leaves a previous organization's/page's rows available for a cached download.
          setPage(null);
          setError(describe(failure));
        }
      } finally {
        if (active.current === controller) {
          active.current = null;
          if (mounted.current) setBusy(false);
        }
      }
    },
    [organizationId],
  );
  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
      active.current?.abort();
      active.current = null;
      for (const url of urls.current) URL.revokeObjectURL(url);
      urls.current.clear();
    };
  }, [load]);

  return (
    <div className="audit-page" aria-busy={busy}>
      <div className="toolbar">
        <button className="button button-small" type="button" disabled={busy} onClick={() => void load()}>
          Refresh from start
        </button>
        <button
          className="button button-small"
          type="button"
          disabled={busy || !page}
          onClick={() => page && void load(page.pageCursor, 'json')}
        >
          Download this page (JSON)
        </button>
        <button
          className="button button-small"
          type="button"
          disabled={busy || !page}
          onClick={() => page && void load(page.pageCursor, 'csv')}
        >
          Download this page (CSV)
        </button>
      </div>
      {busy && <p role="status">Reading authorized audit history…</p>}
      {error && (
        <div role="alert">
          <p>{error}</p>
          {loginNeeded && (
            <a className="button button-small" href="/auth/login">
              Sign in again
            </a>
          )}
          <button
            className="button button-small"
            type="button"
            disabled={busy}
            onClick={() => void load(retryCursor, retryFormat)}
          >
            Retry this request
          </button>
        </div>
      )}
      {message && <p role="status">{message}</p>}
      {page && (
        <>
          <p>
            {page.items.length} events on this page, observed through sequence{' '}
            <span className="mono">{page.throughSequence}</span>. Generated{' '}
            <time dateTime={page.generatedAt}>
              {new Date(page.generatedAt).toLocaleString(undefined, {
                dateStyle: 'medium',
                timeStyle: 'long',
              })}
            </time>
            ; downloads use UTC.
          </p>
          <p>
            A sequence window is not a point-in-time completeness guarantee or independent proof. JSON
            preserves values and digests. CSV quotes fields and prefixes formula-like cells and long numeric
            identifiers with an apostrophe; use JSON for machine verification.
          </p>
          {page.items.length ? (
            <ScrollRegion label="Organization audit history">
              <table>
                <caption className="sr-only">Authorized organization audit page</caption>
                <thead>
                  <tr>
                    <th scope="col">Sequence</th>
                    <th scope="col">Time</th>
                    <th scope="col">Action</th>
                    <th scope="col">Target</th>
                    <th scope="col">Actor</th>
                  </tr>
                </thead>
                <tbody>
                  {page.items.map((event) => (
                    <tr key={event.sequence}>
                      <td className="mono">{event.sequence}</td>
                      <td>
                        <time dateTime={event.occurredAt}>
                          {new Date(event.occurredAt).toLocaleString(undefined, {
                            dateStyle: 'medium',
                            timeStyle: 'long',
                          })}
                        </time>
                      </td>
                      <td>{event.action}</td>
                      <td className="mono">{event.targetId}</td>
                      <td className="mono">{event.actorId ?? 'System'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </ScrollRegion>
          ) : (
            <p role="status">No audit events in this observed window.</p>
          )}
          {page.nextCursor && (
            <div className="pagination">
              <button
                className="button button-small"
                type="button"
                disabled={busy}
                onClick={() => void load(page.nextCursor ?? undefined)}
              >
                Next page (up to 25 events)
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
