import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { type Database, withPrincipal } from '../../../packages/db/src/client.ts';
import { sqlState } from '../../../packages/db/src/errors.ts';
import { ApiError, requireSession, requireStepUp } from './auth.ts';
import type { GeneralNotifications } from './general-notification-reader.ts';
import { jsonSchema, pagination, uuid } from './schemas.ts';
import { audit, getIdentity, idempotent, permission } from './server.ts';

const caseInput = z.strictObject({
  organizationId: uuid,
  subject: z.string().trim().min(5).max(200),
  message: z.string().trim().min(10).max(4000),
});
const messageInput = z.strictObject({ message: z.string().trim().min(1).max(4000) });
export function installSupportRoutes(
  app: FastifyInstance,
  db: Database,
  generalNotifications?: GeneralNotifications,
) {
  app.get('/api/v1/support-cases', async (request) => {
    const identity = getIdentity(request);
    requireSession(identity);
    const p = pagination.extend({ organizationId: uuid.optional() }).parse(request.query);
    return withPrincipal(db, identity.userId, async (tx) => {
      const rows = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        'SELECT id,organization_id AS "organizationId",subject,state,created_at AS "createdAt" FROM support_cases WHERE ($1::uuid IS NULL OR id>$1::uuid) AND ($3::uuid IS NULL OR organization_id=$3::uuid) ORDER BY id LIMIT $2',
        p.cursor ?? null,
        p.limit + 1,
        p.organizationId ?? null,
      );
      return {
        items: rows.slice(0, p.limit),
        nextCursor: rows.length > p.limit ? rows[p.limit - 1]?.id : null,
      };
    });
  });
  app.post('/api/v1/support-cases', { schema: { body: jsonSchema(caseInput) } }, async (request) => {
    const identity = getIdentity(request),
      body = caseInput.parse(request.body);
    requireSession(identity);
    return withPrincipal(db, identity.userId, async (tx) => {
      const membership = await tx.$queryRawUnsafe<Array<{ member: boolean }>>(
        'SELECT eb.member($1::uuid) AS member',
        body.organizationId,
      );
      if (!membership[0]?.member)
        throw new ApiError(403, 'FORBIDDEN', 'Current organization membership required');
      return idempotent(tx, request, identity, async () => {
        const rows = await tx.$queryRawUnsafe<Array<{ id: string }>>(
          'INSERT INTO support_cases(organization_id,submitted_by,email,subject,message) SELECT $1::uuid,$2::uuid,email,$3,$4 FROM users WHERE id=$2::uuid RETURNING id,state,created_at AS "createdAt"',
          body.organizationId,
          identity.userId,
          body.subject,
          body.message,
        );
        if (!rows[0]) throw new ApiError(409, 'ACCOUNT_CHANGED', 'Reload your session');
        await audit(tx, body.organizationId, 'support.case_created', rows[0].id);
        return rows[0];
      });
    });
  });
  app.get('/api/v1/support-cases/:id', async (request) => {
    const identity = getIdentity(request),
      id = uuid.parse((request.params as { id: string }).id);
    requireSession(identity);
    return withPrincipal(db, identity.userId, async (tx) => {
      const rows = await tx.$queryRawUnsafe<Array<Record<string, unknown>>>(
        'SELECT id,organization_id AS "organizationId",subject,message,state,created_at AS "createdAt" FROM support_cases WHERE id=$1::uuid',
        id,
      );
      if (!rows[0]) throw new ApiError(404, 'NOT_FOUND', 'Support case not found');
      await tx.$executeRawUnsafe('SELECT eb.audit_support_access($1::uuid,$2)', id, 'support.case_read');
      const messages = await tx.$queryRawUnsafe<Array<Record<string, unknown> & { id: string }>>(
        'SELECT id,author_id AS "authorId",body,created_at AS "createdAt" FROM support_messages WHERE case_id=$1::uuid ORDER BY created_at,id LIMIT 101',
        id,
      );
      const access = await tx.$queryRawUnsafe<Array<Record<string, unknown>>>(
        'SELECT user_id AS "userId",expires_at AS "expiresAt",revoked_at AS "revokedAt" FROM support_access WHERE case_id=$1::uuid ORDER BY user_id',
        id,
      );
      return {
        ...rows[0],
        messages: messages.slice(0, 100),
        nextMessageCursor: messages.length > 100 ? messages[99]?.id : null,
        messageLimit: 100,
        access,
      };
    });
  });
  app.get('/api/v1/support-cases/:id/messages', async (request) => {
    const identity = getIdentity(request),
      id = uuid.parse((request.params as { id: string }).id),
      p = pagination.parse(request.query);
    requireSession(identity);
    return withPrincipal(db, identity.userId, async (tx) => {
      const cases = await tx.$queryRaw<
        Array<{ id: string }>
      >`SELECT id FROM support_cases WHERE id=${id}::uuid`;
      if (!cases[0]) throw new ApiError(404, 'NOT_FOUND', 'Support case not found');
      const cursor = p.cursor
        ? (
            await tx.$queryRaw<
              Array<{ id: string }>
            >`SELECT id FROM support_messages WHERE id=${p.cursor}::uuid AND case_id=${id}::uuid`
          )[0]
        : undefined;
      if (p.cursor && !cursor)
        throw new ApiError(400, 'INVALID_CURSOR', 'Message cursor does not belong to this authorized case');
      await tx.$executeRaw`SELECT eb.audit_support_access(${id}::uuid,'support.case_read')`;
      const rows = await tx.$queryRaw<
        Array<{ id: string }>
      >`SELECT id,author_id AS "authorId",body,created_at AS "createdAt" FROM support_messages WHERE case_id=${id}::uuid AND (${p.cursor ?? null}::uuid IS NULL OR (created_at,id)>(SELECT created_at,id FROM support_messages WHERE id=${p.cursor ?? null}::uuid AND case_id=${id}::uuid)) ORDER BY created_at,id LIMIT ${p.limit + 1}`;
      return {
        items: rows.slice(0, p.limit),
        nextCursor: rows.length > p.limit ? rows[p.limit - 1]?.id : null,
      };
    });
  });
  app.post(
    '/api/v1/support-cases/:id/messages',
    { schema: { body: jsonSchema(messageInput) } },
    async (request) => {
      const identity = getIdentity(request),
        id = uuid.parse((request.params as { id: string }).id),
        body = messageInput.parse(request.body);
      requireSession(identity);
      return withPrincipal(db, identity.userId, async (tx) =>
        idempotent(tx, request, identity, async () => {
          const cases = await tx.$queryRawUnsafe<Array<{ state: string; organization_id: string | null }>>(
            'SELECT state,organization_id FROM support_cases WHERE id=$1::uuid FOR UPDATE',
            id,
          );
          if (!cases[0]) throw new ApiError(404, 'NOT_FOUND', 'Support case not found');
          if (cases[0].state === 'CLOSED')
            throw new ApiError(409, 'CASE_CLOSED', 'Reopen the case before replying');
          const rows = await tx.$queryRawUnsafe<Array<Record<string, unknown>>>(
            'INSERT INTO support_messages(case_id,author_id,body) VALUES($1::uuid,$2::uuid,$3) RETURNING id,created_at AS "createdAt"',
            id,
            identity.userId,
            body.message,
          );
          return rows[0];
        }),
      );
    },
  );
  app.post('/api/v1/support-cases/:id/state', async (request) => {
    const identity = getIdentity(request),
      id = uuid.parse((request.params as { id: string }).id),
      body = z.strictObject({ state: z.enum(['OPEN', 'IN_PROGRESS', 'CLOSED']) }).parse(request.body);
    requireSession(identity);
    return withPrincipal(db, identity.userId, async (tx) =>
      idempotent(tx, request, identity, async () => {
        const rows = await tx.$queryRawUnsafe<Array<{ id: string }>>(
          'UPDATE support_cases SET state=$2 WHERE id=$1::uuid RETURNING id,state',
          id,
          body.state,
        );
        if (!rows.length) throw new ApiError(404, 'NOT_FOUND', 'Support case not found');
        return rows[0];
      }),
    );
  });
  app.post('/api/v1/support-cases/:id/access', async (request) => {
    const identity = getIdentity(request),
      id = uuid.parse((request.params as { id: string }).id),
      body = z
        .strictObject({ staffUserId: uuid, expiresAt: z.iso.datetime(), revoke: z.boolean() })
        .parse(request.body);
    requireSession(identity);
    requireStepUp(identity);
    try {
      return await withPrincipal(db, identity.userId, async (tx) =>
        idempotent(tx, request, identity, async () => {
          const rows = await tx.$queryRawUnsafe<Array<{ organization_id: string | null }>>(
            'SELECT organization_id FROM support_cases WHERE id=$1::uuid',
            id,
          );
          if (!rows[0]?.organization_id)
            throw new ApiError(404, 'NOT_FOUND', 'Organization support case not found');
          await permission(tx, identity, rows[0].organization_id, 'organization:manage');
          await tx.$executeRawUnsafe(
            'SELECT eb.grant_case_support($1::uuid,$2::uuid,$3::timestamptz,$4)',
            id,
            body.staffUserId,
            body.expiresAt,
            body.revoke,
          );
          return { caseId: id, revoked: body.revoke };
        }),
      );
    } catch (error) {
      if (sqlState(error) === 'P0001')
        throw new ApiError(
          403,
          'SUPPORT_GRANT_DENIED',
          'An organization owner, a current controlled support operator and a grant of at most seven days are required',
        );
      throw error;
    }
  });
  app.get('/api/v1/notifications', async (request) => {
    const identity = getIdentity(request);
    requireSession(identity);
    const p = pagination.parse(request.query);
    return withPrincipal(db, identity.userId, async (tx) => {
      const rows = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        'SELECT id,category,resource_type AS "resourceType",resource_id AS "resourceId",message_key AS "messageKey",created_at AS "createdAt",read_at AS "readAt" FROM user_notifications WHERE ($1::uuid IS NULL OR id>$1::uuid) ORDER BY id LIMIT $2',
        p.cursor ?? null,
        p.limit + 1,
      );
      return {
        items: rows.slice(0, p.limit),
        nextCursor: rows.length > p.limit ? rows[p.limit - 1]?.id : null,
      };
    });
  });
  app.post('/api/v1/notifications/:id/read', async (request, reply) => {
    const identity = getIdentity(request),
      id = uuid.parse((request.params as { id: string }).id);
    requireSession(identity);
    await withPrincipal(db, identity.userId, (tx) =>
      tx.$executeRawUnsafe(
        'UPDATE user_notifications SET read_at=coalesce(read_at,now()) WHERE id=$1::uuid',
        id,
      ),
    );
    return reply.code(204).send();
  });
  app.get('/api/v1/notification-preferences', async (request) => {
    const identity = getIdentity(request);
    requireSession(identity);
    return withPrincipal(db, identity.userId, async (tx) => {
      const rows = await tx.$queryRawUnsafe<Array<Record<string, unknown>>>(
        'SELECT optional_email AS "optionalEmail",recovery_reminders AS "recoveryReminders" FROM notification_preferences WHERE user_id=$1::uuid',
        identity.userId,
      );
      return {
        ...(rows[0] ?? { optionalEmail: false, recoveryReminders: true }),
        mandatorySecurityAndLegalNotices: true,
        emailDelivery:
          generalNotifications?.database === db
            ? 'GENERAL_NOTIFICATIONS_AVAILABLE_SEE_DELIVERY_HISTORY'
            : 'NOT_IMPLEMENTED_GENERAL_NOTIFICATION_EMAIL',
      };
    });
  });
  app.post('/api/v1/notification-preferences', async (request) => {
    const identity = getIdentity(request),
      body = z
        .strictObject({ optionalEmail: z.boolean(), recoveryReminders: z.boolean() })
        .parse(request.body);
    requireSession(identity);
    return withPrincipal(db, identity.userId, async (tx) => {
      await tx.$executeRawUnsafe(
        'INSERT INTO notification_preferences(user_id,optional_email,recovery_reminders) VALUES($1::uuid,$2,$3) ON CONFLICT(user_id) DO UPDATE SET optional_email=excluded.optional_email,recovery_reminders=excluded.recovery_reminders,updated_at=now()',
        identity.userId,
        body.optionalEmail,
        body.recoveryReminders,
      );
      return { ...body, mandatorySecurityAndLegalNotices: true };
    });
  });
  app.get('/api/v1/organizations/:id/lifecycle', async (request) => {
    const identity = getIdentity(request),
      id = uuid.parse((request.params as { id: string }).id);
    requireSession(identity);
    return withPrincipal(db, identity.userId, async (tx) => {
      await permission(tx, identity, id, 'organization:manage');
      const rows = await tx.$queryRawUnsafe<Array<Record<string, unknown>>>(
        'SELECT state,revision,reason,changed_at AS "changedAt" FROM organization_lifecycle WHERE organization_id=$1::uuid',
        id,
      );
      const holds = await tx.$queryRawUnsafe<Array<Record<string, unknown>>>(
        'SELECT id,reference,reason,placed_at AS "placedAt",released_at AS "releasedAt" FROM legal_holds WHERE organization_id=$1::uuid ORDER BY placed_at DESC LIMIT 100',
        id,
      );
      return {
        lifecycle: rows[0] ?? { state: 'ACTIVE', revision: 0 },
        legalHolds: holds,
        independentArtifactsUnchanged: true,
        financialObligationsUnchanged: true,
      };
    });
  });
  app.post('/api/v1/organizations/:id/lifecycle', async (request) => {
    const identity = getIdentity(request),
      id = uuid.parse((request.params as { id: string }).id),
      body = z
        .strictObject({
          state: z.enum(['ACTIVE', 'NEW_ENROLLMENT_SUSPENDED', 'OFFBOARDING_REQUESTED']),
          expectedRevision: z.number().int().nonnegative(),
          reason: z.string().trim().min(10).max(1000),
        })
        .parse(request.body);
    requireSession(identity);
    requireStepUp(identity);
    return withPrincipal(db, identity.userId, async (tx) => {
      await permission(tx, identity, id, 'organization:manage');
      return idempotent(tx, request, identity, async () => {
        await tx.$executeRawUnsafe(
          'SELECT pg_advisory_xact_lock(hashtextextended($1,0))',
          `organization-lifecycle:${id}`,
        );
        const rows = await tx.$queryRawUnsafe<Array<{ revision: number }>>(
          'SELECT revision FROM organization_lifecycle WHERE organization_id=$1::uuid FOR UPDATE',
          id,
        );
        if ((rows[0]?.revision ?? 0) !== body.expectedRevision)
          throw new ApiError(409, 'REVISION_CONFLICT', 'Reload lifecycle state');
        await tx.$executeRawUnsafe(
          'INSERT INTO organization_lifecycle(organization_id,state,reason,changed_by) VALUES($1::uuid,$2,$3,$4::uuid) ON CONFLICT(organization_id) DO UPDATE SET state=excluded.state,reason=excluded.reason,changed_by=excluded.changed_by,revision=organization_lifecycle.revision+1,changed_at=now()',
          id,
          body.state,
          body.reason,
          identity.userId,
        );
        await audit(tx, id, 'organization.lifecycle_changed', id, { state: body.state, reason: body.reason });
        return {
          state: body.state,
          revision: body.expectedRevision + 1,
          financialObligationsUnchanged: true,
          independentArtifactsUnchanged: true,
        };
      });
    });
  });
  app.post('/api/v1/organizations/:id/privacy-requests', async (request) => {
    const identity = getIdentity(request),
      id = uuid.parse((request.params as { id: string }).id),
      body = z
        .strictObject({
          kind: z.enum(['DATA_EXPORT', 'DELETION_REVIEW', 'OFFBOARDING']),
          reason: z.string().trim().min(10).max(1000),
        })
        .parse(request.body);
    requireSession(identity);
    requireStepUp(identity);
    return withPrincipal(db, identity.userId, async (tx) => {
      await permission(tx, identity, id, 'organization:manage');
      return idempotent(tx, request, identity, async () => {
        const rows = await tx.$queryRawUnsafe<Array<Record<string, unknown>>>(
          'INSERT INTO privacy_requests(organization_id,requested_by,kind,reason) VALUES($1::uuid,$2::uuid,$3,$4) RETURNING id,kind,state,created_at AS "createdAt"',
          id,
          identity.userId,
          body.kind,
          body.reason,
        );
        await audit(tx, id, 'privacy.requested', String(rows[0]?.id), { kind: body.kind });
        return {
          ...rows[0],
          notice:
            'Request recorded, not fulfilled. Active obligations, legal holds, customer-owned artifacts and immutable ledger history are preserved.',
        };
      });
    });
  });
}
