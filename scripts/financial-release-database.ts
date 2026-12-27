import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { assertApplicationRole, assertSchemaReady, createDatabase } from '../packages/db/src/client.ts';

if (process.env.EXITBOND_LOCAL_PROFILE !== 'release035') throw Error('EXPLICIT_RELEASE035_PROFILE_REQUIRED');
const target = 'exitbond_release035_validation';
const url = 'postgresql://exitbond_migrator@127.0.0.1:55444/' + target;
const control = new pg.Client({
  connectionString: 'postgresql://exitbond_migrator@127.0.0.1:55444/postgres',
});
const shared = new pg.Client({
  connectionString: 'postgresql://exitbond_migrator@127.0.0.1:55440/exitbond_validation',
});
const digest = (value: unknown) =>
  createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('hex');
const expected035 = '167a2f1c8c67955f8a8ae15b6a6d3c9573b54b43284ada75edeacb685b0c1034';
const sql = await readFile(
  'packages/db/prisma/migrations/202609210035_financial_public/migration.sql',
  'utf8',
);
assert.equal(digest(sql), expected035);
assert.equal(
  digest(await readFile('packages/db/prisma/migrations/202609210034_standing_drill/migration.sql', 'utf8')),
  'c3cd297134c0563fb83074fad45bacb7a6cc5937bce15025668964a69251eafa',
);
async function roles(client: pg.Client) {
  return {
    roles: (
      await client.query(
        "SELECT rolname,rolsuper,rolinherit,rolcreaterole,rolcreatedb,rolcanlogin,rolreplication,rolbypassrls,rolconfig FROM pg_roles WHERE rolname LIKE 'exitbond_%' ORDER BY rolname",
      )
    ).rows,
    memberships: (
      await client.query(
        'SELECT parent.rolname AS parent,member.rolname AS member,m.admin_option,m.inherit_option,m.set_option FROM pg_auth_members m JOIN pg_roles parent ON parent.oid=m.roleid JOIN pg_roles member ON member.oid=m.member ORDER BY parent.rolname,member.rolname',
      )
    ).rows,
  };
}
async function catalog(client: pg.Client) {
  return {
    functions: (
      await client.query(
        "SELECT n.nspname,p.proname,pg_get_function_identity_arguments(p.oid) AS arguments,pg_get_functiondef(p.oid) AS definition,p.proowner,p.proacl,p.prosecdef,p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN('public','eb') ORDER BY n.nspname,p.proname,arguments",
      )
    ).rows,
    tables: (
      await client.query(
        "SELECT n.nspname,c.relname,c.relkind,c.relowner,c.relacl,c.relrowsecurity,c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN('public','eb') ORDER BY n.nspname,c.relname",
      )
    ).rows,
    columns: (
      await client.query(
        "SELECT n.nspname,c.relname,a.attname,a.attacl FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN('public','eb') AND a.attnum>0 AND NOT a.attisdropped ORDER BY n.nspname,c.relname,a.attnum",
      )
    ).rows,
    namespaces: (
      await client.query(
        "SELECT nspname,nspowner,nspacl FROM pg_namespace WHERE nspname IN('public','eb') ORDER BY nspname",
      )
    ).rows,
    policies: (
      await client.query(
        "SELECT schemaname,tablename,policyname,permissive,roles,cmd,qual,with_check FROM pg_policies WHERE schemaname IN('public','eb') ORDER BY schemaname,tablename,policyname",
      )
    ).rows,
  };
}
async function sharedSnapshot() {
  return {
    roles: digest(await roles(shared)),
    schema: digest(await catalog(shared)),
    history: digest((await shared.query('SELECT * FROM exitbond_migrations ORDER BY name')).rows),
    counts: (
      await shared.query(
        'SELECT (SELECT count(*)::text FROM users) AS users,(SELECT count(*)::text FROM agreements) AS agreements,(SELECT count(*)::text FROM audit_events) AS audit,(SELECT count(*)::text FROM recovery_jobs) AS jobs,(SELECT count(*)::text FROM journal_entries) AS journal',
      )
    ).rows,
  };
}
async function migrate(through: string) {
  await new Promise<void>((accept, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/database-migrate.ts'], {
      windowsHide: true,
      stdio: 'inherit',
      env: { ...process.env, DATABASE_ADMIN_URL: url, MIGRATE_THROUGH: through },
    });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? accept() : reject(Error('CANONICAL_MIGRATION_RUNNER_FAILED'))));
  });
}
await control.connect();
await shared.connect();
const sharedBefore = await sharedSnapshot(),
  rolesBefore = await roles(control);
let db: pg.Client | undefined;
try {
  assert.equal((await control.query('SELECT inet_server_port() AS port')).rows[0].port, 55444);
  assert.equal(
    String((await control.query('SHOW data_directory')).rows[0].data_directory)
      .replaceAll('\\', '/')
      .toLowerCase(),
    'd:/exitbond/.local/postgres-release035',
  );
  assert.equal(
    (await control.query('SELECT count(*)::int AS n FROM pg_database WHERE datname=$1', [target])).rows[0].n,
    0,
    'Unexpected existing release database must be retained, not recreated',
  );
  await control.query('CREATE DATABASE exitbond_release035_validation');
  await migrate('202609210034_standing_drill');
  db = new pg.Client({ connectionString: url });
  await db.connect();
  const before = await catalog(db);
  await db.query('BEGIN');
  try {
    await db.query(sql);
    assert.equal(
      (
        await db.query(
          "SELECT has_function_privilege('exitbond_app','eb.public_proof(text)','EXECUTE') AS legacy,has_function_privilege('exitbond_app','eb.public_proof_v2(text)','EXECUTE') AS current",
        )
      ).rows[0].legacy,
      false,
    );
    assert.equal(
      (
        await db.query(
          "SELECT relrowsecurity FROM pg_class WHERE oid='financial_transaction_envelopes'::regclass",
        )
      ).rows[0].relrowsecurity,
      true,
    );
  } finally {
    await db.query('ROLLBACK');
  }
  assert.deepEqual(await catalog(db), before, 'Atomic rollback must restore owners/ACLs/RLS/functions');
  assert.equal(
    (await db.query("SELECT to_regclass('public.financial_transaction_envelopes') AS value")).rows[0].value,
    null,
  );
  await migrate('202609210035_financial_public');
  const history = (await db.query('SELECT name,checksum,applied_at FROM exitbond_migrations ORDER BY name'))
    .rows;
  assert.equal(history.at(-1)?.name, '202609210035_financial_public');
  assert.equal(history.at(-1)?.checksum, expected035);
  await migrate('202609210035_financial_public');
  assert.deepEqual(
    (await db.query('SELECT name,checksum,applied_at FROM exitbond_migrations ORDER BY name')).rows,
    history,
    'Canonical runner replay must be idempotent, preserving applied instants',
  );
  assert.equal(
    (
      await db.query(
        "SELECT to_regclass('public.ordered_candidate_receipts') AS ordered,to_regclass('public.candidate_validation_receipts') AS clone",
      )
    ).rows[0].ordered,
    null,
  );
  const app = createDatabase('postgresql://exitbond_app@127.0.0.1:55444/' + target);
  try {
    await assertApplicationRole(app);
    await assertSchemaReady(app);
  } finally {
    await app.$disconnect();
  }
  const rolesAfter = await roles(control);
  assert.deepEqual(rolesAfter.memberships, rolesBefore.memberships);
  for (const original of rolesBefore.roles) {
    const expected = {
      ...original,
      rolconfig: ['exitbond_app', 'exitbond_worker'].includes(original.rolname)
        ? ['TimeZone=UTC']
        : original.rolconfig,
    };
    assert.deepEqual(
      rolesAfter.roles.find((row) => row.rolname === original.rolname),
      expected,
      'Existing bootstrap roles change only reviewed002 timezone',
    );
  }
  const created = rolesAfter.roles.filter(
    (row) => !rolesBefore.roles.some((before) => before.rolname === row.rolname),
  );
  assert.deepEqual(created.map((row) => row.rolname).sort(), [
    'exitbond_billing',
    'exitbond_drill_broker',
    'exitbond_finance',
    'exitbond_storage_export',
    'exitbond_storage_maintenance',
    'exitbond_storage_restore',
    'exitbond_webhook_worker',
  ]);
  assert(
    created.every(
      (row) =>
        !row.rolsuper && !row.rolbypassrls && !row.rolcreaterole && !row.rolcreatedb && !row.rolreplication,
    ),
  );
  console.log(
    JSON.stringify({
      database: '127.0.0.1:55444/' + target,
      baseline: 'FRESH_DATABASE_CANONICAL_CHECKSUM_MIGRATION_RUNNER',
      migrationCount: history.length,
      requiredSchema: history.at(-1)?.name,
      migration035Sha256: expected035,
      historySha256: digest(history),
      rollbackAtomicity: 'PASSED',
      canonicalRunnerIdempotence: 'PASSED',
      nonBypassApplicationStartup: 'PASSED',
      candidateHistoryCopied: false,
      newIsolatedClusterRolesCreatedByReviewedMigrations: created.map((row) => row.rolname),
      bootstrapRoleChanges: 'ONLY_002_APP_WORKER_TIMEZONE_UTC',
      behavioralVerification: 'NOT_RUN_BY_THIS_COMMAND',
    }),
  );
} finally {
  try {
    assert.deepEqual(await sharedSnapshot(), sharedBefore);
    console.log(JSON.stringify({ shared55440RolesSchemaHistoryCountsUnchanged: true }));
  } finally {
    await db?.end();
    await control.end();
    await shared.end();
  }
}
