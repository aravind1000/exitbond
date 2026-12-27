import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  generateIdentity,
  identityToRecipient,
  openEncryptedPackage,
  readCustomerIdentity,
  sha256,
} from '../../../packages/crypto/src/recovery-package.js';
import {
  getManagedReportKey,
  HistoricalReportKeySchema,
  runRecoveryDrill,
  signRecoveryReport,
  verifyRecoveryReport,
} from '../../../packages/crypto/src/recovery-report.js';
import { recoveryManifestJsonSchema } from '../../../packages/domain/src/recovery.js';
import { BookStackConnector, type RecoveryScope } from '../../../packages/integrations/src/bookstack.js';
import { exportBookStackToCustomerPackage } from '../../../packages/integrations/src/bookstack-pipeline.js';
import { createBookStackTransport } from '../../../packages/integrations/src/bookstack-transport.js';
import { CustomerDownloadConfigSchema, downloadCustomerRecoveryPackage } from './customer-s3.js';
import { CustomerIdentitySchema, createRecoveryReader } from './server.js';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: 'string' },
    identity: { type: 'string' },
    package: { type: 'string' },
    digest: { type: 'string' },
    auth: { type: 'string' },
    config: { type: 'string' },
    username: { type: 'string' },
    principal: { type: 'string' },
    report: { type: 'string' },
    keys: { type: 'string' },
    'key-arn': { type: 'string' },
    region: { type: 'string' },
    'key-valid-from': { type: 'string' },
    port: { type: 'string', default: '4300' },
  },
});
const required = (name: keyof typeof values): string => {
  const value = values[name];
  if (typeof value !== 'string' || !value) throw new Error(`REQUIRED_OPTION_${name}`);
  return value;
};

async function main(): Promise<void> {
  switch (positionals[0]) {
    case 'download-s3': {
      const config = CustomerDownloadConfigSchema.parse(
        JSON.parse(await readFile(required('config'), 'utf8')),
      );
      const result = await downloadCustomerRecoveryPackage({
        config,
        destination: required('out'),
        identity: await readCustomerIdentity(required('identity')),
        signal: AbortSignal.timeout(30 * 60 * 1000),
      });
      process.stdout.write(`${JSON.stringify(result)}\n`);
      return;
    }
    case 'keygen': {
      const output = resolve(required('out'));
      const identity = await generateIdentity();
      await writeFile(`${output}.identity.txt`, `${identity}\n`, { flag: 'wx', mode: 0o600 });
      await writeFile(`${output}.recipient.txt`, `${await identityToRecipient(identity)}\n`, {
        flag: 'wx',
        mode: 0o600,
      });
      process.stdout.write(
        'Customer identity and public recipient files created. Keep the identity offline and backed up.\n',
      );
      return;
    }
    case 'access-key': {
      const output = resolve(required('out'));
      const token = randomBytes(32).toString('base64url');
      const identities = CustomerIdentitySchema.parse([
        {
          username: required('username'),
          principal: required('principal'),
          tokenSha256: sha256(token),
          disabled: false,
        },
      ]);
      await writeFile(`${output}.json`, JSON.stringify(identities, null, 2), { flag: 'wx', mode: 0o600 });
      const identity = identities[0];
      if (!identity) throw new Error('CUSTOMER_IDENTITY_REQUIRED');
      await writeFile(`${output}.credential.txt`, `${identity.username}:${token}\n`, {
        flag: 'wx',
        mode: 0o600,
      });
      process.stdout.write(
        'Customer authentication configuration and credential files created. No platform service is involved.\n',
      );
      return;
    }
    case 'schema':
      process.stdout.write(`${JSON.stringify(recoveryManifestJsonSchema, null, 2)}\n`);
      return;
    case 'verify-report': {
      const report = JSON.parse(await readFile(required('report'), 'utf8'));
      const keys = HistoricalReportKeySchema.array().parse(
        JSON.parse(await readFile(required('keys'), 'utf8')),
      );
      const verified = verifyRecoveryReport(report, keys, { expectedManifestDigest: required('digest') });
      process.stdout.write(
        `${JSON.stringify({ result: verified.effectiveResult, signerFingerprint: verified.fingerprint, manifestDigest: verified.report.manifestDigest, trust: 'VALID_SIGNATURE_UNDER_CUSTOMER_SUPPLIED_TRUST_ANCHOR', notice: 'Operator identity is trusted only through the independently pinned --keys file. A public key included with a report is not an identity trust anchor.' })}\n`,
      );
      return;
    }
    case 'export': {
      const config = JSON.parse(await readFile(required('config'), 'utf8')) as {
        baseUrl: string;
        token: string;
        privateNetwork?: { exactOrigin: string; addresses: string[] };
        scope: RecoveryScope;
        recipients: string[];
      };
      const connector = new BookStackConnector(
        createBookStackTransport({
          baseUrl: config.baseUrl,
          ...(config.privateNetwork ? { privateNetwork: config.privateNetwork } : {}),
        }),
        config.token,
      );
      const sealed = await exportBookStackToCustomerPackage({
        connector,
        scope: config.scope,
        destination: required('out'),
        recipients: config.recipients,
        signal: AbortSignal.timeout(30 * 60 * 1000),
      });
      process.stdout.write(
        `${JSON.stringify({ directory: sealed.directory, manifestDigest: sealed.manifestDigest, status: 'EXPORTED', note: 'Retain the digest separately. Source completeness and external acceptance require their own evidence.' })}\n`,
      );
      return;
    }
    case 'verify':
    case 'drill':
    case 'serve': {
      const recovery = await openEncryptedPackage({
        directory: required('package'),
        identity: await readCustomerIdentity(required('identity')),
        expectedManifestDigest: required('digest'),
      });
      if (positionals[0] === 'drill') {
        const report = await runRecoveryDrill(recovery, 'customer-independent-cli');
        if (values['key-arn']) {
          const region = required('region');
          const key = await getManagedReportKey({
            keyArn: required('key-arn'),
            region,
            validFrom: required('key-valid-from'),
          });
          const signed = await signRecoveryReport({ report, key, region });
          await writeFile(required('out'), JSON.stringify(signed, null, 2), { flag: 'wx', mode: 0o600 });
          await writeFile(`${required('out')}.public-key.json`, JSON.stringify([key], null, 2), {
            flag: 'wx',
            mode: 0o600,
          });
          process.stdout.write(
            `${JSON.stringify({ result: report.result, signature: 'KMS_ECDSA_SHA_256', signerFingerprint: key.fingerprint, notice: 'Customer must pin signer material independently before trusting future reports.' })}\n`,
          );
        } else {
          await writeFile(required('out'), JSON.stringify(report, null, 2), { flag: 'wx', mode: 0o600 });
          process.stdout.write(
            `${JSON.stringify({ result: report.result, signature: 'UNSIGNED_LOCAL_REPORT' })}\n`,
          );
        }
        return;
      }
      if (positionals[0] === 'verify') {
        process.stdout.write(
          `${JSON.stringify({ result: Date.now() >= Date.parse(recovery.manifest.expiresAt) ? 'EXPIRED' : 'PASSED_WITH_WARNINGS', manifestDigest: recovery.manifestDigest, verifiedObjects: recovery.manifest.objects.length, scope: recovery.manifest.scope, warning: 'Artifact integrity and declared permission evidence verified; source completeness, live access probes and AWS revocation are not independently attested.' })}\n`,
        );
        return;
      }
      const authFile = resolve(required('auth'));
      const app = createRecoveryReader({
        recovery,
        identities: async () => CustomerIdentitySchema.parse(JSON.parse(await readFile(authFile, 'utf8'))),
      });
      const port = Number(values.port);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('INVALID_PORT');
      await app.listen({ host: '127.0.0.1', port });
      process.stdout.write(
        `Customer reader listening on http://127.0.0.1:${port}. Authentication is required. Hosted use requires a customer-managed TLS reverse proxy.\n`,
      );
      for (const signal of ['SIGINT', 'SIGTERM'] as const)
        process.once(signal, () => {
          void app.close();
        });
      return;
    }
    default:
      throw new Error(
        'COMMAND_REQUIRED: keygen | access-key | export | download-s3 | verify | serve | drill | verify-report | schema',
      );
  }
}
main().catch((error) => {
  process.stderr.write(
    `${error instanceof Error && /^[A-Z][A-Z0-9_: |]*$/.test(error.message) ? error.message : 'RECOVERY_COMMAND_FAILED'}\n`,
  );
  process.exitCode = 1;
});
