import { timingSafeEqual } from 'node:crypto';
import Fastify from 'fastify';
import sanitizeHtml from 'sanitize-html';
import { z } from 'zod';
import { type OpenRecoveryPackage, sha256 } from '../../../packages/crypto/src/recovery-package.js';
import { canRead, type RecoveryObject } from '../../../packages/domain/src/recovery.js';
import { sanitizeRecoveryHtml } from '../../../packages/integrations/src/bookstack.js';

export const CustomerIdentitySchema = z
  .array(
    z.strictObject({
      username: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
      principal: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/),
      tokenSha256: z.string().regex(/^[a-f0-9]{64}$/),
      disabled: z.boolean(),
    }),
  )
  .min(1)
  .max(1000);
export type CustomerIdentity = z.infer<typeof CustomerIdentitySchema>[number];
const escapeHtml = (text: string): string =>
  text.replace(
    /[&<>"']/g,
    (value) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[value] ?? value,
  );
const objectPath = (id: string): string => `/objects/${encodeURIComponent(id)}`;

/** Standalone read-only customer service; customer auth config is consulted on EVERY request. */
export function createRecoveryReader(options: {
  recovery: OpenRecoveryPackage;
  identities: () => Promise<CustomerIdentity[]>;
}) {
  const app = Fastify({ logger: false, bodyLimit: 1024, requestTimeout: 10_000, trustProxy: false });
  const principals = new WeakMap<object, string>();
  const failedAttempts = new Map<string, { count: number; until: number }>();
  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header(
      'Content-Security-Policy',
      "default-src 'none'; img-src 'self'; style-src 'none'; script-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    reply.header('Cross-Origin-Resource-Policy', 'same-origin');
    const limit = failedAttempts.get(request.ip);
    if (limit && limit.until > Date.now() && limit.count >= 10)
      return reply.code(429).send({ error: 'TOO_MANY_ATTEMPTS' });
    const authorization = request.headers.authorization ?? '';
    let username = '';
    let token = '';
    if (authorization.startsWith('Basic ') && authorization.length < 512) {
      const decoded = Buffer.from(authorization.slice(6), 'base64').toString('utf8');
      const separator = decoded.indexOf(':');
      if (separator >= 0) {
        username = decoded.slice(0, separator);
        token = decoded.slice(separator + 1);
      }
    }
    let identities: CustomerIdentity[];
    try {
      identities = CustomerIdentitySchema.parse(await options.identities());
    } catch {
      // Never expose a customer filesystem path, parser input or token-store contents.
      // A missing/malformed store cannot become an anonymous/public recovery mode.
      return reply.code(503).send({ error: 'AUTH_UNAVAILABLE' });
    }
    const identity = identities.find((item) => item.username === username && !item.disabled);
    const expected = Buffer.from(identity?.tokenSha256 ?? '0'.repeat(64), 'hex');
    const matches = timingSafeEqual(Buffer.from(sha256(token), 'hex'), expected);
    if (!identity || !matches || token.length < 43) {
      // Bound memory even under a distributed attack. Limits supplement customer reverse-proxy policy.
      if (failedAttempts.size >= 10_000) failedAttempts.clear();
      failedAttempts.set(request.ip, {
        count: limit && limit.until > Date.now() ? limit.count + 1 : 1,
        until: Date.now() + 60_000,
      });
      reply.header('WWW-Authenticate', 'Basic realm="Customer recovery", charset="UTF-8"');
      return reply.code(401).send({ error: 'AUTHENTICATION_REQUIRED' });
    }
    failedAttempts.delete(request.ip);
    principals.set(request, identity.principal);
  });
  const visible = (request: object): RecoveryObject[] =>
    options.recovery.manifest.objects.filter((object) => canRead(object, principals.get(request) ?? ''));
  app.get('/', async (request, reply) => {
    const items = visible(request).filter((object) => object.type === 'book' || object.type === 'page');
    return reply
      .type('text/html; charset=utf-8')
      .send(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Customer recovery library</title></head><body><main><h1>Customer recovery library</h1><p>Read-only customer-held artifact. Source completeness is limited to the declared scope and observations.</p><form action="/search"><label for="q">Search permitted pages</label> <input id="q" name="q" maxlength="200"><button>Search</button></form><p><a href="/report">Verification report</a></p><ul>${items.map((object) => `<li><a href="${objectPath(object.id)}">${escapeHtml(object.title)}</a> (${escapeHtml(object.type)})</li>`).join('')}</ul></main></body></html>`,
      );
  });
  app.get('/search', async (request, reply) => {
    const query = z
      .object({ q: z.string().min(1).max(200), offset: z.coerce.number().int().min(0).max(2000).default(0) })
      .safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: 'INVALID_QUERY' });
    const matches: { id: string; title: string; snippet: string }[] = [];
    for (const object of visible(request)) {
      if (object.type !== 'page') continue;
      const text = sanitizeHtml((await options.recovery.readObject(object.id)).toString('utf8'), {
        allowedTags: [],
        allowedAttributes: {},
      });
      const index = `${object.title} ${text}`
        .toLocaleLowerCase('en')
        .indexOf(query.data.q.toLocaleLowerCase('en'));
      if (index >= 0)
        matches.push({
          id: object.id,
          title: object.title,
          snippet: text.slice(
            Math.max(0, index - object.title.length - 60),
            Math.max(0, index - object.title.length - 60) + 200,
          ),
        });
    }
    return reply.send({
      data: matches.slice(query.data.offset, query.data.offset + 50),
      total: matches.length,
      offset: query.data.offset,
    });
  });
  app.get('/report', async (request, reply) => {
    const manifest = options.recovery.manifest;
    return reply.send({
      format: 'exitbond-local-reader-report-v1',
      result: Date.now() >= Date.parse(manifest.expiresAt) ? 'EXPIRED' : 'PASSED_WITH_WARNINGS',
      verifier: 'customer-independent-reader',
      manifestDigest: options.recovery.manifestDigest,
      visibleObjects: visible(request).length,
      observedEnd: manifest.observedEnd,
      snapshotAgeSeconds: Math.max(0, Math.floor((Date.now() - Date.parse(manifest.observedEnd)) / 1000)),
      expiresAt: manifest.expiresAt,
      checks: [
        'manifest-schema',
        'trusted-manifest-digest',
        'all-declared-object-hashes-and-sizes',
        'relationships',
        'declared-grant-and-denial-evidence',
        'request-principal-authorization',
      ],
      limitations: [
        'Local artifact verification is not independent proof of source completeness.',
        'This runtime report is unsigned; managed report signing is a separate release gate.',
        'Live source and AWS revocation drills are not attested by this report.',
      ],
      exclusions: manifest.exclusions,
    });
  });
  app.get('/objects/:id', async (request, reply) => {
    const params = z.object({ id: z.string().max(128) }).safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'NOT_FOUND' });
    const object = visible(request).find((item) => item.id === params.data.id);
    if (!object) return reply.code(404).send({ error: 'NOT_FOUND' });
    const bytes = await options.recovery.readObject(object.id);
    if (object.type === 'page') {
      const allowed = visible(request);
      const safeLinks = new Map(allowed.map((item) => [objectPath(item.id), item.id]));
      const content = sanitizeRecoveryHtml(bytes.toString('utf8'), safeLinks);
      const relatives = allowed.filter((item) => item.parentId === object.id || item.id === object.parentId);
      return reply
        .type('text/html; charset=utf-8')
        .send(
          `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(object.title)}</title></head><body><main><nav><a href="/">Library</a></nav><h1>${escapeHtml(object.title)}</h1><article>${content}</article><h2>Related content</h2><ul>${relatives.map((item) => `<li><a href="${objectPath(item.id)}">${escapeHtml(item.title)}</a></li>`).join('')}</ul></main></body></html>`,
        );
    }
    if (object.type === 'book' || object.type === 'chapter')
      return reply.send({
        id: object.id,
        title: object.title,
        parentId: object.parentId,
        children: visible(request)
          .filter((item) => item.parentId === object.id)
          .map((item) => ({ id: item.id, title: item.title, type: item.type })),
      });
    if (object.type === 'attachment')
      reply.header('Content-Disposition', `attachment; filename="attachment-${object.sourceId}.bin"`);
    return reply.type(object.contentType).send(bytes);
  });
  app.setErrorHandler((_error, _request, reply) => reply.code(500).send({ error: 'RECOVERY_UNAVAILABLE' }));
  return app;
}
