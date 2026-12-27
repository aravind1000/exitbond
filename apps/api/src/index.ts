import { lstat, readFile } from 'node:fs/promises';
import { KMSClient } from '@aws-sdk/client-kms';
import { DrillWrappingKeySchema } from '../../../packages/crypto/src/drill-grant.ts';
import { createDatabase } from '../../../packages/db/src/client.ts';
import { assertRuntimeDatabase } from '../../../packages/db/src/runtime-schema.ts';
import { ViemWalletGateway } from '../../../packages/integrations/src/chain-wallet.ts';
import { projectLocalCredentialVault } from '../../../packages/integrations/src/credential-vault.ts';
import { runtimeBilling } from '../../../packages/integrations/src/runtime-billing.ts';
import { runtimeConnections } from '../../../packages/integrations/src/runtime-connections.ts';
import { runtimeSettlement } from '../../../packages/integrations/src/runtime-settlement.ts';
import { kmsWebhookVault } from '../../../packages/integrations/src/webhooks.ts';
import type { DrillRouteOptions } from './drill-routes.ts';
import { ClamAvEvidenceScanner, KmsEvidenceProtection } from './finance-evidence.ts';
import { runtimeNotifications } from './runtime-notifications.ts';
import { createServer } from './server.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL is required; no automatic demo database fallback');
const environment = process.env.APP_ENV;
if (!environment || !['development', 'staging', 'production'].includes(environment))
  throw new Error('APP_ENV must explicitly select development, staging or production');
const oidc = process.env.OIDC_ISSUER
  ? {
      issuer: process.env.OIDC_ISSUER,
      clientId: process.env.OIDC_CLIENT_ID ?? '',
      clientSecret: process.env.OIDC_CLIENT_SECRET ?? '',
      redirectUri: process.env.OIDC_REDIRECT_URI ?? '',
      webOrigin: process.env.WEB_ORIGIN ?? '',
      local: environment === 'development',
    }
  : undefined;
if (environment !== 'development' && !oidc)
  throw new Error('Identity configuration is mandatory outside development');
if (oidc && (!oidc.clientId || !oidc.clientSecret || !oidc.redirectUri || !oidc.webOrigin))
  throw new Error('Incomplete OIDC configuration');
const db = createDatabase(databaseUrl);
let notifications: Awaited<ReturnType<typeof runtimeNotifications>>;
let listening = false;
try {
  await assertRuntimeDatabase(db, 'exitbond_app');
  notifications = await runtimeNotifications(db, databaseUrl);
  const webhookVault =
    process.env.WEBHOOK_KMS_KEY_ARN && process.env.AWS_REGION
      ? kmsWebhookVault(process.env.WEBHOOK_KMS_KEY_ARN, process.env.AWS_REGION)
      : undefined;
  if (process.env.LOCAL_INVITATION_DELIVERY && environment !== 'development')
    throw new Error('Local invitation delivery is prohibited outside development');
  const invitationVault =
    process.env.LOCAL_INVITATION_DELIVERY === 'true'
      ? await projectLocalCredentialVault(environment)
      : undefined;
  const connections = await runtimeConnections();
  const billing = await runtimeBilling();
  const financialBinding = await runtimeSettlement();
  let drill: DrillRouteOptions | undefined;
  if (process.env.DRILL_WRAPPING_PUBLIC_KEY_FILE) {
    const file = process.env.DRILL_WRAPPING_PUBLIC_KEY_FILE,
      stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8192)
      throw new Error('Bounded ordinary pinned public wrapping-key file required');
    drill = { wrappingKey: DrillWrappingKeySchema.parse(JSON.parse(await readFile(file, 'utf8'))) };
  }
  const wallet = {
    publicOrigin: process.env.WEB_ORIGIN,
    gateway:
      process.env.SETTLEMENT_PRIMARY_RPC_URL && process.env.SETTLEMENT_SECONDARY_RPC_URL
        ? new ViemWalletGateway(
            process.env.SETTLEMENT_PRIMARY_RPC_URL,
            process.env.SETTLEMENT_SECONDARY_RPC_URL,
          )
        : undefined,
  };
  const finance = {
    evidenceProtection:
      process.env.CLAIM_EVIDENCE_KMS_KEY_ARN && process.env.AWS_REGION
        ? new KmsEvidenceProtection(
            new KMSClient({ region: process.env.AWS_REGION }),
            process.env.CLAIM_EVIDENCE_KMS_KEY_ARN,
          )
        : undefined,
    evidenceScanner: process.env.CLAMAV_HOST
      ? new ClamAvEvidenceScanner(process.env.CLAMAV_HOST, Number(process.env.CLAMAV_PORT ?? 3310))
      : undefined,
  };
  const app = await createServer({
    db,
    environment: environment as 'development' | 'staging' | 'production',
    oidc,
    logger: true,
    webhookVault,
    invitationVault,
    connections,
    wallet,
    finance,
    billing,
    financialBinding,
    drill,
    ...notifications?.capabilities,
  });
  const closeNotifications = notifications?.close;
  if (closeNotifications) app.addHook('onClose', closeNotifications);
  await app.listen({ host: process.env.HOST ?? '127.0.0.1', port: Number(process.env.PORT ?? 4310) });
  for (const signal of ['SIGTERM', 'SIGINT'])
    process.on(signal, () => {
      void app
        .close()
        .then(() => db.$disconnect())
        .then(() => billing?.close());
      void financialBinding?.close();
    });
  listening = true;
} finally {
  // Later provider/server startup failures must not strand the new catalog pool.
  if (!listening) {
    await notifications?.close();
    await db.$disconnect();
  }
}
