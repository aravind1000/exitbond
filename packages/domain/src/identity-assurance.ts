export type RequestedAssurance = '0' | '2';

/** Registration establishes ordinary identity only. Every login/step-up must satisfy server-stored LoA2. */
export function requestedAssurance(action: unknown): RequestedAssurance {
  return action === 'register' ? '0' : '2';
}

export function validateIdentityAssurance(input: {
  expectedAcr: RequestedAssurance;
  requestedAt: Date;
  authenticationTime: unknown;
  acr: unknown;
  now: Date;
}): { mfa: boolean } {
  const requested = Math.floor(input.requestedAt.getTime() / 1000);
  const now = Math.floor(input.now.getTime() / 1000);
  const auth = input.authenticationTime;
  if (
    !['0', '2'].includes(input.expectedAcr) ||
    !Number.isFinite(requested) ||
    !Number.isFinite(now) ||
    requested > now ||
    typeof auth !== 'number' ||
    !Number.isSafeInteger(auth) ||
    auth <= 0 ||
    auth > now ||
    auth < requested ||
    now - requested >= 600
  )
    throw new Error('OIDC_AUTHENTICATION_FRESHNESS_REQUIRED');
  if (input.expectedAcr === '2' && input.acr !== '2') throw new Error('OIDC_REQUESTED_ASSURANCE_NOT_MET');
  return { mfa: input.expectedAcr === '2' && input.acr === '2' };
}

export function recentMfa(authenticationTime: Date | undefined, mfa: boolean, now = new Date()): boolean {
  if (!authenticationTime || !mfa) return false;
  const elapsed = now.getTime() - authenticationTime.getTime();
  return Number.isFinite(elapsed) && elapsed >= 0 && elapsed < 600_000;
}
