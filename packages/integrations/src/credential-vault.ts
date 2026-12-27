import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdir, open, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { DecryptCommand, EncryptCommand, KMSClient } from '@aws-sdk/client-kms';

export interface CredentialContext {
  organizationId: string;
  resourceId: string;
  purpose: 'invitation-v1' | 'bookstack-v1';
  version: number;
}
export interface CredentialVault {
  seal(value: Uint8Array, context: CredentialContext): Promise<string>;
  open(value: string, context: CredentialContext): Promise<Uint8Array>;
}
function binding(context: CredentialContext) {
  if (
    !/^[0-9a-f-]{36}$/i.test(context.organizationId) ||
    !/^[0-9a-f-]{36}$/i.test(context.resourceId) ||
    !Number.isSafeInteger(context.version) ||
    context.version < 1
  )
    throw new Error('INVALID_CREDENTIAL_CONTEXT');
  return {
    organization: context.organizationId,
    resource: context.resourceId,
    purpose: context.purpose,
    version: String(context.version),
  };
}
export function kmsCredentialVault(keyArn: string, region: string): CredentialVault {
  if (!/^arn:aws:kms:[a-z0-9-]+:\d{12}:key\/[a-f0-9-]{36}$/.test(keyArn) || keyArn.split(':')[3] !== region)
    throw new Error('CREDENTIAL_KMS_KEY_ARN_REQUIRED');
  const client = new KMSClient({ region });
  return {
    async seal(value, context) {
      if (value.length > 4096) throw new Error('CREDENTIAL_TOO_LARGE');
      const result = await client.send(
        new EncryptCommand({ KeyId: keyArn, Plaintext: value, EncryptionContext: binding(context) }),
      );
      if (!result.CiphertextBlob) throw new Error('KMS_ENCRYPT_EMPTY');
      return 'kms-v1:' + Buffer.from(result.CiphertextBlob).toString('base64');
    },
    async open(value, context) {
      if (!value.startsWith('kms-v1:')) throw new Error('CREDENTIAL_FORMAT_MISMATCH');
      const result = await client.send(
        new DecryptCommand({
          KeyId: keyArn,
          CiphertextBlob: Buffer.from(value.slice(7), 'base64'),
          EncryptionContext: binding(context),
        }),
      );
      if (!result.Plaintext) throw new Error('KMS_DECRYPT_EMPTY');
      return result.Plaintext;
    },
  };
}
/** Explicit disposable-development adapter; never a production managed-key substitute. */
export function localCredentialVault(key: Uint8Array, environment: string): CredentialVault {
  if (!['development', 'test'].includes(environment) || key.length !== 32)
    throw new Error('LOCAL_CREDENTIAL_VAULT_FORBIDDEN');
  return {
    async seal(value, context) {
      if (value.length > 4096) throw new Error('CREDENTIAL_TOO_LARGE');
      const nonce = randomBytes(12),
        cipher = createCipheriv('aes-256-gcm', key, nonce);
      cipher.setAAD(Buffer.from(JSON.stringify(binding(context))));
      const encrypted = Buffer.concat([cipher.update(value), cipher.final()]);
      return (
        'local-aes256gcm-v1:' + Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64')
      );
    },
    async open(value, context) {
      if (!value.startsWith('local-aes256gcm-v1:')) throw new Error('CREDENTIAL_FORMAT_MISMATCH');
      const bytes = Buffer.from(value.slice(18), 'base64');
      if (bytes.length < 28 || bytes.length > 8192) throw new Error('INVALID_CREDENTIAL_CIPHERTEXT');
      const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      decipher.setAAD(Buffer.from(JSON.stringify(binding(context))));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
    },
  };
}
export async function projectLocalCredentialVault(environment: string): Promise<CredentialVault> {
  if (environment !== 'development') throw new Error('LOCAL_CREDENTIAL_VAULT_FORBIDDEN');
  const path = resolve('.local', 'service-credential-key');
  await mkdir(dirname(path), { recursive: true });
  try {
    const file = await open(path, 'wx', 0o600);
    try {
      await file.writeFile(randomBytes(32));
    } finally {
      await file.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  return localCredentialVault(await readFile(path), environment);
}
