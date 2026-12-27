import { constants, createHash, createPublicKey, publicEncrypt } from 'node:crypto';

import { identityToRecipient } from 'age-encryption';
import { z } from 'zod';

const digest = z.string().regex(/^[a-f0-9]{64}$/),
  encodedDigest = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const DrillGrantBindingSchema = z.strictObject({
  grantId: z.uuid(),
  snapshotId: z.uuid(),
  termsDigest: digest,
  manifestDigest: digest,
  recipientFingerprint: digest,
  expiresAt: z.iso.datetime(),
});
export type DrillGrantBinding = z.infer<typeof DrillGrantBindingSchema>;
export const DrillWrappingKeySchema = z.strictObject({
  keyArn: z.string().regex(/^arn:aws:kms:[a-z0-9-]+:\d{12}:key\/[a-f0-9-]{36}$/),
  publicKeySpkiBase64: z.string().min(100).max(2048),
  fingerprint: digest,
});
export type DrillWrappingKey = z.infer<typeof DrillWrappingKeySchema>;
export const envelopeSchema = z.strictObject({
  v: z.literal(1),
  g: z.uuid(),
  s: z.uuid(),
  t: encodedDigest,
  m: encodedDigest,
  e: z.number().int().positive(),
  r: encodedDigest,
  k: z
    .string()
    .regex(/^AGE-SECRET-KEY-1[A-Z0-9]+$/)
    .max(100),
});
const base64 = (value: string) => Buffer.from(value, 'hex').toString('base64url');
export const drillRecipientFingerprint = (recipient: string) =>
  createHash('sha256').update(recipient, 'utf8').digest('hex');
export function validateDrillWrappingKey(input: DrillWrappingKey) {
  const value = DrillWrappingKeySchema.parse(input),
    bytes = Buffer.from(value.publicKeySpkiBase64, 'base64');
  if (createHash('sha256').update(bytes).digest('hex') !== value.fingerprint)
    throw new Error('DRILL_WRAPPING_KEY_PIN_MISMATCH');
  const key = createPublicKey({ key: bytes, format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails?.modulusLength !== 4096)
    throw new Error('RSA_4096_WRAPPING_KEY_REQUIRED');
  return key;
}
export function expectedGrantEnvelope(binding: DrillGrantBinding) {
  const value = DrillGrantBindingSchema.parse(binding),
    milliseconds = Date.parse(value.expiresAt);
  if (milliseconds % 1000 !== 0) throw new Error('GRANT_EXPIRY_REQUIRES_WHOLE_SECONDS');
  return {
    v: 1 as const,
    g: value.grantId,
    s: value.snapshotId,
    t: base64(value.termsDigest),
    m: base64(value.manifestDigest),
    e: milliseconds / 1000,
    r: base64(value.recipientFingerprint),
  };
}
/** A distinct customer-approved drill identity only. Never call with the independent customer recovery key. */
export async function sealDrillGrant(
  identity: string,
  binding: DrillGrantBinding,
  key: DrillWrappingKey,
): Promise<string> {
  const recipient = await identityToRecipient(identity);
  if (drillRecipientFingerprint(recipient) !== binding.recipientFingerprint)
    throw new Error('DRILL_RECIPIENT_MISMATCH');
  const bytes = Buffer.from(
    JSON.stringify(envelopeSchema.parse({ ...expectedGrantEnvelope(binding), k: identity })),
    'utf8',
  );
  try {
    if (bytes.length > 446) throw new Error('RSA_OAEP_PAYLOAD_TOO_LARGE');
    return publicEncrypt(
      {
        key: validateDrillWrappingKey(key),
        padding: constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: 'sha256',
        oaepLabel: Buffer.alloc(0),
      },
      bytes,
    ).toString('base64');
  } finally {
    bytes.fill(0);
  }
}
