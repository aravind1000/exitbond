import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import type { LookupAddress, LookupAllOptions } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { DecryptCommand, EncryptCommand, KMSClient } from '@aws-sdk/client-kms';
import { isPublicAddress } from './bookstack-transport.ts';

export const webhookEventTypes = [
  'agreement.drafted.v1',
  'agreement.accepted.v1',
  'recovery.requested.v1',
  'claim.transitioned.v1',
  'migration.transitioned.v1',
] as const;
export type WebhookEventType = (typeof webhookEventTypes)[number];
export interface WebhookEnvelope {
  id: string;
  version: 1;
  type: WebhookEventType;
  organizationId: string;
  occurredAt: string;
  data: { resourceId: string };
}
export interface SecretContext {
  organizationId: string;
  endpointId: string;
  version: number;
}
export interface WebhookSecretVault {
  seal(secret: Uint8Array, context: SecretContext): Promise<string>;
  open(ciphertext: string, context: SecretContext): Promise<Uint8Array>;
}
export function parseWebhookSecret(value: string): Buffer {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) throw new Error('WEBHOOK_SECRET_MUST_BE_32_RANDOM_BYTES_BASE64URL');
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.length !== 32 || bytes.toString('base64url') !== value) throw new Error('INVALID_WEBHOOK_SECRET');
  return bytes;
}
export function kmsWebhookVault(keyArn: string, region: string): WebhookSecretVault {
  if (!/^arn:aws:kms:[a-z0-9-]+:\d{12}:key\/[a-f0-9-]{36}$/.test(keyArn) || keyArn.split(':')[3] !== region)
    throw new Error('WEBHOOK_KMS_KEY_ARN_REQUIRED');
  const client = new KMSClient({ region });
  const encryptionContext = (c: SecretContext) => ({
    purpose: 'exitbond-webhook-hmac-v1',
    organization: c.organizationId,
    endpoint: c.endpointId,
    version: String(c.version),
  });
  return {
    async seal(secret, context) {
      const result = await client.send(
        new EncryptCommand({
          KeyId: keyArn,
          Plaintext: secret,
          EncryptionContext: encryptionContext(context),
        }),
      );
      if (!result.CiphertextBlob) throw new Error('KMS_ENCRYPT_EMPTY');
      return Buffer.from(result.CiphertextBlob).toString('base64');
    },
    async open(ciphertext, context) {
      const result = await client.send(
        new DecryptCommand({
          KeyId: keyArn,
          CiphertextBlob: Buffer.from(ciphertext, 'base64'),
          EncryptionContext: encryptionContext(context),
        }),
      );
      if (!result.Plaintext || result.Plaintext.length !== 32) throw new Error('KMS_DECRYPT_INVALID');
      return result.Plaintext;
    },
  };
}
export function validateWebhookUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('INVALID_WEBHOOK_URL');
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    (url.port && url.port !== '443') ||
    raw.length > 2048 ||
    /[\r\n]/.test(raw)
  )
    throw new Error('UNSAFE_WEBHOOK_URL');
  return url;
}
export async function validateWebhookDns(
  raw: string,
  resolve: (host: string, options: LookupAllOptions) => Promise<LookupAddress[]> = lookup,
): Promise<{ url: URL; address: string; family: number }> {
  const url = validateWebhookUrl(raw);
  const addresses = await resolve(url.hostname.replace(/^\[|\]$/g, ''), { all: true, verbatim: true });
  if (!addresses.length || addresses.some((value) => !isPublicAddress(value.address)))
    throw new Error('WEBHOOK_SSRF_DENIED');
  return { url, ...addresses[0]! };
}
function mac(secret: Uint8Array, timestamp: number, eventId: string, body: string): string {
  return createHmac('sha256', secret)
    .update('v1.' + timestamp + '.' + eventId + '.' + body)
    .digest('hex');
}
export function signWebhook(body: string, eventId: string, secret: Uint8Array, now = new Date()): string {
  const timestamp = Math.floor(now.getTime() / 1000);
  return 't=' + timestamp + ',v1=' + mac(secret, timestamp, eventId, body);
}
/** Validate original bytes before JSON parsing; persist event ID with the consumer business transaction. */
export function verifyWebhook(input: {
  body: string;
  eventId: string;
  signature: string;
  secrets: readonly Uint8Array[];
  now?: Date;
  toleranceSeconds?: number;
}): boolean {
  if (input.body.length > 131072 || !/^[0-9a-f-]{36}$/i.test(input.eventId)) return false;
  const match = /^t=(\d{1,12}),v1=([a-f0-9]{64})$/.exec(input.signature);
  if (!match) return false;
  const timestamp = Number(match[1]),
    tolerance = input.toleranceSeconds ?? 300;
  if (
    !Number.isInteger(tolerance) ||
    tolerance < 1 ||
    tolerance > 300 ||
    Math.abs(Math.floor((input.now ?? new Date()).getTime() / 1000) - timestamp) > tolerance
  )
    return false;
  return input.secrets.some(
    (secret) =>
      secret.length === 32 &&
      timingSafeEqual(
        Buffer.from(match[2]!, 'hex'),
        Buffer.from(mac(secret, timestamp, input.eventId, input.body), 'hex'),
      ),
  );
}
export interface DeliveryTransport {
  send(url: string, body: string, headers: Record<string, string>): Promise<{ status: number }>;
}
export function secureWebhookTransport(): DeliveryTransport {
  return {
    async send(raw, body, headers) {
      if (Buffer.byteLength(body) > 131072) throw new Error('WEBHOOK_PAYLOAD_TOO_LARGE');
      const { url, address, family } = await validateWebhookDns(raw);
      return new Promise((resolve, reject) => {
        const req = request(
          url,
          {
            method: 'POST',
            headers: {
              ...headers,
              'content-type': 'application/json',
              'content-length': String(Buffer.byteLength(body)),
              'user-agent': 'ExitBond-Webhooks/1',
            },
            lookup: (_host, _options, callback) => callback(null, [{ address, family }]),
          },
          (response) => {
            let bytes = 0;
            response.on('data', (chunk: Buffer) => {
              bytes += chunk.length;
              if (bytes > 16384) {
                response.destroy();
                req.destroy(new Error('WEBHOOK_RESPONSE_TOO_LARGE'));
              }
            });
            response.on('error', reject);
            response.on('end', () => resolve({ status: response.statusCode ?? 502 }));
          },
        );
        // No redirects. DNS is validated then pinned to this connection.
        const timeout = setTimeout(() => req.destroy(new Error('WEBHOOK_TIMEOUT')), 10000);
        req.once('close', () => clearTimeout(timeout));
        req.once('error', reject);
        req.end(body);
      });
    },
  };
}
export function retryDelivery(
  status: number | null,
  attempt: number,
  random = (max: number) => randomInt(max),
): { retry: boolean; delayMs: number } {
  const retry =
    attempt < 12 && (status === null || status === 408 || status === 425 || status === 429 || status >= 500);
  return {
    retry,
    delayMs: retry ? Math.min(6 * 3600000, 1000 * 2 ** Math.min(attempt, 15)) + random(1000) : 0,
  };
}
