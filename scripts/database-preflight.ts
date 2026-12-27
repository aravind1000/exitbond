import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';

const name = process.argv[2],
  url = process.env.DATABASE_ADMIN_URL;
if (!name || !/^\d{12}_[a-z0-9_]+$/.test(name) || !url)
  throw new Error('Exact migration name and isolated admin database required');
const target = new URL(url);
if (target.hostname !== '127.0.0.1' || target.port !== '55440' || target.pathname !== '/exitbond_validation')
  throw new Error('Draft preflight only permits the separately named validation database');
const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  await client.query('BEGIN');
  const existing = await client.query('SELECT 1 FROM exitbond_migrations WHERE name=$1', [name]);
  if (existing.rowCount)
    throw new Error('Applied migrations are immutable; preflight requires an unapplied migration');
  await client.query(await readFile(resolve('packages/db/prisma/migrations', name, 'migration.sql'), 'utf8'));
  console.log(JSON.stringify({ migration: name, status: 'SQL_TRANSACTION_VALIDATED', persisted: false }));
} finally {
  await client.query('ROLLBACK');
  await client.end();
}
