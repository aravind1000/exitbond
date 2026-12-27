import { z } from 'zod';
import { MIN_ISOLATED_DRILL_MEMORY_MIB } from './drill-resource-profile.ts';

const arn = z.string().min(20).max(512);
export const IsolatedDrillConfigurationSchema = z
  .strictObject({
    region: z.string().regex(/^[a-z]{2}-[a-z]+-\d$/),
    accountId: z.string().regex(/^\d{12}$/),
    clusterArn: arn.regex(/^arn:aws:ecs:[a-z0-9-]+:\d{12}:cluster\/[A-Za-z0-9_-]+$/),
    taskDefinitionArn: arn.regex(/:task-definition\/[A-Za-z0-9_-]+:[1-9]\d*$/),
    image: z.string().regex(/^[A-Za-z0-9./:_-]+@sha256:[a-f0-9]{64}$/),
    taskRoleArn: arn.regex(/:role\/[A-Za-z0-9/_+=,.@-]+$/),
    executionRoleArn: arn.regex(/:role\/[A-Za-z0-9/_+=,.@-]+$/),
    subnets: z
      .array(z.string().regex(/^subnet-[a-f0-9]+$/))
      .min(1)
      .max(4),
    securityGroups: z
      .array(z.string().regex(/^sg-[a-f0-9]+$/))
      .min(1)
      .max(4),
    platformVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
    cpu: z.enum(['256', '512', '1024', '2048', '4096']),
    memory: z.string().regex(/^\d+$/),
    brokerOrigin: z.url(),
    brokerApiId: z.string().regex(/^[a-z0-9]{10}$/),
    brokerStage: z.string().regex(/^[a-zA-Z0-9_-]{1,40}$/),
  })
  .superRefine((value, context) => {
    const base = `arn:aws:ecs:${value.region}:${value.accountId}:`;
    if (
      !value.clusterArn.startsWith(base + 'cluster/') ||
      !value.taskDefinitionArn.startsWith(base + 'task-definition/') ||
      !value.taskRoleArn.startsWith(`arn:aws:iam::${value.accountId}:role/`) ||
      !value.executionRoleArn.startsWith(`arn:aws:iam::${value.accountId}:role/`)
    )
      context.addIssue({ code: 'custom', message: 'Cloud account/region mismatch' });
    const origin = new URL(value.brokerOrigin);
    if (
      origin.protocol !== 'https:' ||
      origin.username ||
      origin.password ||
      origin.search ||
      origin.hash ||
      origin.hostname !== `${value.brokerApiId}.execute-api.${value.region}.amazonaws.com` ||
      origin.pathname !== `/${value.brokerStage}`
    )
      context.addIssue({ code: 'custom', message: 'Exact private REST broker origin required' });
    const memory = Number(value.memory),
      allowed: Record<string, number[]> = {
        '256': [512, 1024, 2048],
        '512': [1024, 2048, 3072, 4096],
        '1024': [2048, 3072, 4096, 5120, 6144, 7168, 8192],
        '2048': Array.from({ length: 13 }, (_, i) => (i + 4) * 1024),
        '4096': Array.from({ length: 23 }, (_, i) => (i + 8) * 1024),
      };
    if (!allowed[value.cpu]?.includes(memory))
      context.addIssue({ code: 'custom', message: 'Unsupported bounded Fargate CPU/memory pair' });
    if (memory < MIN_ISOLATED_DRILL_MEMORY_MIB)
      context.addIssue({ code: 'custom', message: 'Isolated age resource profile requires at least2048MiB' });
  });
export type IsolatedDrillConfiguration = z.infer<typeof IsolatedDrillConfigurationSchema>;
export const dispatchStates = [
  'PREPARED',
  'SUBMITTING',
  'UNKNOWN',
  'STARTED',
  'SUCCEEDED',
  'FAILED',
  'BLOCKED',
  'CANCELLED',
] as const;
export type DrillDispatchState = (typeof dispatchStates)[number];
export const MAX_UNCERTAIN_RESUBMISSION_MS = 45 * 60 * 1000;
export function mayResubmitSameRequest(firstSubmittedAt: Date | undefined, now: Date): boolean {
  return (
    !firstSubmittedAt ||
    (now.getTime() >= firstSubmittedAt.getTime() &&
      now.getTime() - firstSubmittedAt.getTime() < MAX_UNCERTAIN_RESUBMISSION_MS)
  );
}
export function assertExpectedTaskArn(taskArn: string, config: IsolatedDrillConfiguration) {
  const clusterName = config.clusterArn.split('/').at(-1);
  if (
    !new RegExp(`^arn:aws:ecs:${config.region}:${config.accountId}:task/${clusterName}/[a-f0-9]{32}$`).test(
      taskArn,
    )
  )
    throw new Error('UNEXPECTED_RECOVERY_TASK');
}
/** Public IDs/config only. Credentials, private identities and presigned URLs are prohibited in overrides. */
export function drillRunTaskRequest(
  config: IsolatedDrillConfiguration,
  dispatchId: string,
  clientToken: string,
) {
  IsolatedDrillConfigurationSchema.parse(config);
  z.uuid().parse(dispatchId);
  z.uuid().parse(clientToken);
  return {
    cluster: config.clusterArn,
    taskDefinition: config.taskDefinitionArn,
    clientToken,
    count: 1,
    launchType: 'FARGATE' as const,
    platformVersion: config.platformVersion,
    startedBy: dispatchId,
    enableExecuteCommand: false,
    networkConfiguration: {
      awsvpcConfiguration: {
        assignPublicIp: 'DISABLED' as const,
        subnets: [...config.subnets],
        securityGroups: [...config.securityGroups],
      },
    },
    overrides: {
      taskRoleArn: config.taskRoleArn,
      executionRoleArn: config.executionRoleArn,
      cpu: config.cpu,
      memory: config.memory,
      containerOverrides: [
        {
          name: 'drill',
          environment: [
            { name: 'DRILL_DISPATCH_ID', value: dispatchId },
            { name: 'DRILL_BROKER_ORIGIN', value: config.brokerOrigin },
          ],
        },
      ],
    },
  };
}
