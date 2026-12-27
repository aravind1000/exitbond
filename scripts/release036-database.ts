import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import {
  assertApplicationRole,
  assertSchemaReady,
  createDatabase,
  REQUIRED_SCHEMA_MIGRATION,
} from '../packages/db/src/client.ts';
import { digest, roles, schema } from './upgrade-catalog.ts';

const expectedHash = '03c4df7b6200f28264958622cfdc105ad957d4f41f719bec38cb42224b63880f';
const boundary = '202609230036_accepted_work_revalidation';
const mode = process.argv[2];
assert(
  process.env.EXITBOND_LOCAL_PROFILE === 'release036' && (mode === 'initialize' || mode === 'verify'),
  'EXPLICIT_LOCAL_RELEASE036_MODE_REQUIRED',
);
const url = 'postgresql://exitbond_migrator@127.0.0.1:55446/exitbond_release036_validation';
const control = new pg.Client({
  connectionString: url.replace('/exitbond_release036_validation', '/postgres'),
});
const db = new pg.Client({ connectionString: url });
const previous = new pg.Client({
  connectionString: 'postgresql://exitbond_migrator@127.0.0.1:55444/exitbond_release035_validation',
});
const shared = new pg.Client({
  connectionString: 'postgresql://exitbond_migrator@127.0.0.1:55440/exitbond_validation',
});
async function preserved(client: pg.Client) {
  return {
    schema: digest(await schema(client)),
    roles: digest(await roles(client)),
    history: digest((await client.query('SELECT * FROM exitbond_migrations ORDER BY name')).rows),
  };
}
async function migrate() {
  await new Promise<void>((accept, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/database-migrate.ts'], {
      windowsHide: true,
      stdio: 'inherit',
      env: { ...process.env, DATABASE_ADMIN_URL: url, MIGRATE_THROUGH: boundary },
    });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? accept() : reject(Error('CANONICAL036_MIGRATION_FAILED'))));
  });
}
await control.connect();
await previous.connect();
await shared.connect();
const previousBefore = await preserved(previous),
  sharedBefore = await preserved(shared);
let connected = false;
try {
  assert.equal((await control.query('SELECT inet_server_port() AS port')).rows[0].port, 55446);
  assert.equal(
    String((await control.query('SHOW data_directory')).rows[0].data_directory)
      .replaceAll('\\', '/')
      .toLowerCase(),
    'd:/exitbond/.local/postgres-release036',
  );
  assert.equal(
    digest(await readFile(`packages/db/prisma/migrations/${boundary}/migration.sql`)),
    expectedHash,
  );
  assert.equal(
    digest(await readFile('packages/db/candidates/036_accepted_work_revalidation/migration.sql')),
    expectedHash,
  );
  if (mode === 'initialize') {
    assert.equal(
      (
        await control.query(
          "SELECT count(*)::int AS n FROM pg_database WHERE datname='exitbond_release036_validation'",
        )
      ).rows[0].n,
      0,
      'Existing database is retained, never recreated',
    );
    await control.query('CREATE DATABASE exitbond_release036_validation');
    await migrate();
  }
  await db.connect();
  connected = true;
  const history = (await db.query('SELECT * FROM exitbond_migrations ORDER BY name')).rows;
  const names = (await readdir('packages/db/prisma/migrations'))
    .filter((name) => /^\d{12}_/.test(name) && name <= boundary)
    .sort();
  assert.deepEqual(
    history.map((row) => row.name),
    names,
  );
  assert.equal(history.at(-1)?.checksum, expectedHash);
  for (const row of history)
    assert.equal(
      row.checksum,
      digest(await readFile(`packages/db/prisma/migrations/${row.name}/migration.sql`)),
    );
  await migrate();
  assert.deepEqual((await db.query('SELECT * FROM exitbond_migrations ORDER BY name')).rows, history);
  const roleRows = await roles(control);
  assert.deepEqual(
    roleRows.settings.map((r) => r.rolname),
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
  for (const role of roleRows.settings) {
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
    );
  }
  for (const table of [
    'drill_legacy_revalidations',
    'drill_resource_attestations',
    'drill_revalidation_events',
    'drill_reauthorization_requests',
  ]) {
    assert.equal(
      (await db.query('SELECT relrowsecurity FROM pg_class WHERE oid=$1::regclass', [table])).rows[0]
        .relrowsecurity,
      true,
    );
    for (const role of ['exitbond_app', 'exitbond_worker', 'exitbond_drill_broker'])
      assert.equal(
        (await db.query("SELECT has_table_privilege($1,$2,'INSERT,UPDATE,DELETE') AS allowed", [role, table]))
          .rows[0].allowed,
        false,
      );
  }
  assert.equal(
    (
      await db.query(
        "SELECT has_function_privilege('exitbond_app','eb.standing_fresh_owner(uuid,uuid)','EXECUTE') AS allowed",
      )
    ).rows[0].allowed,
    false,
  );
  assert.equal(
    (
      await db.query(
        "SELECT has_function_privilege('exitbond_app','eb.authorize_legacy_drill_reauthorization(uuid,uuid)','EXECUTE') AS allowed",
      )
    ).rows[0].allowed,
    true,
  );
  for (const [role, fn] of [
    ['exitbond_worker', 'eb.isolated_drill_candidates_pre036()'],
    ['exitbond_drill_broker', 'eb.complete_isolated_drill_pre036(uuid,text,jsonb,boolean)'],
  ])
    assert.equal(
      (await db.query("SELECT has_function_privilege($1,$2,'EXECUTE') AS allowed", [role, fn])).rows[0]
        .allowed,
      false,
    );
  const app = createDatabase(url.replace('exitbond_migrator@', 'exitbond_app@'));
  try {
    await assertApplicationRole(app);
    if (String(REQUIRED_SCHEMA_MIGRATION) === boundary) await assertSchemaReady(app);
    else await assert.rejects(assertSchemaReady(app), /DATABASE_SCHEMA_INCOMPATIBLE/);
    const receipt = JSON.parse(await readFile('.local/schema035-guard/receipt.json', 'utf8')) as {
      bundleSha256: string;
      sourceSha256: string;
      boundary: string;
    };
    assert.equal(receipt.boundary, '202609210035_financial_public');
    assert.equal(digest(await readFile('.local/schema035-guard/guard.mjs')), receipt.bundleSha256);
    const prior = (await import(pathToFileURL(resolve('.local/schema035-guard/guard.mjs')).href)) as {
      assertSchemaReady: typeof assertSchemaReady;
      REQUIRED_SCHEMA_MIGRATION: string;
    };
    assert.equal(prior.REQUIRED_SCHEMA_MIGRATION, '202609210035_financial_public');
    await assert.rejects(
      prior.assertSchemaReady(app, pathToFileURL(resolve('.local/schema035-guard/migrations') + '/')),
      /DATABASE_SCHEMA_INCOMPATIBLE/,
    );
  } finally {
    await app.$disconnect();
  }
  console.log(
    JSON.stringify({
      status: 'CANONICAL036_DATABASE_VERIFIED',
      database: '55446/exitbond_release036_validation',
      freshReplay: mode === 'initialize',
      migrationCount: history.length,
      canonical036Sha256: expectedHash,
      idempotentRunner: true,
      nonBypassRoles: true,
      newEvidenceTablesRls: true,
      legacyBypassPrivilegesDenied: true,
      old035ExactSourceGuard: 'DENIED_NEW036_SCHEMA_NOT_CONTAINER_IMAGE',
      currentRuntimeSchema: REQUIRED_SCHEMA_MIGRATION,
      currentRuntimeAccepts036: String(REQUIRED_SCHEMA_MIGRATION) === boundary,
      previousClustersPreserved: true,
      cloudOrDocker: 'NOT_RUN',
    }),
  );
} finally {
  try {
    assert.deepEqual(await preserved(previous), previousBefore);
    assert.deepEqual(await preserved(shared), sharedBefore);
  } finally {
    if (connected) await db.end();
    await control.end();
    await previous.end();
    await shared.end();
  }
}
