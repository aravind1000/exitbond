import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { type Database, withPrincipal } from '../../../packages/db/src/client.ts';
import { sqlState } from '../../../packages/db/src/errors.ts';
import type { CredentialVault } from '../../../packages/integrations/src/credential-vault.ts';
import { ApiError, digest, requireSession, requireStepUp } from './auth.ts';
import { jsonSchema, uuid } from './schemas.ts';
import { getIdentity, idempotent, permission } from './server.ts';

const invite = z
  .object({
    email: z.email().max(250),
    role: z.enum(['vendor_admin', 'vendor_operator', 'customer_member']),
    expiresHours: z.number().int().min(1).max(168).default(72),
  })
  .strict();
const mutation = z
  .object({
    role: z.enum(['vendor_admin', 'vendor_operator', 'customer_member']).optional(),
    revoke: z.boolean().default(false),
  })
  .strict()
  .refine((value) => value.revoke || value.role !== undefined);
async function databaseRule<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (sqlState(error) === 'P0001')
      throw new ApiError(
        409,
        'LIFECYCLE_RULE',
        'The current identity, membership, expiry or ownership state does not permit this transition',
      );
    throw error;
  }
}
export async function installOrganizationRoutes(
  app: FastifyInstance,
  db: Database,
  invitationVault?: CredentialVault,
) {
  app.get('/api/v1/organizations/:id/members', async (request) => {
    const identity = getIdentity(request);
    requireSession(identity);
    const org = uuid.parse((request.params as { id: string }).id);
    return withPrincipal(db, identity.userId, async (tx) => {
      await permission(tx, identity, org, 'organization:manage');
      return {
        items:
          await tx.$queryRaw`SELECT user_id AS "userId",role,revoked_at AS "revokedAt" FROM memberships WHERE organization_id=${org}::uuid ORDER BY user_id LIMIT 100`,
        nextCursor: null,
      };
    });
  });
  app.get('/api/v1/organizations/:id/invitations', async (request) => {
    const identity = getIdentity(request);
    requireSession(identity);
    const org = uuid.parse((request.params as { id: string }).id);
    return withPrincipal(db, identity.userId, async (tx) => {
      await permission(tx, identity, org, 'organization:manage');
      return {
        items:
          await tx.$queryRaw`SELECT id,email,role,CASE WHEN state='PENDING' AND expires_at<=now() THEN 'EXPIRED' ELSE state END AS state,expires_at AS "expiresAt",created_at AS "createdAt" FROM invitations WHERE organization_id=${org}::uuid ORDER BY created_at DESC LIMIT 100`,
        nextCursor: null,
      };
    });
  });
  app.post(
    '/api/v1/organizations/:id/invitations',
    { schema: { body: jsonSchema(invite) } },
    async (request) => {
      const identity = getIdentity(request);
      requireStepUp(identity);
      const org = uuid.parse((request.params as { id: string }).id),
        body = invite.parse(request.body);
      return databaseRule(() =>
        withPrincipal(db, identity.userId, async (tx) => {
          await permission(tx, identity, org, 'organization:manage');
          const token = randomBytes(32).toString('base64url'),
            expiresAt = new Date(Date.now() + body.expiresHours * 3600000);
          const rows = await tx.$queryRaw<
            Array<{ id: string }>
          >`SELECT eb.invite_member(${org}::uuid,${body.email},${body.role},${digest(token)},${expiresAt}) AS id`;
          const id = rows[0]!.id;
          if (invitationVault) {
            const secret = Buffer.from(token);
            let ciphertext: string;
            try {
              ciphertext = await invitationVault.seal(secret, {
                organizationId: org,
                resourceId: id,
                purpose: 'invitation-v1',
                version: 1,
              });
            } finally {
              secret.fill(0);
            }
            await tx.$executeRaw`INSERT INTO invitation_deliveries(invitation_id,organization_id,requested_by,token_ciphertext) VALUES(${id}::uuid,${org}::uuid,${identity.userId}::uuid,${ciphertext})`;
          }
          return {
            id,
            organizationId: org,
            email: body.email,
            role: body.role,
            state: 'PENDING',
            expiresAt,
            token,
            delivery: invitationVault ? 'QUEUED' : 'MANUAL_SECURE_SHARE_REQUIRED',
          };
        }),
      );
    },
  );
  app.get('/api/v1/organizations/:id/invitation-deliveries', async (request) => {
    const identity = getIdentity(request);
    requireSession(identity);
    const org = uuid.parse((request.params as { id: string }).id);
    return withPrincipal(db, identity.userId, async (tx) => {
      await permission(tx, identity, org, 'organization:manage');
      return {
        items:
          await tx.$queryRaw`SELECT id,invitation_id AS "invitationId",state,attempts,last_error AS "lastError",delivered_at AS "deliveredAt",created_at AS "createdAt" FROM invitation_deliveries WHERE organization_id=${org}::uuid ORDER BY created_at DESC LIMIT 100`,
        nextCursor: null,
      };
    });
  });
  app.post(
    '/api/v1/invitations/accept',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['token'],
          properties: { token: { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' } },
        },
      },
    },
    async (request) => {
      const identity = getIdentity(request);
      requireStepUp(identity);
      const token = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).parse(request.body).token;
      return databaseRule(() =>
        withPrincipal(db, identity.userId, async (tx) => {
          const rows = await tx.$queryRaw<
            Array<{ organizationId: string }>
          >`SELECT eb.accept_invitation(${digest(token)}) AS "organizationId"`;
          return { ...rows[0], state: 'ACCEPTED' };
        }),
      );
    },
  );
  app.delete('/api/v1/invitations/:id', async (request, reply) => {
    const identity = getIdentity(request);
    requireStepUp(identity);
    const id = uuid.parse((request.params as { id: string }).id);
    await databaseRule(() =>
      withPrincipal(db, identity.userId, (tx) => tx.$executeRaw`SELECT eb.revoke_invitation(${id}::uuid)`),
    );
    return reply.code(204).send();
  });
  app.patch(
    '/api/v1/organizations/:id/members/:userId',
    { schema: { body: jsonSchema(mutation) } },
    async (request, reply) => {
      const identity = getIdentity(request);
      requireStepUp(identity);
      const params = z.object({ id: uuid, userId: uuid }).parse(request.params),
        body = mutation.parse(request.body);
      await databaseRule(() =>
        withPrincipal(
          db,
          identity.userId,
          (tx) =>
            tx.$executeRaw`SELECT eb.change_member(${params.id}::uuid,${params.userId}::uuid,${body.role ?? null},${body.revoke})`,
        ),
      );
      return reply.code(204).send();
    },
  );
  app.get('/api/v1/ownership-transfers', async (request) => {
    const identity = getIdentity(request);
    requireSession(identity);
    return withPrincipal(db, identity.userId, async (tx) => ({
      items:
        await tx.$queryRaw`SELECT id,organization_id AS "organizationId",from_user_id AS "fromUserId",to_user_id AS "toUserId",CASE WHEN state='PENDING' AND expires_at<=now() THEN 'EXPIRED' ELSE state END AS state,expires_at AS "expiresAt" FROM ownership_transfers ORDER BY created_at DESC LIMIT 100`,
      nextCursor: null,
    }));
  });
  app.post(
    '/api/v1/organizations/:id/ownership-transfers',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['userId'],
          properties: { userId: { type: 'string', format: 'uuid' } },
        },
      },
    },
    async (request) => {
      const identity = getIdentity(request);
      requireStepUp(identity);
      const org = uuid.parse((request.params as { id: string }).id),
        target = z.object({ userId: uuid }).parse(request.body).userId;
      return databaseRule(() =>
        withPrincipal(db, identity.userId, (tx) =>
          idempotent(tx, request, identity, async () => {
            const rows = await tx.$queryRaw<
              Array<{ id: string }>
            >`SELECT eb.request_ownership_transfer(${org}::uuid,${target}::uuid) AS id`;
            return { ...rows[0], organizationId: org, toUserId: target, state: 'PENDING' };
          }),
        ),
      );
    },
  );
  app.post('/api/v1/ownership-transfers/:id/accept', async (request) => {
    const identity = getIdentity(request);
    requireStepUp(identity);
    const id = uuid.parse((request.params as { id: string }).id);
    return databaseRule(() =>
      withPrincipal(db, identity.userId, (tx) =>
        idempotent(tx, request, identity, async () => {
          const rows = await tx.$queryRaw<
            Array<{ organizationId: string }>
          >`SELECT eb.accept_ownership_transfer(${id}::uuid) AS "organizationId"`;
          return { ...rows[0], state: 'ACCEPTED' };
        }),
      ),
    );
  });
  app.post(
    '/api/v1/account/deletion-request',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['confirmation'],
          properties: { confirmation: { const: 'REVOKE_ACCESS_AND_REQUEST_DELETION' } },
        },
      },
    },
    async (request) => {
      const identity = getIdentity(request);
      requireStepUp(identity);
      return databaseRule(() =>
        withPrincipal(db, identity.userId, async (tx) => {
          const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT eb.request_account_deletion() AS id`;
          return {
            ...rows[0],
            state: 'ACCESS_REVOKED_PENDING_RETENTION_REVIEW',
            retained:
              'Existing agreements, reserves, claim records and customer-owned recovery artifacts are preserved. Retention and legal-hold review is required before erasure.',
          };
        }),
      );
    },
  );
}
