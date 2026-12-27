import { STSClient } from '@aws-sdk/client-sts';
import { signedDrillBrokerClient } from '../../../packages/integrations/src/drill-broker-client.ts';
import { runIsolatedDrill } from './isolated-drill-runner.ts';

async function main() {
  if (
    !['staging', 'production'].includes(process.env.APP_ENV ?? '') ||
    !process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI ||
    process.env.AWS_ACCESS_KEY_ID ||
    process.env.AWS_SECRET_ACCESS_KEY ||
    process.env.AWS_PROFILE ||
    process.env.AWS_WEB_IDENTITY_TOKEN_FILE ||
    process.env.DATABASE_URL ||
    process.env.WORKER_DATABASE_URL
  )
    throw new Error('DEDICATED_TASK_ROLE_WITHOUT_DATABASE_REQUIRED');
  const region = process.env.AWS_REGION,
    origin = process.env.DRILL_BROKER_ORIGIN,
    dispatchId = process.env.DRILL_DISPATCH_ID;
  if (!region || !origin || !dispatchId) throw new Error('EXPLICIT_JOB_AND_BROKER_REQUIRED');
  const signal = AbortSignal.timeout(15 * 60 * 1000),
    provider = new STSClient({ region });
  try {
    const client = signedDrillBrokerClient({
      origin,
      dispatchId,
      region,
      credentials: provider.config.credentials,
      signal,
    });
    const result = await runIsolatedDrill({ dispatchId, root: '/work', client, signal });
    process.stdout.write(JSON.stringify({ event: 'isolated.drill.finished', dispatchId, ...result }) + '\n');
  } finally {
    provider.destroy();
  }
}
main().catch(() => {
  process.stderr.write(
    JSON.stringify({ event: 'isolated.drill.failed', code: 'DRILL_EXECUTION_FAILED' }) + '\n',
  );
  process.exitCode = 1;
});
