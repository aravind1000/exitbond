import { ExitBondClient } from '../src/index.ts';

/**
 * Browser-only example for an existing, authenticated ExitBond application session.
 * The API origin must be your configured trusted API, with its session cookie already
 * established through /auth/login. Never paste cookies or store them in localStorage.
 * Cross-origin use additionally needs the deployed cookie/CORS policy; this example
 * uses the application's existing same-origin /api/v1 proxy.
 */
export async function sessionBillingClient() {
  const baseUrl = window.location.origin;
  const session = await fetch(baseUrl + '/api/v1/me', {
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { accept: 'application/json' },
  });
  if (!session.ok) throw new Error('AUTHENTICATED_SESSION_REQUIRED');
  const me: unknown = await session.json();
  if (!me || typeof me !== 'object' || !('csrfToken' in me) || typeof me.csrfToken !== 'string') {
    throw new Error('SESSION_CSRF_REQUIRED');
  }
  return new ExitBondClient({
    baseUrl,
    headers: { 'x-csrf-token': me.csrfToken },
    fetch: (url, init) => fetch(url, { ...init, credentials: 'same-origin', cache: 'no-store' }),
  });
}

/** Called from an intentional UI action, after the user selects a catalog plan. */
export async function requestSelectedPlatformPlan(
  organizationId: string,
  planId: string,
  operationKey: string,
) {
  const client = await sessionBillingClient();
  // Preserve operationKey for retries of this same body; changed intent needs a new key.
  // MFA_REQUIRED means follow the established step-up flow, then retry the same intent.
  const command = await client.createBillingCheckout(organizationId, planId, operationKey);
  // QUEUED is not payment, subscription activation, reserve funding, or wallet authorization.
  return command;
}

/** Reviewer sessions need separately assigned, independent controlled authority. */
export async function reviewPlatformFeeRefund(requestId: string, reason: string) {
  const client = await sessionBillingClient();
  // No generic idempotency key: repeat semantics are the existing approval state machine.
  return client.approveBillingRefund(requestId, { reason });
}
