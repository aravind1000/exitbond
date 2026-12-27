import { beginEncryptedCheckpoint } from '../../crypto/src/recovery-checkpoint.js';
import { sha256 } from '../../crypto/src/recovery-package.js';
import { canonicalJson } from '../../domain/src/recovery.js';
import { type BookStackConnector, type RecoveryScope, RecoveryScopeSchema } from './bookstack.js';

export function recoveryScopeFingerprint(input: RecoveryScope): string {
  const scope = RecoveryScopeSchema.parse(input);
  return sha256(
    canonicalJson({ ...scope, probes: scope.probes.map((probe) => ({ principal: probe.principal })) }),
  );
}

/** Resumes encrypted output writes, while always re-reading source content and effective permissions. */
export async function exportBookStackToCustomerPackage(options: {
  connector: BookStackConnector;
  scope: RecoveryScope;
  recipients: string[];
  destination: string;
  signal?: AbortSignal;
}) {
  const scope = RecoveryScopeSchema.parse(options.scope);
  const recipients = [...options.recipients];
  // Consent must precede source access and creation of even a partial encrypted artifact.
  if (canonicalJson(recipients.map(sha256).sort()) !== canonicalJson([...scope.recipientFingerprints].sort()))
    throw new Error('RECIPIENT_MISMATCH');
  const checkpoint = await beginEncryptedCheckpoint({
    destination: options.destination,
    recipients,
    scopeFingerprint: recoveryScopeFingerprint(scope),
  });
  try {
    const result = await options.connector.exportScope(scope, options.signal, checkpoint);
    const publication = await checkpoint.publish(result.manifest);
    return { ...publication, manifest: result.manifest };
  } finally {
    await checkpoint.close();
  }
}
