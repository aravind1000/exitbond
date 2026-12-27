// Local-only SDK example. NOT_RUN: do not start while verification/services are user-deferred.
import { createServer } from 'node:http';
import { ExitBondClient, ExitBondError } from '../packages/sdk/src/index.ts';

const apiOrigin = 'http://127.0.0.1:4310'; // Fixed project-local destination, never a request parameter.
const browserOrigin = 'http://localhost:4313';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const server = createServer(async (request, response) => {
  response.setHeader('cache-control', 'private, no-store');
  response.setHeader('vary', 'Cookie');
  response.setHeader('content-type', 'application/json; charset=utf-8');
  response.setHeader('x-content-type-options', 'nosniff');
  response.setHeader('referrer-policy', 'no-referrer');
  const send = (status: number, value: unknown) => {
    response.writeHead(status);
    response.end(JSON.stringify(value));
  };
  try {
    const url = new URL(request.url ?? '/', browserOrigin);
    if (request.method !== 'GET') {
      response.setHeader('allow', 'GET');
      return send(405, { error: 'READ_ONLY_EXAMPLE' });
    }
    if (url.origin !== browserOrigin || url.pathname !== '/notification-history')
      return send(404, { error: 'NOT_FOUND' });
    if (request.headers.authorization) return send(400, { error: 'SESSION_COOKIE_ONLY' });
    if (
      [...url.searchParams.keys()].some((key) => key !== 'cursor') ||
      url.searchParams.getAll('cursor').length > 1
    )
      return send(400, { error: 'INVALID_QUERY' });
    const cursor = url.searchParams.get('cursor');
    if (cursor !== null && !uuid.test(cursor)) return send(400, { error: 'INVALID_CURSOR' });

    const sessions = (request.headers.cookie ?? '')
      .split(';')
      .map((part) => part.trim())
      .filter((part) => part.startsWith('eb_session='));
    if (sessions.length !== 1 || !/^eb_session=[A-Za-z0-9_-]{43}$/.test(sessions[0]!))
      return send(401, { error: 'SIGN_IN_REQUIRED' });

    const client = new ExitBondClient({
      baseUrl: apiOrigin,
      // Construct one client per incoming request; never share one user's cookie between requests.
      headers: { cookie: sessions[0]! },
      // Do not set apiKey: this personal endpoint requires a human session.
      fetch: async (input, init) => {
        const target = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        );
        if (
          target.origin !== apiOrigin ||
          target.pathname !== '/api/v1/notification-deliveries' ||
          (init?.method ?? 'GET') !== 'GET'
        )
          throw new Error('UNEXPECTED_SDK_DESTINATION');
        return fetch(target, {
          ...init,
          cache: 'no-store',
          redirect: 'error',
          signal: AbortSignal.timeout(10000),
        });
      },
    });
    const page = await client.listNotificationDeliveries({
      limit: 25,
      ...(cursor ? { cursor } : {}),
    });
    // Schema-validated private metadata only. No cookies, raw provider errors or email content.
    return send(200, page);
  } catch (error) {
    if (error instanceof ExitBondError) {
      if (error.status === 401 || error.status === 403)
        return send(error.status, { error: 'CURRENT_SESSION_NOT_AUTHORIZED' });
      if (error.status === 503) return send(503, { error: 'NOTIFICATION_DELIVERY_UNAVAILABLE' });
    }
    // Do not log the error object or reflect upstream body/message/headers.
    return send(502, { error: 'DELIVERY_HISTORY_READ_FAILED' });
  }
});
server.on('error', () => {
  process.exitCode = 1;
});
server.listen(4313, '127.0.0.1');
