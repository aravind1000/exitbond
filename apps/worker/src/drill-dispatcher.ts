import { createHash, randomUUID } from 'node:crypto';
import type { Database } from '../../../packages/db/src/client.ts';
import {
  assertExpectedTaskArn,
  drillRunTaskRequest,
  type IsolatedDrillConfiguration,
  IsolatedDrillConfigurationSchema,
  mayResubmitSameRequest,
} from '../../../packages/domain/src/isolated-drill.ts';
import { canonicalJson } from '../../../packages/domain/src/recovery.ts';
import type { DrillTaskGateway } from '../../../packages/integrations/src/ecs-drill.ts';

type DispatchRow = {
  id: string;
  job_id: string;
  grant_id: string;
  configuration: unknown;
  request_text: string;
  request_digest: string;
  client_token: string;
  state: string;
  task_arn: string | null;
  first_submitted_at: Date | null;
  lease_token: string;
};
export async function prepareIsolatedDrills(
  db: Database,
  config: IsolatedDrillConfiguration,
  gateway: DrillTaskGateway,
) {
  IsolatedDrillConfigurationSchema.parse(config);
  await gateway.validateDefinition(config);
  const candidates = await db.$queryRaw<
    Array<{ job_id: string; grant_id: string }>
  >`SELECT * FROM eb.isolated_drill_candidates()`;
  let prepared = 0;
  for (const candidate of candidates) {
    const id = randomUUID(),
      token = randomUUID(),
      request = canonicalJson(drillRunTaskRequest(config, id, token)),
      digest = createHash('sha256').update(request).digest('hex');
    const [result] = await db.$queryRaw<
      Array<{ prepared: boolean }>
    >`SELECT eb.prepare_isolated_drill(${id}::uuid,${candidate.job_id}::uuid,${candidate.grant_id}::uuid,${JSON.stringify(config)}::jsonb,${request},${digest},${token}::uuid) AS prepared`;
    if (result?.prepared) prepared++;
  }
  return prepared;
}
export async function dispatchIsolatedDrill(
  db: Database,
  gateway: DrillTaskGateway,
  target?: string,
  now = new Date(),
): Promise<string> {
  const [row] = await db.$queryRaw<
    DispatchRow[]
  >`SELECT * FROM eb.claim_isolated_dispatch(${target ?? null}::uuid)`;
  if (!row) return 'IDLE';
  const record = async (state: string, code: string, task?: string) => {
    const [result] = await db.$queryRaw<
      Array<{ recorded: boolean }>
    >`SELECT eb.record_isolated_dispatch(${row.id}::uuid,${row.lease_token}::uuid,${state},${code},${task ?? null}) AS recorded`;
    return result?.recorded ? state : 'LEASE_OR_AUTHORITY_LOST';
  };
  let config: IsolatedDrillConfiguration;
  try {
    config = IsolatedDrillConfigurationSchema.parse(row.configuration);
    if (
      createHash('sha256').update(row.request_text).digest('hex') !== row.request_digest ||
      canonicalJson(drillRunTaskRequest(config, row.id, row.client_token)) !== row.request_text
    )
      throw new Error('REQUEST_CHANGED');
  } catch {
    return record('BLOCKED', 'IMMUTABLE_DISPATCH_REQUEST_INVALID');
  }
  const [permission] = await db.$queryRaw<
    Array<{ allowed: boolean }>
  >`SELECT eb.dispatch_authorized(${row.id}::uuid) AS allowed`;
  if (!permission?.allowed) {
    try {
      const tasks = await gateway.find(config, row.id, row.task_arn ?? undefined);
      for (const task of tasks) if (task.state !== 'STOPPED') await gateway.stop(config, task.taskArn);
    } catch {
      return record('CANCELLED', 'GRANT_REVOKED_STOP_OUTCOME_UNKNOWN');
    }
    return record('CANCELLED', 'GRANT_REVOKED_OR_EXPIRED');
  }
  if (row.first_submitted_at || row.task_arn) {
    try {
      const tasks = await gateway.find(config, row.id, row.task_arn ?? undefined);
      if (tasks.length > 1) return record('BLOCKED', 'MULTIPLE_TASKS_REQUIRE_RECONCILIATION');
      const task = tasks[0];
      if (task) {
        assertExpectedTaskArn(task.taskArn, config);
        if (task.state === 'STOPPED') {
          const status = await record('FAILED', 'TASK_STOPPED_WITHOUT_ACCEPTED_REPORT', task.taskArn);
          if (status === 'FAILED')
            await db.$queryRaw`SELECT eb.confirm_drill_task_terminal(${row.id}::uuid,${task.taskArn})`;
          return status;
        }
        return record('STARTED', 'TASK_OBSERVED', task.taskArn);
      }
      if (row.task_arn) return record('UNKNOWN', 'KNOWN_TASK_NOT_YET_VISIBLE', row.task_arn);
    } catch {
      return record('UNKNOWN', 'TASK_RECONCILIATION_UNAVAILABLE');
    }
    // Absence is not proof no launch. Retry the SAME immutable request only inside a conservative45-minute window.
    if (!mayResubmitSameRequest(row.first_submitted_at ?? undefined, now))
      return record('BLOCKED', 'UNKNOWN_LAUNCH_NO_SAFE_REBROADCAST');
  }
  try {
    await gateway.validateDefinition(config);
  } catch {
    return record('BLOCKED', 'TASK_DEFINITION_NOT_VERIFIED');
  }
  const saved = await record('SUBMITTING', 'EXACT_REQUEST_ABOUT_TO_BROADCAST');
  if (saved !== 'SUBMITTING') return saved;
  try {
    const result = await gateway.run(JSON.parse(row.request_text));
    if (result.taskArns.length === 1 && !result.failures.length) {
      const task = result.taskArns[0];
      if (!task) throw new Error('TASK_MISSING');
      assertExpectedTaskArn(task, config);
      return record('STARTED', 'TASK_LAUNCH_ACKNOWLEDGED', task);
    }
    if (!result.taskArns.length && result.failures.length) return record('FAILED', 'ECS_PLACEMENT_FAILURE');
    return record('UNKNOWN', 'AMBIGUOUS_RUN_TASK_RESPONSE');
  } catch {
    return record('UNKNOWN', 'RUN_TASK_OUTCOME_UNKNOWN');
  }
}
