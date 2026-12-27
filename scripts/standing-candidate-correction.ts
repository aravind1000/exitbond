import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';

const [name, expectedHash] = process.argv.slice(2);
if (
  process.env.EXITBOND_STANDING_CANDIDATE !== '034' ||
  !name ||
  !/^\d{3}_[a-z0-9_]+\.sql$/.test(name) ||
  !expectedHash ||
  !/^[a-f0-9]{64}$/.test(expectedHash)
)
  throw new Error('EXACT_STANDING_CANDIDATE_CORRECTION_AND_HASH_REQUIRED');
const path = resolve('.local/standing-authority-draft/corrections', name);
const sql = await readFile(path, 'utf8');
const digest = (value: unknown) =>
  createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('hex');
assert.equal(digest(sql), expectedHash);
assert(!/\b(?:CREATE|ALTER|DROP)\s+(?:ROLE|USER|DATABASE)\b/i.test(sql));
const target = new pg.Client({
  connectionString: 'postgresql://exitbond_migrator@127.0.0.1:55440/exitbond_standing034_validation',
});
const source = new pg.Client({
  connectionString: 'postgresql://exitbond_migrator@127.0.0.1:55440/exitbond_validation',
});
async function authority(db: pg.Client) {
  const result = [];
  for (const query of [
    "SELECT n.nspname,c.relname,r.rolname,c.relacl,c.relrowsecurity,c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_roles r ON r.oid=c.relowner WHERE n.nspname IN('eb','public') ORDER BY n.nspname,c.relname",
    "SELECT n.nspname,p.proname,pg_get_function_identity_arguments(p.oid),r.rolname,p.proacl,p.prosecdef,p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_roles r ON r.oid=p.proowner WHERE n.nspname IN('eb','public') ORDER BY n.nspname,p.proname,pg_get_function_identity_arguments(p.oid)",
    "SELECT * FROM pg_policies WHERE schemaname IN('eb','public') ORDER BY schemaname,tablename,policyname",
    "SELECT rolname,rolsuper,rolinherit,rolcreaterole,rolcreatedb,rolcanlogin,rolreplication,rolbypassrls,rolconfig FROM pg_roles WHERE rolname LIKE 'exitbond_%' ORDER BY rolname",
    'SELECT parent.rolname AS parent,member.rolname AS member,m.admin_option,m.inherit_option,m.set_option FROM pg_auth_members m JOIN pg_roles parent ON parent.oid=m.roleid JOIN pg_roles member ON member.oid=m.member ORDER BY parent.rolname,member.rolname',
  ])
    result.push((await db.query(query)).rows);
  return digest(result);
}
async function sourceState() {
  return {
    authority: await authority(source),
    history: digest((await source.query('SELECT * FROM exitbond_migrations ORDER BY name')).rows),
    counts: (
      await source.query(
        'SELECT (SELECT count(*)::text FROM users) AS users,(SELECT count(*)::text FROM agreements) AS agreements,(SELECT count(*)::text FROM audit_events) AS audit,(SELECT count(*)::text FROM recovery_jobs) AS jobs,(SELECT count(*)::text FROM journal_entries) AS journal',
      )
    ).rows,
  };
}
await source.connect();
await target.connect();
const sourceBefore = await sourceState(),
  targetAuthority = await authority(target);
try {
  assert.equal(
    (await target.query('SELECT current_database() AS name')).rows[0]?.name,
    'exitbond_standing034_validation',
  );
  const base = (
    await target.query("SELECT details FROM candidate_validation_receipts WHERE kind='CANDIDATE_APPLIED'")
  ).rows[0]?.details;
  assert.equal(base?.sha256, 'c92bb67c1d493912c21b1cff109d8e87a218a15cfb8fd7955a128bd3f367e293');
  const previous = (
    await target.query(
      "SELECT kind,details FROM candidate_validation_receipts WHERE kind LIKE 'CORRECTION_%' ORDER BY kind",
    )
  ).rows;
  assert.equal(
    Number(name.slice(0, 3)),
    previous.length + 1,
    'Corrections must be append-only and sequential',
  );
  for (const row of previous)
    assert.equal(
      digest(
        await readFile(resolve('.local/standing-authority-draft/corrections', row.details.file), 'utf8'),
      ),
      row.details.sha256,
      'Earlier correction source is immutable',
    );
  await target.query('BEGIN');
  try {
    await target.query(sql);
    assert.equal(
      await authority(target),
      targetAuthority,
      'This bounded correction must not expand owners/ACL/RLS/roles/search_path',
    );
    await target.query('INSERT INTO candidate_validation_receipts(kind,details) VALUES($1,$2)', [
      'CORRECTION_' + name.slice(0, 3),
      JSON.stringify({
        file: name,
        sha256: expectedHash,
        priorAuthorityHash: targetAuthority,
        finalCoherentMigrationFreshApply: 'NOT_RUN',
      }),
    ]);
    await target.query('COMMIT');
  } catch (error) {
    await target.query('ROLLBACK');
    throw error;
  }
  console.log(
    JSON.stringify({
      candidate: '034',
      correction: name,
      sha256: expectedHash,
      retainedDatabase: 'exitbond_standing034_validation',
      ownerAclRlsRoleBoundaryUnchanged: true,
      activeMigration: false,
    }),
  );
} finally {
  try {
    assert.deepEqual(await sourceState(), sourceBefore);
    console.log(JSON.stringify({ sharedValidationAndClusterRolesUnchanged: true }));
  } finally {
    await target.end();
    await source.end();
  }
}
