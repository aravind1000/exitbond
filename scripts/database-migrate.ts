import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';
import { requireMigrationBoundary, requireMigrationDatabaseUrl } from '../packages/db/src/configuration.ts';

const url = requireMigrationDatabaseUrl();
// Validate the exact boundary before opening a database connection or creating history tables.
const names = (await readdir(resolve('packages/db/prisma/migrations')))
  .filter((name) => /^\d/.test(name))
  .sort();
const through = requireMigrationBoundary(names);
const db = new pg.Client({ connectionString: url });
await db.connect();
try {
  await db.query(
    'CREATE TABLE IF NOT EXISTS exitbond_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())',
  );
  await db.query('SELECT pg_advisory_lock(42509542)');
  const sources = await Promise.all(
    names.map(async (name) => {
      const sql = await readFile(resolve('packages/db/prisma/migrations', name, 'migration.sql'), 'utf8');
      return { name, sql, checksum: createHash('sha256').update(sql).digest('hex') };
    }),
  );
  const applied = (
    await db.query<{ name: string; checksum: string }>('SELECT name,checksum FROM exitbond_migrations')
  ).rows;
  for (const row of applied)
    if (sources.find((source) => source.name === row.name)?.checksum !== row.checksum)
      throw new Error(`Applied migration changed or removed: ${row.name}`);
  for (const { name, sql, checksum } of sources) {
    if (applied.some((row) => row.name === name) || name > through) continue;
    await db.query('BEGIN');
    try {
      await db.query(sql);
      await db.query('INSERT INTO exitbond_migrations(name,checksum) VALUES($1,$2)', [name, checksum]);
      await db.query('COMMIT');
      console.log(`Applied ${name}`);
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    }
  }
} finally {
  await db.end();
}
