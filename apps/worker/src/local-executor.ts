import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { readPublishedRecoveryReceipt } from '../../../packages/crypto/src/recovery-publication.ts';
import { BookStackConnector } from '../../../packages/integrations/src/bookstack.ts';
import {
  exportBookStackToCustomerPackage,
  recoveryScopeFingerprint,
} from '../../../packages/integrations/src/bookstack-pipeline.ts';
import { createBookStackTransport } from '../../../packages/integrations/src/bookstack-transport.ts';
import { termsSchema } from '../../api/src/schemas.ts';
import { DependencyUnavailable, type RecoveryExecutor } from './recovery-worker.ts';

const connection = z
  .object({
    agreementId: z.uuid(),
    baseUrl: z.url(),
    token: z.string().min(3),
    probes: z.array(z.object({ principal: z.string().min(1), token: z.string().min(3) })).min(2),
    recipients: z.array(z.string().startsWith('age1')).min(1),
    artifactRoot: z.string().min(1),
    privateNetwork: z.object({ exactOrigin: z.string(), addresses: z.array(z.string()).min(1) }).optional(),
  })
  .strict();
/** Explicit local artifact pipeline. Never substitutes filesystem storage for AWS in staging/production. */
export function localExecutor(configurationPath: string): RecoveryExecutor {
  return async (work) => {
    const config = z
      .array(connection)
      .parse(JSON.parse(await readFile(configurationPath, 'utf8')))
      .find((item) => item.agreementId === work.agreementId);
    if (!config) throw new DependencyUnavailable('AGREEMENT_CONNECTION_NOT_CONFIGURED');
    const terms = termsSchema.parse(work.terms);
    const transport = createBookStackTransport({
      baseUrl: config.baseUrl,
      privateNetwork: config.privateNetwork,
    });
    const scope = {
      agreementId: work.agreementId,
      customerOrganizationId: work.customerOrganizationId,
      version: 1,
      bookIds: terms.scope.bookIds,
      pageIds: terms.scope.pageIds,
      requiredObjectIds: terms.scope.requiredObjectIds,
      mappings: terms.scope.mappings,
      recipientFingerprints: terms.scope.recipientFingerprints,
      probes: config.probes,
      expiresAt: new Date(work.createdAt.getTime() + terms.testScheduleHours * 3600000).toISOString(),
    };
    const root = resolve(config.artifactRoot);
    await mkdir(root, { recursive: true, mode: 0o700 });
    const destination = join(root, work.jobId);
    const receipt = await readPublishedRecoveryReceipt({
      directory: destination,
      scopeFingerprint: recoveryScopeFingerprint(scope),
      recipients: config.recipients,
    });
    if (receipt)
      return {
        manifestDigest: receipt.manifestDigest,
        storageKey: 'local:' + receipt.directory,
        objectCount: receipt.objectCount,
      };
    const result = await exportBookStackToCustomerPackage({
      connector: new BookStackConnector(transport, config.token),
      scope,
      recipients: config.recipients,
      destination,
      signal: work.signal,
    });
    return {
      manifestDigest: result.manifestDigest,
      storageKey: 'local:' + result.directory,
      objectCount: result.manifest.objects.length,
    };
  };
}
