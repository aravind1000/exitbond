import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { type Database, withPrincipal } from '../../../packages/db/src/client.ts';
import {
  parseWebhookSecret,
  validateWebhookDns,
  type WebhookSecretVault,
  webhookEventTypes,
} from '../../../packages/integrations/src/webhooks.ts';
import { ApiError, requireScope, requireStepUp } from './auth.ts';
import { jsonSchema, pagination, uuid } from './schemas.ts';
import { audit, getIdentity, idempotent, permission } from './server.ts';

const input = z
  .object({
    organizationId: uuid,
    url: z.string().max(2048),
    events: z.array(z.enum(webhookEventTypes)).min(1).max(5),
    secret: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  })
  .strict();
const rotate = z
  .object({
    expectedRevision: z.number().int().positive(),
    secret: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    overlapSeconds: z.number().int().min(0).max(3600),
  })
  .strict();
type Endpoint = {
  id: string;
  organizationId: string;
  url: string;
  events: string[];
  state: string;
  keyVersion: number;
  revision: number;
  createdAt: Date;
  revokedAt: Date | null;
};
const columns =
  'id,organization_id AS "organizationId",url,event_types AS events,state,key_version AS "keyVersion",revision,created_at AS "createdAt",revoked_at AS "revokedAt"';
export function installWebhookRoutes(
  app: FastifyInstance,
  db: Database,
  options: { vault?: WebhookSecretVault; validateTarget?: (url: string) => Promise<unknown> } = {},
) {
  const validateTarget = options.validateTarget ?? validateWebhookDns;
  const vault = () => {
    if (!options.vault)
      throw new ApiError(
        503,
        'WEBHOOK_KMS_NOT_CONFIGURED',
        'A managed encryption key is required for webhook secrets',
      );
    return options.vault;
  };
  app.post('/api/v1/webhooks', { schema: { body: jsonSchema(input) } }, async (request) => {
    const identity = getIdentity(request),
      body = input.parse(request.body);
    requireStepUp(identity);
    requireScope(identity, 'webhooks:write', body.organizationId);
    return withPrincipal(db, identity.userId, async (tx) => {
      await permission(tx, identity, body.organizationId, 'key:manage');
      return idempotent(tx, request, identity, async () => {
        const provider = vault();
        try {
          await validateTarget(body.url);
        } catch {
          throw new ApiError(
            400,
            'UNSAFE_WEBHOOK_TARGET',
            'Use a public HTTPS endpoint without credentials, query strings or redirects',
          );
        }
        const id = randomUUID(),
          secret = parseWebhookSecret(body.secret);
        let ciphertext: string;
        try {
          ciphertext = await provider.seal(secret, {
            organizationId: body.organizationId,
            endpointId: id,
            version: 1,
          });
        } finally {
          secret.fill(0);
        }
        const rows = await tx.$queryRawUnsafe<Endpoint[]>(
          'INSERT INTO webhook_endpoints(id,organization_id,created_by,url,event_types,key_ciphertext) VALUES($1::uuid,$2::uuid,$3::uuid,$4,$5::text[],$6) RETURNING ' +
            columns,
          id,
          body.organizationId,
          identity.userId,
          body.url,
          body.events,
          ciphertext,
        );
        await audit(tx, body.organizationId, 'webhook.created', id, { events: body.events });
        return rows[0];
      });
    });
  });
  app.get('/api/v1/webhooks', async (request) => {
    const identity = getIdentity(request),
      query = z.object({ organizationId: uuid, ...pagination.shape }).parse(request.query);
    requireScope(identity, 'webhooks:read', query.organizationId);
    return withPrincipal(db, identity.userId, async (tx) => {
      await permission(tx, identity, query.organizationId, 'key:manage');
      const rows = await tx.$queryRawUnsafe<Endpoint[]>(
        'SELECT ' +
          columns +
          ' FROM webhook_endpoints WHERE organization_id=$1::uuid AND ($2::uuid IS NULL OR id>$2::uuid) ORDER BY id LIMIT $3',
        query.organizationId,
        query.cursor ?? null,
        query.limit + 1,
      );
      return {
        items: rows.slice(0, query.limit),
        nextCursor: rows.length > query.limit ? rows[query.limit - 1]?.id : null,
      };
    });
  });
  app.post('/api/v1/webhooks/:id/rotate', { schema: { body: jsonSchema(rotate) } }, async (request) => {
    const identity = getIdentity(request),
      id = uuid.parse((request.params as { id: string }).id),
      body = rotate.parse(request.body);
    requireStepUp(identity);
    return withPrincipal(db, identity.userId, async (tx) => {
      const rows = await tx.$queryRawUnsafe<Endpoint[]>(
          'SELECT ' + columns + ' FROM webhook_endpoints WHERE id=$1::uuid FOR UPDATE',
          id,
        ),
        endpoint = rows[0];
      if (!endpoint) throw new ApiError(404, 'NOT_FOUND', 'Webhook not found');
      requireScope(identity, 'webhooks:write', endpoint.organizationId);
      await permission(tx, identity, endpoint.organizationId, 'key:manage');
      return idempotent(tx, request, identity, async () => {
        if (endpoint.state !== 'ACTIVE' || endpoint.revision !== body.expectedRevision)
          throw new ApiError(409, 'WEBHOOK_CHANGED', 'Refresh the endpoint before rotating its key');
        const secret = parseWebhookSecret(body.secret);
        let ciphertext: string;
        try {
          ciphertext = await vault().seal(secret, {
            organizationId: endpoint.organizationId,
            endpointId: id,
            version: endpoint.keyVersion + 1,
          });
        } finally {
          secret.fill(0);
        }
        const updated = await tx.$queryRawUnsafe<Endpoint[]>(
          "UPDATE webhook_endpoints SET previous_version=key_version,previous_ciphertext=key_ciphertext,previous_valid_until=now()+($3::integer*interval '1 second'),key_version=key_version+1,key_ciphertext=$2,revision=revision+1 WHERE id=$1::uuid RETURNING " +
            columns,
          id,
          ciphertext,
          body.overlapSeconds,
        );
        await audit(tx, endpoint.organizationId, 'webhook.key_rotated', id, {
          version: endpoint.keyVersion + 1,
          overlapSeconds: body.overlapSeconds,
        });
        return updated[0];
      });
    });
  });
  app.delete('/api/v1/webhooks/:id', async (request, reply) => {
    const identity = getIdentity(request),
      id = uuid.parse((request.params as { id: string }).id);
    requireStepUp(identity);
    await withPrincipal(db, identity.userId, async (tx) => {
      const rows = await tx.$queryRawUnsafe<Endpoint[]>(
          'SELECT ' + columns + ' FROM webhook_endpoints WHERE id=$1::uuid FOR UPDATE',
          id,
        ),
        endpoint = rows[0];
      if (!endpoint) throw new ApiError(404, 'NOT_FOUND', 'Webhook not found');
      requireScope(identity, 'webhooks:write', endpoint.organizationId);
      await permission(tx, identity, endpoint.organizationId, 'key:manage');
      if (endpoint.state === 'ACTIVE') {
        await tx.$executeRawUnsafe(
          "UPDATE webhook_endpoints SET state='REVOKED',revoked_at=now(),revision=revision+1 WHERE id=$1::uuid",
          id,
        );
        await audit(tx, endpoint.organizationId, 'webhook.revoked', id);
      }
    });
    return reply.code(204).send();
  });
  app.get('/api/v1/webhooks/:id/deliveries', async (request) => {
    const identity = getIdentity(request),
      id = uuid.parse((request.params as { id: string }).id),
      p = pagination.parse(request.query);
    requireScope(identity, 'webhooks:read');
    return withPrincipal(db, identity.userId, async (tx) => {
      const endpoints = await tx.$queryRawUnsafe<Endpoint[]>(
        'SELECT ' + columns + ' FROM webhook_endpoints WHERE id=$1::uuid',
        id,
      );
      if (!endpoints[0]) throw new ApiError(404, 'NOT_FOUND', 'Webhook not found');
      requireScope(identity, 'webhooks:read', endpoints[0].organizationId);
      await permission(tx, identity, endpoints[0].organizationId, 'key:manage');
      const rows = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        'SELECT id,event_id AS "eventId",state,attempts,cycle_attempts AS "cycleAttempts",replays,available_at AS "availableAt",last_status AS "lastStatus",last_error AS "lastError",delivered_at AS "deliveredAt",created_at AS "createdAt" FROM webhook_deliveries WHERE endpoint_id=$1::uuid AND ($2::uuid IS NULL OR id>$2::uuid) ORDER BY id LIMIT $3',
        id,
        p.cursor ?? null,
        p.limit + 1,
      );
      return {
        items: rows.slice(0, p.limit),
        nextCursor: rows.length > p.limit ? rows[p.limit - 1]?.id : null,
      };
    });
  });
  app.post('/api/v1/webhooks/:id/deliveries/:deliveryId/replay', async (request) => {
    const identity = getIdentity(request),
      params = z.object({ id: uuid, deliveryId: uuid }).parse(request.params);
    requireStepUp(identity);
    return withPrincipal(db, identity.userId, async (tx) => {
      const rows = await tx.$queryRawUnsafe<
        Array<{ id: string; organization_id: string; state: string; replays: number; endpoint_state: string }>
      >(
        'SELECT d.id,d.organization_id,d.state,d.replays,e.state AS endpoint_state FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id=d.endpoint_id WHERE d.id=$1::uuid AND e.id=$2::uuid FOR UPDATE OF d',
        params.deliveryId,
        params.id,
      );
      const row = rows[0];
      if (!row) throw new ApiError(404, 'NOT_FOUND', 'Delivery not found');
      requireScope(identity, 'webhooks:write', row.organization_id);
      await permission(tx, identity, row.organization_id, 'key:manage');
      return idempotent(tx, request, identity, async () => {
        if (row.state !== 'DEAD' || row.replays >= 5 || row.endpoint_state !== 'ACTIVE')
          throw new ApiError(
            409,
            'REPLAY_NOT_PERMITTED',
            'Only a dead delivery on an active endpoint may be replayed, at most five times',
          );
        await tx.$executeRawUnsafe(
          "UPDATE webhook_deliveries SET state='PENDING',cycle_attempts=0,replays=replays+1,available_at=now(),last_error=NULL WHERE id=$1::uuid",
          row.id,
        );
        await audit(tx, row.organization_id, 'webhook.delivery_replayed', row.id);
        return { id: row.id, state: 'PENDING' };
      });
    });
  });
}
