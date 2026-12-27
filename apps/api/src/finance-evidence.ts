import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createConnection } from 'node:net';
import { DecryptCommand, GenerateDataKeyCommand, type KMSClient } from '@aws-sdk/client-kms';

export type EvidenceEnvelope = Readonly<{
  version: 1;
  keyId: string;
  encryptedKey?: string;
  nonce: string;
  tag: string;
  ciphertext: string;
}>;
export type EvidenceContext = Readonly<{ claimId: string; evidenceId: string }>;
export interface EvidenceProtection {
  encrypt(bytes: Buffer, context: EvidenceContext): Promise<EvidenceEnvelope>;
  decrypt(envelope: EvidenceEnvelope, context: EvidenceContext): Promise<Buffer>;
}
export interface EvidenceScanner {
  scan(bytes: Buffer): Promise<{ state: 'CLEAN' | 'QUARANTINED' | 'REJECTED'; reference: string }>;
}
const aad = (context: EvidenceContext) =>
  Buffer.from(`ExitBond claim evidence v1:${context.claimId}:${context.evidenceId}`);
function encrypt(
  bytes: Buffer,
  key: Uint8Array,
  keyId: string,
  context: EvidenceContext,
  encryptedKey?: string,
): EvidenceEnvelope {
  const nonce = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad(context));
  return {
    version: 1,
    keyId,
    ...(encryptedKey ? { encryptedKey } : {}),
    nonce: nonce.toString('base64'),
    ciphertext: Buffer.concat([cipher.update(bytes), cipher.final()]).toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
  };
}
function decrypt(envelope: EvidenceEnvelope, key: Uint8Array, context: EvidenceContext) {
  if (envelope.version !== 1) throw new Error('UNSUPPORTED_EVIDENCE_ENVELOPE');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.nonce, 'base64'));
  decipher.setAAD(aad(context));
  decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()]);
}
export class KmsEvidenceProtection implements EvidenceProtection {
  constructor(
    private readonly kms: KMSClient,
    private readonly keyId: string,
  ) {
    if (!/^arn:aws:kms:[a-z0-9-]+:[0-9]{12}:key\//.test(keyId)) throw new Error('KMS_KEY_ARN_REQUIRED');
  }
  async encrypt(bytes: Buffer, context: EvidenceContext) {
    const key = await this.kms.send(
      new GenerateDataKeyCommand({
        KeyId: this.keyId,
        KeySpec: 'AES_256',
        EncryptionContext: { purpose: 'exitbond-claim-evidence-v1', ...context },
      }),
    );
    if (!key.Plaintext || !key.CiphertextBlob) throw new Error('KMS_DATA_KEY_UNAVAILABLE');
    try {
      return encrypt(
        bytes,
        key.Plaintext,
        this.keyId,
        context,
        Buffer.from(key.CiphertextBlob).toString('base64'),
      );
    } finally {
      key.Plaintext.fill(0);
    }
  }
  async decrypt(envelope: EvidenceEnvelope, context: EvidenceContext) {
    if (envelope.keyId !== this.keyId || !envelope.encryptedKey) throw new Error('EVIDENCE_KEY_MISMATCH');
    const key = await this.kms.send(
      new DecryptCommand({
        KeyId: this.keyId,
        CiphertextBlob: Buffer.from(envelope.encryptedKey, 'base64'),
        EncryptionContext: { purpose: 'exitbond-claim-evidence-v1', ...context },
      }),
    );
    if (!key.Plaintext) throw new Error('KMS_DATA_KEY_UNAVAILABLE');
    try {
      return decrypt(envelope, key.Plaintext, context);
    } finally {
      key.Plaintext.fill(0);
    }
  }
}
/** Explicit test/development-only key adapter, never selected as a production fallback. */
export class LocalEvidenceProtection implements EvidenceProtection {
  constructor(
    private readonly key: Buffer,
    private readonly keyId: string,
    environment: 'test' | 'development',
  ) {
    if (
      !['test', 'development'].includes(environment) ||
      key.length !== 32 ||
      !keyId.startsWith('LOCAL_ONLY:')
    )
      throw new Error('LOCAL_EVIDENCE_CONFIGURATION_REQUIRED');
  }
  async encrypt(bytes: Buffer, context: EvidenceContext) {
    return encrypt(bytes, this.key, this.keyId, context);
  }
  async decrypt(envelope: EvidenceEnvelope, context: EvidenceContext) {
    if (envelope.keyId !== this.keyId) throw new Error('EVIDENCE_KEY_MISMATCH');
    return decrypt(envelope, this.key, context);
  }
}
/** ClamAV INSTREAM, bounded to the claim upload limit. The endpoint is private operator configuration, never user input. */
export class ClamAvEvidenceScanner implements EvidenceScanner {
  constructor(
    private readonly hostname: string,
    private readonly port = 3310,
  ) {
    if (!hostname || !Number.isInteger(port) || port < 1 || port > 65535)
      throw new Error('INVALID_SCANNER_CONFIGURATION');
  }
  async scan(bytes: Buffer): Promise<{ state: 'CLEAN' | 'QUARANTINED' | 'REJECTED'; reference: string }> {
    if (bytes.length > 65536) throw new Error('EVIDENCE_TOO_LARGE');
    return new Promise((resolve) => {
      const socket = createConnection({ host: this.hostname, port: this.port });
      let response = Buffer.alloc(0),
        settled = false;
      const finish = (state: 'CLEAN' | 'QUARANTINED' | 'REJECTED', reference: string) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve({ state, reference });
      };
      socket.setTimeout(5000, () => finish('QUARANTINED', 'CLAMAV_TIMEOUT'));
      socket.on('error', () => finish('QUARANTINED', 'CLAMAV_UNAVAILABLE'));
      socket.on('connect', () => {
        const size = Buffer.alloc(4);
        size.writeUInt32BE(bytes.length);
        socket.write(Buffer.concat([Buffer.from('zINSTREAM\0'), size, bytes, Buffer.alloc(4)]));
      });
      socket.on('data', (chunk) => {
        response = Buffer.concat([response, chunk]);
        if (response.length > 1024) {
          finish('QUARANTINED', 'CLAMAV_INVALID_RESPONSE');
          return;
        }
        if (response.includes(0) || response.includes(10)) {
          const line = response.toString('utf8').replace(/[\0\r\n]+$/, '');
          if (line === 'stream: OK') finish('CLEAN', 'CLAMAV_INSTREAM_OK');
          else if (/^stream: .+ FOUND$/.test(line)) finish('REJECTED', 'CLAMAV_MALWARE_DETECTED');
          else finish('QUARANTINED', 'CLAMAV_SCAN_ERROR');
        }
      });
      socket.on('end', () => finish('QUARANTINED', 'CLAMAV_INCOMPLETE_RESPONSE'));
    });
  }
}
