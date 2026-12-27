import { lstat, readFile } from 'node:fs/promises';
import { ECSClient } from '@aws-sdk/client-ecs';
import { createDatabase } from '../../../packages/db/src/client.ts';
import { assertRuntimeDatabase } from '../../../packages/db/src/runtime-schema.ts';
import { IsolatedDrillConfigurationSchema } from '../../../packages/domain/src/isolated-drill.ts';
import { EcsDrillGateway } from '../../../packages/integrations/src/ecs-drill.ts';
import { dispatchIsolatedDrill, prepareIsolatedDrills } from './drill-dispatcher.ts';
import { reconcileStandingTasks, tickStandingDrills } from './standing-drill-worker.ts';

async function main() {
  if (
    !['staging', 'production'].includes(process.env.APP_ENV ?? '') ||
    process.env.ISOLATED_DRILL_DISPATCH_ENABLED !== 'true' ||
    !process.env.WORKER_DATABASE_URL ||
    !process.env.ISOLATED_DRILL_CONFIG
  )
    throw new Error('EXPLICIT_REVIEWED_ISOLATED_DISPATCH_CONFIGURATION_REQUIRED');
  const file = process.env.ISOLATED_DRILL_CONFIG,
    stat = await lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16384)
    throw new Error('UNSAFE_DISPATCH_CONFIGURATION');
  const config = IsolatedDrillConfigurationSchema.parse(JSON.parse(await readFile(file, 'utf8'))),
    db = createDatabase(process.env.WORKER_DATABASE_URL),
    ecs = new ECSClient({ region: config.region, maxAttempts: 1 });
  try {
    await assertRuntimeDatabase(db, 'exitbond_worker');
    const [role] = await db.$queryRaw<Array<{ role: string }>>`SELECT current_user AS role`;
    if (role?.role !== 'exitbond_worker') throw new Error('DISPATCH_WORKER_ROLE_REQUIRED');
    const gateway = new EcsDrillGateway(ecs);
    await tickStandingDrills(db);
    const reconciled = await reconcileStandingTasks(db, gateway);
    const prepared = await prepareIsolatedDrills(db, config, gateway);
    let attempted = 0;
    for (let i = 0; i < 10; i++) {
      const state = await dispatchIsolatedDrill(db, gateway);
      if (state === 'IDLE') break;
      attempted++;
    }
    await tickStandingDrills(db);
    process.stdout.write(
      JSON.stringify({ event: 'isolated.dispatch.tick', prepared, attempted, reconciled }) + '\n',
    );
  } finally {
    await db.$disconnect();
    ecs.destroy();
  }
}
main().catch(() => {
  process.stderr.write(
    JSON.stringify({
      event: 'isolated.dispatch.blocked',
      code: 'DISPATCH_CONFIGURATION_OR_DEPENDENCY_FAILED',
    }) + '\n',
  );
  process.exitCode = 1;
});
