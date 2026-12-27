import { createHash } from 'node:crypto';
import { createReadStream, type Stats } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { DrillResourceAssessmentSchema } from '../../domain/src/drill-resource-profile.ts';
import { canonicalJson, RECOVERY_LIMITS } from '../../domain/src/recovery.js';
import { sha256 } from './recovery-package.js';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const RecoveryPublicationReceiptSchema = z.strictObject({
  format: z.literal('exitbond-local-publication-v1'),
  scopeFingerprint: digest,
  recipientFingerprints: z.array(digest).min(1).max(10),
  manifestDigest: digest,
  snapshotId: z.uuid(),
  objectCount: z.number().int().positive().max(RECOVERY_LIMITS.objects),
  resourceAssessment: DrillResourceAssessmentSchema.optional(),
  files: z
    .array(
      z.strictObject({
        name: z.string().regex(/^(?:[a-f0-9]{64}|manifest\.json)\.age$/),
        sha256: digest,
        bytes: z
          .number()
          .int()
          .positive()
          .max(RECOVERY_LIMITS.objectBytes + 1024 * 1024),
      }),
    )
    .min(2)
    .max(RECOVERY_LIMITS.objects + 1),
});
export type RecoveryPublicationReceipt = z.infer<typeof RecoveryPublicationReceiptSchema>;

/** A protected worker-local retry receipt, not a signed report or proof of source completeness. */
export async function readPublishedRecoveryReceipt(options: {
  directory: string;
  scopeFingerprint: string;
  recipients: string[];
}): Promise<(RecoveryPublicationReceipt & { directory: string }) | undefined> {
  const directory = resolve(options.directory);
  let stat: Stats;
  try {
    stat = await lstat(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('UNSAFE_PUBLICATION_DIRECTORY');
  const receiptPath = join(directory, 'publication.json');
  const metadata = await lstat(receiptPath);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > RECOVERY_LIMITS.manifestBytes)
    throw new Error('UNSAFE_PUBLICATION_RECEIPT');
  const serialized = await readFile(receiptPath, 'utf8');
  const receipt = RecoveryPublicationReceiptSchema.parse(JSON.parse(serialized));
  if (serialized !== canonicalJson(receipt)) throw new Error('NONCANONICAL_PUBLICATION_RECEIPT');
  if (
    receipt.scopeFingerprint !== options.scopeFingerprint ||
    canonicalJson(receipt.recipientFingerprints) !== canonicalJson(options.recipients.map(sha256).sort())
  )
    throw new Error('PUBLICATION_SCOPE_MISMATCH');
  const names = receipt.files.map((file) => file.name);
  if (new Set(names).size !== names.length || !names.includes('manifest.json.age'))
    throw new Error('INVALID_PUBLICATION_FILES');
  const actualNames = (await readdir(directory)).filter((name) => name.endsWith('.age')).sort();
  if (canonicalJson(actualNames) !== canonicalJson([...names].sort()))
    throw new Error('PUBLICATION_FILE_SET_MISMATCH');
  let total = 0;
  for (const file of receipt.files) {
    const path = join(directory, file.name),
      fileStat = await lstat(path);
    if (!fileStat.isFile() || fileStat.isSymbolicLink() || fileStat.size !== file.bytes)
      throw new Error('PUBLICATION_CORRUPTED');
    total += fileStat.size;
    if (total > RECOVERY_LIMITS.totalBytes + (RECOVERY_LIMITS.objects + 1) * 1024 * 1024)
      throw new Error('PUBLICATION_TOO_LARGE');
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    if (hash.digest('hex') !== file.sha256) throw new Error('PUBLICATION_CORRUPTED');
  }
  const digestStat = await lstat(join(directory, 'manifest.sha256'));
  if (
    receipt.resourceAssessment &&
    (receipt.resourceAssessment.encryptedBytes !== total ||
      receipt.resourceAssessment.fileCount !== receipt.files.length ||
      receipt.resourceAssessment.objectCount !== receipt.objectCount)
  )
    throw new Error('PUBLICATION_RESOURCE_METADATA_MISMATCH');
  if (
    !digestStat.isFile() ||
    digestStat.isSymbolicLink() ||
    digestStat.size !== 65 ||
    (await readFile(join(directory, 'manifest.sha256'), 'utf8')) !== `${receipt.manifestDigest}\n`
  )
    throw new Error('PUBLICATION_DIGEST_MISMATCH');
  return { ...receipt, directory };
}
