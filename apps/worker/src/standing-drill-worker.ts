import type { Database } from '../../../packages/db/src/client.ts';
import {
  assertExpectedTaskArn,
  IsolatedDrillConfigurationSchema,
} from '../../../packages/domain/src/isolated-drill.ts';
import type { DrillTaskGateway } from '../../../packages/integrations/src/ecs-drill.ts';

/** PostgreSQL is authoritative. Generic consumers never receive or decrypt the customer automation key. */
export async function tickStandingDrills(db: Database) {
  const [scheduled] = await db.$queryRaw<Array<{ runs: number }>>`SELECT eb.tick_standing_drills() AS runs`;
  const [settled] = await db.$queryRaw<
    Array<{ runs: number }>
  >`SELECT eb.reconcile_standing_drills() AS runs`;
  return { scheduled: scheduled?.runs ?? 0, settled: settled?.runs ?? 0 };
}

/** Empty Describe/List results and acknowledged StopTask are not proof that a launched task is terminal. */
export async function reconcileStandingTasks(db: Database, gateway: DrillTaskGateway) {
  const rows = await db.$queryRaw<
    Array<{ id: string; configuration: unknown; task_arn: string | null }>
  >`SELECT id,configuration,task_arn FROM eb.standing_uncertain_dispatches()`;
  let confirmed = 0,
    held = 0,
    stopRequested = 0;
  for (const row of rows) {
    try {
      const configuration = IsolatedDrillConfigurationSchema.parse(row.configuration);
      const tasks = await gateway.find(configuration, row.id, row.task_arn ?? undefined);
      if (tasks.length !== 1) {
        held++;
        continue;
      }
      const task = tasks[0];
      if (!task) {
        held++;
        continue;
      }
      assertExpectedTaskArn(task.taskArn, configuration);
      if (row.task_arn && row.task_arn !== task.taskArn) {
        held++;
        continue;
      }
      if (task.state !== 'STOPPED') {
        await gateway.stop(configuration, task.taskArn);
        stopRequested++;
        held++;
        continue;
      }
      const [result] = await db.$queryRaw<
        Array<{ confirmed: boolean }>
      >`SELECT eb.confirm_drill_task_terminal(${row.id}::uuid,${task.taskArn}) AS confirmed`;
      if (result?.confirmed) confirmed++;
      else held++;
    } catch {
      // Explicitly retained dependency outcome; no rebroadcast, false absence or reservation refund.
      held++;
    }
  }
  await db.$queryRaw`SELECT eb.reconcile_standing_drills()`;
  return { confirmed, held, stopRequested };
}
