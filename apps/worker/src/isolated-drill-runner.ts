import { createHash } from 'node:crypto';
import { lstat, mkdir, open, realpath, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import {
  identityToRecipient,
  openEncryptedPackage,
  sha256,
} from '../../../packages/crypto/src/recovery-package.ts';
import { runRecoveryDrill } from '../../../packages/crypto/src/recovery-report.ts';
import {
  assertDrillAdmission,
  assessDrillResources,
  DrillResourceAssessmentSchema,
  ISOLATED_DRILL_PROFILE,
} from '../../../packages/domain/src/drill-resource-profile.ts';
import { canonicalJson, RECOVERY_LIMITS } from '../../../packages/domain/src/recovery.ts';
import { RemoteRecoveryDescriptorSchema } from '../../../packages/integrations/src/bookstack-storage.ts';
import type { DrillBrokerClient } from '../../../packages/integrations/src/drill-broker-client.ts';

const metadataSchema = z.strictObject({
  dispatchId: z.uuid(),
  snapshotId: z.uuid(),
  publicationId: z.uuid(),
  agreementId: z.uuid(),
  taskArn: z.string().max(512),
  manifestDigest: z.string().regex(/^[a-f0-9]{64}$/),
  objectCount: z.number().int().positive().max(RECOVERY_LIMITS.objects),
  expiresAt: z.iso.datetime(),
  resourceAssessment: DrillResourceAssessmentSchema.nullable(),
  requiresResourceRevalidation: z.boolean().optional(),
  recipientFingerprints: z
    .array(z.string().regex(/^[a-f0-9]{64}$/))
    .min(2)
    .max(10)
    .optional(),
  files: z.array(RemoteRecoveryDescriptorSchema.shape.files.element).min(1).max(100),
  nextOffset: z.number().int().nonnegative().nullable(),
});
/** Trusted program; OS/container isolation must be established by deployment tests, never inferred from this function. */
export async function runIsolatedDrill(options: {
  dispatchId: string;
  root: string;
  client: DrillBrokerClient;
  signal: AbortSignal;
}) {
  z.uuid().parse(options.dispatchId);
  const stat = await lstat(options.root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('CONTROLLED_DRILL_WORK_ROOT_REQUIRED');
  const root = await realpath(options.root),
    directory = resolve(root, options.dispatchId);
  if (directory !== join(root, options.dispatchId)) throw new Error('DRILL_DIRECTORY_ESCAPE');
  await mkdir(directory, { recursive: false, mode: 0o700 });
  try {
    let offset = 0,
      total = 0;
    const files: z.infer<typeof RemoteRecoveryDescriptorSchema>['files'] = [];
    let first: z.infer<typeof metadataSchema> | undefined;
    do {
      options.signal.throwIfAborted();
      const page = metadataSchema.parse(await options.client.request('metadata', { offset }));
      if (page.requiresResourceRevalidation === true) {
        if (page.resourceAssessment !== null || !page.recipientFingerprints)
          throw new Error('LEGACY_INSPECTION_BINDING_REQUIRED');
      } else assertDrillAdmission(page.resourceAssessment);
      if (
        page.dispatchId !== options.dispatchId ||
        Date.parse(page.expiresAt) <= Date.now() ||
        (first &&
          (
            [
              'snapshotId',
              'publicationId',
              'agreementId',
              'taskArn',
              'manifestDigest',
              'objectCount',
              'expiresAt',
              'requiresResourceRevalidation',
            ] as const
          ).some((key) => first?.[key] !== page[key])) ||
        (first && canonicalJson(first.resourceAssessment) !== canonicalJson(page.resourceAssessment)) ||
        (first &&
          canonicalJson(first.recipientFingerprints ?? null) !==
            canonicalJson(page.recipientFingerprints ?? null)) ||
        (page.nextOffset !== null && page.nextOffset !== offset + 100)
      )
        throw new Error('DRILL_METADATA_CHANGED_OR_EXPIRED');
      first ??= page;
      files.push(...page.files);
      if (files.length > ISOLATED_DRILL_PROFILE.files) throw new Error('DRILL_FILE_COUNT_LIMIT');
      offset = page.nextOffset ?? -1;
    } while (offset !== -1);
    if (!first) throw new Error('MISSING_DRILL_METADATA');
    const descriptor = RemoteRecoveryDescriptorSchema.parse({
      format: 'exitbond-customer-storage-v1',
      snapshotId: first.publicationId,
      manifestDigest: first.manifestDigest,
      files,
    });
    if (
      files.reduce((sum, file) => sum + file.size, 0) > ISOLATED_DRILL_PROFILE.encryptedBytes ||
      files.some(
        (file) =>
          file.size >
          (file.name === 'manifest.json.age'
            ? ISOLATED_DRILL_PROFILE.manifestBytes
            : ISOLATED_DRILL_PROFILE.objectBytes) +
            1048576,
      ) ||
      (first.resourceAssessment &&
        (files.length !== first.resourceAssessment.fileCount ||
          files.reduce((sum, file) => sum + file.size, 0) !== first.resourceAssessment.encryptedBytes ||
          first.objectCount !== first.resourceAssessment.objectCount))
    )
      throw new Error('DRILL_RESOURCE_DESCRIPTOR_MISMATCH');
    for (const file of descriptor.files) {
      const destination = join(directory, file.name),
        handle = await open(destination, 'wx', 0o600),
        hash = createHash('sha256');
      try {
        for (let position = 0; position < file.size; ) {
          options.signal.throwIfAborted();
          const length = Math.min(1048576, file.size - position);
          const chunk = z
            .strictObject({
              name: z.literal(file.name),
              offset: z.literal(position),
              versionId: z.literal(file.versionId),
              dataBase64: z.string().max(1398104),
            })
            .parse(await options.client.request('chunk', { name: file.name, offset: position, length }));
          const bytes = Buffer.from(chunk.dataBase64, 'base64');
          if (bytes.length !== length || bytes.toString('base64') !== chunk.dataBase64)
            throw new Error('ARTIFACT_CHUNK_ENCODING_OR_SIZE_MISMATCH');
          total += bytes.length;
          if (total > ISOLATED_DRILL_PROFILE.encryptedBytes) throw new Error('DRILL_DISK_QUOTA');
          await handle.writeFile(bytes);
          hash.update(bytes);
          position += bytes.length;
        }
        if (hash.digest('hex') !== file.sha256) throw new Error('DRILL_CIPHERTEXT_DIGEST_MISMATCH');
      } finally {
        await handle.close();
      }
    }
    const grant = z
      .strictObject({
        identity: z.string().max(256),
        expiresAt: z.iso.datetime(),
        recipientFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .parse(await options.client.request('identity', {}));
    if (
      Date.parse(grant.expiresAt) <= Date.now() ||
      grant.expiresAt !== first.expiresAt ||
      sha256(await identityToRecipient(grant.identity)) !== grant.recipientFingerprint
    )
      throw new Error('DRILL_IDENTITY_BINDING_MISMATCH');
    options.signal.throwIfAborted();
    const recovery = await openEncryptedPackage({
      directory,
      identity: grant.identity,
      expectedManifestDigest: first.manifestDigest,
      manifestByteLimit: ISOLATED_DRILL_PROFILE.manifestBytes,
      validateManifest(manifest) {
        const actual = assessDrillResources(
          manifest,
          files.map((file) => ({ bytes: file.size })),
        );
        assertDrillAdmission(actual);
        if (first.requiresResourceRevalidation === true) {
          if (
            manifest.snapshotId !== first.publicationId ||
            canonicalJson(manifest.encryption.recipientFingerprints) !==
              canonicalJson(first.recipientFingerprints) ||
            Date.parse(manifest.observedEnd) > Date.now() ||
            Date.parse(manifest.expiresAt) <= Date.now()
          )
            throw new Error('LEGACY_MANIFEST_SCOPE_OR_AGE_MISMATCH');
          const names = [
            ...new Set(['manifest.json.age', ...manifest.objects.map((object) => object.sha256 + '.age')]),
          ].sort();
          if (canonicalJson(names) !== canonicalJson(files.map((file) => file.name).sort()))
            throw new Error('LEGACY_EXACT_ARTIFACT_SET_REQUIRED');
        } else if (canonicalJson(actual) !== canonicalJson(first.resourceAssessment))
          throw new Error('DRILL_RESOURCE_MANIFEST_MISMATCH');
      },
    });
    if (
      recovery.manifest.agreementId !== first.agreementId ||
      recovery.manifest.objects.length !== first.objectCount ||
      !recovery.manifest.encryption.recipientFingerprints.includes(grant.recipientFingerprint)
    )
      throw new Error('DECRYPTED_MANIFEST_SCOPE_MISMATCH');
    if (first.requiresResourceRevalidation === true) {
      options.signal.throwIfAborted();
      const assessment = assessDrillResources(
        recovery.manifest,
        files.map((file) => ({ bytes: file.size })),
      );
      z.strictObject({ accepted: z.literal(true) }).parse(
        await options.client.request('assessment', {
          assessment,
          manifestDigest: recovery.manifestDigest,
          recipientFingerprints: recovery.manifest.encryption.recipientFingerprints,
        }),
      );
    }
    const report = await runRecoveryDrill(recovery, `isolated-task:${first.taskArn}`);
    if (
      report.tests.length > ISOLATED_DRILL_PROFILE.reportTests ||
      Buffer.byteLength(JSON.stringify(report)) > ISOLATED_DRILL_PROFILE.reportBytes
    )
      throw new Error('DRILL_REPORT_RESOURCE_LIMIT');
    options.signal.throwIfAborted();
    const result = z
      .strictObject({ accepted: z.literal(true) })
      .parse(await options.client.request('report', report));
    return { ...result, result: report.result, objectCount: first.objectCount, plaintextPersisted: false };
  } finally {
    // Only this newly created UUID child is removed, never the configured root or customer-owned artifacts.
    if (resolve(directory) === join(root, options.dispatchId))
      await rm(directory, { recursive: true, force: false });
  }
}
