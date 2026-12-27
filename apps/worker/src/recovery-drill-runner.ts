import { openEncryptedPackage } from '../../../packages/crypto/src/recovery-package.js';
import {
  type HistoricalReportKey,
  type ReportKmsClient,
  runRecoveryDrill,
  signRecoveryReport,
} from '../../../packages/crypto/src/recovery-report.js';
import type { AuthorizedRecoveryDrill, RecoveryDrillWork } from './recovery-lifecycle.js';

export type CustomerAuthorizedArtifact = {
  directory: string;
  identity: string;
  release?(): Promise<void>;
};

/** Resolver must independently authorize each agreement and provision only customer-authorized ephemeral decryption access.
 * This in-process runner reports its lack of isolation; deployment must run it inside the constrained recovery task.
 */
export function managedRecoveryDrillRunner(options: {
  resolveArtifact(work: RecoveryDrillWork): Promise<CustomerAuthorizedArtifact>;
  key: HistoricalReportKey;
  region: string;
  verifier: string;
  client?: ReportKmsClient;
}): AuthorizedRecoveryDrill {
  return async (work) => {
    work.signal.throwIfAborted();
    const artifact = await options.resolveArtifact(work);
    try {
      const recovery = await openEncryptedPackage({
        directory: artifact.directory,
        identity: artifact.identity,
        expectedManifestDigest: work.manifestDigest,
      });
      if (
        recovery.manifest.agreementId !== work.agreementId ||
        recovery.manifest.objects.length !== work.objectCount
      )
        throw new Error('AUTHORIZED_ARTIFACT_MISMATCH');
      work.signal.throwIfAborted();
      const report = await runRecoveryDrill(recovery, options.verifier);
      work.signal.throwIfAborted();
      return await signRecoveryReport({
        report,
        key: options.key,
        region: options.region,
        client: options.client,
      });
    } finally {
      await artifact.release?.();
    }
  };
}
