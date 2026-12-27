import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import type { Pool } from 'pg';
import type { Database, Transaction } from './client.ts';
import {
  type NotificationRuntimeSchema,
  notificationRuntimeSelection,
} from './notification-runtime-schema.ts';
export type RuntimeProfile = NotificationRuntimeSchema;
export type RuntimeRole = 'exitbond_app' | 'exitbond_worker' | 'exitbond_drill_broker';

// Explicit inventory, not directory discovery: omitting an old packaged file and its
// history row must not turn an incomplete distribution into an accepted schema.
const current = [
  '202609210001_foundation',
  '202609210002_integrity',
  '202609210003_job_recovery',
  '202609210004_finance',
  '202609210005_rls_bootstrap',
  '202609210006_finance_validation',
  '202609210007_claims_migration',
  '202609210008_claim_history_delivery',
  '202609210009_wallets',
  '202609210010_webhooks',
  '202609210011_organization_lifecycle',
  '202609210012_invitation_delivery',
  '202609210013_connections',
  '202609210014_billing_commands',
  '202609210015_recovery_lifecycle',
  '202609210016_public_proofs',
  '202609210017_finance_operations',
  '202609210017_recovery_retention',
  '202609210018_support_privacy',
  '202609210019_finance_access_audit',
  '202609210020_finance_validation_permission',
  '202609210021_storage_verification',
  '202609210022_support_read_visibility',
  '202609210023_storage_inspection',
  '202609210024_storage_inspection_alias',
  '202609210025_storage_onboarding',
  '202609210026_multipart_checkpoint_fencing',
  '202609210027_financial_binding',
  '202609210028_multipart_json_precedence',
  '202609210029_financial_assignment_hardening',
  '202609210030_isolated_recovery_dispatch',
  '202609210031_indexer_health',
  '202609210032_reconciliation_binding_projection',
  '202609210033_oidc_assurance',
  '202609210034_standing_drill',
  '202609210035_financial_public',
] as const;
const future = [
  [
    '202609230036_accepted_work_revalidation',
    '../prisma/migrations/202609230036_accepted_work_revalidation/migration.sql',
  ],
  ['202609230037_notifications', '../candidates/037_notifications/migration.sql'],
  ['202609280038_ses_feedback', '../candidates/038_ses_feedback/migration.sql'],
  ['202609290039_general_notifications', '../candidates/039_general_notifications/migration.sql'],
  ['202609290040_privacy_fulfillment', '../candidates/040_privacy_fulfillment/migration.sql'],
  ['202609290041_migration_delivery', '../candidates/041_migration_delivery/migration.sql'],
] as const;

/** Describes immutable artifacts only. Does not publish, approve or apply a migration. */
export async function runtimeManifest(
  profile: RuntimeProfile,
  packagedRoot?: URL,
): Promise<Array<{ name: string; file: URL }>> {
  const counts: Record<RuntimeProfile, number> = {
    release035: 0,
    ses038: 3,
    operations040: 5,
    operations041: 6,
  };
  if (!Object.hasOwn(counts, profile)) throw Error('EXPLICIT_RUNTIME_PROFILE_REQUIRED');
  return [
    ...current.map((name) => ({ name, path: `../prisma/migrations/${name}/migration.sql` })),
    ...future.slice(0, counts[profile]).map(([name, path]) => ({ name, path })),
  ].map(({ name, path }) => ({
    name,
    file: packagedRoot ? new URL(`${name}/migration.sql`, packagedRoot) : new URL(path, import.meta.url),
  }));
}

/** Same role and exact full history on every service; never migrates or falls back. */
export async function assertRuntimeDatabase(
  db: Pick<Database | Transaction, '$queryRaw'>,
  role: RuntimeRole,
  env: NodeJS.ProcessEnv = process.env,
  packagedRoot?: URL,
): Promise<void> {
  try {
    const profile = notificationRuntimeSelection(env);
    if (!['exitbond_app', 'exitbond_worker', 'exitbond_drill_broker'].includes(role))
      throw Error('DEDICATED_RUNTIME_ROLE_REQUIRED');
    const [identity] = await db.$queryRaw<
      Array<{ rolname: string; login: string; rolsuper: boolean; rolbypassrls: boolean }>
    >`
      SELECT rolname,session_user AS login,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user`;
    if (
      !identity ||
      identity.rolname !== role ||
      identity.login !== role ||
      identity.rolsuper ||
      identity.rolbypassrls
    )
      throw Error('DEDICATED_RUNTIME_ROLE_REQUIRED');
    const manifest = await runtimeManifest(profile, packagedRoot);
    const rows = await db.$queryRaw<
      Array<{ name: string; checksum: string }>
    >`SELECT name,checksum FROM exitbond_migrations ORDER BY name`;
    const recorded = new Map(rows.map((row) => [row.name, row.checksum]));
    if (rows.length !== manifest.length || recorded.size !== rows.length)
      throw Error('EXACT_SCHEMA_HISTORY_REQUIRED');
    for (const entry of manifest) {
      const stat = await lstat(entry.file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4 * 1024 * 1024)
        throw Error('PACKAGED_SQL_REQUIRED');
      const expected = createHash('sha256')
        .update(await readFile(entry.file))
        .digest('hex');
      if (recorded.get(entry.name) !== expected) throw Error('MISSING_OR_DRIFTED_SCHEMA');
    }
  } catch {
    throw Error(
      'RUNTIME_SCHEMA_INCOMPATIBLE: exact packaged history and dedicated login required; no automatic migration, fallback or approval',
    );
  }
}

/** The same read-only guard for dedicated pg-based consumers. Guard queries have no interpolated values. */
export async function assertRuntimePool(
  pool: Pool,
  role: RuntimeRole,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const catalog = {
    $queryRaw: async (strings: TemplateStringsArray) => {
      if (strings.length !== 1) throw Error('STATIC_RUNTIME_QUERY_REQUIRED');
      return (await pool.query(strings[0]!)).rows;
    },
  } as Pick<Database, '$queryRaw'>;
  await assertRuntimeDatabase(catalog, role, env);
}
