import { DecryptCommand, type KMSClient } from '@aws-sdk/client-kms';
import { identityToRecipient } from 'age-encryption';
import {
  type DrillGrantBinding,
  type DrillWrappingKey,
  drillRecipientFingerprint,
  envelopeSchema,
  expectedGrantEnvelope,
  validateDrillWrappingKey,
} from './drill-grant-public.ts';

export {
  type DrillGrantBinding,
  DrillGrantBindingSchema,
  type DrillWrappingKey,
  DrillWrappingKeySchema,
  drillRecipientFingerprint,
  sealDrillGrant,
  validateDrillWrappingKey,
} from './drill-grant-public.ts';
export async function openDrillGrant(options: {
  ciphertextBase64: string;
  binding: DrillGrantBinding;
  key: DrillWrappingKey;
  client: Pick<KMSClient, 'send'>;
  now?: Date;
}): Promise<string> {
  validateDrillWrappingKey(options.key);
  const fields = expectedGrantEnvelope(options.binding),
    now = options.now ?? new Date();
  if (now.getTime() >= fields.e * 1000) throw new Error('DRILL_GRANT_EXPIRED');
  const ciphertext = Buffer.from(options.ciphertextBase64, 'base64');
  if (ciphertext.length !== 512 || ciphertext.toString('base64') !== options.ciphertextBase64)
    throw new Error('INVALID_DRILL_CIPHERTEXT');
  const result = await options.client.send(
    new DecryptCommand({
      KeyId: options.key.keyArn,
      CiphertextBlob: ciphertext,
      EncryptionAlgorithm: 'RSAES_OAEP_SHA_256',
    }),
  );
  const plaintext = result.Plaintext;
  if (!plaintext) throw new Error('DRILL_DECRYPTION_EMPTY');
  try {
    if (
      result.KeyId !== options.key.keyArn ||
      result.EncryptionAlgorithm !== 'RSAES_OAEP_SHA_256' ||
      plaintext.byteLength > 446
    )
      throw new Error('DRILL_DECRYPTION_KEY_OR_ALGORITHM_MISMATCH');
    const value = envelopeSchema.parse(JSON.parse(Buffer.from(plaintext).toString('utf8')));
    for (const [key, expectedValue] of Object.entries(fields))
      if (value[key as keyof typeof value] !== expectedValue) throw new Error('DRILL_GRANT_BINDING_MISMATCH');
    const recipient = await identityToRecipient(value.k);
    if (drillRecipientFingerprint(recipient) !== options.binding.recipientFingerprint)
      throw new Error('DRILL_RECIPIENT_MISMATCH');
    return value.k;
  } finally {
    plaintext.fill(0);
  }
}
