import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import pg from 'pg';

const configurations = {
  '034': {
    database: 'exitbond_standing034_validation',
    flag: 'EXITBOND_STANDING_CANDIDATE',
    sql: '.local/standing-authority-draft/migration034/migration.sql',
  },
  '035': {
    database: 'exitbond_finance035_validation',
    flag: 'EXITBOND_FINANCE_CANDIDATE',
    sql: '.local/finance035-candidate/migration.sql',
  },
} as const;
const candidate = process.argv[2];
if (candidate !== '034' && candidate !== '035') throw Error('EXPLICIT_SUPPORTED_CANDIDATE_REQUIRED');
const configuration = configurations[candidate],
  mode = process.argv[3];
if (
  process.env[configuration.flag] !== candidate ||
  !['base', 'verify-base', 'apply', 'correct'].includes(mode ?? '') ||
  (mode === 'correct' && candidate !== '035')
)
  throw Error('EXPLICIT_CANDIDATE_OPT_IN_REQUIRED');
const sourceUrl = 'postgresql://exitbond_migrator@127.0.0.1:55440/exitbond_validation';
const targetUrl = new URL(sourceUrl);
targetUrl.pathname = '/' + configuration.database;
const source = new pg.Client({ connectionString: sourceUrl });
let target: pg.Client | undefined;
const digest = (value: unknown) =>
  createHash('sha256')
    .update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value))
    .digest('hex');
const boundary = '202609210033_oidc_assurance';
async function command(name: string, args: string[]) {
  await new Promise<void>((accept, reject) => {
    const child = spawn(
      join(process.env.POSTGRES_BIN ?? 'C:/Program Files/PostgreSQL/17/bin', name + '.exe'),
      args,
      { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] },
    );
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', reject);
    child.on('exit', (code) =>
      code === 0 ? accept() : reject(Error(name + '_FAILED:' + stderr.slice(0, 1200))),
    );
  });
}
async function roles(db: pg.Client) {
  return digest({
    roles: (
      await db.query(
        "SELECT rolname,rolsuper,rolinherit,rolcreaterole,rolcreatedb,rolcanlogin,rolreplication,rolbypassrls,rolconnlimit,rolvaliduntil,rolconfig FROM pg_roles WHERE rolname LIKE 'exitbond_%' ORDER BY rolname",
      )
    ).rows,
    memberships: (
      await db.query(
        'SELECT parent.rolname AS parent,member.rolname AS member,m.admin_option,m.inherit_option,m.set_option FROM pg_auth_members m JOIN pg_roles parent ON parent.oid=m.roleid JOIN pg_roles member ON member.oid=m.member ORDER BY parent.rolname,member.rolname',
      )
    ).rows,
  });
}
async function schema(db: pg.Client) {
  const queries = {
    functions:
      "SELECT n.nspname,p.proname,pg_get_function_identity_arguments(p.oid) AS arguments,pg_get_functiondef(p.oid) AS definition,r.rolname AS owner,p.proacl,p.prosecdef,p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_roles r ON r.oid=p.proowner WHERE n.nspname IN('public','eb') ORDER BY n.nspname,p.proname,arguments",
    tables:
      "SELECT n.nspname,c.relname,c.relkind,r.rolname AS owner,(SELECT jsonb_agg(jsonb_build_object('grantor',pg_get_userbyid(a.grantor),'grantee',CASE WHEN a.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END,'privilege',a.privilege_type,'grantable',a.is_grantable) ORDER BY a.grantor,a.grantee,a.privilege_type,a.is_grantable) FROM aclexplode(coalesce(c.relacl,acldefault(CASE WHEN c.relkind='S' THEN 'S'::\"char\" ELSE 'r'::\"char\" END,c.relowner))) a) AS effective_acl,c.relrowsecurity,c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_roles r ON r.oid=c.relowner WHERE n.nspname IN('public','eb') ORDER BY n.nspname,c.relname",
    policies:
      "SELECT schemaname,tablename,policyname,permissive,roles,cmd,qual,with_check FROM pg_policies WHERE schemaname IN('public','eb') ORDER BY schemaname,tablename,policyname",
    extensions:
      'SELECT e.extname,e.extversion,n.nspname,r.rolname AS owner FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace JOIN pg_roles r ON r.oid=e.extowner ORDER BY e.extname',
  };
  const result: Record<string, unknown> = {};
  for (const [name, query] of Object.entries(queries)) result[name] = (await db.query(query)).rows;
  return digest(result);
}
async function preservedSource() {
  return {
    roles: await roles(source),
    schema: await schema(source),
    history: digest(
      (await source.query('SELECT name,checksum,applied_at FROM exitbond_migrations ORDER BY name')).rows,
    ),
    counts: (
      await source.query(
        'SELECT (SELECT count(*)::text FROM users) AS users,(SELECT count(*)::text FROM agreements) AS agreements,(SELECT count(*)::text FROM audit_events) AS audit,(SELECT count(*)::text FROM recovery_jobs) AS jobs,(SELECT count(*)::text FROM journal_entries) AS journal',
      )
    ).rows[0],
  };
}
await source.connect();
let before: Awaited<ReturnType<typeof preservedSource>> | undefined;
try {
  assert.equal(
    (await source.query('SELECT current_database() AS name,inet_server_port() AS port,current_user AS actor'))
      .rows[0]?.name,
    'exitbond_validation',
  );
  const names = (await readdir('packages/db/prisma/migrations')).filter((name) => /^\d/.test(name)).sort();
  assert(
    !names.some((name) => name > boundary),
    'Candidate setup requires active migrations through033 only',
  );
  const history = (
    await source.query<{ name: string; checksum: string; applied_at: Date }>(
      'SELECT name,checksum,applied_at FROM exitbond_migrations ORDER BY name',
    )
  ).rows;
  assert.equal(history.at(-1)?.name, boundary);
  for (const row of history)
    assert.equal(
      digest(await readFile(join('packages/db/prisma/migrations', row.name, 'migration.sql'), 'utf8')),
      row.checksum,
      'Source migration checksum mismatch',
    );
  assert.equal(history.length, names.length, 'Shared source history must match complete active033 boundary');
  before = await preservedSource();
  const exists =
    (await source.query('SELECT 1 FROM pg_database WHERE datname=$1', [configuration.database])).rowCount ===
    1;
  if (mode === 'base' || mode === 'verify-base') {
    assert(
      mode === 'base' ? !exists : exists,
      'Exact candidate existence does not match requested operation; never recreate or truncate it',
    );
    const directory = resolve('.local', 'candidate-databases', candidate);
    await mkdir(directory, { recursive: true });
    const archive = join(directory, 'base033-schema.dump');
    if (mode === 'base') {
      await command('pg_dump', [
        '--host=127.0.0.1',
        '--port=55440',
        '--username=exitbond_migrator',
        '--dbname=exitbond_validation',
        '--schema-only',
        '--format=custom',
        '--file=' + archive,
      ]);
      await command('createdb', [
        '--host=127.0.0.1',
        '--port=55440',
        '--username=exitbond_migrator',
        '--owner=exitbond_migrator',
        configuration.database,
      ]);
      // Preserve original owners and ACLs: deliberately no --no-owner or --no-acl.
      await command('pg_restore', [
        '--host=127.0.0.1',
        '--port=55440',
        '--username=exitbond_migrator',
        '--dbname=' + configuration.database,
        '--exit-on-error',
        archive,
      ]);
    }
    target = new pg.Client({ connectionString: targetUrl.toString() });
    await target.connect();
    assert.equal(
      await schema(target),
      before.schema,
      'Schema owners, function bodies/search_path, ACLs, RLS and extensions must be identical',
    );
    assert.equal(
      (await target.query('SELECT count(*)::text AS n FROM users')).rows[0]?.n,
      '0',
      'No tenant data may be copied',
    );
    assert.equal(
      (await target.query('SELECT count(*)::text AS n FROM exitbond_migrations')).rows[0]?.n,
      '0',
      'Base provenance must not already exist',
    );
    for (const row of history)
      await target.query('INSERT INTO exitbond_migrations(name,checksum,applied_at) VALUES($1,$2,$3)', [
        row.name,
        row.checksum,
        row.applied_at,
      ]);
    await target.query(
      'CREATE TABLE candidate_validation_receipts(kind text PRIMARY KEY,details jsonb NOT NULL,recorded_at timestamptz NOT NULL DEFAULT clock_timestamp())',
    );
    await target.query('INSERT INTO candidate_validation_receipts(kind,details) VALUES($1,$2)', [
      'CLONED_SCHEMA_BASE',
      JSON.stringify({
        source: '127.0.0.1:55440/exitbond_validation',
        through: boundary,
        schemaHash: before.schema,
        historyHash: before.history,
        archiveSha256: digest(await readFile(archive)),
        noTenantRowsCopied: true,
        ownerAclRlsSearchPathExtensionsMatched: true,
        freshMigrationReplay: false,
      }),
    ]);
    console.log(
      JSON.stringify({
        status: 'CLONED_SCHEMA_BASE',
        candidate,
        retainedDatabase: configuration.database,
        sourceSchemaHash: before.schema,
        migrationHistoryHash: before.history,
        freshMigrationReplay: false,
        orderedCandidateCompatibility: 'NOT_RUN',
      }),
    );
  } else {
    assert(exists, 'Candidate base must exist before candidate application');
    const sql = await readFile(
        mode === 'correct' ? '.local/finance035-candidate/public-proof-v2.sql' : configuration.sql,
        'utf8',
      ),
      hash = digest(sql);
    assert.equal(process.argv[4], hash, 'Explicit reviewed candidate SHA256 required');
    assert(
      !/\b(?:CREATE|ALTER|DROP)\s+(?:ROLE|USER|DATABASE)\b/i.test(sql),
      'Candidate cannot alter cluster roles or databases',
    );
    target = new pg.Client({ connectionString: targetUrl.toString() });
    await target.connect();
    assert.equal(
      (
        await target.query(
          "SELECT count(*)::text AS n FROM candidate_validation_receipts WHERE kind='CLONED_SCHEMA_BASE'",
        )
      ).rows[0]?.n,
      '1',
    );
    const kind = mode === 'correct' ? 'PUBLIC_PROOF_V2_PROTOCOL' : 'CANDIDATE_APPLIED';
    assert.equal(
      (
        await target.query('SELECT count(*)::text AS n FROM candidate_validation_receipts WHERE kind=$1', [
          kind,
        ])
      ).rows[0]?.n,
      '0',
      'Applied candidate source is immutable',
    );
    if (mode === 'correct')
      assert.equal(
        (
          await target.query(
            "SELECT details->>'sha256' AS hash FROM candidate_validation_receipts WHERE kind='CANDIDATE_APPLIED'",
          )
        ).rows[0]?.hash,
        digest(await readFile(configuration.sql, 'utf8')),
        'Original candidate hash must remain unchanged',
      );
    await target.query('BEGIN');
    try {
      await target.query(sql);
      await target.query('INSERT INTO candidate_validation_receipts(kind,details) VALUES($1,$2)', [
        kind,
        JSON.stringify({
          candidate,
          sha256: hash,
          absentPredecessors: candidate === '035' ? ['034'] : [],
          orderedMigrationCompatibility: 'NOT_RUN',
          sourceBase: boundary,
        }),
      ]);
      await target.query('COMMIT');
    } catch (error) {
      await target.query('ROLLBACK');
      throw error;
    }
    console.log(
      JSON.stringify({
        status: kind,
        candidate,
        candidateSha256: hash,
        retainedDatabase: configuration.database,
        absentPredecessors: candidate === '035' ? ['034'] : [],
        orderedMigrationCompatibility: 'NOT_RUN',
      }),
    );
  }
} finally {
  try {
    if (before) {
      const after = await preservedSource();
      assert.deepEqual(after, before, 'Shared source or cluster roles changed during candidate setup');
      console.log(
        JSON.stringify({
          sharedValidationAndClusterRolesUnchanged: true,
          sourceSchemaHash: after.schema,
          sourceHistoryHash: after.history,
        }),
      );
    }
  } finally {
    await target?.end();
    await source.end();
  }
}
