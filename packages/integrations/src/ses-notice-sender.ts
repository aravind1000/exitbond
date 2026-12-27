import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import nodemailer from 'nodemailer';
import { z } from 'zod';
import { type GeneralNoticeMail, generalNoticeTemplate } from './general-notice-mail.ts';
import {
  NotificationSendError,
  type RecoveryNoticeMail,
  recoveryNoticeTemplate,
} from './recovery-notice-mail.ts';
import { type SesFeedbackProfile, validateSesProfile } from './ses-feedback.ts';

export interface SesNoticeSender {
  readonly profile: SesFeedbackProfile;
  send(
    mail: (RecoveryNoticeMail | GeneralNoticeMail) & { sendId: string },
  ): Promise<{ providerMessageId: string | null; outcome: 'ACCEPTED' }>;
}
/** The SES-assigned ID is the DATA response ID, never our RFC Message-ID header. */
export function sesSmtpMessageId(response: unknown): string | null {
  if (typeof response !== 'string') return null;
  return /^250[ \t]+Ok[ \t]+([A-Za-z0-9_-]{1,200})[ \t]*$/i.exec(response)?.[1] ?? null;
}
/** No network work until explicitly invoked by the configured038 worker factory. */
export async function createSesNoticeSender(value: SesFeedbackProfile): Promise<SesNoticeSender> {
  const profile = validateSesProfile(value),
    client = new SecretsManagerClient({ region: profile.region, maxAttempts: 2 });
  let credentials: { username: string; password: string };
  try {
    const secret = await client.send(
      new GetSecretValueCommand({ SecretId: profile.secretReference, VersionStage: 'AWSCURRENT' }),
    );
    if (typeof secret.SecretString !== 'string' || secret.SecretString.length > 8192)
      throw Error('INVALID_SECRET');
    credentials = z
      .object({ username: z.string().min(1).max(256), password: z.string().min(1).max(1024) })
      .strict()
      .parse(JSON.parse(secret.SecretString));
  } catch {
    throw Error('NOTIFICATION_PROVIDER_SECRET_UNAVAILABLE');
  } finally {
    client.destroy();
  }
  const host = `email-smtp.${profile.region}.amazonaws.com`;
  const transport = nodemailer.createTransport({
    host,
    port: profile.port,
    secure: profile.port === 465,
    requireTLS: true,
    tls: { minVersion: 'TLSv1.2', rejectUnauthorized: true, servername: host },
    auth: { user: credentials.username, pass: credentials.password },
    connectionTimeout: 5000,
    greetingTimeout: 5000,
    socketTimeout: 10000,
    disableFileAccess: true,
    disableUrlAccess: true,
    logger: false,
    debug: false,
  });
  return {
    profile,
    async send(mail) {
      z.uuid().parse(mail.sendId);
      const { sendId: _sendId, ...contentMail } = mail;
      const content =
        'resourceType' in contentMail
          ? generalNoticeTemplate(contentMail)
          : recoveryNoticeTemplate(contentMail);
      try {
        const result = await transport.sendMail({
          ...content,
          from: profile.from,
          to: mail.email,
          messageId: `<notice-${mail.sendId}@exitbond.invalid>`,
          headers: {
            'X-SES-CONFIGURATION-SET': profile.configurationSet,
            'X-SES-MESSAGE-TAGS': `exitbond_send=${mail.sendId}`,
          },
          disableFileAccess: true,
          disableUrlAccess: true,
        });
        if (result.accepted.length !== 1 || result.rejected.length)
          throw new NotificationSendError('UNKNOWN_ACCEPTANCE');
        return { providerMessageId: sesSmtpMessageId(result.response), outcome: 'ACCEPTED' };
      } catch (error) {
        if (error instanceof NotificationSendError) throw error;
        const responseCode = (error as { responseCode?: unknown }).responseCode;
        if (typeof responseCode === 'number' && responseCode >= 400 && responseCode < 500)
          throw new NotificationSendError('TRANSIENT');
        if (typeof responseCode === 'number' && responseCode >= 500 && responseCode < 600)
          throw new NotificationSendError('PERMANENT');
        throw new NotificationSendError('UNKNOWN_ACCEPTANCE');
      }
    },
  };
}
