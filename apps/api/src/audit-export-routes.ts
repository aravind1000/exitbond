import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { type Database, withPrincipal } from '../../../packages/db/src/client.ts';
import {
  AUDIT_EXPORT_MAX_ROWS,
  AUDIT_EXPORT_PAGE_DATA_BYTES,
  AUDIT_EXPORT_RESPONSE_BYTES,
  AUDIT_EXPORT_ROW_BYTES,
  type AuditExportEvent,
  type AuditExportPage,
  auditPageCsv,
  parseAuditExportPage,
  readAuditCursor,
} from '../../../packages/domain/src/audit-export.ts';
import { ApiError, requireScope } from './auth.ts';
import { jsonSchema, uuid } from './schemas.ts';
import { audit, getIdentity, permission } from './server.ts';

const queryInput = z.strictObject({
  organizationId: uuid,
  cursor: z
    .string()
    .min(1)
    .max(320)
    .regex(/^[A-Za-z0-9_-]+$/)
    .optional(),
  limit: z.coerce.number().int().min(1).max(AUDIT_EXPORT_MAX_ROWS).default(25),
  format: z.enum(['json', 'csv']).default('json'),
});
const eventSchema = z.strictObject({
  sequence: z.string(),
  actorId: uuid.nullable(),
  action: z.string(),
  targetId: z.string(),
  details: z.unknown(),
  occurredAt: z.string(),
  previousDigest: z.string(),
  digest: z.string(),
});
const pageSchema = z.strictObject({
  format: z.literal('exitbond-audit-page-v1'),
  organizationId: uuid,
  generatedAt: z.string(),
  timezone: z.literal('UTC'),
  ordering: z.literal('SEQUENCE_ASC'),
  afterSequence: z.string(),
  throughSequence: z.string(),
  requestedLimit: z.number(),
  items: z.array(eventSchema),
  pageCursor: z.string(),
  nextCursor: z.string().nullable(),
  completeness: z.literal('PAGE_ONLY_NOT_AN_INDEPENDENT_AUDIT_PROOF'),
});
function decodeCursor(value: string, organizationId: string) {
  try {
    return readAuditCursor(value, organizationId);
  } catch {
    throw new ApiError(400, 'INVALID_AUDIT_CURSOR', 'Use the cursor returned for this organization');
  }
}

/** Uses existing035 data and permissions. No privileged role, schema mutation, cache or implicit page loop. */
export function installAuditExportRoutes(app: FastifyInstance, db: Database): void {
  app.get(
    '/api/v1/audit/export',
    {
      onRequest: async (_request, reply) => {
        // Applied before validation/authentication, so denial and malformed-input responses are private too.
        reply
          .header('cache-control', 'private, no-store, max-age=0')
          .header('pragma', 'no-cache')
          .header('vary', 'Cookie, Authorization')
          .header('x-content-type-options', 'nosniff');
      },
      onSend: async (_request, reply, payload) => {
        // Includes denials from earlier global hooks, such as the unchanged request limiter.
        reply
          .header('cache-control', 'private, no-store, max-age=0')
          .header('pragma', 'no-cache')
          .header('vary', 'Cookie, Authorization')
          .header('x-content-type-options', 'nosniff');
        return payload;
      },
      schema: {
        querystring: jsonSchema(queryInput),
        description:
          'One private organization audit page. Reauthorize every page. CSV has metadata and spreadsheet formula neutralization; JSON retains original values. Cursor is continuation data, never authorization or a signature.',
        response: {
          200: {
            content: {
              'application/json': { schema: jsonSchema(pageSchema) },
              'text/csv': { schema: { type: 'string' } },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const identity = getIdentity(request);
      const query = queryInput.parse(request.query);
      requireScope(identity, 'audit:read', query.organizationId);
      const continuation = query.cursor ? decodeCursor(query.cursor, query.organizationId) : undefined;
      const page = await withPrincipal(db, identity.userId, async (tx): Promise<AuditExportPage> => {
        await permission(tx, identity, query.organizationId, 'audit:read');
        const [latest] = await tx.$queryRaw<Array<{ sequence: string }>>`
        SELECT e.sequence::text FROM audit_events e WHERE e.organization_id=${query.organizationId}::uuid
        ORDER BY e.sequence DESC LIMIT 1`;
        const through = continuation?.through ?? latest?.sequence ?? '0';
        const after = continuation?.after ?? '0';
        if (BigInt(through) > BigInt(latest?.sequence ?? '0'))
          throw new ApiError(
            409,
            'AUDIT_BOUNDARY_UNAVAILABLE',
            'The requested boundary is unavailable. Refresh this organization.',
          );
        // Large records are rejected explicitly before entering application memory; nothing is silently truncated.
        const rows = await tx.$queryRaw<Array<{ payload: AuditExportEvent | null }>>`
        SELECT CASE WHEN octet_length(row_to_json(e)::text)<=${AUDIT_EXPORT_ROW_BYTES} THEN
          jsonb_build_object('sequence',sequence::text,'actorId',actor_id,'action',action,'targetId',target_id,
            'details',details,'occurredAt',to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
            'previousDigest',previous_digest,'digest',digest) ELSE NULL END AS payload
        FROM audit_events e WHERE organization_id=${query.organizationId}::uuid
          AND sequence>${after}::bigint AND sequence<=${through}::bigint
        ORDER BY sequence LIMIT ${query.limit + 1}`;
        const items: AuditExportEvent[] = [];
        let bytes = 0;
        for (const row of rows.slice(0, query.limit)) {
          if (!row.payload) {
            if (items.length) break;
            throw new ApiError(
              413,
              'AUDIT_EVENT_TOO_LARGE',
              'This event exceeds the bounded export size. No event was skipped; contact support with its preceding cursor.',
            );
          }
          const size = Buffer.byteLength(JSON.stringify(row.payload), 'utf8');
          if (bytes + size > AUDIT_EXPORT_PAGE_DATA_BYTES) break;
          items.push(row.payload);
          bytes += size;
        }
        const last = items.at(-1)?.sequence;
        const nextCursor =
          rows.length > items.length && last
            ? Buffer.from(
                JSON.stringify({ version: 1, organizationId: query.organizationId, after: last, through }),
              ).toString('base64url')
            : null;
        const result: AuditExportPage = {
          format: 'exitbond-audit-page-v1',
          organizationId: query.organizationId,
          generatedAt: new Date().toISOString(),
          timezone: 'UTC',
          ordering: 'SEQUENCE_ASC',
          afterSequence: after,
          throughSequence: through,
          requestedLimit: query.limit,
          items,
          pageCursor: Buffer.from(
            JSON.stringify({ version: 1, organizationId: query.organizationId, after, through }),
          ).toString('base64url'),
          nextCursor,
          completeness: 'PAGE_ONLY_NOT_AN_INDEPENDENT_AUDIT_PROOF',
        };
        parseAuditExportPage(result, query.organizationId, query.cursor, query.limit);
        await audit(tx, query.organizationId, 'audit.export_page.read', query.organizationId, {
          after,
          through,
          returnedCount: items.length,
          format: query.format,
        });
        return result;
      });
      const body = query.format === 'csv' ? auditPageCsv(page) : JSON.stringify(page);
      if (Buffer.byteLength(body, 'utf8') > AUDIT_EXPORT_RESPONSE_BYTES)
        throw new ApiError(
          413,
          'AUDIT_PAGE_TOO_LARGE',
          'Request this page with a smaller limit; no event was skipped.',
        );
      reply
        .header('cache-control', 'private, no-store, max-age=0')
        .header('pragma', 'no-cache')
        .header('vary', 'Cookie, Authorization')
        .header('x-content-type-options', 'nosniff')
        .header('x-audit-through-sequence', page.throughSequence);
      if (page.nextCursor) reply.header('x-audit-next-cursor', page.nextCursor);
      if (query.format === 'csv')
        return reply
          .type('text/csv; charset=utf-8')
          .header(
            'content-disposition',
            `attachment; filename="exitbond-audit-${query.organizationId}-${page.afterSequence}.csv"`,
          )
          .send(body);
      return reply.type('application/json; charset=utf-8').send(body);
    },
  );
}
