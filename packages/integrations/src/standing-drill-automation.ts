import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  type DrillWrappingKey,
  sealDrillGrant,
  validateDrillWrappingKey,
} from '../../crypto/src/drill-grant-public.ts';
import { identityToRecipient, sha256 } from '../../crypto/src/recovery-package.ts';
import {
  assertDrillAdmission,
  DrillResourceAssessmentSchema,
} from '../../domain/src/drill-resource-profile.ts';
import { canonicalJson } from '../../domain/src/recovery.ts';
import { StandingConsentSchema } from '../../domain/src/standing-drill.ts';

const digest = z
  .string()
  .length(64)
  .regex(/^[a-f0-9]{64}$/);
export const StandingAutomationConfigSchema = z.strictObject({
  format: z.literal('exitbond-standing-automation-v1'),
  authorityId: z.uuid(),
  apiOrigin: z
    .url()
    .refine((value) => new URL(value).protocol === 'https:' && new URL(value).origin === value),
  credential: z
    .string()
    .length(47)
    .regex(/^ebd_[A-Za-z0-9_-]{43}$/),
  consent: StandingConsentSchema,
  consentDigest: digest,
  wrappingKey: z.strictObject({
    keyArn: z.string(),
    fingerprint: digest,
    publicKeySpkiBase64: z.string().max(4096),
  }),
  identityPath: z
    .string()
    .min(1)
    .max(4096)
    .refine(
      (value) =>
        value === value.trim() &&
        ![...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) &&
        !/AGE-SECRET-KEY-|-----BEGIN[^-]*PRIVATE KEY-----/u.test(value),
      'Use a local identity file path, not private key text',
    ),
});
export type StandingAutomationConfig = z.infer<typeof StandingAutomationConfigSchema>;
const bindingSchema = z.strictObject({
  grantId: z.uuid(),
  snapshotId: z.uuid(),
  termsDigest: digest,
  manifestDigest: digest,
  recipientFingerprint: digest,
  expiresAt: z.iso.datetime(),
});
const requestSchema = z.strictObject({
  requestId: z.uuid(),
  leaseToken: z.uuid(),
  leaseExpiresAt: z.iso.datetime(),
  attempt: z.number().int().positive(),
  consent: StandingConsentSchema,
  consentDigest: digest,
  slot: z.number().int().min(0).max(99),
  dueAt: z.iso.datetime(),
  executionNotAfter: z.iso.datetime(),
  resourceAssessment: DrillResourceAssessmentSchema,
  binding: bindingSchema,
});
export const PendingStandingEnvelopeSchema = z.strictObject({
  format: z.literal('exitbond-pending-standing-envelope-v1'),
  authorityId: z.uuid(),
  request: requestSchema,
  ciphertextBase64: z
    .string()
    .length(684)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/),
});
export type PendingStandingEnvelope = z.infer<typeof PendingStandingEnvelopeSchema>;
export interface StandingAutomationTransport {
  request(path: string, body: unknown): Promise<unknown>;
}
export interface StandingPendingStore {
  read(): Promise<PendingStandingEnvelope | undefined>;
  save(value: PendingStandingEnvelope): Promise<void>;
  clear(expected: PendingStandingEnvelope): Promise<void>;
}
export function standingAutomationTransport(
  config: StandingAutomationConfig,
  signal: AbortSignal,
): StandingAutomationTransport {
  const validated = StandingAutomationConfigSchema.parse(config);
  return {
    async request(path, body) {
      if (!/^\/api\/v1\/drill-automation\/(lease|requests\/[a-f0-9-]{36}\/envelope)$/.test(path))
        throw new Error('AUTOMATION_ROUTE_NOT_ALLOWED');
      const response = await fetch(validated.apiOrigin + path, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: { authorization: 'Bearer ' + validated.credential, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error('AUTOMATION_AUTHORITY_OR_DEPENDENCY_DENIED');
      }
      if (!response.body) throw new Error('AUTOMATION_RESPONSE_REQUIRED');
      const reader = response.body.getReader(),
        chunks: Uint8Array[] = [];
      let bytes = 0;
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          bytes += next.value.byteLength;
          if (bytes > 131072) throw new Error('AUTOMATION_RESPONSE_LIMIT');
          chunks.push(next.value);
        }
      } finally {
        await reader.cancel();
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    },
  };
}
/** Customer-held distinct drill key; never the independent customer recovery identity. */
export async function runStandingAutomationOnce(options: {
  config: StandingAutomationConfig;
  identity: string;
  transport: StandingAutomationTransport;
  pending: StandingPendingStore;
  now?: () => Date;
}): Promise<{ state: 'IDLE' | 'ACCEPTED'; requestId?: string; duplicate?: boolean }> {
  const config = StandingAutomationConfigSchema.parse(options.config),
    now = options.now ?? (() => new Date());
  const key: DrillWrappingKey = config.wrappingKey;
  validateDrillWrappingKey(key);
  if (
    sha256(canonicalJson(config.consent)) !== config.consentDigest ||
    key.keyArn !== config.consent.wrappingKeyArn ||
    key.fingerprint !== config.consent.wrappingKeyFingerprint ||
    sha256(await identityToRecipient(options.identity)) !== config.consent.recipientFingerprint ||
    config.consent.recipientFingerprint === config.consent.customerRecipientFingerprint
  )
    throw new Error('CUSTOMER_PINNED_CONSENT_OR_DISTINCT_IDENTITY_MISMATCH');
  if (Date.parse(config.consent.expiresAt) <= now().getTime())
    throw new Error('CUSTOMER_STANDING_AUTHORITY_EXPIRED');
  let pending = await options.pending.read();
  if (!pending) {
    const lease = z.strictObject({ request: requestSchema.nullable() }).parse(
      await options.transport.request('/api/v1/drill-automation/lease', {
        authorityId: config.authorityId,
      }),
    );
    if (!lease.request) return { state: 'IDLE' };
    const request = lease.request,
      slot = config.consent.slots[request.slot];
    assertDrillAdmission(request.resourceAssessment);
    if (
      request.consentDigest !== config.consentDigest ||
      canonicalJson(request.consent) !== canonicalJson(config.consent) ||
      !slot ||
      request.dueAt !== slot.dueAt ||
      request.executionNotAfter !== slot.executionNotAfter ||
      Date.parse(request.dueAt) > now().getTime() ||
      Date.parse(request.executionNotAfter) <= now().getTime() ||
      Date.parse(request.leaseExpiresAt) <= now().getTime() ||
      Date.parse(request.leaseExpiresAt) > Date.parse(request.executionNotAfter) ||
      request.binding.termsDigest !== config.consent.termsDigest ||
      request.binding.recipientFingerprint !== config.consent.recipientFingerprint ||
      Date.parse(request.binding.expiresAt) > Date.parse(request.executionNotAfter) ||
      Date.parse(request.binding.expiresAt) <= now().getTime() ||
      Date.parse(request.binding.expiresAt) > Date.parse(request.resourceAssessment.snapshotExpiresAt) ||
      Date.parse(request.resourceAssessment.snapshotObservedEnd) > now().getTime()
    )
      throw new Error('CUSTOMER_SCHEDULE_REQUEST_BINDING_MISMATCH');
    pending = {
      format: 'exitbond-pending-standing-envelope-v1',
      authorityId: config.authorityId,
      request,
      ciphertextBase64: await sealDrillGrant(options.identity, request.binding, key),
    };
    // Persist exact ciphertext before delivery: RSA is randomized, so retry must not regenerate it.
    await options.pending.save(pending);
  }
  pending = PendingStandingEnvelopeSchema.parse(pending);
  if (
    pending.authorityId !== config.authorityId ||
    pending.request.consentDigest !== config.consentDigest ||
    canonicalJson(pending.request.consent) !== canonicalJson(config.consent)
  )
    throw new Error('CUSTOMER_PENDING_AUTHORITY_MISMATCH');
  if (Date.parse(pending.request.leaseExpiresAt) <= now().getTime()) {
    const renewal = z.strictObject({ request: requestSchema.nullable() }).parse(
      await options.transport.request('/api/v1/drill-automation/lease', {
        authorityId: config.authorityId,
        requestId: pending.request.requestId,
      }),
    );
    if (renewal.request) {
      const renewed = renewal.request;
      if (
        renewed.requestId !== pending.request.requestId ||
        renewed.consentDigest !== config.consentDigest ||
        canonicalJson(renewed.consent) !== canonicalJson(config.consent) ||
        canonicalJson(renewed.binding) !== canonicalJson(pending.request.binding) ||
        renewed.slot !== pending.request.slot ||
        renewed.dueAt !== pending.request.dueAt ||
        renewed.executionNotAfter !== pending.request.executionNotAfter ||
        canonicalJson(renewed.resourceAssessment) !== canonicalJson(pending.request.resourceAssessment) ||
        Date.parse(renewed.leaseExpiresAt) <= now().getTime() ||
        Date.parse(renewed.leaseExpiresAt) > Date.parse(renewed.executionNotAfter)
      )
        throw new Error('CUSTOMER_RENEWED_LEASE_BINDING_MISMATCH');
      pending = { ...pending, request: renewed };
      await options.pending.save(pending);
    }
    // No renewed lease may mean the previous POST committed. Retry its exact ciphertext for a bound acknowledgment.
  }
  const result = z
    .strictObject({ requestId: z.uuid(), jobId: z.uuid(), state: z.string().max(32), duplicate: z.boolean() })
    .parse(
      await options.transport.request(
        `/api/v1/drill-automation/requests/${pending.request.requestId}/envelope`,
        {
          authorityId: config.authorityId,
          leaseToken: pending.request.leaseToken,
          ciphertextBase64: pending.ciphertextBase64,
        },
      ),
    );
  if (result.requestId !== pending.request.requestId) throw new Error('AUTOMATION_ACK_BINDING_MISMATCH');
  await options.pending.clear(pending);
  return { state: 'ACCEPTED', requestId: result.requestId, duplicate: result.duplicate };
}
export function automationCredentialRegistration(credential: string) {
  if (!/^ebd_[A-Za-z0-9_-]{43}$/.test(credential) || credential.length !== 47)
    throw new Error('INVALID_DEDICATED_AUTOMATION_CREDENTIAL');
  return {
    tokenHash: createHash('sha256').update(credential).digest('hex'),
    prefix: credential.slice(0, 12),
  };
}
