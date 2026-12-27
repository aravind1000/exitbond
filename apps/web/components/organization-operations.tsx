'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Membership } from './agreement-form';
import { ScrollRegion } from './scroll-region';
export type ConsoleRequest = <T>(path: string, method?: string, body?: unknown) => Promise<T>;
type List<T> = { items: T[]; nextCursor: string | null };
type Member = { userId: string; role: string; revokedAt: string | null };
type Invitation = { id: string; email: string; role: string; state: string; expiresAt: string };
type Transfer = {
  id: string;
  organizationId: string;
  fromUserId: string;
  toUserId: string;
  state: string;
  expiresAt: string;
};
export function OrganizationOperations({
  memberships,
  userId,
  request,
  onRefresh,
}: {
  memberships: Membership[];
  userId: string;
  request: ConsoleRequest;
  onRefresh: () => Promise<void>;
}) {
  const manageable = memberships.filter((m) =>
    ['vendor_owner', 'vendor_admin', 'customer_owner'].includes(m.role),
  );
  const [org, setOrg] = useState(manageable[0]?.organizationId ?? ''),
    [members, setMembers] = useState<Member[]>([]),
    [invites, setInvites] = useState<Invitation[]>([]),
    [transfers, setTransfers] = useState<Transfer[]>([]);
  const [error, setError] = useState(''),
    [message, setMessage] = useState(''),
    [token, setToken] = useState(''),
    [busy, setBusy] = useState(false);
  const membership = memberships.find((m) => m.organizationId === org),
    isOwner = membership?.role.endsWith('_owner') ?? false;
  const roles = membership?.kind === 'VENDOR' ? ['vendor_admin', 'vendor_operator'] : ['customer_member'];
  const requestSequence = useRef(0);
  const load = useCallback(async () => {
    const sequence = ++requestSequence.current;
    const all = await request<List<Transfer>>('/ownership-transfers');
    if (sequence !== requestSequence.current) return;
    setTransfers(all.items);
    if (!org) {
      setMembers([]);
      setInvites([]);
      return;
    }
    const [people, invitations] = await Promise.all([
      request<List<Member>>('/organizations/' + org + '/members'),
      request<List<Invitation>>('/organizations/' + org + '/invitations'),
    ]);
    if (sequence !== requestSequence.current) return;
    setMembers(people.items);
    setInvites(invitations.items);
  }, [org, request]);
  useEffect(() => {
    let active = true;
    setMembers([]);
    setInvites([]);
    setToken('');
    void load().catch((e) => {
      if (active) setError(e instanceof Error ? e.message : 'Organization settings unavailable');
    });
    return () => {
      active = false;
      requestSequence.current++;
    };
  }, [load]);
  async function run(operation: () => Promise<void>) {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await operation();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The operation failed. Refresh and retry.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="surface">
      <div className="surface-heading">
        <h2>Members, invitations & ownership</h2>
        <a className="text-link" href="/auth/account">
          Identity & MFA settings ↗
        </a>
      </div>
      <div className="surface-body fields">
        {error && (
          <p className="notice error" role="alert">
            {error}
          </p>
        )}
        {message && (
          <p className="notice success" role="status">
            {message}
          </p>
        )}
        <label>
          Manage organization
          <select
            value={org}
            onChange={(event) => {
              setOrg(event.target.value);
              setError('');
            }}
          >
            <option value="">Choose an organization</option>
            {manageable.map((m) => (
              <option value={m.organizationId} key={m.organizationId}>
                {m.name}
              </option>
            ))}
          </select>
        </label>
        {org && (
          <>
            <h3>Current access</h3>
            <ScrollRegion label="Organization member access">
              <table>
                <thead>
                  <tr>
                    <th>User ID</th>
                    <th>Role</th>
                    <th>Access</th>
                    <th>Change</th>
                  </tr>
                </thead>
                <tbody>
                  {members.map((member) => (
                    <tr key={member.userId}>
                      <td className="mono">
                        {member.userId}
                        {member.userId === userId ? ' (you)' : ''}
                      </td>
                      <td>{member.role.replaceAll('_', ' ')}</td>
                      <td>{member.revokedAt ? 'Revoked' : 'Active'}</td>
                      <td>
                        {isOwner && !member.revokedAt && !member.role.endsWith('_owner') && (
                          <form
                            className="button-row"
                            onSubmit={(event) => {
                              event.preventDefault();
                              const form = new FormData(event.currentTarget);
                              void run(async () => {
                                await request(
                                  '/organizations/' + org + '/members/' + member.userId,
                                  'PATCH',
                                  { role: form.get('role') },
                                );
                                await load();
                                setMessage('Role changed. It applies to the next authorization check.');
                              });
                            }}
                          >
                            <label className="sr-only" htmlFor={'role-' + member.userId}>
                              New role for {member.userId}
                            </label>
                            <select id={'role-' + member.userId} name="role" defaultValue={member.role}>
                              {roles.map((role) => (
                                <option value={role} key={role}>
                                  {role.replaceAll('_', ' ')}
                                </option>
                              ))}
                            </select>
                            <button className="inline-button" disabled={busy} type="submit">
                              Update role
                            </button>
                            <button
                              className="inline-button danger"
                              disabled={busy}
                              type="button"
                              onClick={() => {
                                if (
                                  window.confirm(
                                    'Revoke this person’s organization access? Existing financial obligations and customer artifacts remain intact.',
                                  )
                                )
                                  void run(async () => {
                                    await request(
                                      '/organizations/' + org + '/members/' + member.userId,
                                      'PATCH',
                                      { revoke: true },
                                    );
                                    await load();
                                    setMessage('Membership revoked.');
                                  });
                              }}
                            >
                              Revoke
                            </button>
                          </form>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </ScrollRegion>
            <h3>Invite a colleague</h3>
            <p className="muted">
              Invitations are bound to the recipient’s verified email. Only the listed organization role is
              granted.
            </p>
            <form
              className="fields"
              onSubmit={(event) => {
                event.preventDefault();
                const data = new FormData(event.currentTarget);
                void run(async () => {
                  const result = await request<{ token?: string; delivery: string }>(
                    '/organizations/' + org + '/invitations',
                    'POST',
                    {
                      email: data.get('email'),
                      role: data.get('role'),
                      expiresHours: Number(data.get('expiresHours')),
                    },
                  );
                  setToken(result.token ?? '');
                  await load();
                  setMessage('Invitation created. Delivery: ' + result.delivery.replaceAll('_', ' ') + '.');
                });
              }}
            >
              <div className="field-row">
                <label>
                  Email
                  <input name="email" type="email" required autoComplete="off" />
                </label>
                <label>
                  Role
                  <select name="role">
                    {roles.map((role) => (
                      <option key={role} value={role}>
                        {role.replaceAll('_', ' ')}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Expires in hours
                  <input name="expiresHours" type="number" min="1" max="168" defaultValue="72" required />
                </label>
              </div>
              <button type="submit" className="button" disabled={busy}>
                Create invitation
              </button>
            </form>
            {token && (
              <div className="notice">
                <p>
                  One-time invitation token. Share only with the intended verified-email recipient over an
                  approved channel. Do not put this in a public URL.
                </p>
                <label>
                  Invitation token
                  <input readOnly value={token} autoComplete="off" />
                </label>
                <button className="inline-button" type="button" onClick={() => setToken('')}>
                  Hide token
                </button>
              </div>
            )}
            {invites.length > 0 && (
              <ScrollRegion label="Organization invitations">
                <table>
                  <thead>
                    <tr>
                      <th>Recipient</th>
                      <th>Role</th>
                      <th>State</th>
                      <th>Expires</th>
                      <th>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {invites.map((invitation) => (
                      <tr key={invitation.id}>
                        <td>{invitation.email}</td>
                        <td>{invitation.role}</td>
                        <td>{invitation.state}</td>
                        <td>{new Date(invitation.expiresAt).toLocaleString()}</td>
                        <td>
                          {invitation.state === 'PENDING' && (
                            <button
                              className="inline-button"
                              type="button"
                              disabled={busy}
                              onClick={() => {
                                if (window.confirm('Revoke this invitation?'))
                                  void run(async () => {
                                    await request('/invitations/' + invitation.id, 'DELETE');
                                    await load();
                                    setMessage('Invitation revoked.');
                                  });
                              }}
                            >
                              Revoke invitation
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </ScrollRegion>
            )}
            {isOwner && (
              <form
                className="fields"
                onSubmit={(event) => {
                  event.preventDefault();
                  const data = new FormData(event.currentTarget);
                  if (
                    window.confirm(
                      'Request ownership transfer? The recipient must accept with recent MFA. You remain owner until acceptance.',
                    )
                  )
                    void run(async () => {
                      await request('/organizations/' + org + '/ownership-transfers', 'POST', {
                        userId: data.get('userId'),
                      });
                      await load();
                      setMessage('Transfer requested. The recipient must independently accept.');
                    });
                }}
              >
                <h3>Transfer ownership</h3>
                <label>
                  Existing active member
                  <select name="userId" required>
                    <option value="">Choose the new owner</option>
                    {members
                      .filter((m) => !m.revokedAt && m.userId !== userId)
                      .map((m) => (
                        <option key={m.userId} value={m.userId}>
                          {m.userId} · {m.role}
                        </option>
                      ))}
                  </select>
                </label>
                <button className="button button-secondary" disabled={busy} type="submit">
                  Request ownership transfer
                </button>
              </form>
            )}
          </>
        )}
        <form
          className="fields"
          onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            void run(async () => {
              await request('/invitations/accept', 'POST', { token: data.get('token') });
              await onRefresh();
              await load();
              setMessage('Invitation accepted. Only the stated organization membership was added.');
            });
          }}
        >
          <h3>Accept an invitation</h3>
          <label>
            Invitation token
            <input name="token" type="password" required minLength={43} maxLength={43} autoComplete="off" />
          </label>
          <button className="button button-secondary" type="submit" disabled={busy}>
            Accept with verified identity
          </button>
        </form>
        {transfers
          .filter((t) => t.state === 'PENDING' && t.toUserId === userId)
          .map((t) => (
            <div className="notice" key={t.id}>
              <p>
                Ownership transfer for organization <span className="mono">{t.organizationId}</span>. Expires{' '}
                {new Date(t.expiresAt).toLocaleString()}.
              </p>
              <button
                className="button"
                type="button"
                disabled={busy}
                onClick={() => {
                  if (
                    window.confirm(
                      'Accept organization ownership and its administrative responsibilities? Existing financial terms do not change.',
                    )
                  )
                    void run(async () => {
                      await request('/ownership-transfers/' + t.id + '/accept', 'POST', {});
                      await onRefresh();
                      await load();
                      setMessage('Ownership transferred with both parties’ authorization.');
                    });
                }}
              >
                Accept ownership
              </button>
            </div>
          ))}
        <details>
          <summary>Account access revocation and deletion request</summary>
          <p>
            This immediately revokes your account sessions and keys. Transfer any sole ownership first.
            Agreements, reserve/claim obligations and customer-held recovery assets are preserved. Erasure
            requires retention and legal-hold review; public on-chain history cannot be deleted.
          </p>
          <form
            className="fields"
            onSubmit={(event) => {
              event.preventDefault();
              const data = new FormData(event.currentTarget);
              if (window.confirm('Immediately revoke your account access and request a retention review?'))
                void run(async () => {
                  await request('/account/deletion-request', 'POST', {
                    confirmation: data.get('confirmation'),
                  });
                  await onRefresh();
                });
            }}
          >
            <label>
              Type REVOKE_ACCESS_AND_REQUEST_DELETION
              <input
                name="confirmation"
                pattern="REVOKE_ACCESS_AND_REQUEST_DELETION"
                required
                autoComplete="off"
              />
            </label>
            <button className="button button-secondary" type="submit" disabled={busy}>
              Revoke access and request review
            </button>
          </form>
        </details>
      </div>
    </section>
  );
}
