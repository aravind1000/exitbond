import { z } from 'zod';
import { canonicalJson, type RecoveryManifest } from './recovery.ts';
export const DRILL_TRANSPORT_MEASURE = 'request-json-plus-max-response-or-denial-json-v1' as const;
export const MIN_ISOLATED_DRILL_MEMORY_MIB = 2048;

/** This admission profile is not an OS sandbox or evidence of a successful recovery. */
export const ISOLATED_DRILL_PROFILE = Object.freeze({
  id: 'isolated-age-small-v1' as const,
  encryptedBytes: 128 * 1024 * 1024,
  logicalBytes: 128 * 1024 * 1024,
  objectBytes: 16 * 1024 * 1024,
  manifestBytes: 1024 * 1024,
  files: 2001,
  objects: 2000,
  reportTests: 10_000,
  reportBytes: 768 * 1024,
  concurrentDecryptions: 1,
  // Transport is cumulative across retries; it is not ciphertext disk footprint.
  transportBytes: 2 * 1024 * 1024 * 1024,
  transportRequests: 20_000,
});
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const DrillResourceAssessmentSchema = z.strictObject({
  format: z.literal('exitbond-drill-resource-assessment-v1'),
  profileId: z.literal(ISOLATED_DRILL_PROFILE.id),
  snapshotObservedEnd: z.iso.datetime(),
  snapshotExpiresAt: z.iso.datetime(),
  encryptedBytes: count,
  logicalBytes: count,
  maximumObjectBytes: count,
  manifestBytes: count,
  fileCount: count,
  objectCount: count,
  reportTests: count,
  reportBytesUpperBound: count,
});
export type DrillResourceAssessment = z.infer<typeof DrillResourceAssessmentSchema>;

const limitations = [
  'Source completeness is bounded by approved scope and the recorded visibility observations.',
  'This local drill does not establish source/platform shutdown, AWS revocation, or isolated execution.',
];
const integrityDetail = 'Read decrypted bytes; compare declared size and SHA-256.';
const grantDetail = 'Reader mapping grants this source-probed principal.';
const denialDetail = 'Reader mapping denies this source-probed principal.';

/** Exact known v1 test shape with pessimistic bounded metadata; JSON escaping is included. */
export function reportResourceBound(manifest: RecoveryManifest): { tests: number; bytes: number } {
  const tests = manifest.objects.flatMap((object) => [
    { id: `integrity:${object.id}`, mandatory: true, result: 'NOT_RUN', detail: integrityDetail },
    ...object.permissionEvidence.map((probe) => ({
      id: `access:${object.id}:${probe.principal}`,
      mandatory: true,
      result: 'NOT_RUN',
      detail: probe.granted ? grantDetail : denialDetail,
    })),
  ]);
  const worst = {
    format: 'exitbond-recovery-report-v1',
    snapshotId: manifest.snapshotId,
    manifestDigest: 'f'.repeat(64),
    startedAt: '9999-12-31T23:59:59.999Z',
    completedAt: '9999-12-31T23:59:59.999Z',
    expiresAt: manifest.expiresAt,
    elapsedMilliseconds: Number.MAX_SAFE_INTEGER,
    snapshotAgeSeconds: Number.MAX_SAFE_INTEGER,
    verifier: 'X'.repeat(255),
    result: 'PASSED_WITH_WARNINGS',
    tests,
    exclusions: manifest.exclusions,
    limitations,
    sourceVisibility: manifest.source.visibility,
  };
  return { tests: tests.length, bytes: new TextEncoder().encode(JSON.stringify(worst)).byteLength + 1024 };
}

/** Exporter-observed metadata. Actual decryptability and completeness remain drill requirements. */
export function assessDrillResources(
  manifest: RecoveryManifest,
  files: readonly { bytes: number }[],
): DrillResourceAssessment {
  const report = reportResourceBound(manifest);
  return DrillResourceAssessmentSchema.parse({
    format: 'exitbond-drill-resource-assessment-v1',
    profileId: ISOLATED_DRILL_PROFILE.id,
    snapshotObservedEnd: manifest.observedEnd,
    snapshotExpiresAt: manifest.expiresAt,
    encryptedBytes: files.reduce((total, file) => total + file.bytes, 0),
    logicalBytes: manifest.objects.reduce((total, object) => total + object.bytes, 0),
    maximumObjectBytes: Math.max(0, ...manifest.objects.map((object) => object.bytes)),
    manifestBytes: new TextEncoder().encode(canonicalJson(manifest)).byteLength,
    fileCount: files.length,
    objectCount: manifest.objects.length,
    reportTests: report.tests,
    reportBytesUpperBound: report.bytes,
  });
}
export function drillAdmission(
  input: unknown,
): { allowed: true; assessment: DrillResourceAssessment } | { allowed: false; reasons: string[] } {
  const parsed = DrillResourceAssessmentSchema.safeParse(input);
  if (!parsed.success) return { allowed: false, reasons: ['RESOURCE_METADATA_REQUIRED'] };
  const r = parsed.data,
    p = ISOLATED_DRILL_PROFILE;
  const limits: Array<[boolean, string]> = [
    [r.encryptedBytes > 0 && r.encryptedBytes <= p.encryptedBytes, 'ENCRYPTED_FOOTPRINT_LIMIT'],
    [r.logicalBytes <= p.logicalBytes, 'LOGICAL_WORK_LIMIT'],
    [r.maximumObjectBytes <= p.objectBytes, 'OBJECT_LIMIT'],
    [r.manifestBytes > 0 && r.manifestBytes <= p.manifestBytes, 'MANIFEST_LIMIT'],
    [r.fileCount >= 2 && r.fileCount <= p.files, 'FILE_COUNT_LIMIT'],
    [r.objectCount >= 1 && r.objectCount <= p.objects, 'OBJECT_COUNT_LIMIT'],
    [r.reportTests >= r.objectCount * 3 && r.reportTests <= p.reportTests, 'MANDATORY_REPORT_TEST_LIMIT'],
    [r.reportBytesUpperBound > 0 && r.reportBytesUpperBound <= p.reportBytes, 'REPORT_BYTE_LIMIT'],
  ];
  const reasons = limits.filter(([valid]) => !valid).map(([, reason]) => reason);
  return reasons.length ? { allowed: false, reasons } : { allowed: true, assessment: r };
}
export function assertDrillAdmission(input: unknown): DrillResourceAssessment {
  const result = drillAdmission(input);
  if (!result.allowed) throw new Error('ISOLATED_RESOURCE_ADMISSION:' + result.reasons.join(','));
  return result.assessment;
}
