'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { DrillReauthorizationPanel } from './drill-reauthorization-panel';

type Page<T> = { items: T[]; nextCursor: string | null };
type Report = {
  result: string;
  completedAt: string;
  expiresAt: string;
  manifestDigest: string;
  verifier: string;
  limitations: string[];
  exclusions: string[];
  tests: { id: string; mandatory: boolean; result: string; detail: string }[];
};
type SignedReport = { keyId: string; signatureBase64: string; report: Report };
type Snapshot = {
  id: string;
  state: string;
  manifestDigest: string;
  objectCount: number;
  createdAt: string;
  report: SignedReport | null;
};
type Work = {
  id: string;
  kind: 'EXPORT' | 'DRILL';
  state: string;
  errorCode: string | null;
  createdAt: string;
  updatedAt: string;
  attempts: number;
  executionFailures: number | null;
  dependencyRounds: number;
};
type Schedule = {
  state: string;
  revision: number;
  nextExportAt: string;
  nextTestAt: string;
  missedExports: number;
  errorCode: string | null;
};
const at = (value: string) =>
  new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'long' });
const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : 'Recovery request failed. Refresh and retry.';
export function RecoveryPanel(props: { agreementId: string; csrfToken: string }) {
  return <AgreementRecovery key={props.agreementId} {...props} />;
}
function AgreementRecovery({ agreementId, csrfToken }: { agreementId: string; csrfToken: string }) {
  const [snapshots, setSnapshots] = useState<Snapshot[]>([]),
    [snapshotCursor, setSnapshotCursor] = useState<string | null>(null);
  const [jobs, setJobs] = useState<Work[]>([]),
    [jobCursor, setJobCursor] = useState<string | null>(null);
  const [schedule, setSchedule] = useState<Schedule | null>(null),
    [loading, setLoading] = useState(true),
    [busy, setBusy] = useState(false);
  const [error, setError] = useState(''),
    [message, setMessage] = useState(''),
    [report, setReport] = useState<SignedReport | null>(null);
  const [confirmation, setConfirmation] = useState<Work | 'PAUSE' | null>(null);
  const keys = useRef(new Map<string, string>()),
    mounted = useRef(true);
  const request = useCallback(
    async <T,>(path: string, body?: unknown): Promise<T> => {
      const action = path + JSON.stringify(body ?? null);
      let key = keys.current.get(action);
      if (body !== undefined && !key) {
        key = crypto.randomUUID();
        keys.current.set(action, key);
      }
      const response = await fetch(`/api/v1${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers:
          body === undefined
            ? {}
            : { 'content-type': 'application/json', 'x-csrf-token': csrfToken, 'idempotency-key': key ?? '' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const result = await response.json();
      if (!response.ok)
        throw new Error(
          `${result.error?.code ?? 'REQUEST_FAILED'}: ${result.error?.message ?? 'Recovery service unavailable'}`,
        );
      keys.current.delete(action);
      return result as T;
    },
    [csrfToken],
  );
  const refresh = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [artifacts, work, timing] = await Promise.all([
        request<Page<Snapshot>>(`/agreements/${agreementId}/snapshots`),
        request<Page<Work>>(`/agreements/${agreementId}/recovery-work`),
        request<{ schedule: Schedule | null }>(`/agreements/${agreementId}/recovery-schedule`),
      ]);
      if (mounted.current) {
        setSnapshots(artifacts.items);
        setSnapshotCursor(artifacts.nextCursor);
        setJobs(work.items);
        setJobCursor(work.nextCursor);
        setSchedule(timing.schedule);
      }
    } catch (failure) {
      if (mounted.current) setError(messageOf(failure));
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, [agreementId, request]);
  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => {
      mounted.current = false;
    };
  }, [refresh]);
  const act = async (path: string, body: unknown, success: string) => {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await request(path, body);
      setMessage(success);
      setConfirmation(null);
      await refresh();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  };
  const more = async (kind: 'snapshots' | 'recovery-work', cursor: string) => {
    setBusy(true);
    setError('');
    try {
      if (kind === 'snapshots') {
        const page = await request<Page<Snapshot>>(
          `/agreements/${agreementId}/${kind}?after=${encodeURIComponent(cursor)}`,
        );
        setSnapshots((items) => [...items, ...page.items]);
        setSnapshotCursor(page.nextCursor);
      } else {
        const page = await request<Page<Work>>(
          `/agreements/${agreementId}/${kind}?after=${encodeURIComponent(cursor)}`,
        );
        setJobs((items) => [...items, ...page.items]);
        setJobCursor(page.nextCursor);
      }
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card stack" aria-label="Recovery operations">
      <h2>Recovery operations</h2>
      <p>
        Export availability, signed recovery checks, and financial funding are separate. Cancelling work never
        cancels established claim rights or removes customer-held copies.
      </p>
      {error && (
        <p role="alert">
          {error} <a href="/auth/login">Refresh MFA session</a>
        </p>
      )}
      {message && <p role="status">{message}</p>}
      {loading && <p role="status">Loading authorized recovery records…</p>}
      <div className="actions">
        <button type="button" disabled={busy || loading} onClick={() => void refresh()}>
          Refresh recovery
        </button>
        <button
          type="button"
          disabled={busy || loading}
          onClick={() =>
            void act(
              `/agreements/${agreementId}/recovery-jobs`,
              {},
              'Export accepted for durable processing; not yet exported or verified.',
            )
          }
        >
          Request scoped export
        </button>
      </div>
      <h3>Agreed schedules</h3>
      {schedule ? (
        <p>
          {schedule.state}. Next export: {at(schedule.nextExportAt)}. Next test: {at(schedule.nextTestAt)}.
          Missed intervals: {schedule.missedExports}. {schedule.errorCode}
        </p>
      ) : (
        !loading && <p>No schedule is enabled. Enabling uses the exact accepted agreement intervals.</p>
      )}
      <button
        type="button"
        disabled={busy || loading}
        onClick={() =>
          schedule?.state === 'ACTIVE'
            ? setConfirmation('PAUSE')
            : void act(
                `/agreements/${agreementId}/recovery-schedule`,
                { enabled: true, revision: schedule?.revision ?? 0 },
                'Schedule enabled using accepted terms.',
              )
        }
      >
        {schedule?.state === 'ACTIVE' ? 'Pause schedule…' : 'Enable agreed schedule'}
      </button>
      {confirmation && (
        <fieldset className="form-section fields">
          <legend>Confirm recovery operation</legend>
          <p>
            {confirmation === 'PAUSE'
              ? 'Pause future scheduled work? Recovery health becomes degraded; financial obligations continue.'
              : `Cancel ${confirmation.kind.toLowerCase()} ${confirmation.id}? Accepted financial obligations and existing snapshots remain unchanged.`}
          </p>
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              confirmation === 'PAUSE'
                ? void act(
                    `/agreements/${agreementId}/recovery-schedule`,
                    { enabled: false, revision: schedule?.revision ?? 0 },
                    'Schedule paused. Financial obligations remain unchanged.',
                  )
                : void act(
                    `/recovery-work/${confirmation.id}/cancel`,
                    { kind: confirmation.kind },
                    'Cancellation recorded; running completion is fenced by its durable lease.',
                  )
            }
          >
            Confirm cancellation or pause
          </button>
          <button type="button" disabled={busy} onClick={() => setConfirmation(null)}>
            Keep current work
          </button>
        </fieldset>
      )}
      <h3>Snapshots</h3>
      {!loading && !snapshots.length && (
        <p>No snapshots yet. Connect both parties’ approved source/storage and request an export.</p>
      )}
      <ul>
        {snapshots.map((snapshot) => (
          <li key={snapshot.id}>
            <strong>{snapshot.state}</strong> — {snapshot.objectCount} scoped objects,{' '}
            {at(snapshot.createdAt)}. <code>{snapshot.manifestDigest}</code>
            {['EXPORTED', 'VERIFIED', 'STALE'].includes(snapshot.state) && (
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void act(
                    `/snapshots/${snapshot.id}/drills`,
                    {},
                    'Recovery drill accepted. Missing managed signing or authorized decryption access will be reported as blocked.',
                  )
                }
              >
                Test snapshot {snapshot.id.slice(0, 8)}
              </button>
            )}
            {snapshot.report && (
              <button type="button" disabled={busy} onClick={() => setReport(snapshot.report)}>
                Inspect report {snapshot.id.slice(0, 8)}
              </button>
            )}
          </li>
        ))}
      </ul>
      {snapshotCursor && (
        <button type="button" disabled={busy} onClick={() => void more('snapshots', snapshotCursor)}>
          More snapshots
        </button>
      )}
      <h3>Accepted work</h3>
      {!loading && !jobs.length && <p>No accepted recovery work.</p>}
      <ul>
        {jobs.map((job) => (
          <li key={job.id}>
            {job.kind} {job.id.slice(0, 8)} — {job.state}. Updated {at(job.updatedAt)}. {job.errorCode}
            {['STORAGE_REGION_NETWORK_UNSUPPORTED', 'STORAGE_NETWORK_POLICY_REQUIRED'].includes(
              job.errorCode ?? '',
            ) && (
              <p role="status">
                Storage network review required. Ask your operator to verify the supported region and approved
                network profile, then reverify the storage connection before requesting a new export. Existing
                customer copies, accepted financial obligations and claim rights are unchanged. Recovery
                health is degraded; this message does not confirm an alert was delivered.
              </p>
            )}
            {job.kind === 'EXPORT' ? (
              <p>
                Worker starts: {job.attempts}. Execution failures: {job.executionFailures ?? 0}. Dependency
                waits: {job.dependencyRounds}.
              </p>
            ) : (
              <p>Drill attempts: {job.attempts}.</p>
            )}
            {job.state === 'WAITING_DEPENDENCY' && (
              <p>
                {job.kind === 'DRILL'
                  ? job.errorCode === 'CUSTOMER_REAUTHORIZATION_REQUIRED'
                    ? 'Fresh customer-owner consent is required for this original drill. No expired or revoked key grant is extended automatically.'
                    : 'The accepted drill is waiting for its scoped isolated recovery dependency. It is not yet verified.'
                  : 'Waiting for the isolated storage inspection worker. This is accepted pending work, not a completed export; dependency waits do not consume execution-failure retries.'}
              </p>
            )}
            {job.kind === 'DRILL' &&
              job.state === 'WAITING_DEPENDENCY' &&
              job.errorCode === 'CUSTOMER_REAUTHORIZATION_REQUIRED' && (
                <DrillReauthorizationPanel
                  key={job.id}
                  jobId={job.id}
                  csrfToken={csrfToken}
                  onComplete={refresh}
                />
              )}
            {['QUEUED', 'RUNNING', 'WAITING_DEPENDENCY'].includes(job.state) && (
              <button type="button" disabled={busy} onClick={() => setConfirmation(job)}>
                Cancel {job.kind.toLowerCase()} {job.id.slice(0, 8)}…
              </button>
            )}
          </li>
        ))}
      </ul>
      {jobCursor && (
        <button type="button" disabled={busy} onClick={() => void more('recovery-work', jobCursor)}>
          More recovery work
        </button>
      )}
      {report && (
        <section className="stack" aria-label="Signed recovery report">
          <h3>Recovery report</h3>
          <p>
            {['PASSED', 'PASSED_WITH_WARNINGS'].includes(report.report.result) &&
            Date.now() >= Date.parse(report.report.expiresAt)
              ? 'EXPIRED'
              : report.report.result}
            ; completed {at(report.report.completedAt)}, expires {at(report.report.expiresAt)}.
          </p>
          <p>
            Verifier: {report.report.verifier}. Managed key: <code>{report.keyId}</code>. Verify the signature
            using independently pinned historical key material and the customer CLI.
          </p>
          <ul>
            {[...new Set([...report.report.limitations, ...report.report.exclusions])].map((value) => (
              <li key={value}>{value}</li>
            ))}
          </ul>
          <details>
            <summary>Exact checks ({report.report.tests.length})</summary>
            <ul>
              {report.report.tests.map((test) => (
                <li key={test.id}>
                  {test.id}: {test.result}; {test.mandatory ? 'mandatory' : 'optional'} — {test.detail}
                </li>
              ))}
            </ul>
          </details>
          <details>
            <summary>Signed machine-readable evidence</summary>
            <pre>{JSON.stringify(report, null, 2)}</pre>
          </details>
          <button type="button" onClick={() => setReport(null)}>
            Close report
          </button>
        </section>
      )}
    </section>
  );
}
export default RecoveryPanel;
