import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { type Database, withPrincipal } from '../../../packages/db/src/client.ts';
import { sqlState } from '../../../packages/db/src/errors.ts';
import { type ProofProjection, proofBadge, publicProof } from '../../../packages/domain/src/public-proof.ts';
import { ApiError, requireScope, requireSession, requireStepUp } from './auth.ts';
import { jsonSchema, termsSchema, uuid } from './schemas.ts';
import { audit, getIdentity, idempotent, readAgreement } from './server.ts';

const slugSchema = z.string().regex(/^[A-Za-z0-9_-]{32}$/);
const input = z.strictObject({
  label: z.string().trim().min(3).max(80),
  scopeSummary: z.string().trim().min(20).max(600),
  exclusions: z.array(z.string().trim().min(3).max(300)).min(1).max(30),
  allowedOrigins: z.array(z.string().url().max(300)).min(1).max(10),
  termsDigest: z.string().regex(/^[a-f0-9]{64}$/),
  publishFinancialReference: z.literal(true),
  noPrivateContentAcknowledged: z.literal(true),
});
export function publicProofPath(method: string, path: string) {
  return method === 'GET' && /^\/api\/v1\/public-proofs\/[A-Za-z0-9_-]{32}(?:\/badge.svg)?$/.test(path);
}
export function installPublicProofRoutes(app: FastifyInstance, db: Database) {
  app.get('/api/v1/agreements/:id/public-proof', async (request) => {
    const identity = getIdentity(request),
      id = uuid.parse((request.params as { id: string }).id);
    requireScope(identity, 'agreements:read');
    return withPrincipal(db, identity.userId, async (tx) => {
      await readAgreement(tx, id, identity);
      const rows = await tx.$queryRawUnsafe<Array<Record<string, unknown>>>(
        'SELECT id,slug,label,scope_summary AS "scopeSummary",exclusions,allowed_origins AS "allowedOrigins",state,revision,consented_at AS "consentedAt" FROM public_proofs WHERE agreement_id=$1::uuid ORDER BY consented_at DESC LIMIT 1',
        id,
      );
      return { publication: rows[0] ?? null };
    });
  });
  app.post(
    '/api/v1/agreements/:id/public-proof',
    { schema: { body: jsonSchema(input) } },
    async (request) => {
      const identity = getIdentity(request),
        id = uuid.parse((request.params as { id: string }).id),
        body = input.parse(request.body);
      requireSession(identity);
      requireStepUp(identity);
      const origins = body.allowedOrigins.map((value) => {
        const url = new URL(value);
        if (url.protocol !== 'https:' || url.origin !== value || url.username || url.password)
          throw new ApiError(400, 'INVALID_ORIGIN', 'Use exact HTTPS origins without paths or credentials');
        return url.origin;
      });
      return withPrincipal(db, identity.userId, async (tx) => {
        const a = await readAgreement(tx, id, identity, true);
        const roles = await tx.$queryRawUnsafe<Array<{ role: string }>>(
          'SELECT eb.role($1::uuid) AS role',
          a.customer_id,
        );
        if (roles[0]?.role !== 'customer_owner')
          throw new ApiError(
            403,
            'CUSTOMER_CONSENT_REQUIRED',
            'Only the current customer owner may consent to publication',
          );
        if (a.terms_digest !== body.termsDigest)
          throw new ApiError(409, 'TERMS_CHANGED', 'Consent must bind the exact terms digest');
        const accepted = termsSchema.parse(a.terms);
        if (accepted.scope.exclusions.some((value) => !body.exclusions.includes(value)))
          throw new ApiError(
            409,
            'MANDATORY_EXCLUSIONS_REQUIRED',
            'Public descriptions cannot omit accepted exclusions. If an exclusion is private, do not publish this agreement.',
          );
        return idempotent(tx, request, identity, async () => {
          const existing = await tx.$queryRawUnsafe<Array<{ id: string }>>(
            "SELECT id FROM public_proofs WHERE agreement_id=$1::uuid AND state='PUBLISHED'",
            id,
          );
          if (existing.length)
            throw new ApiError(
              409,
              'PUBLICATION_EXISTS',
              'Publication is immutable; revoke it to remove visibility. A new terms version needs new consent.',
            );
          const slug = randomBytes(24).toString('base64url');
          await tx.$executeRawUnsafe(
            'INSERT INTO public_proofs(agreement_id,slug,terms_digest,label,scope_summary,exclusions,allowed_origins,consented_by) VALUES($1::uuid,$2,$3,$4,$5,$6::text[],$7::text[],$8::uuid)',
            id,
            slug,
            body.termsDigest,
            body.label,
            body.scopeSummary,
            body.exclusions,
            [...new Set(origins)],
            identity.userId,
          );
          await audit(tx, a.customer_id, 'public_proof.consented', id, {
            slug,
            termsDigest: body.termsDigest,
          });
          return { slug, state: 'PUBLISHED' };
        });
      });
    },
  );
  app.delete('/api/v1/agreements/:id/public-proof', async (request, reply) => {
    const identity = getIdentity(request),
      id = uuid.parse((request.params as { id: string }).id);
    requireSession(identity);
    requireStepUp(identity);
    await withPrincipal(db, identity.userId, async (tx) => {
      const a = await readAgreement(tx, id, identity, true);
      const rows = await tx.$queryRawUnsafe<Array<{ role: string }>>(
        'SELECT eb.role($1::uuid) AS role',
        a.customer_id,
      );
      if (rows[0]?.role !== 'customer_owner')
        throw new ApiError(
          403,
          'CUSTOMER_CONSENT_REQUIRED',
          'Only the current customer owner may revoke publication',
        );
      await tx.$executeRawUnsafe(
        "UPDATE public_proofs SET state='REVOKED',revoked_at=now(),revision=revision+1 WHERE agreement_id=$1::uuid AND state='PUBLISHED'",
        id,
      );
      await audit(tx, a.customer_id, 'public_proof.revoked', id);
    });
    return reply.code(204).send();
  });
  for (const badge of [false, true])
    app.get(
      '/api/v1/public-proofs/:slug' + (badge ? '/badge.svg' : ''),
      { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
      async (request, reply) => {
        const slug = slugSchema.parse((request.params as { slug: string }).slug);
        reply.header('cache-control', 'no-store, max-age=0');
        const rows = await db
          .$queryRawUnsafe<Array<{ value: ProofProjection | null }>>(
            'SELECT eb.public_proof_v2($1) AS value',
            slug,
          )
          .catch((error: unknown) => {
            if (['42883', '42501'].includes(sqlState(error) ?? ''))
              throw new ApiError(
                503,
                'PUBLIC_EVIDENCE_SCHEMA_UNAVAILABLE',
                'Versioned evidence schema is unavailable; no current protection assertion is made',
              );
            throw error;
          });
        const value = rows[0]?.value;
        if (!value) throw new ApiError(404, 'NOT_FOUND', 'Public proof not found');
        let origin = request.headers.origin;
        const referer = request.headers.referer;
        if (!origin && referer) {
          try {
            origin = new URL(referer).origin;
          } catch {
            origin = undefined;
          }
        }
        if (origin && !value.allowedOrigins.includes(origin))
          throw new ApiError(403, 'EMBED_ORIGIN_DENIED', 'This origin is not approved for this public proof');
        if (badge && !origin)
          throw new ApiError(
            403,
            'EMBED_ORIGIN_REQUIRED',
            'Badge requests must identify an approved embedding origin',
          );
        if (request.headers.origin && origin) reply.header('access-control-allow-origin', origin);
        reply
          .header('vary', 'Origin, Referer')
          .header('cache-control', 'no-store, max-age=0')
          .header('x-robots-tag', 'noindex, noarchive');
        const proof = publicProof(value);
        return badge ? reply.type('image/svg+xml').send(proofBadge(proof)) : proof;
      },
    );
}
