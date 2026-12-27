import { createHash, verify, X509Certificate } from 'node:crypto';
import { request } from 'node:https';
import { z } from 'zod';
import { validateWebhookDns } from './webhooks.ts';

export const sesFeedbackBodyLimit = 196608;
export class SesFeedbackDependencyError extends Error {
  constructor() {
    super('SES_FEEDBACK_DEPENDENCY_UNAVAILABLE');
  }
}
export const sesFeedbackProfileSchema = z
  .object({
    id: z.uuid(),
    region: z.string().regex(/^[a-z]{2}-[a-z]+-\d$/),
    accountId: z.string().regex(/^\d{12}$/),
    topicArn: z.string().max(256),
    sourceArn: z.string().max(512),
    from: z.email().max(320),
    configurationSet: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    secretReference: z.string().max(512),
    approvalReference: z.string().min(12).max(512),
    verifiedSenderReference: z.string().min(12).max(512),
    port: z.union([z.literal(465), z.literal(587)]),
  })
  .strict();
export type SesFeedbackProfile = z.infer<typeof sesFeedbackProfileSchema>;
export function validateSesProfile(value: unknown): SesFeedbackProfile {
  const p = sesFeedbackProfileSchema.parse(value);
  if (
    !p.topicArn.startsWith(`arn:aws:sns:${p.region}:${p.accountId}:`) ||
    !/^arn:aws:sns:[a-z0-9-]+:\d{12}:[A-Za-z0-9_-]{1,256}$/.test(p.topicArn) ||
    !p.sourceArn.startsWith(`arn:aws:ses:${p.region}:${p.accountId}:identity/`) ||
    !p.secretReference.startsWith(
      `arn:aws:secretsmanager:${p.region}:${p.accountId}:secret:exitbond/notifications/`,
    )
  )
    throw Error('INVALID_SES_FEEDBACK_PROFILE');
  return Object.freeze(p);
}
const envelopeSchema = z.object({
  Type: z.literal('Notification'),
  MessageId: z.uuid(),
  TopicArn: z.string().max(256),
  Timestamp: z.iso.datetime(),
  Message: z.string().max(sesFeedbackBodyLimit),
  Subject: z.string().max(1000).optional(),
  SignatureVersion: z.literal('2'),
  Signature: z
    .string()
    .regex(/^[A-Za-z0-9+/]+={0,2}$/)
    .max(4096),
  SigningCertURL: z.string().max(1024),
});
export type SesFeedbackKind =
  | 'SEND'
  | 'DELIVERY'
  | 'HARD_BOUNCE'
  | 'TRANSIENT_BOUNCE'
  | 'UNDETERMINED_BOUNCE'
  | 'COMPLAINT';
export interface VerifiedSesReceipt {
  profileId: string;
  topicArn: string;
  snsMessageId: string;
  bodyDigest: string;
  contentDigest: string;
  certificateDigest: string;
  signedAt: string;
  sendId: string;
  providerMessageId: string;
  recipientDigest: string;
  kind: SesFeedbackKind;
  occurredAt: string;
}
/** Fixed SNS wire order, including its final newline; not generic JSON canonicalization. */
export function snsNotificationSigningBytes(value: z.infer<typeof envelopeSchema>): Buffer {
  const fields = [
    'Message',
    'MessageId',
    ...(value.Subject === undefined ? [] : ['Subject']),
    'Timestamp',
    'TopicArn',
    'Type',
  ] as const;
  return Buffer.from(
    fields.map((field) => `${field}\n${value[field as keyof typeof value]}\n`).join(''),
    'utf8',
  );
}
export function snsCertificateUrl(raw: string, region: string): URL {
  const url = new URL(raw);
  if (
    url.protocol !== 'https:' ||
    url.hostname !== `sns.${region}.amazonaws.com` ||
    url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^\/SimpleNotificationService-[A-Za-z0-9_-]{16,128}\.pem$/.test(url.pathname)
  )
    throw Error('SNS_CERTIFICATE_URL_DENIED');
  return url;
}
/** HTTPS authenticates the configured AWS certificate endpoint; DNS is pinned and redirects denied. */
async function fetchSnsCertificate(url: URL): Promise<string> {
  let dnsTimer: ReturnType<typeof setTimeout> | undefined;
  const target = await Promise.race([
    validateWebhookDns(url.href),
    new Promise<never>((_, reject) => {
      dnsTimer = setTimeout(() => reject(Error('SNS_CERTIFICATE_DNS_TIMEOUT')), 5000);
      dnsTimer.unref();
    }),
  ]).finally(() => clearTimeout(dnsTimer));
  const { address, family } = target;
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: 'GET',
        minVersion: 'TLSv1.2',
        rejectUnauthorized: true,
        servername: url.hostname,
        lookup: (_host, _options, callback) => callback(null, [{ address, family }]),
        headers: { accept: 'application/x-pem-file', 'user-agent': 'ExitBond-SES-Feedback/1' },
      },
      (response) => {
        if (response.statusCode !== 200) {
          response.resume();
          reject(Error('SNS_CERTIFICATE_UNAVAILABLE'));
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 20000) {
            req.destroy(Error('SNS_CERTIFICATE_TOO_LARGE'));
            return;
          }
          chunks.push(chunk);
        });
        response.on('error', reject);
        response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      },
    );
    const timeout = setTimeout(() => req.destroy(Error('SNS_CERTIFICATE_TIMEOUT')), 5000);
    req.once('close', () => clearTimeout(timeout));
    req.once('error', reject);
    req.end();
  });
}
const mailSchema = z.object({
  timestamp: z.iso.datetime(),
  messageId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
  source: z.email(),
  sourceArn: z.string(),
  sendingAccountId: z.string(),
  destination: z.array(z.email()).length(1),
  tags: z.record(z.string(), z.array(z.string()).max(8)),
});
/** Single-recipient sends only. Never attributes a multi-recipient complaint to a guessed person. */
export function parseSesFeedback(
  message: string,
  profile: SesFeedbackProfile,
): Pick<VerifiedSesReceipt, 'sendId' | 'providerMessageId' | 'recipientDigest' | 'kind' | 'occurredAt'> {
  const event = z
    .object({
      eventType: z.enum(['Send', 'Delivery', 'Bounce', 'Complaint']),
      mail: mailSchema,
      delivery: z
        .object({ timestamp: z.iso.datetime(), recipients: z.array(z.email()).length(1) })
        .optional(),
      bounce: z
        .object({
          timestamp: z.iso.datetime(),
          bounceType: z.enum(['Permanent', 'Transient', 'Undetermined']),
          bouncedRecipients: z.array(z.object({ emailAddress: z.email() })).length(1),
        })
        .optional(),
      complaint: z
        .object({
          timestamp: z.iso.datetime(),
          complainedRecipients: z.array(z.object({ emailAddress: z.email() })).length(1),
        })
        .optional(),
    })
    .parse(JSON.parse(message));
  const mail = event.mail,
    correlation = mail.tags.exitbond_send,
    config = mail.tags['ses:configuration-set'];
  if (
    mail.sendingAccountId !== profile.accountId ||
    mail.sourceArn !== profile.sourceArn ||
    mail.source !== profile.from ||
    config?.length !== 1 ||
    config[0] !== profile.configurationSet ||
    correlation?.length !== 1
  )
    throw Error('SES_SOURCE_BINDING_MISMATCH');
  const sendId = z.uuid().parse(correlation[0]),
    recipient = mail.destination[0];
  let kind: SesFeedbackKind,
    occurredAt = mail.timestamp,
    affected = recipient;
  switch (event.eventType) {
    case 'Send':
      kind = 'SEND';
      break;
    case 'Delivery':
      if (!event.delivery) throw Error('SES_DELIVERY_REQUIRED');
      kind = 'DELIVERY';
      occurredAt = event.delivery.timestamp;
      affected = event.delivery.recipients[0];
      break;
    case 'Bounce':
      if (!event.bounce) throw Error('SES_BOUNCE_REQUIRED');
      kind =
        event.bounce.bounceType === 'Permanent'
          ? 'HARD_BOUNCE'
          : event.bounce.bounceType === 'Transient'
            ? 'TRANSIENT_BOUNCE'
            : 'UNDETERMINED_BOUNCE';
      occurredAt = event.bounce.timestamp;
      affected = event.bounce.bouncedRecipients[0]?.emailAddress;
      break;
    case 'Complaint':
      if (!event.complaint) throw Error('SES_COMPLAINT_REQUIRED');
      kind = 'COMPLAINT';
      occurredAt = event.complaint.timestamp;
      affected = event.complaint.complainedRecipients[0]?.emailAddress;
      break;
  }
  if (!recipient || affected !== recipient) throw Error('SES_RECIPIENT_BINDING_MISMATCH');
  return {
    sendId,
    providerMessageId: mail.messageId,
    recipientDigest: createHash('sha256').update(recipient, 'utf8').digest('hex'),
    kind,
    occurredAt,
  };
}
export class SesFeedbackVerifier {
  readonly profile: SesFeedbackProfile;
  private readonly certificates = new Map<string, { certificate: X509Certificate; expiresAt: number }>();
  private inFlight = 0;
  constructor(profile: SesFeedbackProfile) {
    this.profile = validateSesProfile(profile);
  }
  async verify(body: Buffer, now = new Date()): Promise<VerifiedSesReceipt> {
    if (!Buffer.isBuffer(body) || body.length > sesFeedbackBodyLimit) throw Error('INVALID_SNS_BODY');
    const envelope = envelopeSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)));
    const signedAt = Date.parse(envelope.Timestamp),
      time = now.getTime();
    // Persisted deduplication is authoritative; allow delayed provider retries, not unlimited replay.
    if (
      envelope.TopicArn !== this.profile.topicArn ||
      signedAt > time + 300000 ||
      signedAt < time - 28 * 86400000
    )
      throw Error('SNS_TOPIC_OR_TIME_DENIED');
    const url = snsCertificateUrl(envelope.SigningCertURL, this.profile.region);
    let certificate = this.certificates.get(url.href)?.certificate;
    if (!certificate || (this.certificates.get(url.href)?.expiresAt ?? 0) <= time) {
      if (this.inFlight >= 4) throw new SesFeedbackDependencyError();
      this.inFlight++;
      try {
        let pem: string;
        try {
          pem = await fetchSnsCertificate(url);
        } catch {
          throw new SesFeedbackDependencyError();
        }
        certificate = new X509Certificate(pem);
      } finally {
        this.inFlight--;
      }
      if (this.certificates.size >= 16) this.certificates.delete(this.certificates.keys().next().value ?? '');
      this.certificates.set(url.href, { certificate, expiresAt: time + 3600000 });
    }
    if (
      certificate.publicKey.asymmetricKeyType !== 'rsa' ||
      (certificate.publicKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048 ||
      Date.parse(certificate.validFrom) > signedAt ||
      Date.parse(certificate.validTo) < time
    )
      throw Error('SNS_CERTIFICATE_INVALID');
    const signature = Buffer.from(envelope.Signature, 'base64');
    if (
      signature.toString('base64') !== envelope.Signature ||
      !verify('RSA-SHA256', snsNotificationSigningBytes(envelope), certificate.publicKey, signature)
    )
      throw Error('SNS_SIGNATURE_INVALID');
    const feedback = parseSesFeedback(envelope.Message, this.profile);
    if (Date.parse(feedback.occurredAt) > signedAt + 300000) throw Error('SES_EVENT_TIME_INVALID');
    return {
      ...feedback,
      profileId: this.profile.id,
      topicArn: envelope.TopicArn,
      snsMessageId: envelope.MessageId,
      bodyDigest: createHash('sha256').update(body).digest('hex'),
      contentDigest: createHash('sha256').update(snsNotificationSigningBytes(envelope)).digest('hex'),
      certificateDigest: createHash('sha256').update(certificate.raw).digest('hex'),
      signedAt: envelope.Timestamp,
    };
  }
}
