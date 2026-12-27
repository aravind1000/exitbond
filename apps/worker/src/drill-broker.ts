import type { KMSClient } from '@aws-sdk/client-kms';
import { z } from 'zod';
import {
  type DrillGrantBinding,
  type DrillWrappingKey,
  openDrillGrant,
} from '../../../packages/crypto/src/drill-grant.ts';
import {
  type HistoricalReportKey,
  RecoveryReportSchema,
  type ReportKmsClient,
  reportResult,
  signRecoveryReport,
} from '../../../packages/crypto/src/recovery-report.ts';
import type { Database } from '../../../packages/db/src/client.ts';
import {
  assertDrillAdmission,
  type DrillResourceAssessment,
  DrillResourceAssessmentSchema,
  ISOLATED_DRILL_PROFILE,
} from '../../../packages/domain/src/drill-resource-profile.ts';
import {
  assertExpectedTaskArn,
  type IsolatedDrillConfiguration,
  IsolatedDrillConfigurationSchema,
} from '../../../packages/domain/src/isolated-drill.ts';
import {
  type RemoteRecoveryDescriptor,
  RemoteRecoveryDescriptorSchema,
} from '../../../packages/integrations/src/bookstack-storage.ts';
import {
  type CustomerStorageConfig,
  CustomerStorageConfigSchema,
} from '../../../packages/integrations/src/customer-storage.ts';
import {
  assertStorageNetworkPolicy,
  storageNetworkPolicy,
} from '../../../packages/integrations/src/storage-network-policy.ts';

export interface BrokerWork extends DrillGrantBinding {
  dispatchId: string;
  jobId: string;
  taskArn: string;
  agreementId: string;
  configuration: IsolatedDrillConfiguration;
  wrappingKeyArn: string;
  wrappingKeyFingerprint: string;
  ciphertextBase64: string;
  storageKey: string;
  publicationId: string;
  objectCount: number;
  resourceAssessment: DrillResourceAssessment | null;
  requiresResourceRevalidation?: boolean;
  recipientFingerprints?: string[];
  storageConfiguration: CustomerStorageConfig;
}
export interface DrillBrokerStore {
  authorize(dispatchId: string, taskArn: string, bytes: number): Promise<BrokerWork>;
  complete(dispatchId: string, taskArn: string, signed: unknown, passed: boolean): Promise<boolean>;
  attest?(
    dispatchId: string,
    taskArn: string,
    assessment: DrillResourceAssessment,
    recipients: string[],
  ): Promise<boolean>;
}
export function postgresDrillBrokerStore(db: Database): DrillBrokerStore {
  return {
    async authorize(id, taskArn, bytes) {
      const [row] = await db.$queryRaw<
        Array<{ work: BrokerWork }>
      >`SELECT eb.authorize_drill_broker(${id}::uuid,${taskArn},${bytes}) AS work`;
      if (!row?.work) throw new Error('CAPABILITY_DENIED');
      const work = row.work;
      work.expiresAt = new Date(work.expiresAt).toISOString();
      work.configuration = IsolatedDrillConfigurationSchema.parse(work.configuration);
      work.storageConfiguration = CustomerStorageConfigSchema.parse(work.storageConfiguration);
      assertStorageNetworkPolicy(work.storageConfiguration, storageNetworkPolicy());
      if (work.requiresResourceRevalidation === true) {
        if (
          work.resourceAssessment !== null ||
          !work.recipientFingerprints ||
          work.recipientFingerprints.length < 2
        )
          throw new Error('LEGACY_INSPECTION_BINDING_REQUIRED');
      } else work.resourceAssessment = assertDrillAdmission(work.resourceAssessment);
      return work;
    },
    async attest(id, taskArn, assessment, recipients) {
      const [row] = await db.$queryRaw<
        Array<{ accepted: boolean }>
      >`SELECT eb.record_drill_resource_attestation(${id}::uuid,${taskArn},${JSON.stringify(assessment)}::jsonb,${JSON.stringify(recipients)}::jsonb) AS accepted`;
      return row?.accepted === true;
    },
    async complete(id, taskArn, signed, passed) {
      const [row] = await db.$queryRaw<
        Array<{ accepted: boolean }>
      >`SELECT eb.complete_isolated_drill(${id}::uuid,${taskArn},${JSON.stringify(signed)}::jsonb,${passed}) AS accepted`;
      return row?.accepted === true;
    },
  };
}
export interface DrillArtifacts {
  descriptor(work: BrokerWork): Promise<RemoteRecoveryDescriptor>;
  range(
    work: BrokerWork,
    file: RemoteRecoveryDescriptor['files'][number],
    offset: number,
    length: number,
  ): Promise<Uint8Array>;
}
type RestEvent = {
  httpMethod?: string;
  path?: string;
  resource?: string;
  pathParameters?: Record<string, string> | null;
  queryStringParameters?: Record<string, string> | null;
  multiValueQueryStringParameters?: Record<string, string[]> | null;
  headers?: Record<string, string> | null;
  multiValueHeaders?: Record<string, string[]> | null;
  body?: string | null;
  isBase64Encoded?: boolean;
  requestContext?: {
    apiId?: string;
    stage?: string;
    accountId?: string;
    path?: string;
    httpMethod?: string;
    identity?: { userArn?: string; accountId?: string };
  };
};
export type BrokerIngress = {
  apiId: string;
  stage: string;
  accountId: string;
  region: string;
  taskRoleArn: string;
  clusterArn: string;
  functionArn: string;
};
/** Event context is authoritative ONLY behind an exact API Gateway IAM integration and restricted Lambda invoke policy. */
export function authenticateDrillInvocation(
  input: unknown,
  context: { invokedFunctionArn?: string },
  config: BrokerIngress,
) {
  const event = input as RestEvent;
  if (
    !event ||
    typeof event !== 'object' ||
    context.invokedFunctionArn !== config.functionArn ||
    event.httpMethod !== 'POST' ||
    event.resource !== '/drills/{dispatchId}/{action}' ||
    event.isBase64Encoded ||
    event.requestContext?.apiId !== config.apiId ||
    event.requestContext.stage !== config.stage ||
    event.requestContext.accountId !== config.accountId ||
    event.requestContext.httpMethod !== 'POST'
  )
    throw new Error('UNTRUSTED_BROKER_INVOCATION');
  if (
    Object.keys(event.queryStringParameters ?? {}).length ||
    Object.keys(event.multiValueQueryStringParameters ?? {}).length ||
    Object.values(event.multiValueHeaders ?? {}).some((values) => values.length !== 1)
  )
    throw new Error('AMBIGUOUS_BROKER_REQUEST');
  const headers = Object.keys(event.headers ?? {}).map((key) => key.toLowerCase());
  if (
    new Set(headers).size !== headers.length ||
    headers.some((key) => ['x-task-arn', 'x-user-arn', 'x-exitbond-role', 'x-exitbond-task'].includes(key))
  )
    throw new Error('CALLER_IDENTITY_OVERRIDE_DENIED');
  const match = /^\/drills\/([a-f0-9-]{36})\/(metadata|identity|chunk|report|assessment)$/.exec(
    event.path ?? '',
  );
  if (!match) throw new Error('INVALID_BROKER_PATH');
  const dispatchId = z.uuid().parse(match[1]),
    action = match[2] as 'metadata' | 'identity' | 'chunk' | 'report' | 'assessment';
  if (
    event.pathParameters?.dispatchId !== dispatchId ||
    event.pathParameters?.action !== action ||
    Object.keys(event.pathParameters ?? {}).length !== 2 ||
    event.requestContext.path !== `/${config.stage}${event.path}`
  )
    throw new Error('CONFLICTING_BROKER_ROUTE');
  const prefix = `arn:aws:sts::${config.accountId}:assumed-role/${config.taskRoleArn.split('/').at(-1)}/`,
    userArn = event.requestContext.identity?.userArn;
  if (!userArn?.startsWith(prefix) || event.requestContext.identity?.accountId !== config.accountId)
    throw new Error('TASK_ROLE_IDENTITY_DENIED');
  const taskId = userArn.slice(prefix.length);
  if (taskId.length !== 32 || !/^[a-f0-9]{32}$/.test(taskId))
    throw new Error('TASK_SESSION_BINDING_NOT_RECOGNIZED');
  const taskArn = `arn:aws:ecs:${config.region}:${config.accountId}:task/${config.clusterArn.split('/').at(-1)}/${taskId}`;
  if (!event.body || Buffer.byteLength(event.body) > 1024 * 1024) throw new Error('BROKER_BODY_LIMIT');
  return {
    dispatchId,
    action,
    taskArn,
    body: JSON.parse(event.body),
    requestBytes: Buffer.byteLength(event.body),
  };
}
const denialBody = JSON.stringify({ error: 'DRILL_ACCESS_OR_VALIDATION_DENIED' });
const denialBytes = Buffer.byteLength(denialBody);
/** Conservative JSON traffic: actual request plus max(success JSON, fixed denial JSON). HTTP/TLS framing is excluded. */
export function createDrillBroker(options: {
  ingress: BrokerIngress;
  store: DrillBrokerStore;
  artifacts: DrillArtifacts;
  wrappingKeys: DrillWrappingKey[];
  decryptClient: Pick<KMSClient, 'send'>;
  reportKey: HistoricalReportKey;
  signClient?: ReportKmsClient;
  now?: () => Date;
}) {
  const now = options.now ?? (() => new Date());
  return async (event: unknown, context: { invokedFunctionArn?: string }) => {
    const headers = {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    };
    try {
      const input = authenticateDrillInvocation(event, context, options.ingress);
      const work = await options.store.authorize(
        input.dispatchId,
        input.taskArn,
        input.requestBytes + denialBytes,
      );
      const revalidation = work.requiresResourceRevalidation === true;
      const assessment = revalidation ? null : assertDrillAdmission(work.resourceAssessment);
      if (
        revalidation &&
        (work.resourceAssessment !== null ||
          !work.recipientFingerprints ||
          work.recipientFingerprints.length < 2)
      )
        throw new Error('EXACT_LEGACY_INSPECTION_REQUIRED');
      assertExpectedTaskArn(input.taskArn, work.configuration);
      if (
        work.taskArn !== input.taskArn ||
        work.dispatchId !== input.dispatchId ||
        work.configuration.brokerApiId !== options.ingress.apiId ||
        work.configuration.brokerStage !== options.ingress.stage ||
        work.configuration.taskRoleArn !== options.ingress.taskRoleArn ||
        work.configuration.clusterArn !== options.ingress.clusterArn ||
        Date.parse(work.expiresAt) <= now().getTime()
      )
        throw new Error('WORK_BINDING_DENIED');
      let response: unknown;
      let responseCharged = false;
      if (input.action === 'identity') {
        z.strictObject({}).parse(input.body);
        const key = options.wrappingKeys.find(
          (value) =>
            value.keyArn === work.wrappingKeyArn && value.fingerprint === work.wrappingKeyFingerprint,
        );
        if (!key) throw new Error('AUTHORIZED_WRAPPING_KEY_UNAVAILABLE');
        const binding = {
          grantId: work.grantId,
          snapshotId: work.snapshotId,
          termsDigest: work.termsDigest,
          manifestDigest: work.manifestDigest,
          recipientFingerprint: work.recipientFingerprint,
          expiresAt: work.expiresAt,
        };
        const identity = await openDrillGrant({
          ciphertextBase64: work.ciphertextBase64,
          binding,
          key,
          client: options.decryptClient,
          now: now(),
        });
        response = { identity, expiresAt: work.expiresAt, recipientFingerprint: work.recipientFingerprint };
      } else if (input.action === 'assessment') {
        const body = z
          .strictObject({
            assessment: DrillResourceAssessmentSchema,
            manifestDigest: z.literal(work.manifestDigest),
            recipientFingerprints: z
              .array(z.string().regex(/^[a-f0-9]{64}$/))
              .min(2)
              .max(10),
          })
          .parse(input.body);
        assertDrillAdmission(body.assessment);
        if (
          !options.store.attest ||
          body.assessment.objectCount !== work.objectCount ||
          Date.parse(body.assessment.snapshotObservedEnd) > now().getTime() ||
          Date.parse(body.assessment.snapshotExpiresAt) <= now().getTime()
        )
          throw new Error('RESOURCE_INSPECTION_REQUIRED');
        // Exact retries are authorized by the append-only store even after the first response was lost.
        const accepted = await options.store.attest(
          input.dispatchId,
          input.taskArn,
          body.assessment,
          body.recipientFingerprints,
        );
        if (!accepted) throw new Error('RESOURCE_INSPECTION_NOT_ACCEPTED');
        response = { accepted: true };
      } else if (input.action === 'report') {
        if (!assessment) throw new Error('RESOURCE_REVALIDATION_REQUIRED_BEFORE_REPORT');
        const report = RecoveryReportSchema.parse(input.body),
          integrity = report.tests.filter((t) => t.mandatory && t.id.startsWith('integrity:'));
        if (
          input.requestBytes > ISOLATED_DRILL_PROFILE.reportBytes ||
          report.tests.length !== assessment.reportTests ||
          report.expiresAt !== assessment.snapshotExpiresAt
        )
          throw new Error('REPORT_RESOURCE_ASSESSMENT_MISMATCH');
        if (
          new Set(report.tests.map((test) => test.id)).size !== report.tests.length ||
          integrity.some((test) =>
            ['grants', 'denies'].some(
              (verb) =>
                !report.tests.some(
                  (probe) =>
                    probe.mandatory &&
                    probe.id.startsWith('access:' + test.id.slice(10) + ':') &&
                    probe.detail.includes(verb),
                ),
            ),
          )
        )
          throw new Error('PER_OBJECT_ACCESS_CHECKS_REQUIRED');
        if (
          report.manifestDigest !== work.manifestDigest ||
          report.verifier !== `isolated-task:${work.taskArn}` ||
          Date.parse(report.startedAt) > Date.parse(report.completedAt) ||
          Date.parse(report.completedAt) > now().getTime() + 30000 ||
          Date.parse(report.expiresAt) <= now().getTime() ||
          report.result !== reportResult(report, now()) ||
          integrity.length !== work.objectCount ||
          new Set(integrity.map((t) => t.id)).size !== work.objectCount ||
          !report.tests.some(
            (t) => t.mandatory && t.id.startsWith('access:') && t.detail.includes('grants'),
          ) ||
          !report.tests.some((t) => t.mandatory && t.id.startsWith('access:') && t.detail.includes('denies'))
        )
          throw new Error('MANDATORY_REPORT_BINDING_OR_CHECKS_MISSING');
        const signed = await signRecoveryReport({
          report,
          key: options.reportKey,
          region: options.ingress.region,
          client: options.signClient,
        });
        // The success acknowledgment is smaller than the denial envelope already charged.
        // Fresh authorization occurs after KMS I/O, before the transactional completion.
        await options.store.authorize(input.dispatchId, input.taskArn, 0);
        const accepted = await options.store.complete(
          input.dispatchId,
          input.taskArn,
          signed,
          ['PASSED', 'PASSED_WITH_WARNINGS'].includes(report.result),
        );
        if (!accepted) throw new Error('REPORT_AUTHORITY_REVOKED');
        response = { accepted: true };
        responseCharged = true;
      } else {
        const descriptor = RemoteRecoveryDescriptorSchema.parse(await options.artifacts.descriptor(work));
        if (descriptor.snapshotId !== work.publicationId || descriptor.manifestDigest !== work.manifestDigest)
          throw new Error('ARTIFACT_DESCRIPTOR_BINDING_MISMATCH');
        if (
          descriptor.files.length > ISOLATED_DRILL_PROFILE.files ||
          descriptor.files.reduce((sum, file) => sum + file.size, 0) >
            ISOLATED_DRILL_PROFILE.encryptedBytes ||
          descriptor.files.some(
            (file) =>
              file.size >
              (file.name === 'manifest.json.age'
                ? ISOLATED_DRILL_PROFILE.manifestBytes
                : ISOLATED_DRILL_PROFILE.objectBytes) +
                1048576,
          ) ||
          (assessment &&
            (descriptor.files.length !== assessment.fileCount ||
              descriptor.files.reduce((sum, file) => sum + file.size, 0) !== assessment.encryptedBytes ||
              work.objectCount !== assessment.objectCount))
        )
          throw new Error('ARTIFACT_RESOURCE_ASSESSMENT_MISMATCH');
        if (input.action === 'metadata') {
          const body = z
            .strictObject({ offset: z.number().int().min(0).max(100000).default(0) })
            .parse(input.body);
          response = {
            dispatchId: work.dispatchId,
            snapshotId: work.snapshotId,
            publicationId: work.publicationId,
            agreementId: work.agreementId,
            taskArn: work.taskArn,
            manifestDigest: work.manifestDigest,
            objectCount: work.objectCount,
            expiresAt: work.expiresAt,
            resourceAssessment: assessment,
            ...(revalidation
              ? { requiresResourceRevalidation: true, recipientFingerprints: work.recipientFingerprints }
              : {}),
            files: descriptor.files.slice(body.offset, body.offset + 100),
            nextOffset: body.offset + 100 < descriptor.files.length ? body.offset + 100 : null,
          };
        } else {
          const body = z
              .strictObject({
                name: z.string().max(100),
                offset: z.number().int().nonnegative(),
                length: z.number().int().min(1).max(1048576),
              })
              .parse(input.body),
            file = descriptor.files.find((value) => value.name === body.name);
          if (!file || body.offset + body.length > file.size)
            throw new Error('EXACT_ARTIFACT_RANGE_REQUIRED');
          await options.store.authorize(input.dispatchId, input.taskArn, 0);
          const bytes = await options.artifacts.range(work, file, body.offset, body.length);
          if (bytes.byteLength !== body.length) throw new Error('ARTIFACT_RANGE_SIZE_MISMATCH');
          response = {
            name: file.name,
            offset: body.offset,
            versionId: file.versionId,
            dataBase64: Buffer.from(bytes).toString('base64'),
          };
        }
      }
      const body = JSON.stringify(response);
      if (Buffer.byteLength(body) > 2 * 1024 * 1024) throw new Error('BROKER_RESPONSE_LIMIT');
      if (!responseCharged)
        await options.store.authorize(
          input.dispatchId,
          input.taskArn,
          Math.max(0, Buffer.byteLength(body) - denialBytes),
        );
      return { statusCode: 200, headers, body };
    } catch {
      return {
        statusCode: 403,
        headers,
        body: denialBody,
      };
    }
  };
}
