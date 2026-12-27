import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer as httpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, type JWTPayload, SignJWT } from 'jose';
import pg from 'pg';
import { digest } from '../apps/api/src/auth.ts';
import { candidate037EmailRecorder } from '../apps/api/src/notification-email-recorder.ts';
import { createServer } from '../apps/api/src/server.ts';
import { createDatabase } from '../packages/db/src/client.ts';
import { assertNotificationCandidate } from '../packages/db/src/notification-candidate.ts';

const name = process.argv[2];
if (
  process.env.EXITBOND_NOTIFICATION_CANDIDATE !== '037' ||
  !/^exitbond_notifications037_20260923_\d{2}$/.test(name ?? '')
)
  throw Error('EXPLICIT_NOTIFICATION_CANDIDATE_REQUIRED');
const connection = (role: string, database = name) => `postgresql://${role}@127.0.0.1:55444/${database}`;
const pool = new pg.Pool({ connectionString: connection('exitbond_app') }),
  admin = new pg.Pool({ connectionString: connection('exitbond_migrator') }),
  old = new pg.Pool({ connectionString: connection('exitbond_app', 'exitbond_release035_validation') }),
  priorCandidate = new pg.Pool({
    connectionString: connection('exitbond_app', 'exitbond_notifications037_20260923_02'),
  });
const db = createDatabase(connection('exitbond_app'));
let app: Awaited<ReturnType<typeof createServer>> | undefined;
let issuer = '',
  challenge = '',
  claims: JWTPayload = {};
const keys = await generateKeyPair('RS256'),
  publicKey = {
    ...(await exportJWK(keys.publicKey)),
    kid: 'controlled-notification-key',
    alg: 'RS256',
    use: 'sig',
  };
const provider = httpServer(async (request, response) => {
  try {
    if (request.url?.endsWith('/certs')) {
      response
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ keys: [publicKey] }));
      return;
    }
    if (request.url?.endsWith('/token') && request.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const form = new URLSearchParams(Buffer.concat(chunks).toString());
      assert.equal(
        Buffer.from(digest(form.get('code_verifier') ?? ''), 'hex').toString('base64url'),
        challenge,
      );
      const idToken = await new SignJWT(claims)
        .setProtectedHeader({ alg: 'RS256', kid: publicKey.kid })
        .setIssuer(issuer)
        .setAudience('controlled-notifications')
        .setIssuedAt()
        .setExpirationTime('2m')
        .sign(keys.privateKey);
      response
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ id_token: idToken }));
      return;
    }
    response.writeHead(404).end();
  } catch {
    response.writeHead(400).end();
  }
});
try {
  await assert.rejects(assertNotificationCandidate(old), /EXPLICIT_ISOLATED/);
  await assert.rejects(assertNotificationCandidate(priorCandidate), /SCHEMA_MISSING_OR_DRIFTED/);
  const recorder = await candidate037EmailRecorder(pool);
  await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
  issuer = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/realms/controlled-notifications`;
  await admin.query(
    "INSERT INTO notification_identity_issuers(issuer,enabled,configuration_reference) VALUES($1,true,'CONTROLLED_SIGNED_ISSUER_TEST_ONLY')",
    [issuer],
  );
  app = await createServer({
    db,
    environment: 'test',
    recordVerifiedEmail: recorder,
    oidc: {
      issuer,
      clientId: 'controlled-notifications',
      clientSecret: 'CONTROLLED_LOCAL_CLIENT_SECRET',
      redirectUri: 'http://127.0.0.1:4319/auth/callback',
      webOrigin: 'http://127.0.0.1:4319',
      local: true,
    },
  });
  async function login(verified: boolean) {
    const start = await app!.inject({ method: 'GET', url: '/auth/login' });
    assert.equal(start.statusCode, 302);
    const url = new URL(String(start.headers.location));
    challenge = url.searchParams.get('code_challenge') ?? '';
    const cookie = (
      [start.headers['set-cookie']].flat().find((value) => value?.startsWith('eb_oidc_post_local=')) ?? ''
    ).split(';')[0];
    claims = {
      sub: randomUUID(),
      sid: randomUUID(),
      email: 'candidate-' + randomUUID() + '@exitbond.invalid',
      email_verified: verified,
      nonce: url.searchParams.get('nonce'),
      auth_time: Math.floor(Date.now() / 1000),
      acr: '2',
    };
    const result = await app!.inject({
      method: 'POST',
      url: '/auth/callback',
      headers: {
        cookie,
        origin: new URL(issuer).origin,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({
        code: 'CONTROLLED_LOCAL_CODE',
        state: url.searchParams.get('state') ?? '',
      }).toString(),
    });
    return { result, subject: issuer + '|' + claims.sub, sid: claims.sid, email: claims.email };
  }
  const valid = await login(true);
  assert.equal(valid.result.statusCode, 302);
  const asserted = (
    await admin.query(
      'SELECT a.subject,a.email,a.idp_sid,s.assurance_policy FROM notification_email_assertions a JOIN sessions s ON s.user_id=a.user_id AND s.idp_sid=a.idp_sid WHERE a.subject=$1',
      [valid.subject],
    )
  ).rows;
  assert.deepEqual(asserted, [
    { subject: valid.subject, email: valid.email, idp_sid: valid.sid, assurance_policy: 'OIDC_ACR2_V1' },
  ]);
  const unverified = await login(false);
  assert.equal(unverified.result.statusCode, 401);
  assert.equal(
    (await admin.query('SELECT count(*)::int AS n FROM users WHERE subject=$1', [unverified.subject])).rows[0]
      .n,
    0,
  );
  await admin.query('UPDATE notification_identity_issuers SET enabled=false WHERE issuer=$1', [issuer]);
  const blocked = await login(true);
  assert.equal(
    blocked.result.statusCode,
    500,
    'Configured recorder failure is an operational failure, not invalid signed identity',
  );
  assert.equal(
    blocked.result.body.includes('Verified configured identity'),
    false,
    'Internal database rejection must not leak',
  );
  assert.equal(
    (await admin.query('SELECT count(*)::int AS n FROM users WHERE subject=$1', [blocked.subject])).rows[0].n,
    0,
    'Recorder failure must roll back the user and session, not silently skip verification',
  );
  assert.equal(
    [blocked.result.headers['set-cookie']].flat().some((value) => value?.startsWith('eb_session=')),
    false,
  );
  console.log(
    JSON.stringify({
      result: 'PASSED',
      database: name,
      checks: [
        'canonical035 rejected by candidate guard',
        'prior differing037 catalog rejected',
        'schema-pinned recorder joins signed OIDC callback transaction',
        'exact configured issuer/subject/email/current SID assertion persisted',
        'unverified signed email rejected without user or assertion',
        'disabled issuer prevents assertion and rolls back user/session without cookie',
      ],
      limitations: [
        'Controlled cryptographically signed loopback issuer, not real Keycloak provider evidence',
        'Candidate037 remains inactive; canonical035/036 default recorder absent',
        'No external email or deployment',
      ],
    }),
  );
} finally {
  await app?.close();
  await db.$disconnect();
  await pool.end();
  await admin.end();
  await old.end();
  await priorCandidate.end();
  if (provider.listening)
    await new Promise<void>((resolve, reject) =>
      provider.close((error) => (error ? reject(error) : resolve())),
    );
}
