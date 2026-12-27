import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  Decrypter,
  Encrypter,
  generateX25519Identity as generateIdentity,
  identityToRecipient,
} from 'age-encryption';
import {
  assertManifestStructure,
  canonicalJson,
  RECOVERY_LIMITS,
  type RecoveryManifest,
} from '../../domain/src/recovery.js';

export { generateIdentity, identityToRecipient };
export const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');
const ciphertextOverhead = 1024 * 1024;

async function ordinaryFile(path: string, limit: number): Promise<void> {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > limit)
    throw new Error('UNSAFE_OR_OVERSIZED_FILE');
}

async function encryptedWrite(path: string, value: Uint8Array, recipients: string[]): Promise<void> {
  const encrypter = new Encrypter();
  for (const recipient of recipients) encrypter.addRecipient(recipient);
  // age streams authenticated chunks; each artifact is independently recoverable with standard age tooling.
  const stream = await encrypter.encrypt(
    Readable.toWeb(Readable.from([value])) as ReadableStream<Uint8Array>,
  );
  await pipeline(Readable.fromWeb(stream as never), createWriteStream(path, { flags: 'wx', mode: 0o600 }));
}

async function decryptedRead(path: string, identity: string, limit: number): Promise<Buffer> {
  await ordinaryFile(path, limit + ciphertextOverhead);
  const decrypter = new Decrypter();
  decrypter.addIdentity(identity);
  const stream = await decrypter.decrypt(
    Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array>,
  );
  let bytes = 0;
  const chunks: Buffer[] = [];
  await pipeline(
    Readable.fromWeb(stream as never),
    new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > limit) return callback(new Error('DECRYPTED_SIZE_LIMIT'));
        chunks.push(Buffer.from(chunk));
        callback();
      },
    }),
  );
  return Buffer.concat(chunks);
}

/** Destination must be new. A failed run leaves its isolated .partial directory for diagnosis. */
export async function writeEncryptedPackage(options: {
  destination: string;
  manifest: RecoveryManifest;
  objects: Map<string, Uint8Array>;
  recipients: string[];
}): Promise<{ directory: string; manifestDigest: string }> {
  if (options.recipients.length < 1 || options.recipients.length > 10)
    throw new Error('INVALID_RECIPIENT_COUNT');
  const manifest = assertManifestStructure(options.manifest);
  const fingerprints = options.recipients.map(sha256).sort();
  if (canonicalJson(fingerprints) !== canonicalJson([...manifest.encryption.recipientFingerprints].sort()))
    throw new Error('RECIPIENT_MISMATCH');
  if (options.objects.size !== manifest.objects.length) throw new Error('OBJECT_SET_MISMATCH');
  const directory = resolve(options.destination);
  try {
    await lstat(directory);
    throw new Error('DESTINATION_EXISTS');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const staging = `${directory}.${randomUUID()}.partial`;
  await mkdir(staging, { recursive: false, mode: 0o700 });
  for (const object of manifest.objects) {
    const content = options.objects.get(object.id);
    if (!content || content.byteLength !== object.bytes || sha256(content) !== object.sha256)
      throw new Error('OBJECT_INTEGRITY_FAILED');
    const target = join(staging, `${object.sha256}.age`);
    // Identical bytes may be shared safely; authorization still attaches to object IDs, never hashes.
    try {
      await lstat(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await encryptedWrite(target, content, options.recipients);
    }
  }
  const serialized = canonicalJson(manifest);
  if (Buffer.byteLength(serialized) > RECOVERY_LIMITS.manifestBytes) throw new Error('MANIFEST_TOO_LARGE');
  await encryptedWrite(join(staging, 'manifest.json.age'), Buffer.from(serialized), options.recipients);
  const manifestDigest = sha256(serialized);
  await writeFile(join(staging, 'manifest.sha256'), `${manifestDigest}\n`, { flag: 'wx', mode: 0o600 });
  await writeFile(
    join(staging, 'FORMAT.txt'),
    'exitbond-recovery-v1\nStandard age-v1 encrypted manifest and content-addressed objects. Pin the manifest digest independently.\n',
    { flag: 'wx', mode: 0o600 },
  );
  await rename(staging, directory);
  return { directory, manifestDigest };
}

export interface OpenRecoveryPackage {
  manifest: RecoveryManifest;
  manifestDigest: string;
  readObject(id: string): Promise<Buffer>;
}

export async function openEncryptedPackage(options: {
  directory: string;
  identity: string;
  expectedManifestDigest: string;
  manifestByteLimit?: number;
  validateManifest?: (manifest: RecoveryManifest) => void;
}): Promise<OpenRecoveryPackage> {
  if (!/^[a-f0-9]{64}$/.test(options.expectedManifestDigest))
    throw new Error('TRUSTED_MANIFEST_DIGEST_REQUIRED');
  const directory = resolve(options.directory);
  const directoryStat = await lstat(directory);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink())
    throw new Error('UNSAFE_PACKAGE_DIRECTORY');
  const manifestLimit = options.manifestByteLimit ?? RECOVERY_LIMITS.manifestBytes;
  if (
    !Number.isSafeInteger(manifestLimit) ||
    manifestLimit < 1 ||
    manifestLimit > RECOVERY_LIMITS.manifestBytes
  )
    throw new Error('INVALID_MANIFEST_ADMISSION_LIMIT');
  const manifestBytes = await decryptedRead(
    join(directory, 'manifest.json.age'),
    options.identity,
    manifestLimit,
  );
  const manifestDigest = sha256(manifestBytes);
  if (manifestDigest !== options.expectedManifestDigest) throw new Error('MANIFEST_DIGEST_MISMATCH');
  const manifest = assertManifestStructure(JSON.parse(manifestBytes.toString('utf8')));
  if (canonicalJson(manifest) !== manifestBytes.toString('utf8')) throw new Error('NON_CANONICAL_MANIFEST');
  // Optional stricter execution-profile admission happens before any object decryption.
  options.validateManifest?.(manifest);
  const objects = new Map(manifest.objects.map((object) => [object.id, object]));
  const readObject = async (id: string): Promise<Buffer> => {
    const object = objects.get(id);
    if (!object) throw new Error('OBJECT_NOT_FOUND');
    const bytes = await decryptedRead(
      join(directory, `${object.sha256}.age`),
      options.identity,
      object.bytes,
    );
    if (bytes.length !== object.bytes || sha256(bytes) !== object.sha256)
      throw new Error('OBJECT_INTEGRITY_FAILED');
    return bytes;
  };
  // Verify every declared object before exposing any recovery service, but do not retain their plaintext.
  for (const object of manifest.objects) await readObject(object.id);
  return { manifest, manifestDigest, readObject };
}

export async function readCustomerIdentity(path: string): Promise<string> {
  await ordinaryFile(path, 1024);
  return (await readFile(path, 'utf8')).trim();
}
