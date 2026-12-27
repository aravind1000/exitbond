import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';

const expected = process.argv[2];
if (process.env.EXITBOND_ORDERED_CANDIDATE !== '034035' || !expected || !/^[a-f0-9]{64}$/.test(expected))
  throw new Error('EXACT_ORDERED_CANDIDATE_AND_HASH_REQUIRED');
const sql = await readFile('packages/db/candidates/034_standing_drill/migration.sql', 'utf8');
const digest = (value: unknown) =>
  createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('hex');
assert.equal(digest(sql), expected);
assert(!/\b(?:CREATE|ALTER|DROP)\s+(?:ROLE|USER|DATABASE)\b/i.test(sql));
const db = new pg.Client({
  connectionString: 'postgresql://exitbond_migrator@127.0.0.1:55442/exitbond_ordered034035_validation',
});
const shared = new pg.Client({
  connectionString: 'postgresql://exitbond_migrator@127.0.0.1:55440/exitbond_validation',
});
async function roleState(client: pg.Client) {
  return digest(
    (
      await client.query(
        "SELECT rolname,rolsuper,rolinherit,rolcreaterole,rolcreatedb,rolcanlogin,rolreplication,rolbypassrls,rolconfig FROM pg_roles WHERE rolname LIKE 'exitbond_%' ORDER BY rolname",
      )
    ).rows,
  );
}
async function sharedState() {
  return {
    roles: await roleState(shared),
    history: digest((await shared.query('SELECT * FROM exitbond_migrations ORDER BY name')).rows),
    counts: (
      await shared.query(
        'SELECT (SELECT count(*)::text FROM users) AS users,(SELECT count(*)::text FROM agreements) AS agreements,(SELECT count(*)::text FROM audit_events) AS audit,(SELECT count(*)::text FROM recovery_jobs) AS jobs,(SELECT count(*)::text FROM journal_entries) AS journal',
      )
    ).rows,
  };
}
await db.connect();
await shared.connect();
const preserved = await sharedState(),
  rolesBefore = await roleState(db);
try {
  const location = (await db.query('SELECT current_database() AS name,inet_server_port() AS port')).rows[0];
  assert.deepEqual(location, { name: 'exitbond_ordered034035_validation', port: 55442 });
  const dataDirectory = (await db.query('SHOW data_directory')).rows[0]?.data_directory as string;
  assert.equal(
    dataDirectory.replaceAll('\\', '/').toLowerCase(),
    'd:/exitbond/.local/postgres-ordered034035',
  );
  const history = (await db.query('SELECT name,checksum FROM exitbond_migrations ORDER BY name')).rows;
  assert.equal(history.at(-1)?.name, '202609210033_oidc_assurance');
  for (const row of history)
    assert.equal(
      digest(await readFile(`packages/db/prisma/migrations/${row.name}/migration.sql`, 'utf8')),
      row.checksum,
    );
  assert.equal(
    (await db.query("SELECT to_regclass('public.standing_drill_authorities') AS table_name")).rows[0]
      ?.table_name,
    null,
    'Never reapply over a retained candidate',
  );
  await db.query('BEGIN');
  try {
    await db.query(sql);
    assert.equal(await roleState(db), rolesBefore, 'Candidate cannot alter cluster roles');
    const tables = (
      await db.query(
        "SELECT c.relname,c.relrowsecurity,r.rolname FROM pg_class c JOIN pg_roles r ON r.oid=c.relowner WHERE c.oid IN('standing_drill_authorities'::regclass,'standing_drill_requests'::regclass,'standing_drill_keys'::regclass,'standing_drill_events'::regclass) ORDER BY c.relname",
      )
    ).rows;
    assert.equal(tables.length, 4);
    assert(tables.every((row) => row.relrowsecurity && row.rolname === 'exitbond_migrator'));
    assert.equal(
      (
        await db.query(
          "SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE n.nspname='eb' AND p.prosecdef AND p.proname LIKE '%standing%' AND a.grantee=0 AND a.privilege_type='EXECUTE'",
        )
      ).rows[0].n,
      0,
    );
  } finally {
    await db.query('ROLLBACK');
  }
  assert.equal(
    (await db.query("SELECT to_regclass('public.standing_drill_authorities') AS table_name")).rows[0]
      ?.table_name,
    null,
  );
  await db.query('BEGIN');
  try {
    await db.query(sql);
    await db.query(
      'CREATE TABLE ordered_candidate_receipts(name text PRIMARY KEY,sha256 text NOT NULL,base_history_sha256 text NOT NULL,applied_at timestamptz NOT NULL DEFAULT now())',
    );
    await db.query(
      'INSERT INTO ordered_candidate_receipts(name,sha256,base_history_sha256) VALUES($1,$2,$3)',
      ['034', expected, digest(history)],
    );
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
  assert.equal(await roleState(db), rolesBefore);
  console.log(
    JSON.stringify({
      database: location.name,
      port: location.port,
      candidate: '034',
      sha256: expected,
      baseline: 'FRESH_NATIVE_CLUSTER_MIGRATION_REPLAY_THROUGH_033',
      rollbackPreflight: 'PASSED',
      rlsAndPublicFunctionCheck: 'PASSED',
      activeMigration: false,
      ordered035: 'NOT_RUN',
    }),
  );
} finally {
  try {
    assert.deepEqual(await sharedState(), preserved);
    console.log(JSON.stringify({ shared55440HistoryCountsRolesUnchanged: true }));
  } finally {
    await db.end();
    await shared.end();
  }
}
