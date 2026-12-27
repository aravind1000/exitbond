import nodemailer from 'nodemailer';
import { z } from 'zod';
export interface InvitationMail {
  id: string;
  email: string;
  organizationName: string;
  role: string;
  token: string;
  expiresAt: Date;
}
export interface InvitationSender {
  readonly mode: 'LOCAL_CAPTURE' | 'PROVIDER';
  send(mail: InvitationMail): Promise<{ messageId: string }>;
}
const safe = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
export function invitationTemplate(mail: InvitationMail) {
  z.email().parse(mail.email);
  if (
    !/^[A-Za-z0-9_-]{43}$/.test(mail.token) ||
    /[\r\n]/.test(mail.organizationName) ||
    mail.organizationName.length > 160
  )
    throw new Error('INVALID_INVITATION');
  const expiry = mail.expiresAt.toISOString(),
    text = `You were invited to ${mail.organizationName} as ${mail.role}.\n\nSign in to your independently verified ExitBond account, open Organization invitations, and paste this single-use token:\n${mail.token}\n\nExpires: ${expiry}. Only the verified recipient email can accept. This invitation grants organization access, not wallet spending authority. If unexpected, ignore it or contact your organization administrator.`;
  return {
    subject: 'ExitBond organization invitation',
    text,
    html: `<h1>Organization invitation</h1><p>You were invited to <strong>${safe(mail.organizationName)}</strong> as ${safe(mail.role)}.</p><p>Sign in to your verified ExitBond account and paste this single-use token in Organization invitations:</p><p><code>${mail.token}</code></p><p>Expires: ${expiry}. Only the verified recipient email can accept. This does not authorize wallet spending.</p><p>If unexpected, ignore this invitation or contact your organization administrator.</p>`,
  };
}
/** Cannot be pointed at an external SMTP server. Production delivery is explicitly separate. */
export function mailpitInvitationSender(environment: string): InvitationSender {
  if (!['development', 'test'].includes(environment)) throw new Error('MAILPIT_IS_NOT_A_PRODUCTION_PROVIDER');
  const transport = nodemailer.createTransport({
    host: '127.0.0.1',
    port: 1025,
    secure: false,
    ignoreTLS: true,
    connectionTimeout: 3000,
    greetingTimeout: 3000,
    socketTimeout: 5000,
    disableFileAccess: true,
    disableUrlAccess: true,
    logger: false,
    debug: false,
  });
  return {
    mode: 'LOCAL_CAPTURE',
    async send(mail) {
      const messageId = `<invitation-${mail.id}@exitbond.invalid>`;
      const result = await transport.sendMail({
        ...invitationTemplate(mail),
        from: 'ExitBond Local <no-reply@exitbond.invalid>',
        to: mail.email,
        messageId,
        disableFileAccess: true,
        disableUrlAccess: true,
      });
      if (result.rejected.length || result.accepted.length !== 1)
        throw new Error('MAIL_RECIPIENT_NOT_ACCEPTED');
      return { messageId };
    },
  };
}
