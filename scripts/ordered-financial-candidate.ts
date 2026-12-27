import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';

const expectedParts = process.argv.slice(2);
if (
  process.env.EXITBOND_ORDERED_CANDIDATE !== '034035' ||
  expectedParts.length !== 2 ||
  expectedParts.some((value) => !/^[a-f0-9]{64}$/.test(value))
)
  throw Error('EXACT_ORDERED_CANDIDATE_AND_TWO_HASHES_REQUIRED');
const digest = (value: unknown) =>
  createHash('sha256')
    .update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value))
    .digest('hex');
const partNames = ['001_envelopes_and_projection.sql', '002_versioned_public_protocol.sql'];
const parts = await Promise.all(
  partNames.map((name) => readFile('packages/db/candidates/035_financial_public/' + name, 'utf8')),
);
parts.forEach((sql, i) => {
  assert.equal(digest(sql), expectedParts[i]);
  assert(!/\b(?:CREATE|ALTER|DROP)\s+(?:ROLE|USER|DATABASE)\b/i.test(sql));
});
const expected034 = 'c3cd297134c0563fb83074fad45bacb7a6cc5937bce15025668964a69251eafa';
assert.equal(digest(await readFile('packages/db/candidates/034_standing_drill/migration.sql')), expected034);
assert(
  !(await readdir('packages/db/prisma/migrations')).some((name) => /^20260921003[45]_/.test(name)),
  'Candidate must remain outside active migration discovery',
);
const db = new pg.Client({
  connectionString: 'postgresql://exitbond_migrator@127.0.0.1:55442/exitbond_ordered034035_validation',
});
const shared = new pg.Client({
  connectionString: 'postgresql://exitbond_migrator@127.0.0.1:55440/exitbond_validation',
});
async function roles(client: pg.Client) {
  return {
    roles: (
      await client.query(
        "SELECT rolname,rolsuper,rolinherit,rolcreaterole,rolcreatedb,rolcanlogin,rolreplication,rolbypassrls,rolconnlimit,rolvaliduntil,rolconfig FROM pg_roles WHERE rolname LIKE 'exitbond_%' ORDER BY rolname",
      )
    ).rows,
    memberships: (
      await client.query(
        'SELECT parent.rolname AS parent,member.rolname AS member,m.admin_option,m.inherit_option,m.set_option FROM pg_auth_members m JOIN pg_roles parent ON parent.oid=m.roleid JOIN pg_roles member ON member.oid=m.member ORDER BY parent.rolname,member.rolname',
      )
    ).rows,
  };
}
async function authority(client: pg.Client) {
  return {
    functions: (
      await client.query(
        "SELECT n.nspname,p.proname,pg_get_function_identity_arguments(p.oid) AS arguments,pg_get_functiondef(p.oid) AS definition,r.rolname AS owner,p.proacl,p.prosecdef,p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_roles r ON r.oid=p.proowner WHERE n.nspname IN('public','eb') ORDER BY n.nspname,p.proname,arguments",
      )
    ).rows,
    tables: (
      await client.query(
        "SELECT n.nspname,c.relname,c.relkind,r.rolname AS owner,(SELECT jsonb_agg(jsonb_build_object('grantor',pg_get_userbyid(a.grantor),'grantee',CASE WHEN a.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END,'privilege',a.privilege_type,'grantable',a.is_grantable) ORDER BY a.grantor,a.grantee,a.privilege_type,a.is_grantable) FROM aclexplode(coalesce(c.relacl,acldefault(CASE WHEN c.relkind='S' THEN 'S'::\"char\" ELSE 'r'::\"char\" END,c.relowner))) a) AS effective_acl,c.relrowsecurity,c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_roles r ON r.oid=c.relowner WHERE n.nspname IN('public','eb') ORDER BY n.nspname,c.relname",
      )
    ).rows,
    columns: (
      await client.query(
        "SELECT n.nspname,c.relname,a.attname,a.attacl FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN('public','eb') AND a.attnum>0 AND NOT a.attisdropped ORDER BY n.nspname,c.relname,a.attnum",
      )
    ).rows,
    namespaces: (
      await client.query(
        "SELECT nspname,pg_get_userbyid(nspowner) AS owner,nspacl FROM pg_namespace WHERE nspname IN('public','eb') ORDER BY nspname",
      )
    ).rows,
    policies: (
      await client.query(
        "SELECT schemaname,tablename,policyname,permissive,roles,cmd,qual,with_check FROM pg_policies WHERE schemaname IN('public','eb') ORDER BY schemaname,tablename,policyname",
      )
    ).rows,
    extensions: (
      await client.query(
        'SELECT e.extname,e.extversion,n.nspname,r.rolname AS owner FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace JOIN pg_roles r ON r.oid=e.extowner ORDER BY e.extname',
      )
    ).rows,
  };
}
async function protectedShared() {
  return {
    roles: digest(await roles(shared)),
    authority: digest(await authority(shared)),
    history: digest((await shared.query('SELECT * FROM exitbond_migrations ORDER BY name')).rows),
    counts: (
      await shared.query(
        'SELECT (SELECT count(*)::text FROM users) AS users,(SELECT count(*)::text FROM agreements) AS agreements,(SELECT count(*)::text FROM audit_events) AS audit,(SELECT count(*)::text FROM recovery_jobs) AS jobs,(SELECT count(*)::text FROM journal_entries) AS journal',
      )
    ).rows,
  };
}
const financeFunctions = new Set([
  'public_proof',
  'public_proof_v2',
  'public_proof_without_canonical_liabilities_v1',
  'immutable_transaction_envelope',
  'retain_financial_transaction_envelope',
  'financial_transaction_envelope',
]);
function unaffected(snapshot: Awaited<ReturnType<typeof authority>>) {
  return {
    ...snapshot,
    functions: snapshot.functions.filter((row) => !financeFunctions.has(row.proname)),
    tables: snapshot.tables.filter((row) => !row.relname.startsWith('financial_transaction_envelopes')),
    columns: snapshot.columns.filter((row) => !row.relname.startsWith('financial_transaction_envelopes')),
  };
}
async function assertFinancialAuthority() {
  const tables = (
    await db.query(
      "SELECT c.relrowsecurity,r.rolname AS owner FROM pg_class c JOIN pg_roles r ON r.oid=c.relowner WHERE c.oid='financial_transaction_envelopes'::regclass",
    )
  ).rows;
  assert.deepEqual(tables, [{ relrowsecurity: true, owner: 'exitbond_migrator' }]);
  for (const role of ['exitbond_app', 'exitbond_worker', 'exitbond_finance']) {
    const permissions = (
      await db.query(
        "SELECT has_table_privilege($1,'financial_transaction_envelopes','SELECT,INSERT,UPDATE,DELETE') AS direct,has_function_privilege($1,'eb.public_proof(text)','EXECUTE') AS legacy,has_function_privilege($1,'eb.public_proof_without_canonical_liabilities_v1(text)','EXECUTE') AS legacy_inner,has_function_privilege($1,'eb.public_proof_v2(text)','EXECUTE') AS current,has_function_privilege($1,'eb.retain_financial_transaction_envelope(uuid,uuid,text,integer,text,text,jsonb)','EXECUTE') AS retain,has_function_privilege($1,'eb.financial_transaction_envelope(uuid,uuid,text,integer,text,text,text)','EXECUTE') AS read",
        [role],
      )
    ).rows[0];
    assert.deepEqual(permissions, {
      direct: false,
      legacy: false,
      legacy_inner: false,
      current: role === 'exitbond_app',
      retain: role === 'exitbond_finance',
      read: role === 'exitbond_finance',
    });
  }
  const functions = (
    await db.query(
      "SELECT p.proname,r.rolname AS owner,p.prosecdef,p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_roles r ON r.oid=p.proowner WHERE n.nspname='eb' AND p.proname=ANY($1::text[]) ORDER BY p.proname",
      [[...financeFunctions].filter((name) => name !== 'immutable_transaction_envelope')],
    )
  ).rows;
  assert.equal(functions.length, 5);
  assert(
    functions.every(
      (row) =>
        row.owner === 'exitbond_migrator' &&
        row.prosecdef &&
        JSON.stringify(row.proconfig) === JSON.stringify(['search_path=public, pg_temp']),
    ),
  );
  assert.equal(
    (
      await db.query(
        "SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE n.nspname='eb' AND p.proname=ANY($1::text[]) AND a.grantee=0 AND a.privilege_type='EXECUTE'",
        [[...financeFunctions]],
      )
    ).rows[0].n,
    0,
  );
}
await db.connect();
await shared.connect();
const sharedBefore = await protectedShared();
try {
  assert.deepEqual((await db.query('SELECT current_database() AS name,inet_server_port() AS port')).rows[0], {
    name: 'exitbond_ordered034035_validation',
    port: 55442,
  });
  assert.equal(
    String((await db.query('SHOW data_directory')).rows[0].data_directory)
      .replaceAll('\\', '/')
      .toLowerCase(),
    'd:/exitbond/.local/postgres-ordered034035',
  );
  const history = (await db.query('SELECT name,checksum FROM exitbond_migrations ORDER BY name')).rows;
  assert.equal(history.at(-1)?.name, '202609210033_oidc_assurance');
  for (const row of history)
    assert.equal(
      digest(await readFile(`packages/db/prisma/migrations/${row.name}/migration.sql`, 'utf8')),
      row.checksum,
    );
  const receipt034 = (
    await db.query("SELECT name,sha256,base_history_sha256 FROM ordered_candidate_receipts WHERE name='034'")
  ).rows[0];
  assert.deepEqual(receipt034, { name: '034', sha256: expected034, base_history_sha256: digest(history) });
  assert.equal(
    (await db.query("SELECT to_regclass('public.financial_transaction_envelopes') AS value")).rows[0].value,
    null,
    'Never overwrite a retained candidate',
  );
  const before = await authority(db),
    rolesBefore = await roles(db);
  await db.query('BEGIN');
  try {
    for (const sql of parts) await db.query(sql);
    await assertFinancialAuthority();
    assert.deepEqual(unaffected(await authority(db)), unaffected(before));
    assert.deepEqual(await roles(db), rolesBefore);
  } finally {
    await db.query('ROLLBACK');
  }
  assert.deepEqual(await authority(db), before, 'Rollback must restore authority/owners/ACL/RLS exactly');
  await db.query('BEGIN');
  try {
    for (const [i, sql] of parts.entries()) {
      await db.query(sql);
      await db.query(
        'INSERT INTO ordered_candidate_receipts(name,sha256,base_history_sha256) VALUES($1,$2,$3)',
        ['035.' + String(i + 1).padStart(3, '0'), expectedParts[i], digest(history)],
      );
    }
    await assertFinancialAuthority();
    assert.deepEqual(unaffected(await authority(db)), unaffected(before));
    assert.deepEqual(await roles(db), rolesBefore);
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
  console.log(
    JSON.stringify({
      database: '127.0.0.1:55442/exitbond_ordered034035_validation',
      baseline: 'FRESH_NATIVE_CLUSTER_MIGRATION_REPLAY_THROUGH_033',
      predecessor034: expected034,
      candidate035: expectedParts,
      rollbackPreflight: 'PASSED',
      envelopeAuthority: 'FINANCE_FUNCTIONS_ONLY_NO_DIRECT_TABLE_ACCESS',
      legacyPublicProtocol: 'DENIED',
      ownerAclRlsBefore: digest(before),
      ownerAclRlsAfter: digest(await authority(db)),
      unrelatedAuthorityUnchanged: true,
      clusterRolesUnchanged: true,
      activeMigration: false,
      behavioralVerification: 'NOT_RUN_BY_THIS_COMMAND',
    }),
  );
} finally {
  try {
    assert.deepEqual(await protectedShared(), sharedBefore);
    console.log(JSON.stringify({ shared55440RolesSchemaHistoryCountsUnchanged: true }));
  } finally {
    await db.end();
    await shared.end();
  }
}
