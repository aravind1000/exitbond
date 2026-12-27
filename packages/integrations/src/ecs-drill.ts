import {
  DescribeTaskDefinitionCommand,
  DescribeTasksCommand,
  type ECSClient,
  ListTasksCommand,
  RunTaskCommand,
  type RunTaskCommandInput,
  StopTaskCommand,
} from '@aws-sdk/client-ecs';
import { MIN_ISOLATED_DRILL_MEMORY_MIB } from '../../domain/src/drill-resource-profile.ts';
import { assertExpectedTaskArn, type IsolatedDrillConfiguration } from '../../domain/src/isolated-drill.ts';

export type ObservedDrillTask = {
  taskArn: string;
  state: 'RUNNING' | 'STOPPED' | 'PENDING';
  exitCode?: number;
};
export interface DrillTaskGateway {
  validateDefinition(configuration: IsolatedDrillConfiguration): Promise<void>;
  run(request: RunTaskCommandInput): Promise<{ taskArns: string[]; failures: string[] }>;
  find(
    configuration: IsolatedDrillConfiguration,
    dispatchId: string,
    taskArn?: string,
  ): Promise<ObservedDrillTask[]>;
  stop(configuration: IsolatedDrillConfiguration, taskArn: string): Promise<void>;
}
/** SDK exceptions remain unknown broadcast outcomes to the dispatcher, not automatic safe-to-retry failures. */
export class EcsDrillGateway implements DrillTaskGateway {
  constructor(private readonly client: ECSClient) {}
  async validateDefinition(config: IsolatedDrillConfiguration) {
    const response = await this.client.send(
        new DescribeTaskDefinitionCommand({ taskDefinition: config.taskDefinitionArn }),
      ),
      definition = response.taskDefinition,
      container = definition?.containerDefinitions?.[0];
    if (
      !definition ||
      definition.taskDefinitionArn !== config.taskDefinitionArn ||
      definition.status !== 'ACTIVE' ||
      definition.networkMode !== 'awsvpc' ||
      !definition.requiresCompatibilities?.includes('FARGATE') ||
      definition.taskRoleArn !== config.taskRoleArn ||
      definition.executionRoleArn !== config.executionRoleArn ||
      definition.cpu !== config.cpu ||
      definition.memory !== config.memory ||
      Number(config.memory) < MIN_ISOLATED_DRILL_MEMORY_MIB ||
      definition.runtimePlatform?.operatingSystemFamily !== 'LINUX' ||
      definition.runtimePlatform?.cpuArchitecture !== 'X86_64' ||
      definition.containerDefinitions?.length !== 1 ||
      !container ||
      container.name !== 'drill' ||
      JSON.stringify(container.command) !==
        JSON.stringify([
          'node',
          '--max-old-space-size=640',
          '--import',
          'tsx',
          'apps/worker/src/isolated-drill-entry.ts',
        ]) ||
      container.image !== config.image ||
      container.essential !== true ||
      container.workingDirectory !== '/app' ||
      container.entryPoint?.length ||
      container.user !== '1000:1000' ||
      container.readonlyRootFilesystem !== true ||
      container.privileged ||
      container.secrets?.length ||
      container.environmentFiles?.length ||
      container.linuxParameters?.capabilities?.add?.length ||
      !container.linuxParameters?.capabilities?.drop?.includes('ALL') ||
      container.linuxParameters?.initProcessEnabled !== true ||
      container.linuxParameters?.devices?.length ||
      container.linuxParameters?.tmpfs?.length !== 1 ||
      container.linuxParameters.tmpfs[0]?.containerPath !== '/work' ||
      container.linuxParameters.tmpfs[0]?.size !== 512 ||
      JSON.stringify([...(container.linuxParameters.tmpfs[0]?.mountOptions ?? [])].sort()) !==
        JSON.stringify(['rw', 'noexec', 'nosuid', 'nodev', 'mode=0700', 'uid=1000', 'gid=1000'].sort()) ||
      container.mountPoints?.length ||
      container.volumesFrom?.length ||
      definition.volumes?.length ||
      container.portMappings?.length ||
      container.disableNetworking === true ||
      container.environment?.some((e) => e.name === 'AWS_REGION' && e.value !== config.region) ||
      container.environment?.some(
        (e) => e.name === 'APP_ENV' && !['staging', 'production'].includes(e.value ?? ''),
      ) ||
      container.environment?.some((e) => !['APP_ENV', 'AWS_REGION', 'NODE_ENV'].includes(e.name ?? ''))
    )
      throw new Error('UNSAFE_OR_MISMATCHED_DRILL_TASK_DEFINITION');
  }
  async run(request: RunTaskCommandInput) {
    const result = await this.client.send(new RunTaskCommand(request));
    return {
      taskArns: (result.tasks ?? []).flatMap((t) => (t.taskArn ? [t.taskArn] : [])),
      failures: (result.failures ?? []).map(() => 'ECS_PLACEMENT_FAILURE'),
    };
  }
  async find(config: IsolatedDrillConfiguration, dispatchId: string, taskArn?: string) {
    const arns = taskArn
      ? [taskArn]
      : ((
          await this.client.send(
            new ListTasksCommand({ cluster: config.clusterArn, startedBy: dispatchId, maxResults: 10 }),
          )
        ).taskArns ?? []);
    if (!arns.length) return [];
    for (const arn of arns) assertExpectedTaskArn(arn, config);
    const result = await this.client.send(
      new DescribeTasksCommand({ cluster: config.clusterArn, tasks: arns }),
    );
    return (result.tasks ?? []).map((task) => {
      if (
        task.clusterArn !== config.clusterArn ||
        task.taskDefinitionArn !== config.taskDefinitionArn ||
        task.startedBy !== dispatchId ||
        !task.taskArn ||
        task.overrides?.taskRoleArn !== config.taskRoleArn ||
        task.containers?.length !== 1 ||
        task.containers[0]?.imageDigest !== config.image.split('@')[1]
      )
        throw new Error('OBSERVED_DRILL_TASK_BINDING_MISMATCH');
      return {
        taskArn: task.taskArn,
        state:
          task.lastStatus === 'STOPPED'
            ? ('STOPPED' as const)
            : task.lastStatus === 'RUNNING'
              ? ('RUNNING' as const)
              : ('PENDING' as const),
        ...(task.containers[0]?.exitCode === undefined ? {} : { exitCode: task.containers[0].exitCode }),
      };
    });
  }
  async stop(config: IsolatedDrillConfiguration, taskArn: string) {
    assertExpectedTaskArn(taskArn, config);
    await this.client.send(
      new StopTaskCommand({
        cluster: config.clusterArn,
        task: taskArn,
        reason: 'Authorized drill grant expired or revoked',
      }),
    );
  }
}
