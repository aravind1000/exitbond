import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import sanitizeHtml from 'sanitize-html';
import { z } from 'zod';
import { sha256 } from '../../crypto/src/recovery-package.js';
import {
  assertManifestStructure,
  canonicalJson,
  RECOVERY_LIMITS,
  type RecoveryManifest,
  type RecoveryObject,
} from '../../domain/src/recovery.js';
import type { BookStackResponse, BookStackTransport } from './bookstack-transport.js';

const entitySchema = z
  .object({
    id: z.number().int().positive(),
    name: z.string().min(1).max(255),
    updated_at: z.string().max(64),
    book_id: z.number().int().positive().optional(),
    chapter_id: z.number().int().nonnegative().nullable().optional(),
    uploaded_to: z.number().int().positive().optional(),
  })
  .passthrough();
type Entity = z.infer<typeof entitySchema>;
export interface RecoveryScope {
  agreementId: string;
  customerOrganizationId: string;
  version: number;
  bookIds: number[];
  pageIds: number[];
  requiredObjectIds: string[];
  mappings: Record<string, string[]>;
  probes: { principal: string; token: string }[];
  recipientFingerprints: string[];
  expiresAt: string;
}
export interface BookStackExport {
  manifest: RecoveryManifest;
  objects: Map<string, Uint8Array>;
}
export interface BookStackObjectSink {
  put(id: string, content: Uint8Array, digest: string, signal?: AbortSignal): Promise<void>;
}
export const RecoveryScopeSchema = z.strictObject({
  agreementId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/),
  customerOrganizationId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/),
  version: z.number().int().positive(),
  bookIds: z.array(z.number().int().positive()).min(1).max(100),
  pageIds: z.array(z.number().int().positive()).min(1).max(1000),
  requiredObjectIds: z
    .array(z.string().regex(/^(book|chapter|page|attachment|image):[1-9][0-9]*$/))
    .min(1)
    .max(2000),
  mappings: z.record(
    z.string().regex(/^(book|chapter|page|attachment|image):[1-9][0-9]*$/),
    z
      .array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/))
      .min(1)
      .max(100),
  ),
  probes: z
    .array(
      z.strictObject({
        principal: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/),
        token: z
          .string()
          .min(1)
          .max(512)
          .regex(/^[^\r\n]+$/),
      }),
    )
    .min(2)
    .max(100),
  recipientFingerprints: z
    .array(z.string().regex(/^[a-f0-9]{64}$/))
    .min(1)
    .max(10),
  expiresAt: z.iso.datetime(),
});

export function sanitizeRecoveryHtml(html: string, assetLinks: Map<string, string> = new Map()): string {
  return sanitizeHtml(html, {
    allowedTags: [
      'p',
      'div',
      'span',
      'h1',
      'h2',
      'h3',
      'h4',
      'ul',
      'ol',
      'li',
      'strong',
      'em',
      'b',
      'i',
      'table',
      'thead',
      'tbody',
      'tr',
      'th',
      'td',
      'blockquote',
      'pre',
      'code',
      'br',
      'hr',
      'a',
      'img',
    ],
    allowedAttributes: {
      a: ['href'],
      img: ['src', 'alt'],
      th: ['colspan', 'rowspan'],
      td: ['colspan', 'rowspan'],
    },
    allowedSchemes: [],
    allowProtocolRelative: false,
    transformTags: {
      a: (_tag, attributes) => {
        const attribs: Record<string, string> = {};
        const assetId = assetLinks.get(attributes.href ?? '');
        if (assetId) attribs.href = `/objects/${encodeURIComponent(assetId)}`;
        return { tagName: 'a', attribs };
      },
      img: (_tag, attributes) => {
        const attribs: Record<string, string> = { alt: '[Unavailable or external image]' };
        const assetId = assetLinks.get(attributes.src ?? '');
        if (assetId) {
          attribs.src = `/objects/${encodeURIComponent(assetId)}`;
          attribs.alt = attributes.alt ?? '';
        }
        return { tagName: 'img', attribs };
      },
    },
  });
}

export class BookStackConnector {
  private token: string;
  constructor(
    private readonly transport: BookStackTransport,
    token: string,
    private readonly wait: (ms: number, signal?: AbortSignal) => Promise<unknown> = (ms, signal) =>
      delay(ms, undefined, { signal }),
  ) {
    this.token = token;
  }
  rotateCredential(token: string): void {
    if (!token || /[\r\n]/.test(token)) throw new Error('INVALID_CREDENTIAL');
    this.token = token;
  }
  disconnect(): void {
    this.token = '';
  }

  private async get(
    path: string,
    token = this.token,
    signal?: AbortSignal,
    allowDenied = false,
  ): Promise<BookStackResponse> {
    if (!token) throw new Error('SOURCE_DISCONNECTED');
    for (let attempt = 0; attempt < 4; attempt++) {
      signal?.throwIfAborted();
      const response = await this.transport.get(path, token, signal);
      if (response.status === 200 || (allowDenied && (response.status === 403 || response.status === 404)))
        return response;
      if (response.status === 401 || response.status === 403) throw new Error('SOURCE_ACCESS_REVOKED');
      if ((response.status === 429 || response.status >= 500) && attempt < 3) {
        const retryAfter = Number(response.headers['retry-after'] ?? 0);
        await this.wait(
          Math.min(10_000, Math.max(250 * 2 ** attempt, Number.isFinite(retryAfter) ? retryAfter * 1000 : 0)),
          signal,
        );
        continue;
      }
      throw new Error(`SOURCE_HTTP_${response.status}`);
    }
    throw new Error('SOURCE_RETRY_LIMIT');
  }
  private async json(path: string, signal?: AbortSignal): Promise<unknown> {
    const response = await this.get(path, this.token, signal);
    if (response.body.byteLength > 24 * 1024 * 1024) throw new Error('SOURCE_BODY_TOO_LARGE');
    return JSON.parse(Buffer.from(response.body).toString('utf8'));
  }
  async health(signal?: AbortSignal): Promise<{ version: string; instance_id: string }> {
    return z
      .object({ version: z.literal('v26.05.5'), instance_id: z.string().min(1).max(128) })
      .parse(await this.json('/api/system', signal));
  }
  private async list(kind: string, field: string, id: number, signal?: AbortSignal): Promise<Entity[]> {
    const rows: Entity[] = [];
    let expectedTotal: number | undefined;
    for (let offset = 0; offset <= RECOVERY_LIMITS.objects; offset += 100) {
      const query = new URLSearchParams({
        count: '100',
        offset: String(offset),
        sort: '+id',
        [`filter[${field}]`]: String(id),
      });
      const result = z
        .object({
          data: z.array(entitySchema).max(100),
          total: z.number().int().nonnegative().max(RECOVERY_LIMITS.objects),
        })
        .parse(await this.json(`/api/${kind}?${query}`, signal));
      if (expectedTotal !== undefined && expectedTotal !== result.total) throw new Error('PAGINATION_DRIFT');
      expectedTotal = result.total;
      if (result.data.some((row) => row[field] !== id)) throw new Error('SOURCE_FILTER_VIOLATION');
      if (!result.data.length && rows.length < result.total) throw new Error('TRUNCATED_INVENTORY');
      rows.push(...result.data);
      if (new Set(rows.map((row) => row.id)).size !== rows.length) throw new Error('DUPLICATE_INVENTORY');
      if (rows.length === result.total) return rows;
      if (rows.length > result.total) throw new Error('INVENTORY_OVERFLOW');
    }
    throw new Error('INVENTORY_LIMIT');
  }

  async exportScope(
    scope: RecoveryScope,
    signal?: AbortSignal,
    sink?: BookStackObjectSink,
  ): Promise<BookStackExport> {
    scope = RecoveryScopeSchema.parse(scope);
    const observedStart = new Date().toISOString();
    if (
      !scope.bookIds.length ||
      !scope.pageIds.length ||
      scope.bookIds.length > 100 ||
      scope.pageIds.length > 1000 ||
      new Set(scope.pageIds).size !== scope.pageIds.length ||
      new Set(scope.bookIds).size !== scope.bookIds.length
    )
      throw new Error('INVALID_APPROVED_SCOPE');
    if (
      scope.probes.length < 2 ||
      new Set(scope.probes.map((probe) => probe.principal)).size !== scope.probes.length
    )
      throw new Error('DISTINCT_PERMISSION_PROBES_REQUIRED');
    const system = await this.health(signal);
    const validateProbeCredentials = async (): Promise<void> => {
      // BookStack returns 403 for expired tokens or loss of API permission too.
      // Establish valid API access independently before accepting object denial.
      for (const probe of scope.probes) {
        const response = await this.get('/api/books?count=1&offset=0', probe.token, signal);
        z.object({ data: z.array(z.unknown()).max(1), total: z.number().int().nonnegative() }).parse(
          JSON.parse(Buffer.from(response.body).toString('utf8')),
        );
      }
    };
    await validateProbeCredentials();
    const objects = new Map<string, Uint8Array>();
    const records: RecoveryObject[] = [];
    const permissionOverrides = new Map<string, NonNullable<RecoveryObject['sourcePermissionOverrides']>>();
    const fingerprints = new Map<string, string>();
    const snapshots: { kind: string; field: string; id: number; digest: string }[] = [];
    const links = new Map<string, string>();
    let totalBytes = 0;
    const observedList = async (kind: string, field: string, id: number): Promise<Entity[]> => {
      const rows = await this.list(kind, field, id, signal);
      snapshots.push({ kind, field, id, digest: sha256(canonicalJson(rows)) });
      return rows;
    };
    const add = async (
      type: RecoveryObject['type'],
      row: Entity,
      path: string,
      parentId: string | null,
      body: Uint8Array,
      contentType: RecoveryObject['contentType'],
    ): Promise<void> => {
      const id = `${type}:${row.id}`;
      const allowedPrincipals = scope.mappings[id];
      if (!allowedPrincipals?.length) throw new Error('UNMAPPABLE_PERMISSION');
      totalBytes += body.byteLength;
      if (
        body.byteLength > RECOVERY_LIMITS.objectBytes ||
        totalBytes > RECOVERY_LIMITS.totalBytes ||
        records.length >= RECOVERY_LIMITS.objects
      )
        throw new Error('EXPORT_SIZE_LIMIT');
      const permissionEvidence: RecoveryObject['permissionEvidence'] = [];
      for (const probe of scope.probes) {
        const response = await this.get(path, probe.token, signal, true);
        const granted = response.status === 200;
        if (granted !== allowedPrincipals.includes(probe.principal))
          throw new Error('PERMISSION_PROBE_MISMATCH');
        permissionEvidence.push({
          principal: probe.principal,
          granted,
          observedAt: new Date().toISOString(),
        });
      }
      if (sink) await sink.put(id, body, sha256(body), signal);
      else objects.set(id, body);
      const overrides = permissionOverrides.get(id);
      records.push({
        id,
        type,
        sourceId: row.id,
        title: row.name,
        parentId,
        sourceUpdatedAt: row.updated_at,
        sha256: sha256(body),
        bytes: body.byteLength,
        contentType,
        allowedPrincipals,
        permissionEvidence,
        ...(overrides ? { sourcePermissionOverrides: overrides } : {}),
      });
    };
    const readEntity = async (type: 'book' | 'chapter' | 'page', id: number): Promise<Entity> => {
      const path = `/api/${type === 'chapter' ? 'chapters' : `${type}s`}/${id}`;
      const row = entitySchema.parse(await this.json(path, signal));
      if (row.id !== id) throw new Error('SOURCE_ID_MISMATCH');
      if (type !== 'book' && !scope.bookIds.includes(row.book_id ?? -1))
        throw new Error('OUT_OF_SCOPE_OBJECT');
      if (type === 'page' && !scope.pageIds.includes(row.id)) throw new Error('OUT_OF_SCOPE_OBJECT');
      const permissions = await this.json(`/api/content-permissions/${type}/${id}`, signal);
      const acl = z
        .object({
          owner: z.object({ id: z.number().int().positive() }).nullish(),
          role_permissions: z
            .array(
              z.object({
                role_id: z.number().int().positive(),
                view: z.boolean(),
                create: z.boolean(),
                update: z.boolean(),
                delete: z.boolean(),
              }),
            )
            .max(1000),
          fallback_permissions: z.object({
            inheriting: z.boolean(),
            view: z.boolean().nullish(),
            create: z.boolean().nullish(),
            update: z.boolean().nullish(),
            delete: z.boolean().nullish(),
          }),
        })
        .parse(permissions);
      permissionOverrides.set(`${type}:${id}`, {
        ownerId: acl.owner?.id ?? null,
        roles: acl.role_permissions.map((role) => ({
          roleId: role.role_id,
          view: role.view,
          create: role.create,
          update: role.update,
          delete: role.delete,
        })),
        fallback: {
          inheriting: acl.fallback_permissions.inheriting,
          view: acl.fallback_permissions.view ?? null,
          create: acl.fallback_permissions.create ?? null,
          update: acl.fallback_permissions.update ?? null,
          delete: acl.fallback_permissions.delete ?? null,
        },
      });
      fingerprints.set(path, sha256(canonicalJson(row)));
      fingerprints.set(`/api/content-permissions/${type}/${id}`, sha256(canonicalJson(permissions)));
      if (type === 'page' && /\{\{@/.test(String(row.raw_html ?? '')))
        throw new Error('UNSUPPORTED_PAGE_INCLUDE');
      return row;
    };
    for (const bookId of scope.bookIds) {
      const book = await readEntity('book', bookId);
      await add(
        'book',
        book,
        `/api/books/${bookId}`,
        null,
        Buffer.from(canonicalJson({ title: book.name, sourceUpdatedAt: book.updated_at })),
        'application/json',
      );
      const chapterRows = await observedList('chapters', 'book_id', bookId);
      const pages = (await observedList('pages', 'book_id', bookId)).filter((page) =>
        scope.pageIds.includes(page.id),
      );
      const neededChapters = new Set(
        pages.map((page) => page.chapter_id).filter((id): id is number => typeof id === 'number' && id > 0),
      );
      for (const id of neededChapters) {
        if (!chapterRows.some((chapter) => chapter.id === id)) throw new Error('MISSING_PARENT');
        const chapter = await readEntity('chapter', id);
        await add(
          'chapter',
          chapter,
          `/api/chapters/${id}`,
          `book:${bookId}`,
          Buffer.from(canonicalJson({ title: chapter.name, sourceUpdatedAt: chapter.updated_at })),
          'application/json',
        );
      }
      for (const inventoryPage of pages) {
        const page = await readEntity('page', inventoryPage.id);
        const pageId = `page:${page.id}`;
        const attachments = await observedList('attachments', 'uploaded_to', page.id);
        const images = await observedList('image-gallery', 'uploaded_to', page.id);
        // Add the page after its assets so HTML can be rewritten, while structural validation occurs at publication.
        for (const attachment of attachments) {
          const path = `/api/attachments/${attachment.id}`;
          const data = entitySchema
            .extend({ content: z.string().max(24 * 1024 * 1024), external: z.boolean() })
            .parse(await this.json(path, signal));
          if (data.id !== attachment.id || data.uploaded_to !== page.id)
            throw new Error('OUT_OF_SCOPE_ATTACHMENT');
          if (data.external) throw new Error('UNSUPPORTED_EXTERNAL_ATTACHMENT');
          if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data.content))
            throw new Error('INVALID_ATTACHMENT_ENCODING');
          await add(
            'attachment',
            attachment,
            path,
            pageId,
            Buffer.from(data.content, 'base64'),
            'application/octet-stream',
          );
          fingerprints.set(path, sha256(canonicalJson(data)));
        }
        for (const image of images) {
          const path = `/api/image-gallery/${image.id}/data`;
          const data = await this.get(path, this.token, signal);
          const contentType = data.headers['content-type']?.split(';')[0];
          if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(contentType ?? ''))
            throw new Error('UNSUPPORTED_IMAGE_TYPE');
          await add('image', image, path, pageId, data.body, contentType as RecoveryObject['contentType']);
          if (typeof image.url === 'string') links.set(image.url, `image:${image.id}`);
          const detail = entitySchema.parse(await this.json(`/api/image-gallery/${image.id}`, signal));
          if (detail.id !== image.id || detail.uploaded_to !== page.id) throw new Error('OUT_OF_SCOPE_IMAGE');
          if (typeof detail.thumbs === 'object' && detail.thumbs)
            for (const url of Object.values(detail.thumbs))
              if (typeof url === 'string') links.set(url, `image:${image.id}`);
          fingerprints.set(path, sha256(data.body));
        }
        const html = z.string().max(RECOVERY_LIMITS.objectBytes).parse(page.html);
        sanitizeHtml(html, {
          transformTags: {
            img: (tagName, attribs) => {
              if (!attribs.src || !links.has(attribs.src)) throw new Error('UNMAPPABLE_EMBEDDED_IMAGE');
              const embeddedId = links.get(attribs.src);
              if (records.find((record) => record.id === embeddedId)?.parentId !== pageId)
                throw new Error('UNSUPPORTED_CROSS_PAGE_IMAGE');
              return { tagName, attribs };
            },
          },
        });
        await add(
          'page',
          page,
          `/api/pages/${page.id}`,
          page.chapter_id ? `chapter:${page.chapter_id}` : `book:${bookId}`,
          Buffer.from(sanitizeRecoveryHtml(html, links)),
          'text/html',
        );
      }
    }
    if (scope.pageIds.some((id) => !records.some((record) => record.id === `page:${id}`)))
      throw new Error('MISSING_APPROVED_PAGE');
    for (const snapshot of snapshots)
      if (
        sha256(canonicalJson(await this.list(snapshot.kind, snapshot.field, snapshot.id, signal))) !==
        snapshot.digest
      )
        throw new Error('SOURCE_DRIFT');
    for (const [path, expected] of fingerprints) {
      const actual = path.endsWith('/data')
        ? sha256((await this.get(path, this.token, signal)).body)
        : sha256(canonicalJson(await this.json(path, signal)));
      if (actual !== expected) throw new Error('SOURCE_DRIFT');
    }
    // Re-probe all effective grants and denials: role edits may not update content timestamps.
    for (const record of records) {
      const kind = record.type === 'image' ? 'image-gallery' : `${record.type}s`;
      const path = `/api/${kind}/${record.sourceId}${record.type === 'image' ? '/data' : ''}`;
      for (const probe of scope.probes) {
        const result = await this.get(path, probe.token, signal, true);
        if ((result.status === 200) !== record.allowedPrincipals.includes(probe.principal))
          throw new Error('PERMISSION_DRIFT');
      }
    }
    await validateProbeCredentials();
    const manifest = assertManifestStructure({
      format: 'exitbond-recovery-v1',
      snapshotId: randomUUID(),
      agreementId: scope.agreementId,
      customerOrganizationId: scope.customerOrganizationId,
      source: {
        provider: 'bookstack',
        instanceId: system.instance_id,
        version: system.version,
        visibility: 'approved-scope-visible-to-probed-source-users',
      },
      scope: {
        version: scope.version,
        bookIds: scope.bookIds,
        profile: 'explicit-principal-probes-v1',
        requiredObjectIds: scope.requiredObjectIds,
      },
      observedStart,
      observedEnd: new Date().toISOString(),
      expiresAt: scope.expiresAt,
      consistency: 'two-observations-no-change-detected-not-point-in-time',
      encryption: { format: 'age-v1', recipientFingerprints: scope.recipientFingerprints },
      objects: records,
      inventoryTotals: Object.fromEntries(
        ['book', 'chapter', 'page', 'attachment', 'image'].map((type) => [
          type,
          records.filter((record) => record.type === type).length,
        ]),
      ),
      exclusions: [
        'Editing engine, revisions, comments, external attachments, cross-page includes, and arbitrary ACL restoration are excluded.',
      ],
      errors: [],
    });
    return { manifest, objects };
  }
}
