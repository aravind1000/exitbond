/** No local fallback: loading Prisma configuration must never silently select retained data. */
export function requireMigrationDatabaseUrl(env: Readonly<Record<string, string | undefined>> = process.env) {
  const value = env.DATABASE_ADMIN_URL;
  if (!value || value.trim() !== value) throw new Error('DATABASE_ADMIN_URL_REQUIRED');
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('DATABASE_ADMIN_URL_INVALID');
  }
  if (
    !['postgresql:', 'postgres:'].includes(parsed.protocol) ||
    !parsed.hostname ||
    parsed.pathname.length <= 1 ||
    parsed.hash
  )
    throw new Error('DATABASE_ADMIN_URL_INVALID');
  return value;
}

/** Publication of a newer SQL file is never authority to apply it implicitly. */
export function requireMigrationBoundary(
  names: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  const value = env.MIGRATE_THROUGH;
  if (!value || !/^\d{12}_[a-z0-9_]+$/.test(value) || !names.includes(value))
    throw new Error('EXPLICIT_EXISTING_MIGRATE_THROUGH_REQUIRED');
  return value;
}
