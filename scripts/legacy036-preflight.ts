import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';

if (process.env.EXITBOND_UPGRADE_FIXTURE !== '033035') throw Error('EXPLICIT_UPGRADE_FIXTURE_REQUIRED');
const db = new pg.Client({
  connectionString: 'postgresql://exitbond_migrator@127.0.0.1:55444/exitbond_upgrade033035_validation',
});
await db.connect();
const sql = await readFile('packages/db/candidates/036_accepted_work_revalidation/migration.sql', 'utf8');
const hash = createHash('sha256').update(sql).digest('hex');
try {
  assert.equal(
    (await db.query('SELECT current_database() AS name')).rows[0].name,
    'exitbond_upgrade033035_validation',
  );
  assert.equal(
    (await db.query('SELECT name FROM exitbond_migrations ORDER BY name DESC LIMIT 1')).rows[0].name,
    '202609210035_financial_public',
  );
  const history = JSON.stringify((await db.query('SELECT * FROM exitbond_migrations ORDER BY name')).rows);
  await db.query('BEGIN');
  try {
    await db.query(sql);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM drill_legacy_revalidations')).rows[0].n, 1);
    assert.equal(
      (
        await db.query(
          'SELECT j.state FROM recovery_drill_jobs j JOIN drill_legacy_revalidations l ON l.job_id=j.id',
        )
      ).rows[0].state,
      'WAITING_DEPENDENCY',
    );
    for (const role of ['exitbond_app', 'exitbond_worker']) {
      assert.equal(
        (
          await db.query(
            "SELECT has_function_privilege($1,'eb.record_drill_resource_attestation(uuid,text,jsonb,jsonb)','EXECUTE') AS allowed",
            [role],
          )
        ).rows[0].allowed,
        false,
      );
      assert.equal(
        (
          await db.query("SELECT has_table_privilege($1,'drill_resource_attestations','INSERT') AS allowed", [
            role,
          ])
        ).rows[0].allowed,
        false,
      );
    }
    assert.equal(
      (
        await db.query(
          "SELECT has_function_privilege('exitbond_drill_broker','eb.record_drill_resource_attestation(uuid,text,jsonb,jsonb)','EXECUTE') AS allowed",
        )
      ).rows[0].allowed,
      true,
    );
  } finally {
    await db.query('ROLLBACK');
  }
  assert.equal(
    (await db.query("SELECT to_regclass('drill_legacy_revalidations') AS value")).rows[0].value,
    null,
  );
  assert.equal(
    JSON.stringify((await db.query('SELECT * FROM exitbond_migrations ORDER BY name')).rows),
    history,
  );
  console.log(
    JSON.stringify({
      status: 'ROLLBACK_PREFLIGHT_PASSED',
      candidateSha256: hash,
      database: '55444/exitbond_upgrade033035_validation',
      candidateApplied: false,
      scope: 'SQL_SYNTAX_LEGACY_ENROLLMENT_AND_ROLE_BOUNDARY_ONLY',
    }),
  );
} finally {
  await db.end();
}
