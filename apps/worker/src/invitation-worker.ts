import { randomInt } from 'node:crypto';
import { type Database, withPrincipal } from '../../../packages/db/src/client.ts';
import type { CredentialVault } from '../../../packages/integrations/src/credential-vault.ts';
import type { InvitationSender } from '../../../packages/integrations/src/invitation-mail.ts';

type Delivery = {
  id: string;
  invitationId: string;
  organizationId: string;
  ciphertext: string;
  version: number;
  attempt: number;
  email: string;
  organizationName: string;
  role: string;
  expiresAt: Date;
};
export async function dispatchInvitationDeliveries(
  db: Database,
  vault: CredentialVault,
  sender: InvitationSender,
) {
  const candidates = await db.$queryRaw<
    Array<{ id: string; requested_by: string }>
  >`SELECT * FROM eb.pending_invitation_deliveries()`;
  let delivered = 0,
    failed = 0;
  for (const candidate of candidates) {
    const delivery = await withPrincipal(db, candidate.requested_by, async (tx) => {
      const rows = await tx.$queryRaw<
        Delivery[]
      >`UPDATE invitation_deliveries d SET state='RUNNING',attempts=d.attempts+1,lease_until=now()+interval '60 seconds' FROM invitations i,organizations o WHERE d.id=${candidate.id}::uuid AND d.state='PENDING' AND d.attempts<5 AND i.id=d.invitation_id AND i.state='PENDING' AND i.expires_at>now() AND o.id=d.organization_id RETURNING d.id,i.id AS "invitationId",d.organization_id AS "organizationId",d.token_ciphertext AS ciphertext,d.key_version AS version,d.attempts AS attempt,i.email,o.name AS "organizationName",i.role,i.expires_at AS "expiresAt"`;
      return rows[0];
    });
    if (!delivery) continue;
    let outcome: 'DELIVERED' | 'FAILED' = 'FAILED',
      messageId: string | null = null;
    try {
      const bytes = await vault.open(delivery.ciphertext, {
        organizationId: delivery.organizationId,
        resourceId: delivery.invitationId,
        purpose: 'invitation-v1',
        version: delivery.version,
      });
      try {
        const result = await sender.send({
          ...delivery,
          id: delivery.invitationId,
          token: Buffer.from(bytes).toString('utf8'),
        });
        messageId = result.messageId;
        outcome = 'DELIVERED';
        delivered++;
      } finally {
        bytes.fill(0);
      }
    } catch {
      failed++;
    }
    await withPrincipal(db, candidate.requested_by, async (tx) => {
      const next = new Date(Date.now() + Math.min(3600000, 2 ** delivery.attempt * 1000) + randomInt(1000));
      const updated =
        await tx.$executeRaw`UPDATE invitation_deliveries SET state=${outcome === 'DELIVERED' ? 'DELIVERED' : delivery.attempt >= 5 ? 'FAILED' : 'PENDING'},lease_until=NULL,available_at=${next},last_error=${outcome === 'FAILED' ? 'MAIL_DELIVERY_FAILED' : null},provider_message_id=${messageId},delivered_at=${outcome === 'DELIVERED' ? new Date() : null},token_ciphertext=CASE WHEN ${outcome === 'DELIVERED'} THEN NULL ELSE token_ciphertext END WHERE id=${delivery.id}::uuid AND state='RUNNING' AND attempts=${delivery.attempt}`;
      if (updated)
        await tx.$executeRaw`INSERT INTO invitation_delivery_attempts(delivery_id,organization_id,attempt,outcome,error_code) VALUES(${delivery.id}::uuid,${delivery.organizationId}::uuid,${delivery.attempt},${outcome},${outcome === 'FAILED' ? 'MAIL_DELIVERY_FAILED' : null})`;
    });
  }
  return { candidates: candidates.length, delivered, failed };
}
