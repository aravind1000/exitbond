import { createPublicKey, verify } from 'node:crypto';
import { GetPublicKeyCommand, KMSClient, SignCommand } from '@aws-sdk/client-kms';
import { z } from 'zod';
import { canonicalJson, canRead, type RecoveryManifest } from '../../domain/src/recovery.js';
import { type OpenRecoveryPackage, sha256 } from './recovery-package.js';

const instant = z.iso.datetime();
export const RecoveryReportSchema = z.strictObject({
  format: z.literal('exitbond-recovery-report-v1'),
  snapshotId: z.uuid(),
  manifestDigest: z.string().regex(/^[a-f0-9]{64}$/),
  startedAt: instant,
  completedAt: instant,
  expiresAt: instant,
  elapsedMilliseconds: z.number().int().nonnegative(),
  snapshotAgeSeconds: z.number().int().nonnegative(),
  verifier: z.string().min(1).max(255),
  result: z.enum(['PASSED', 'PASSED_WITH_WARNINGS', 'FAILED', 'NOT_RUN', 'EXPIRED']),
  tests: z
    .array(
      z.strictObject({
        id: z.string().min(1).max(255),
        mandatory: z.boolean(),
        result: z.enum(['PASSED', 'FAILED', 'NOT_RUN']),
        detail: z.string().max(500),
      }),
    )
    .max(10_000),
  exclusions: z.array(z.string().max(500)).max(100),
  limitations: z.array(z.string().max(500)).max(100),
  sourceVisibility: z.literal('approved-scope-visible-to-probed-source-users'),
});
export type RecoveryReport = z.infer<typeof RecoveryReportSchema>;
export const HistoricalReportKeySchema = z.strictObject({
  keyId: z.string().regex(/^arn:aws:kms:[a-z0-9-]+:\d{12}:key\/[a-z0-9-]+$/),
  algorithm: z.literal('ECDSA_SHA_256'),
  publicKeySpkiBase64: z.string().max(1024),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  validFrom: instant,
  validUntil: instant.nullable(),
});
export type HistoricalReportKey = z.infer<typeof HistoricalReportKeySchema>;
export const SignedRecoveryReportSchema = z.strictObject({
  report: RecoveryReportSchema,
  keyId: z.string().max(255),
  algorithm: z.literal('ECDSA_SHA_256'),
  signatureBase64: z.string().max(256),
});
export type SignedRecoveryReport = z.infer<typeof SignedRecoveryReportSchema>;

export function reportResult(
  report: Pick<RecoveryReport, 'tests' | 'expiresAt' | 'limitations' | 'exclusions'>,
  now = new Date(),
): RecoveryReport['result'] {
  if (report.tests.some((test) => test.mandatory && test.result === 'FAILED')) return 'FAILED';
  if (!report.tests.length || report.tests.some((test) => test.mandatory && test.result === 'NOT_RUN'))
    return 'NOT_RUN';
  if (now.getTime() >= Date.parse(report.expiresAt)) return 'EXPIRED';
  return report.limitations.length ||
    report.exclusions.length ||
    report.tests.some((test) => test.result !== 'PASSED')
    ? 'PASSED_WITH_WARNINGS'
    : 'PASSED';
}

/** Runs actual local reads and mapped grant/denial checks; source observations retain their explicit limitation. */
export async function runRecoveryDrill(
  recovery: OpenRecoveryPackage,
  verifier: string,
  now = () => new Date(),
): Promise<RecoveryReport> {
  const started = now();
  const timer = performance.now();
  const tests: RecoveryReport['tests'] = [];
  for (const object of recovery.manifest.objects) {
    let integrity = false;
    try {
      const bytes = await recovery.readObject(object.id);
      integrity = bytes.length === object.bytes && sha256(bytes) === object.sha256;
    } catch {
      integrity = false;
    }
    tests.push({
      id: `integrity:${object.id}`,
      mandatory: true,
      result: integrity ? 'PASSED' : 'FAILED',
      detail: 'Read decrypted bytes; compare declared size and SHA-256.',
    });
    for (const probe of object.permissionEvidence) {
      tests.push({
        id: `access:${object.id}:${probe.principal}`,
        mandatory: true,
        result: canRead(object, probe.principal) === probe.granted ? 'PASSED' : 'FAILED',
        detail: probe.granted
          ? 'Reader mapping grants this source-probed principal.'
          : 'Reader mapping denies this source-probed principal.',
      });
    }
  }
  const completed = now();
  const report: RecoveryReport = {
    format: 'exitbond-recovery-report-v1',
    snapshotId: recovery.manifest.snapshotId,
    manifestDigest: recovery.manifestDigest,
    startedAt: started.toISOString(),
    completedAt: completed.toISOString(),
    expiresAt: recovery.manifest.expiresAt,
    elapsedMilliseconds: Math.floor(performance.now() - timer),
    snapshotAgeSeconds: Math.max(
      0,
      Math.floor((completed.getTime() - Date.parse(recovery.manifest.observedEnd)) / 1000),
    ),
    verifier,
    result: 'NOT_RUN',
    tests,
    exclusions: recovery.manifest.exclusions,
    limitations: [
      'Source completeness is bounded by approved scope and the recorded visibility observations.',
      'This local drill does not establish source/platform shutdown, AWS revocation, or isolated execution.',
    ],
    sourceVisibility: recovery.manifest.source.visibility,
  };
  report.result = reportResult(report, completed);
  return RecoveryReportSchema.parse(report);
}

export interface ReportKmsClient {
  send(command: GetPublicKeyCommand): Promise<{
    KeyId?: string;
    KeyUsage?: string;
    KeySpec?: string;
    SigningAlgorithms?: string[];
    PublicKey?: Uint8Array;
  }>;
  send(command: SignCommand): Promise<{ KeyId?: string; SigningAlgorithm?: string; Signature?: Uint8Array }>;
}

/** Uses KMS-managed ECC_NIST_P256 SIGN_VERIFY material; callers never possess a private signing key. */
export async function getManagedReportKey(options: {
  keyArn: string;
  region: string;
  validFrom: string;
  validUntil?: string;
  client?: ReportKmsClient;
}): Promise<HistoricalReportKey> {
  HistoricalReportKeySchema.shape.keyId.parse(options.keyArn);
  const client: ReportKmsClient = options.client ?? new KMSClient({ region: options.region });
  const response = await client.send(new GetPublicKeyCommand({ KeyId: options.keyArn }));
  if (
    response.KeyId !== options.keyArn ||
    response.KeySpec !== 'ECC_NIST_P256' ||
    response.KeyUsage !== 'SIGN_VERIFY' ||
    !response.SigningAlgorithms?.includes('ECDSA_SHA_256') ||
    !response.PublicKey
  )
    throw new Error('UNSAFE_REPORT_SIGNING_KEY');
  return HistoricalReportKeySchema.parse({
    keyId: response.KeyId,
    algorithm: 'ECDSA_SHA_256',
    publicKeySpkiBase64: Buffer.from(response.PublicKey).toString('base64'),
    fingerprint: sha256(response.PublicKey),
    validFrom: options.validFrom,
    validUntil: options.validUntil ?? null,
  });
}

function validateReportSemantics(report: RecoveryReport): void {
  if (Date.parse(report.startedAt) > Date.parse(report.completedAt))
    throw new Error('INVALID_REPORT_TIMELINE');
  if (report.result !== reportResult(report, new Date(report.completedAt)))
    throw new Error('MISLEADING_REPORT_RESULT');
}

export async function signRecoveryReport(options: {
  report: RecoveryReport;
  key: HistoricalReportKey;
  region: string;
  client?: ReportKmsClient;
}): Promise<SignedRecoveryReport> {
  const report = RecoveryReportSchema.parse(options.report);
  const key = HistoricalReportKeySchema.parse(options.key);
  validateReportSemantics(report);
  const signedAt = Date.parse(report.completedAt);
  if (
    signedAt < Date.parse(key.validFrom) ||
    (key.validUntil !== null && signedAt >= Date.parse(key.validUntil))
  )
    throw new Error('SIGNING_KEY_OUTSIDE_VALIDITY');
  const client: ReportKmsClient = options.client ?? new KMSClient({ region: options.region });
  const response = await client.send(
    new SignCommand({
      KeyId: key.keyId,
      Message: Buffer.from(sha256(canonicalJson(report)), 'hex'),
      MessageType: 'DIGEST',
      SigningAlgorithm: 'ECDSA_SHA_256',
    }),
  );
  if (response.KeyId !== key.keyId || response.SigningAlgorithm !== 'ECDSA_SHA_256' || !response.Signature)
    throw new Error('REPORT_SIGNATURE_FAILED');
  const signed = SignedRecoveryReportSchema.parse({
    report,
    keyId: key.keyId,
    algorithm: 'ECDSA_SHA_256',
    signatureBase64: Buffer.from(response.Signature).toString('base64'),
  });
  verifyRecoveryReport(signed, [key], {
    expectedManifestDigest: report.manifestDigest,
    now: new Date(report.completedAt),
  });
  return signed;
}

/** Historical public keys must be customer-pinned out of band. Never trust keys delivered only alongside an untrusted report. */
export function verifyRecoveryReport(
  input: unknown,
  trustedKeys: HistoricalReportKey[],
  options: { expectedManifestDigest: string; revokedKeyIds?: string[]; now?: Date },
): { report: RecoveryReport; effectiveResult: RecoveryReport['result']; fingerprint: string } {
  const signed = SignedRecoveryReportSchema.parse(input);
  validateReportSemantics(signed.report);
  const key = trustedKeys
    .map((value) => HistoricalReportKeySchema.parse(value))
    .find((value) => value.keyId === signed.keyId);
  if (!key || options.revokedKeyIds?.includes(signed.keyId)) throw new Error('UNTRUSTED_REPORT_SIGNER');
  if (signed.report.manifestDigest !== options.expectedManifestDigest)
    throw new Error('REPORT_MANIFEST_MISMATCH');
  const signedAt = Date.parse(signed.report.completedAt);
  if (
    signedAt < Date.parse(key.validFrom) ||
    (key.validUntil !== null && signedAt >= Date.parse(key.validUntil)) ||
    signedAt > (options.now ?? new Date()).getTime() + 60_000
  )
    throw new Error('SIGNATURE_TIME_INVALID');
  const publicBytes = Buffer.from(key.publicKeySpkiBase64, 'base64');
  if (sha256(publicBytes) !== key.fingerprint) throw new Error('HISTORICAL_KEY_CORRUPTED');
  const publicKey = createPublicKey({ key: publicBytes, format: 'der', type: 'spki' });
  if (publicKey.asymmetricKeyType !== 'ec' || publicKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1')
    throw new Error('UNSUPPORTED_REPORT_KEY');
  if (
    !verify(
      'sha256',
      Buffer.from(canonicalJson(signed.report)),
      publicKey,
      Buffer.from(signed.signatureBase64, 'base64'),
    )
  )
    throw new Error('INVALID_REPORT_SIGNATURE');
  return {
    report: signed.report,
    effectiveResult: reportResult(signed.report, options.now),
    fingerprint: key.fingerprint,
  };
}

export function manifestAccessMatrix(
  manifest: RecoveryManifest,
): { objectId: string; principal: string; granted: boolean }[] {
  return manifest.objects.flatMap((object) =>
    object.permissionEvidence.map((probe) => ({
      objectId: object.id,
      principal: probe.principal,
      granted: probe.granted,
    })),
  );
}
