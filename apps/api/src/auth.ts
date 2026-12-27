import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createRemoteJWKSet, type JWTPayload, jwtVerify } from 'jose';
import type { Database, Transaction } from '../../../packages/db/src/client.ts';
import { withPrincipal } from '../../../packages/db/src/client.ts';
import {
  type RequestedAssurance,
  recentMfa,
  requestedAssurance,
  validateIdentityAssurance,
} from '../../../packages/domain/src/identity-assurance.ts';
import { createHttpLogPrivacy } from '../../../packages/integrations/src/http-log-privacy.ts';
import {
  OIDC_FORM_POST_MAX_BYTES,
  OidcFormPostError,
  oidcFormPostFlowCookie,
  parseOidcFormPost,
  validateOidcFormPostTransport,
} from '../../../packages/integrations/src/oidc-form-post.ts';
export const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const random = () => randomBytes(32).toString('base64url');
export class ApiError extends Error {
  constructor(
    public statusCode: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}
export interface Identity {
  userId: string;
  method: 'session' | 'apiKey';
  sessionId?: string;
  csrfToken?: string;
  idpSid?: string;
  authTime?: Date;
  mfa: boolean;
  keyId?: string;
  organizationId?: string;
  scopes?: string[];
}
export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  webOrigin: string;
  local: boolean;
}
/** Validated provider claims, never fields supplied by a callback request. */
export type VerifiedEmailAssertion = Readonly<{
  userId: string;
  subject: string;
  email: string;
  issuer: string;
  sid: string;
}>;
/** Optional reviewed-schema capability; failure rolls back the new identity/session. */
export type VerifiedEmailRecorder = (tx: Transaction, assertion: VerifiedEmailAssertion) => Promise<void>;
declare module 'fastify' {
  interface FastifyRequest {
    identity: Identity | null;
  }
}
export async function authenticate(request: FastifyRequest, db: Database): Promise<Identity> {
  const bearer = request.headers.authorization;
  const session = request.cookies.eb_session;
  if (bearer && session)
    throw new ApiError(400, 'AMBIGUOUS_AUTH', 'Use either session or API key authentication');
  if (bearer) {
    if (!/^Bearer ebk_[A-Za-z0-9_-]{43}$/.test(bearer))
      throw new ApiError(401, 'UNAUTHORIZED', 'Authentication required');
    const keys = await db.$queryRaw<
      Array<{ key_id: string; user_id: string; organization_id: string; scopes: string[] }>
    >`SELECT * FROM eb.lookup_key(${digest(bearer.slice(7))})`;
    const key = keys[0];
    if (!key) throw new ApiError(401, 'UNAUTHORIZED', 'Authentication required');
    return {
      userId: key.user_id,
      method: 'apiKey',
      mfa: false,
      keyId: key.key_id,
      organizationId: key.organization_id,
      scopes: key.scopes,
    };
  }
  if (!session || !/^[A-Za-z0-9_-]{43}$/.test(session))
    throw new ApiError(401, 'UNAUTHORIZED', 'Authentication required');
  const sessions = await db.$queryRaw<
    Array<{
      session_id: string;
      user_id: string;
      csrf_token: string;
      idp_sid: string;
      auth_time: Date;
      mfa: boolean;
    }>
  >`SELECT * FROM eb.lookup_session(${digest(session)})`;
  const s = sessions[0];
  if (!s) throw new ApiError(401, 'UNAUTHORIZED', 'Authentication required');
  return {
    userId: s.user_id,
    method: 'session',
    sessionId: s.session_id,
    csrfToken: s.csrf_token,
    idpSid: s.idp_sid,
    authTime: s.auth_time,
    mfa: s.mfa,
  };
}
export function requireSession(identity: Identity): void {
  if (identity.method !== 'session')
    throw new ApiError(403, 'SESSION_REQUIRED', 'This action requires an authenticated human session');
}
export function requireStepUp(identity: Identity): void {
  requireSession(identity);
  if (!recentMfa(identity.authTime, identity.mfa))
    throw new ApiError(
      403,
      'STEP_UP_REQUIRED',
      'Sign in again with MFA within ten minutes to perform this action',
    );
}
export function requireScope(identity: Identity, scope: string, organizationId?: string): void {
  if (
    identity.method === 'apiKey' &&
    (!identity.scopes?.includes(scope) ||
      (organizationId !== undefined && identity.organizationId !== organizationId))
  )
    throw new ApiError(403, 'INSUFFICIENT_SCOPE', 'API key does not authorize this operation');
}
export function csrf(request: FastifyRequest, identity: Identity): void {
  if (identity.method === 'apiKey' || ['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return;
  const sent = request.headers['x-csrf-token'];
  const expected = identity.csrfToken;
  if (
    typeof sent !== 'string' ||
    !expected ||
    sent.length !== expected.length ||
    !timingSafeEqual(Buffer.from(sent), Buffer.from(expected))
  )
    throw new ApiError(403, 'CSRF_FAILED', 'Request verification failed');
}
export async function installOidc(
  app: FastifyInstance,
  db: Database,
  config?: OidcConfig,
  recordVerifiedEmail?: VerifiedEmailRecorder,
): Promise<void> {
  const cookie = { httpOnly: true, sameSite: 'lax' as const, path: '/', secure: !config?.local };
  const flowCookie = config ? oidcFormPostFlowCookie(config) : undefined;
  const logPrivacy = createHttpLogPrivacy([]);
  let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;
  if (config) {
    jwks = createRemoteJWKSet(new URL(config.issuer + '/protocol/openid-connect/certs'));
  }
  app.get('/auth/login', async (request, reply) => {
    if (!config || !flowCookie)
      throw new ApiError(503, 'IDENTITY_UNAVAILABLE', 'Identity provider is not configured');
    const state = random(),
      browser = random(),
      nonce = random(),
      verifier = random();
    const query = request.query as { action?: string };
    const expectedAcr = requestedAssurance(query.action);
    await db.$executeRaw`SELECT eb.save_assured_oidc_flow(${digest(state)},${digest(browser)},${nonce},${verifier},${expectedAcr})`;
    const url = new URL(config.issuer + '/protocol/openid-connect/auth');
    url.search = new URLSearchParams({
      client_id: config.clientId,
      response_type: 'code',
      response_mode: 'form_post',
      redirect_uri: config.redirectUri,
      scope: 'openid email profile',
      state,
      nonce,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      acr_values: expectedAcr === '0' ? '1' : expectedAcr,
      max_age: '0',
      prompt: query.action === 'register' ? 'create' : 'login',
      ...(query.action === 'register'
        ? {}
        : { claims: JSON.stringify({ id_token: { acr: { essential: true, values: ['2'] } } }) }),
    }).toString();
    reply.setCookie(flowCookie.name, browser, flowCookie.options).redirect(url.toString());
  });
  app.get('/auth/callback', async () => {
    throw new ApiError(
      405,
      'OIDC_POST_REQUIRED',
      'Restart sign-in at /auth/login; callbacks require the identity provider form POST.',
    );
  });
  await app.register(async (callbackScope) => {
    // This scoped raw parser preserves duplicates and malformed UTF-8. Other form endpoints keep their parser.
    callbackScope.removeContentTypeParser('application/x-www-form-urlencoded');
    callbackScope.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'buffer', bodyLimit: OIDC_FORM_POST_MAX_BYTES },
      (_request, body, done) => done(null, body),
    );
    callbackScope.addHook('onRequest', async (request) => {
      if (!config) throw new ApiError(503, 'IDENTITY_UNAVAILABLE', 'Identity provider is not configured');
      try {
        validateOidcFormPostTransport(
          {
            method: request.method,
            url: request.raw.url ?? '',
            origin: request.headers.origin,
            contentType: request.headers['content-type'],
          },
          config,
        );
      } catch (error) {
        throw new ApiError(
          400,
          error instanceof OidcFormPostError ? error.code : 'OIDC_FORM_POST_FIELDS',
          'Invalid authentication response. Restart at /auth/login.',
        );
      }
    });
    callbackScope.post('/auth/callback', { bodyLimit: OIDC_FORM_POST_MAX_BYTES }, async (request, reply) => {
      if (!config || !jwks || !flowCookie)
        throw new ApiError(503, 'IDENTITY_UNAVAILABLE', 'Identity provider is not configured');
      let formResponse: ReturnType<typeof parseOidcFormPost>;
      try {
        formResponse = parseOidcFormPost(
          {
            method: request.method,
            url: request.raw.url ?? '',
            origin: request.headers.origin,
            contentType: request.headers['content-type'],
            body: request.body as Uint8Array,
          },
          config,
        );
      } catch (error) {
        throw new ApiError(
          400,
          error instanceof OidcFormPostError ? error.code : 'OIDC_FORM_POST_FIELDS',
          'Invalid authentication response. Restart at /auth/login.',
        );
      }
      const browser = request.cookies[flowCookie.name];
      if (!browser || !/^[A-Za-z0-9_-]{43}$/.test(browser))
        throw new ApiError(400, 'OIDC_STATE', 'Invalid authentication response');
      const flows = await db.$queryRaw<
        Array<{ nonce: string; verifier: string; expected_acr: RequestedAssurance; requested_at: Date }>
      >`SELECT * FROM eb.consume_assured_oidc_flow(${digest(formResponse.state)},${digest(browser)})`;
      const flow = flows[0];
      reply.clearCookie(flowCookie.name, flowCookie.options);
      if (!flow) throw new ApiError(400, 'OIDC_STATE', 'Authentication request expired or was already used');
      if (formResponse.kind === 'denied')
        throw new ApiError(
          401,
          'OIDC_PROVIDER_DENIED',
          'The identity provider denied sign-in. Restart at /auth/login.',
        );
      const tokenResponse = await fetch(config.issuer + '/protocol/openid-connect/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: config.clientId,
          client_secret: config.clientSecret,
          redirect_uri: config.redirectUri,
          code: formResponse.code,
          code_verifier: flow.verifier,
        }),
        signal: AbortSignal.timeout(10000),
        redirect: 'error',
      });
      if (!tokenResponse.ok)
        throw new ApiError(401, 'OIDC_EXCHANGE', 'Identity provider rejected the authentication response');
      const tokens = (await tokenResponse.json()) as { id_token?: string };
      if (!tokens.id_token) throw new ApiError(401, 'OIDC_TOKEN', 'Missing identity token');
      let payload: JWTPayload;
      try {
        ({ payload } = await jwtVerify(tokens.id_token, jwks, {
          issuer: config.issuer,
          audience: config.clientId,
          algorithms: ['RS256'],
          requiredClaims: ['sub', 'exp', 'iat', 'nonce', 'auth_time', 'sid'],
        }));
      } catch (error) {
        request.log.warn(
          { event: 'oidc.verification_failed', error: logPrivacy.error(error) },
          'oidc.verification_failed',
        );
        throw new ApiError(401, 'OIDC_TOKEN_INVALID', 'Identity token validation failed');
      }
      if (
        payload.nonce !== flow.nonce ||
        typeof payload.sub !== 'string' ||
        typeof payload.sid !== 'string' ||
        typeof payload.email !== 'string' ||
        payload.email_verified !== true ||
        typeof payload.auth_time !== 'number'
      )
        throw new ApiError(401, 'OIDC_CLAIMS', 'Verified identity claims are required');
      const session = random(),
        csrfToken = random();
      let mfa: boolean;
      try {
        mfa = validateIdentityAssurance({
          expectedAcr: flow.expected_acr,
          requestedAt: flow.requested_at,
          authenticationTime: payload.auth_time,
          acr: payload.acr,
          now: new Date(),
        }).mfa;
      } catch {
        throw new ApiError(
          401,
          'OIDC_ASSURANCE',
          'Fresh multi-factor sign-in is required. Restart at /auth/login; no new session was created.',
        );
      }
      const verified = {
        subject: config.issuer + '|' + payload.sub,
        email: payload.email,
        issuer: config.issuer,
        sid: payload.sid,
      };
      const authenticatedAt = new Date(payload.auth_time * 1000);
      await db.$transaction(
        async (tx) => {
          const rows = await tx.$queryRaw<
            Array<{ user_id: string }>
          >`SELECT eb.establish_assured_session(${verified.subject},${verified.email},${digest(session)},${csrfToken},${verified.sid},${authenticatedAt},${mfa},${request.headers['user-agent'] ?? 'unknown'}) AS user_id`;
          const userId = rows[0]?.user_id;
          if (typeof userId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(userId))
            throw new ApiError(500, 'IDENTITY_SESSION_FAILED', 'Unable to establish the identity session');
          // No fallback: if an explicitly configured recorder fails, no session cookie is issued.
          await recordVerifiedEmail?.(tx, Object.freeze({ userId, ...verified }));
        },
        { timeout: 10000, maxWait: 5000 },
      );
      return reply
        .setCookie('eb_session', session, { ...cookie, maxAge: 28800 })
        .redirect(config.webOrigin + '/console');
    });
  });
  app.post('/auth/logout', async (request, reply) => {
    const identity = await authenticate(request, db);
    requireSession(identity);
    csrf(request, identity);
    await withPrincipal(
      db,
      identity.userId,
      (tx) => tx.$executeRaw`SELECT eb.revoke_session(${identity.sessionId}::uuid)`,
    );
    reply.clearCookie('eb_session', cookie);
    return {
      loggedOut: true,
      identityLogoutUrl: config
        ? config.issuer +
          '/protocol/openid-connect/logout?' +
          new URLSearchParams({
            client_id: config.clientId,
            post_logout_redirect_uri: config.webOrigin,
          }).toString()
        : null,
    };
  });
  app.get('/auth/account', async (request, reply) => {
    await authenticate(request, db);
    if (!config) throw new ApiError(503, 'IDENTITY_UNAVAILABLE', 'Identity provider is not configured');
    return reply.redirect(config.issuer + '/account/');
  });
  app.post('/auth/backchannel-logout', async (request, reply) => {
    if (!config || !jwks)
      throw new ApiError(503, 'IDENTITY_UNAVAILABLE', 'Identity provider is not configured');
    const body = request.body as { logout_token?: string };
    if (typeof body.logout_token !== 'string')
      throw new ApiError(400, 'INVALID_REQUEST', 'Logout token required');
    const { payload } = await jwtVerify(body.logout_token, jwks, {
      issuer: config.issuer,
      audience: config.clientId,
      algorithms: ['RS256'],
      maxTokenAge: '2m',
      requiredClaims: ['iat', 'jti'],
    });
    const events = payload.events as Record<string, unknown> | undefined;
    if (
      typeof payload.sid !== 'string' ||
      payload.nonce !== undefined ||
      !events?.['http://schemas.openid.net/event/backchannel-logout']
    )
      throw new ApiError(400, 'INVALID_LOGOUT', 'Invalid logout token');
    await db.$executeRaw`SELECT eb.revoke_idp_session(${payload.sid})`;
    return reply.code(204).send();
  });
}
