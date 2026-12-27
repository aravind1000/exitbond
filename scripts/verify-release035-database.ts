import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';
import { assertApplicationRole, assertSchemaReady, createDatabase } from '../packages/db/src/client.ts';

if (process.env.EXITBOND_LOCAL_PROFILE !== 'release035') throw Error('EXPLICIT_RELEASE035_REQUIRED');
const url = 'postgresql://exitbond_migrator@127.0.0.1:55444/exitbond_release035_validation';
const db = new pg.Client({ connectionString: url });
const digest = (value: unknown) =>
  createHash('sha256')
    .update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value))
    .digest('hex');
await db.connect();
try {
  assert.deepEqual((await db.query('SELECT current_database() AS name,inet_server_port() AS port')).rows[0], {
    name: 'exitbond_release035_validation',
    port: 55444,
  });
  assert.equal(
    String((await db.query('SHOW data_directory')).rows[0].data_directory)
      .replaceAll('\\', '/')
      .toLowerCase(),
    'd:/exitbond/.local/postgres-release035',
  );
  const history = (await db.query('SELECT name,checksum,applied_at FROM exitbond_migrations ORDER BY name'))
    .rows;
  const names = (await readdir('packages/db/prisma/migrations'))
    .filter((name) => /^\d{12}_/.test(name) && name <= '202609210035_financial_public')
    .sort();
  assert.deepEqual(
    history.map((row) => row.name),
    names,
  );
  assert.equal(names.at(-1), '202609210035_financial_public');
  for (const row of history)
    assert.equal(
      row.checksum,
      digest(await readFile(`packages/db/prisma/migrations/${row.name}/migration.sql`)),
    );
  const roles = (
    await db.query(
      "SELECT rolname,rolsuper,rolinherit,rolcreaterole,rolcreatedb,rolcanlogin,rolreplication,rolbypassrls,rolconfig FROM pg_roles WHERE rolname LIKE 'exitbond_%' ORDER BY rolname",
    )
  ).rows;
  assert.deepEqual(
    roles.map((row) => row.rolname),
    [
      'exitbond_app',
      'exitbond_billing',
      'exitbond_drill_broker',
      'exitbond_finance',
      'exitbond_migrator',
      'exitbond_storage_export',
      'exitbond_storage_maintenance',
      'exitbond_storage_restore',
      'exitbond_webhook_worker',
      'exitbond_worker',
    ],
  );
  for (const role of roles) {
    if (role.rolname !== 'exitbond_migrator')
      assert(
        !role.rolsuper &&
          !role.rolbypassrls &&
          !role.rolcreaterole &&
          !role.rolcreatedb &&
          !role.rolreplication,
      );
    assert.deepEqual(
      role.rolconfig,
      ['exitbond_app', 'exitbond_worker'].includes(role.rolname) ? ['TimeZone=UTC'] : null,
      'Exact PostgreSQL canonical option name; value never lowercased',
    );
  }
  const expectedFunctions = [
    ['eb.public_proof(text)', false, false],
    ['eb.public_proof_v2(text)', true, false],
    ['eb.retain_financial_transaction_envelope(uuid,uuid,text,integer,text,text,jsonb)', false, true],
    ['eb.financial_transaction_envelope(uuid,uuid,text,integer,text,text,text)', false, true],
  ] as const;
  for (const [signature, app, finance] of expectedFunctions)
    assert.deepEqual(
      (
        await db.query(
          'SELECT has_function_privilege($1,$2,$3) AS app,has_function_privilege($4,$2,$3) AS finance',
          ['exitbond_app', signature, 'EXECUTE', 'exitbond_finance'],
        )
      ).rows[0],
      { app, finance },
    );
  assert.equal(
    (
      await db.query(
        "SELECT relrowsecurity FROM pg_class WHERE oid='financial_transaction_envelopes'::regclass",
      )
    ).rows[0].relrowsecurity,
    true,
  );
  assert.deepEqual(
    (
      await db.query(
        "SELECT to_regclass('public.ordered_candidate_receipts') AS ordered,to_regclass('public.candidate_validation_receipts') AS clone",
      )
    ).rows[0],
    { ordered: null, clone: null },
  );
  await new Promise<void>((accept, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/database-migrate.ts'], {
      windowsHide: true,
      stdio: 'inherit',
      env: { ...process.env, DATABASE_ADMIN_URL: url, MIGRATE_THROUGH: '202609210035_financial_public' },
    });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? accept() : reject(Error('IDEMPOTENT_RUNNER_FAILED'))));
  });
  assert.deepEqual(
    (await db.query('SELECT name,checksum,applied_at FROM exitbond_migrations ORDER BY name')).rows,
    history,
  );
  const app = createDatabase(url.replace('exitbond_migrator@', 'exitbond_app@'));
  try {
    await assertApplicationRole(app);
    await assertSchemaReady(app);
  } finally {
    await app.$disconnect();
  }
  console.log(
    JSON.stringify({
      database: '127.0.0.1:55444/exitbond_release035_validation',
      status: 'VERIFIED_APPLIED_035_EXISTING_STATE',
      migrationCount: history.length,
      migration035Sha256: history.at(-1)?.checksum,
      historySha256: digest(history),
      roleSettings: 'EXACT_CANONICAL_TIMEZONE_UTC_ONLY',
      legacyPublicExecute: 'DENIED',
      envelopeAuthority: 'FINANCE_FUNCTION_ONLY',
      canonicalRunnerIdempotence: 'PASSED',
      nonBypassStartup: 'PASSED',
      candidateHistoryCopied: false,
      initialCommand: '15-48-30-158Z_RETAINS_NONZERO_POST_APPLICATION_ROLE_SPELLING_ASSERTION',
      freshReplayPerformedByThisCommand: false,
    }),
  );
} finally {
  await db.end();
}
