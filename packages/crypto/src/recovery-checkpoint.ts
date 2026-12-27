import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Encrypter } from 'age-encryption';
import { z } from 'zod';
import { assessDrillResources } from '../../domain/src/drill-resource-profile.ts';
import {
  assertManifestStructure,
  canonicalJson,
  RECOVERY_LIMITS,
  type RecoveryManifest,
} from '../../domain/src/recovery.js';
import { sha256 } from './recovery-package.js';
import { RecoveryPublicationReceiptSchema } from './recovery-publication.js';

const checkpointSchema = z.strictObject({
  format: z.literal('exitbond-encrypted-checkpoint-v1'),
  scopeFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  recipients: z
    .array(z.string().regex(/^[a-f0-9]{64}$/))
    .min(1)
    .max(10),
  objects: z.record(
    z.string().regex(/^[a-f0-9]{64}$/),
    z.strictObject({
      plaintextBytes: z.number().int().min(0).max(RECOVERY_LIMITS.objectBytes),
      ciphertextBytes: z
        .number()
        .int()
        .positive()
        .max(RECOVERY_LIMITS.objectBytes + 1024 * 1024),
      ciphertextSha256: z.string().regex(/^[a-f0-9]{64}$/),
    }),
  ),
});
type Checkpoint = z.infer<typeof checkpointSchema>;
async function digestFile(path: string): Promise<{ digest: string; bytes: number }> {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > RECOVERY_LIMITS.objectBytes + 1024 * 1024)
    throw new Error('UNSAFE_CHECKPOINT_ARTIFACT');
  const digest = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    bytes += chunk.length;
    digest.update(chunk);
  }
  return { digest: digest.digest('hex'), bytes };
}

/** Disk checkpoints contain ciphertext metadata only. Every resumed source run must re-observe content and permissions. */
export async function beginEncryptedCheckpoint(options: {
  destination: string;
  recipients: string[];
  scopeFingerprint: string;
}) {
  const destination = resolve(options.destination);
  const staging = `${destination}.partial`;
  const expected = checkpointSchema.parse({
    format: 'exitbond-encrypted-checkpoint-v1',
    scopeFingerprint: options.scopeFingerprint,
    recipients: options.recipients.map(sha256).sort(),
    objects: {},
  });
  try {
    await lstat(destination);
    throw new Error('DESTINATION_EXISTS');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  let fresh = false;
  try {
    await mkdir(staging, { mode: 0o700 });
    fresh = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stat = await lstat(staging);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('UNSAFE_CHECKPOINT_DIRECTORY');
  const lockPath = join(staging, 'writer.lock');
  try {
    await writeFile(lockPath, canonicalJson({ pid: process.pid, hostname: hostname() }), {
      flag: 'wx',
      mode: 0o600,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const existing = z
      .strictObject({ pid: z.number().int().positive(), hostname: z.string() })
      .parse(JSON.parse(await readFile(lockPath, 'utf8')));
    if (existing.hostname !== hostname()) throw new Error('CHECKPOINT_FOREIGN_WRITER');
    let alive = true;
    try {
      process.kill(existing.pid, 0);
    } catch (probeError) {
      if ((probeError as NodeJS.ErrnoException).code === 'ESRCH') alive = false;
    }
    if (alive) throw new Error('CHECKPOINT_ALREADY_IN_USE');
    await unlink(lockPath);
    await writeFile(lockPath, canonicalJson({ pid: process.pid, hostname: hostname() }), {
      flag: 'wx',
      mode: 0o600,
    });
  }
  let closed = false;
  const release = async () => {
    if (!closed) {
      closed = true;
      await unlink(lockPath);
    }
  };
  let checkpoint: Checkpoint = expected;
  try {
    if (fresh)
      await writeFile(join(staging, 'checkpoint.json'), canonicalJson(expected), { flag: 'wx', mode: 0o600 });
    else {
      const metadata = await lstat(join(staging, 'checkpoint.json'));
      if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > RECOVERY_LIMITS.manifestBytes)
        throw new Error('UNSAFE_CHECKPOINT');
      checkpoint = checkpointSchema.parse(
        JSON.parse(await readFile(join(staging, 'checkpoint.json'), 'utf8')),
      );
      if (
        checkpoint.scopeFingerprint !== expected.scopeFingerprint ||
        canonicalJson(checkpoint.recipients) !== canonicalJson(expected.recipients)
      )
        throw new Error('CHECKPOINT_SCOPE_MISMATCH');
      if (Object.keys(checkpoint.objects).length > RECOVERY_LIMITS.objects)
        throw new Error('CHECKPOINT_LIMIT');
    }
    // Interrupted temporary ciphertext was never published or referenced. Only generated filenames are removed.
    for (const filename of await readdir(staging))
      if (/^[a-f0-9-]{36}\.pending$/.test(filename)) await unlink(join(staging, filename));
  } catch (error) {
    await release();
    throw error;
  }
  const encrypt = async (filename: string, content: Uint8Array): Promise<void> => {
    const encrypter = new Encrypter();
    for (const recipient of options.recipients) encrypter.addRecipient(recipient);
    const stream = await encrypter.encrypt(
      Readable.toWeb(Readable.from([content])) as ReadableStream<Uint8Array>,
    );
    const temporary = join(staging, `${randomUUID()}.pending`);
    await pipeline(
      Readable.fromWeb(stream as never),
      createWriteStream(temporary, { flags: 'wx', mode: 0o600 }),
    );
    await rename(temporary, join(staging, filename));
  };
  const put = async (
    _id: string,
    content: Uint8Array,
    digest: string,
    signal?: AbortSignal,
  ): Promise<void> => {
    if (closed) throw new Error('CHECKPOINT_CLOSED');
    signal?.throwIfAborted();
    if (content.byteLength > RECOVERY_LIMITS.objectBytes || sha256(content) !== digest)
      throw new Error('CHECKPOINT_OBJECT_INTEGRITY');
    const existing = checkpoint.objects[digest];
    if (existing) {
      const file = await digestFile(join(staging, `${digest}.age`));
      if (
        existing.plaintextBytes !== content.byteLength ||
        existing.ciphertextBytes !== file.bytes ||
        existing.ciphertextSha256 !== file.digest
      )
        throw new Error('CHECKPOINT_CORRUPTED');
      return;
    }
    if (
      Object.keys(checkpoint.objects).length >= RECOVERY_LIMITS.objects ||
      Object.values(checkpoint.objects).reduce((sum, item) => sum + item.plaintextBytes, 0) +
        content.byteLength >
        RECOVERY_LIMITS.totalBytes
    )
      throw new Error('CHECKPOINT_LIMIT');
    await encrypt(`${digest}.age`, content);
    const file = await digestFile(join(staging, `${digest}.age`));
    checkpoint.objects[digest] = {
      plaintextBytes: content.byteLength,
      ciphertextBytes: file.bytes,
      ciphertextSha256: file.digest,
    };
    const temporary = join(staging, `${randomUUID()}.pending`);
    await writeFile(temporary, canonicalJson(checkpoint), { flag: 'wx', mode: 0o600 });
    await rename(temporary, join(staging, 'checkpoint.json'));
  };
  const publish = async (input: RecoveryManifest): Promise<{ directory: string; manifestDigest: string }> => {
    if (closed) throw new Error('CHECKPOINT_CLOSED');
    const manifest = assertManifestStructure(input);
    if (
      canonicalJson([...manifest.encryption.recipientFingerprints].sort()) !==
      canonicalJson(expected.recipients)
    )
      throw new Error('RECIPIENT_MISMATCH');
    const retained = new Set(manifest.objects.map((object) => object.sha256));
    for (const object of manifest.objects) {
      const record = checkpoint.objects[object.sha256];
      if (!record || record.plaintextBytes !== object.bytes) throw new Error('CHECKPOINT_OBJECT_MISSING');
      const file = await digestFile(join(staging, `${object.sha256}.age`));
      if (file.digest !== record.ciphertextSha256 || file.bytes !== record.ciphertextBytes)
        throw new Error('CHECKPOINT_CORRUPTED');
    }
    // Old retry artifacts may contain data no longer authorized. Never publish them with the final package.
    for (const filename of await readdir(staging))
      if (/^[a-f0-9]{64}\.age$/.test(filename) && !retained.has(filename.slice(0, 64)))
        await unlink(join(staging, filename));
    const serialized = canonicalJson(manifest);
    if (Buffer.byteLength(serialized) > RECOVERY_LIMITS.manifestBytes) throw new Error('MANIFEST_TOO_LARGE');
    await encrypt('manifest.json.age', Buffer.from(serialized));
    const manifestDigest = sha256(serialized);
    await writeFile(join(staging, 'manifest.sha256'), `${manifestDigest}\n`, { mode: 0o600 });
    const files = [];
    for (const name of [...retained]
      .map((digest) => `${digest}.age`)
      .concat('manifest.json.age')
      .sort()) {
      const file = await digestFile(join(staging, name));
      files.push({ name, sha256: file.digest, bytes: file.bytes });
    }
    const receipt = RecoveryPublicationReceiptSchema.parse({
      format: 'exitbond-local-publication-v1',
      scopeFingerprint: expected.scopeFingerprint,
      recipientFingerprints: expected.recipients,
      manifestDigest,
      snapshotId: manifest.snapshotId,
      objectCount: manifest.objects.length,
      resourceAssessment: assessDrillResources(manifest, files),
      files,
    });
    await writeFile(join(staging, 'publication.json'), canonicalJson(receipt), { mode: 0o600 });
    try {
      await lstat(destination);
      throw new Error('DESTINATION_EXISTS');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await rename(staging, destination);
    closed = true;
    await unlink(join(destination, 'writer.lock'));
    await unlink(join(destination, 'checkpoint.json'));
    return { directory: destination, manifestDigest };
  };
  return { put, publish, close: release, stagingDirectory: staging };
}
