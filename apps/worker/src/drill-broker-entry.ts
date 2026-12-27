import { KMSClient } from '@aws-sdk/client-kms';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { z } from 'zod';
import { DrillWrappingKeySchema } from '../../../packages/crypto/src/drill-grant.ts';
import {
  getManagedReportKey,
  HistoricalReportKeySchema,
} from '../../../packages/crypto/src/recovery-report.ts';
import { createDatabase, type Database } from '../../../packages/db/src/client.ts';
import { assertRuntimeDatabase } from '../../../packages/db/src/runtime-schema.ts';
import { CustomerDrillArtifacts } from '../../../packages/integrations/src/drill-artifacts.ts';
import { storageNetworkPolicy } from '../../../packages/integrations/src/storage-network-policy.ts';
import { createDrillBroker, postgresDrillBrokerStore } from './drill-broker.ts';

const configurationSchema = z.strictObject({
  environment: z.enum(['staging', 'production']),
  region: z.string().regex(/^[a-z]{2}-[a-z]+-\d$/),
  accountId: z.string().regex(/^\d{12}$/),
  apiId: z.string().regex(/^[a-z0-9]{10}$/),
  stage: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/),
  taskRoleArn: z.string().max(512),
  clusterArn: z.string().max(512),
  functionArn: z.string().max(512),
  databaseHost: z.string().regex(/^[a-z0-9.-]+\.rds\.amazonaws\.com$/),
  databaseName: z.string().regex(/^[a-z0-9_]+$/),
  databaseSecretArn: z
    .string()
    .regex(/^arn:aws:secretsmanager:[a-z0-9-]+:\d{12}:secret:[A-Za-z0-9/_+=.@-]+$/),
  wrappingKeys: z.array(DrillWrappingKeySchema).min(1).max(10),
  reportKey: HistoricalReportKeySchema,
});
type Cached = {
  expiresAt: number;
  handler: ReturnType<typeof createDrillBroker>;
  db: Database;
  kms: KMSClient;
};
let cached: Cached | undefined;
/** Lambda entrypoint. Invocation policy must grant only the exact private REST API/stage, never Function URLs/direct task invokes. */
export async function handler(event: unknown, context: { invokedFunctionArn?: string }) {
  try {
    const config = configurationSchema.parse(JSON.parse(process.env.DRILL_BROKER_CONFIG ?? ''));
    if (storageNetworkPolicy()?.region !== config.region) throw new Error('BROKER_NETWORK_POLICY_MISMATCH');
    if (
      process.env.APP_ENV !== config.environment ||
      process.env.DATABASE_URL ||
      process.env.WORKER_DATABASE_URL ||
      !config.databaseSecretArn.startsWith(
        `arn:aws:secretsmanager:${config.region}:${config.accountId}:secret:`,
      ) ||
      !config.functionArn.startsWith(`arn:aws:lambda:${config.region}:${config.accountId}:function:`)
    )
      throw new Error('BROKER_ENVIRONMENT_MISMATCH');
    if (!cached || Date.now() >= cached.expiresAt) {
      if (cached) {
        await cached.db.$disconnect();
        cached.kms.destroy();
        cached = undefined;
      }
      const secrets = new SecretsManagerClient({ region: config.region, maxAttempts: 2 });
      let value: string | undefined;
      try {
        const result = await secrets.send(
          new GetSecretValueCommand({ SecretId: config.databaseSecretArn, VersionStage: 'AWSCURRENT' }),
          { abortSignal: AbortSignal.timeout(10000) },
        );
        if (
          result.ARN !== config.databaseSecretArn ||
          !result.VersionId ||
          !result.VersionStages?.includes('AWSCURRENT')
        )
          throw new Error('MANAGED_SECRET_VERSION_REQUIRED');
        value = result.SecretString;
      } finally {
        secrets.destroy();
      }
      if (!value || Buffer.byteLength(value) > 8192) throw new Error('BROKER_DATABASE_SECRET_UNAVAILABLE');
      const secret = z
          .strictObject({
            environment: z.literal(config.environment),
            connectionString: z.string().max(4096),
          })
          .parse(JSON.parse(value)),
        url = new URL(secret.connectionString);
      if (
        url.protocol !== 'postgresql:' ||
        decodeURIComponent(url.username) !== 'exitbond_drill_broker' ||
        url.hostname !== config.databaseHost ||
        url.pathname !== '/' + config.databaseName ||
        (url.port && url.port !== '5432') ||
        !url.password ||
        url.searchParams.get('sslmode') !== 'verify-full' ||
        [...url.searchParams.keys()].some((key) => key !== 'sslmode')
      )
        throw new Error('NARROW_VERIFIED_TLS_BROKER_DATABASE_REQUIRED');
      const db = createDatabase(secret.connectionString),
        kms = new KMSClient({ region: config.region, maxAttempts: 2 });
      try {
        await assertRuntimeDatabase(
          db,
          'exitbond_drill_broker',
          process.env,
          process.env.LAMBDA_TASK_ROOT ? new URL('./migrations/', import.meta.url) : undefined,
        );
        const [role] = await db.$queryRaw<
          Array<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean }>
        >`SELECT rolname,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user`;
        if (role?.rolname !== 'exitbond_drill_broker' || role.rolsuper || role.rolbypassrls)
          throw new Error('NARROW_BROKER_DATABASE_ROLE_REQUIRED');
        const actual = await getManagedReportKey({
          keyArn: config.reportKey.keyId,
          region: config.region,
          validFrom: config.reportKey.validFrom,
          ...(config.reportKey.validUntil ? { validUntil: config.reportKey.validUntil } : {}),
          client: kms,
        });
        if (
          actual.fingerprint !== config.reportKey.fingerprint ||
          actual.publicKeySpkiBase64 !== config.reportKey.publicKeySpkiBase64
        )
          throw new Error('REPORT_KEY_PIN_MISMATCH');
        cached = {
          expiresAt: Date.now() + 60000,
          db,
          kms,
          handler: createDrillBroker({
            ingress: config,
            store: postgresDrillBrokerStore(db),
            artifacts: new CustomerDrillArtifacts(),
            wrappingKeys: config.wrappingKeys,
            decryptClient: kms,
            reportKey: config.reportKey,
            signClient: kms,
          }),
        };
      } catch (error) {
        await db.$disconnect();
        kms.destroy();
        throw error;
      }
    }
    return await cached.handler(event, context);
  } catch {
    return {
      statusCode: 503,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      body: JSON.stringify({ error: 'BROKER_CONFIGURATION_OR_DEPENDENCY_UNAVAILABLE' }),
    };
  }
}
