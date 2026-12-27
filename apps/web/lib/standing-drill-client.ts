import type { StandingConsent } from '../../../packages/domain/src/standing-drill.ts';

export interface StandingPreviewFields {
  startsAt: string;
  expiresAt: string;
  maxRuns: string;
  recipientFingerprint: string;
  customerRecipientFingerprint: string;
  perRunTransportBudget: string;
  totalTransportBudget: string;
}
export interface StandingWrappingKey {
  keyArn: string;
  fingerprint: string;
  publicKeySpkiBase64: string;
}
export interface StandingAutomationBinding {
  consent: StandingConsent;
  consentDigest: string;
  wrappingKey: StandingWrappingKey;
}
export interface PreparedStandingCredential {
  credential: string;
  tokenHash: string;
  prefix: string;
}
export function httpsOrigin(value: string): string {
  if (!value || value !== value.trim()) throw new Error('Enter an exact HTTPS API origin without spaces.');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Enter a valid HTTPS API origin.');
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    (value !== url.origin && value !== url.origin + '/')
  ) {
    throw new Error('Use only an HTTPS origin; credentials, paths, queries and fragments are not allowed.');
  }
  return url.origin;
}
function iso(value: string): string {
  const parts = /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2})$/u.exec(value);
  if (!parts) throw new Error('Choose both schedule dates with minute precision in your browser time zone.');
  const result = new Date(value);
  if (
    !Number.isFinite(result.getTime()) ||
    result.getFullYear() !== Number(parts[1]) ||
    result.getMonth() + 1 !== Number(parts[2]) ||
    result.getDate() !== Number(parts[3]) ||
    result.getHours() !== Number(parts[4]) ||
    result.getMinutes() !== Number(parts[5])
  ) {
    throw new Error(
      'Choose a valid local schedule date; nonexistent daylight-saving times are not accepted.',
    );
  }
  return result.toISOString();
}
export function standingPreviewInput(fields: StandingPreviewFields) {
  if (!/^[1-9][0-9]{0,2}$/u.test(fields.maxRuns) || Number(fields.maxRuns) > 100) {
    throw new Error('The run ceiling must be an integer from 1 to 100.');
  }
  for (const value of [fields.recipientFingerprint, fields.customerRecipientFingerprint]) {
    if (!/^[a-f0-9]{64}$/u.test(value))
      throw new Error('Use an exact 64-character lowercase accepted key fingerprint.');
  }
  if (fields.recipientFingerprint === fields.customerRecipientFingerprint) {
    throw new Error('The distinct drill key must not be the independent customer recovery key.');
  }
  for (const value of [fields.perRunTransportBudget, fields.totalTransportBudget]) {
    if (!/^[1-9][0-9]{0,19}$/u.test(value))
      throw new Error('Transport limits must be positive integer byte strings.');
  }
  if (BigInt(fields.totalTransportBudget) < BigInt(fields.perRunTransportBudget)) {
    throw new Error('The total transport limit cannot be less than the per-run limit.');
  }
  const startsAt = iso(fields.startsAt);
  const expiresAt = iso(fields.expiresAt);
  if (Date.parse(expiresAt) <= Date.parse(startsAt)) throw new Error('Expiry must be after the start.');
  return {
    startsAt,
    expiresAt,
    maxRuns: Number(fields.maxRuns),
    recipientFingerprint: fields.recipientFingerprint,
    customerRecipientFingerprint: fields.customerRecipientFingerprint,
    perRunTransportBudget: fields.perRunTransportBudget,
    totalTransportBudget: fields.totalTransportBudget,
  };
}
export async function prepareStandingCredential(cryptoProvider: Crypto): Promise<PreparedStandingCredential> {
  if (!cryptoProvider?.subtle) throw new Error('A secure browser context with Web Crypto is required.');
  const bytes = cryptoProvider.getRandomValues(new Uint8Array(32));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const credential = 'ebd_' + btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
  bytes.fill(0);
  const digest = await cryptoProvider.subtle.digest('SHA-256', new TextEncoder().encode(credential));
  return {
    credential,
    tokenHash: Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(''),
    prefix: credential.slice(0, 12),
  };
}
export function standingAutomationConfiguration(input: {
  authorityId: string;
  binding: StandingAutomationBinding;
  prepared: PreparedStandingCredential;
  apiOrigin: string;
  identityPath: string;
}) {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(input.authorityId)
  ) {
    throw new Error('The authority identifier is invalid.');
  }
  if (
    !input.identityPath ||
    input.identityPath !== input.identityPath.trim() ||
    input.identityPath.length > 4096 ||
    [...input.identityPath].some(
      (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    ) ||
    /AGE-SECRET-KEY-|-----BEGIN[^-]*PRIVATE KEY-----/u.test(input.identityPath)
  ) {
    throw new Error('Enter the local path of the distinct drill identity file; do not paste its contents.');
  }
  if (
    !/^ebd_[A-Za-z0-9_-]{43}$/u.test(input.prepared.credential) ||
    !/^[a-f0-9]{64}$/u.test(input.prepared.tokenHash) ||
    input.prepared.prefix !== input.prepared.credential.slice(0, 12)
  ) {
    throw new Error('Generate a new valid automation credential.');
  }
  const { consent, consentDigest, wrappingKey } = input.binding;
  if (
    !/^[a-f0-9]{64}$/u.test(consentDigest) ||
    wrappingKey.keyArn !== consent.wrappingKeyArn ||
    wrappingKey.fingerprint !== consent.wrappingKeyFingerprint ||
    !wrappingKey.publicKeySpkiBase64
  ) {
    throw new Error('The wrapping key does not match the immutable authority.');
  }
  return {
    format: 'exitbond-standing-automation-v1' as const,
    authorityId: input.authorityId,
    apiOrigin: httpsOrigin(input.apiOrigin),
    credential: input.prepared.credential,
    consent,
    consentDigest,
    wrappingKey,
    identityPath: input.identityPath,
  };
}
