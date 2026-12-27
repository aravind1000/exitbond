'use client';
import { useCallback, useEffect, useState } from 'react';
import { ScrollRegion } from './scroll-region';

type Observation = { component: string; status: string; observedAt: string | null; detail: string };
export function StatusView() {
  const [items, setItems] = useState<Observation[]>([]);
  const [incidents, setIncidents] = useState<
    Array<{ id: string; component: string; openedAt: string; resolvedAt: string | null; basis: string }>
  >([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const refresh = useCallback(async () => {
    setBusy(true);
    setError('');
    try {
      const r = await fetch('/status-check', { cache: 'no-store' });
      if (!r.ok) throw new Error('Status observations are unavailable. Component health is unknown.');
      const data = await r.json();
      setItems(data.components);
      setIncidents(data.incidents ?? []);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Status is unknown.');
      setItems((old) =>
        old.map((item) => ({
          ...item,
          status: 'UNKNOWN',
          detail: 'Latest status lookup failed. Historical observations below are not current health.',
        })),
      );
    } finally {
      setBusy(false);
    }
  }, []);
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 60000);
    return () => clearInterval(timer);
  }, [refresh]);
  return (
    <>
      <div className="button-row">
        <button className="button button-secondary" type="button" onClick={refresh} disabled={busy}>
          {busy ? 'Checking…' : 'Refresh observations'}
        </button>
        <span className="quiet">Observations are not an uptime guarantee.</span>
      </div>
      {error && (
        <p role="alert" className="notice error">
          {error}
        </p>
      )}
      <div className="surface" style={{ marginTop: 24 }}>
        <ScrollRegion label="Component status observations">
          <table>
            <thead>
              <tr>
                <th>Component</th>
                <th>Observed state</th>
                <th>Observation time</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr key={item.component}>
                  <td>
                    <strong>{item.component}</strong>
                    <small>{item.detail}</small>
                  </td>
                  <td>
                    <span className={'chip ' + (item.status === 'OPERATIONAL' ? '' : 'chip-warning')}>
                      {item.status}
                    </span>
                  </td>
                  <td>{item.observedAt ? new Date(item.observedAt).toLocaleString() : 'Not observed'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </ScrollRegion>
      </div>
      {incidents.length > 0 && (
        <section className="surface">
          <div className="surface-heading">
            <h2>Recorded probe incidents</h2>
          </div>
          <ScrollRegion label="Recorded probe incidents">
            <table>
              <thead>
                <tr>
                  <th>Component</th>
                  <th>Opened</th>
                  <th>Resolution</th>
                  <th>Evidence basis</th>
                </tr>
              </thead>
              <tbody>
                {incidents.map((incident) => (
                  <tr key={incident.id}>
                    <td>{incident.component}</td>
                    <td>{new Date(incident.openedAt).toLocaleString()}</td>
                    <td>
                      {incident.resolvedAt
                        ? new Date(incident.resolvedAt).toLocaleString()
                        : 'Not resolved by observations'}
                    </td>
                    <td>{incident.basis.replaceAll('_', ' ')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollRegion>
        </section>
      )}
      <p className="muted">
        Incident history is available from the independently hosted status service once configured. No
        historical availability is claimed for this development environment.
      </p>
    </>
  );
}
