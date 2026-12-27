import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { PrismaPg } from '@prisma/adapter-pg';
import { type Prisma, PrismaClient } from '../generated/client.ts';

export function createDatabase(connectionString: string) {
  return new PrismaClient({
    adapter: new PrismaPg({
      connectionString,
      max: 10,
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 10000,
    }),
  });
}
export type Database = ReturnType<typeof createDatabase>;
export type Transaction = Prisma.TransactionClient;
export const REQUIRED_SCHEMA_MIGRATION = '202609210035_financial_public';
/** Startup fails before listening against preserved older schemas. This never migrates or redirects a database. */
export async function assertSchemaReady(
  db: Database,
  root = new URL('../prisma/migrations/', import.meta.url),
): Promise<void> {
  try {
    const names = (await readdir(root)).filter(
      (name) => /^\d{12}_/.test(name) && name <= REQUIRED_SCHEMA_MIGRATION,
    );
    const rows = await db.$queryRaw<
      Array<{ name: string; checksum: string }>
    >`SELECT name,checksum FROM exitbond_migrations`;
    if (!names.includes(REQUIRED_SCHEMA_MIGRATION)) throw new Error('MISSING_DEPLOYED_MIGRATION_MANIFEST');
    if (rows.some((row) => !names.includes(row.name)))
      throw new Error('UNKNOWN_OR_NEWER_SCHEMA_REQUIRES_MATCHING_RUNTIME');
    for (const name of names) {
      const checksum = createHash('sha256')
        .update(await readFile(new URL(name + '/migration.sql', root)))
        .digest('hex');
      if (rows.find((row) => row.name === name)?.checksum !== checksum)
        throw new Error('MISSING_OR_DRIFTED_SCHEMA');
    }
  } catch {
    throw new Error(
      'DATABASE_SCHEMA_INCOMPATIBLE: explicitly migrate the selected database through ' +
        REQUIRED_SCHEMA_MIGRATION +
        '; preserved legacy databases are not redirected or modified',
    );
  }
}
export async function withPrincipal<T>(
  db: Database,
  userId: string,
  fn: (tx: Transaction) => Promise<T>,
): Promise<T> {
  return db.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT set_config('exitbond.user_id', ${userId}, true)`;
      return fn(tx);
    },
    { timeout: 10000, maxWait: 5000 },
  );
}
export async function assertApplicationRole(db: Database): Promise<void> {
  const roles = await db.$queryRaw<
    Array<{ rolsuper: boolean; rolbypassrls: boolean; rolname: string }>
  >`SELECT rolsuper,rolbypassrls,rolname FROM pg_roles WHERE rolname = current_user`;
  if (
    !roles[0] ||
    roles[0].rolsuper ||
    roles[0].rolbypassrls ||
    !['exitbond_app', 'exitbond_worker'].includes(roles[0].rolname)
  )
    throw new Error('Database application role must be a dedicated non-bypass role');
}
