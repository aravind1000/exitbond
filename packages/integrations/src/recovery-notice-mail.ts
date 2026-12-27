import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import nodemailer from 'nodemailer';
import { z } from 'zod';
import type { NotificationFailure } from '../../domain/src/notifications.ts';

export interface RecoveryNoticeMail {
  id: string;
  email: string;
  agreementId: string;
  event: 'recovery.export_failed' | 'recovery.verification_failed';
  observedAt: string;
  reminder: boolean;
}
export interface RecoveryNoticeSender {
  readonly mode: 'LOCAL_CAPTURE' | 'PROVIDER';
  send(mail: RecoveryNoticeMail): Promise<{ messageId: string; outcome: 'ACCEPTED' }>;
}
export class NotificationSendError extends Error {
  constructor(readonly failure: NotificationFailure) {
    super('NOTIFICATION_SEND_FAILED');
  }
}
export function recoveryNoticeTemplate(mail: RecoveryNoticeMail) {
  z.uuid().parse(mail.id);
  z.uuid().parse(mail.agreementId);
  z.email().parse(mail.email);
  z.enum(['recovery.export_failed', 'recovery.verification_failed']).parse(mail.event);
  z.iso.datetime().parse(mail.observedAt);
  const operation = mail.event === 'recovery.export_failed' ? 'data export' : 'recovery verification';
  return {
    subject: mail.reminder ? 'ExitBond recovery follow-up' : 'ExitBond recovery attention required',
    text: `A ${operation} failure or dependency block was recorded at ${mail.observedAt}.\n\nAgreement reference: ${mail.agreementId}\nNotification reference: ${mail.id}\n\nSign in to your independently verified ExitBond address and review recovery status and the recorded remediation. This notice describes an observation, not proof of vendor shutdown. Established reserve allocations, claim rights and customer-held recovery artifacts are not cancelled by this failure.\n\n${mail.reminder ? 'This is an optional follow-up. Update recovery reminder preferences in your account.' : 'This required recovery notice is sent to the currently authorized organization owner even when optional email is disabled.'}\nNo document content, access key, attachment or sign-in token is included.`,
  };
}
function sender(
  transport: ReturnType<typeof nodemailer.createTransport>,
  from: string,
  mode: RecoveryNoticeSender['mode'],
): RecoveryNoticeSender {
  return {
    mode,
    async send(mail) {
      const messageId = `<recovery-${mail.id}@exitbond.invalid>`;
      try {
        const result = await transport.sendMail({
          ...recoveryNoticeTemplate(mail),
          from,
          to: mail.email,
          messageId,
          disableFileAccess: true,
          disableUrlAccess: true,
        });
        if (result.accepted.length !== 1 || result.rejected.length)
          throw new NotificationSendError('PERMANENT');
        return { messageId, outcome: 'ACCEPTED' };
      } catch (error) {
        if (error instanceof NotificationSendError) throw error;
        const value = error as { responseCode?: unknown; code?: unknown; command?: unknown };
        // A definitive SMTP response is rejection, whereas a dropped/timeout DATA response may
        // follow acceptance. Do not retry unknown sends merely because the connection failed.
        if (typeof value.responseCode === 'number' && value.responseCode >= 400 && value.responseCode < 500)
          throw new NotificationSendError('TRANSIENT');
        if (typeof value.responseCode === 'number' && value.responseCode >= 500 && value.responseCode < 600)
          throw new NotificationSendError('PERMANENT');
        // Nodemailer can label a dropped post-DATA response ECONNECTION/CONN too.
        // Without a definitive SMTP rejection, connection codes cannot prove no acceptance.
        throw new NotificationSendError('UNKNOWN_ACCEPTANCE');
      }
    },
  };
}
export function mailpitRecoveryNoticeSender(environment: string, port = 1025): RecoveryNoticeSender {
  if (!['development', 'test'].includes(environment)) throw Error('LOCAL_CAPTURE_PROHIBITED');
  z.number().int().min(1).max(65535).parse(port);
  return sender(
    nodemailer.createTransport({
      host: '127.0.0.1',
      port,
      secure: false,
      ignoreTLS: true,
      connectionTimeout: 3000,
      greetingTimeout: 3000,
      socketTimeout: 5000,
      disableFileAccess: true,
      disableUrlAccess: true,
      logger: false,
      debug: false,
    }),
    'ExitBond Local <no-reply@exitbond.invalid>',
    'LOCAL_CAPTURE',
  );
}
/** Approved secret-manager values supplied only to the worker; no insecure or demo fallback. */
export function sesRecoveryNoticeSender(config: {
  region: string;
  port: 465 | 587;
  user: string;
  password: string;
  from: string;
  approvalReference: string;
  secretReference: string;
  verifiedSenderReference: string;
}): RecoveryNoticeSender {
  z.object({
    region: z.string().regex(/^[a-z]{2}-[a-z]+-\d$/),
    port: z.union([z.literal(465), z.literal(587)]),
    user: z.string().min(1),
    password: z.string().min(1),
    from: z.email(),
    approvalReference: z.string().min(12),
    secretReference: z.string().min(12),
    verifiedSenderReference: z.string().min(12),
  })
    .strict()
    .parse(config);
  // Amazon SES commercial-region endpoint only. Regional SMTP credentials come from the
  // approved secret manager reference; ExitBond never derives an SMTP password itself.
  const host = `email-smtp.${config.region}.amazonaws.com`;
  return sender(
    nodemailer.createTransport({
      host,
      port: config.port,
      secure: config.port === 465,
      requireTLS: true,
      tls: { minVersion: 'TLSv1.2', rejectUnauthorized: true, servername: host },
      auth: { user: config.user, pass: config.password },
      connectionTimeout: 5000,
      greetingTimeout: 5000,
      socketTimeout: 10000,
      disableFileAccess: true,
      disableUrlAccess: true,
      logger: false,
      debug: false,
    }),
    config.from,
    'PROVIDER',
  );
}
export type SesRecoveryNoticeConfiguration = Readonly<{
  region: string;
  port: 465 | 587;
  from: string;
  approvalReference: string;
  secretReference: string;
  verifiedSenderReference: string;
}>;
/** Real managed-secret adapter. External SES/account/egress approvals remain release gates. */
export async function loadSesRecoveryNoticeSender(
  config: SesRecoveryNoticeConfiguration,
  readSecret?: (arn: string) => Promise<string>,
): Promise<RecoveryNoticeSender> {
  const secret = z
    .string()
    .regex(
      /^arn:aws:secretsmanager:([a-z]{2}-[a-z]+-\d):[0-9]{12}:secret:exitbond\/notifications\/[A-Za-z0-9/_+=.@-]+$/,
    )
    .parse(config.secretReference);
  if (secret.split(':')[3] !== config.region) throw Error('NOTIFICATION_SECRET_REGION_MISMATCH');
  // Validate all non-secret settings before fetching credentials. Never fall back to Mailpit.
  sesRecoveryNoticeSender({ ...config, user: 'VALIDATION_ONLY', password: 'VALIDATION_ONLY' });
  const client = readSecret ? undefined : new SecretsManagerClient({ region: config.region, maxAttempts: 2 });
  try {
    const raw = readSecret
      ? await readSecret(secret)
      : (await client!.send(new GetSecretValueCommand({ SecretId: secret, VersionStage: 'AWSCURRENT' })))
          .SecretString;
    if (typeof raw !== 'string' || raw.length > 8192) throw Error('INVALID_SMTP_SECRET');
    const credentials = z
      .object({ username: z.string().min(1).max(256), password: z.string().min(1).max(1024) })
      .strict()
      .parse(JSON.parse(raw));
    return sesRecoveryNoticeSender({ ...config, user: credentials.username, password: credentials.password });
  } catch {
    throw Error('NOTIFICATION_PROVIDER_SECRET_UNAVAILABLE');
  } finally {
    client?.destroy();
  }
}
