import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import type { Pool } from 'pg';

export type NotificationRuntimeSchema = 'release035' | 'ses038' | 'operations040' | 'operations041';
/** A runtime selector, never a migration, approval, provider profile or automatic upgrade. */
export function notificationRuntimeSelection(env: NodeJS.ProcessEnv): NotificationRuntimeSchema {
  const selection = env.EXITBOND_RUNTIME_SCHEMA ?? 'release035';
  if (!['release035', 'ses038', 'operations040', 'operations041'].includes(selection))
    throw Error('RUNTIME_SCHEMA: explicitly select a packaged reviewed runtime version');
  if (selection === 'release035' && env.SES_NOTIFICATION_PROFILE_ID !== undefined)
    throw Error(
      'RUNTIME_SCHEMA: SES notification configuration requires the separately reviewed ses038 runtime',
    );
  return selection as NotificationRuntimeSchema;
}

/** Future runtime only. Full ordered manifest history is required, including036.
 * Schema-only candidate clones intentionally fail. Does not write history, apply SQL,
 * publish a canonical migration or modify the strict current035 startup guard.
 */
export async function assertReviewedNotificationRuntime(
  pool: Pool,
  role: 'exitbond_app' | 'exitbond_worker',
): Promise<void> {
  try {
    const identity = (
      await pool.query<{
        rolname: string;
        login: string;
        rolsuper: boolean;
        rolbypassrls: boolean;
      }>(
        'SELECT rolname,session_user AS login,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user',
      )
    ).rows[0];
    if (
      !identity ||
      identity.rolname !== role ||
      identity.login !== role ||
      identity.rolsuper ||
      identity.rolbypassrls
    )
      throw Error('DEDICATED_DATABASE_ROLE_REQUIRED');
    const root = new URL('../prisma/migrations/', import.meta.url);
    const boundary = '202609230036_accepted_work_revalidation';
    const names = (await readdir(root)).filter((name) => /^\d{12}_/.test(name) && name <= boundary).sort();
    if (!names.includes(boundary)) throw Error('PACKAGED_SCHEMA_MANIFEST_REQUIRED');
    const manifests = names.map((name) => ({ name, file: new URL(`${name}/migration.sql`, root) }));
    manifests.push(
      {
        name: '202609230037_notifications',
        file: new URL('../candidates/037_notifications/migration.sql', import.meta.url),
      },
      {
        name: '202609280038_ses_feedback',
        file: new URL('../candidates/038_ses_feedback/migration.sql', import.meta.url),
      },
    );
    const rows = (
      await pool.query<{ name: string; checksum: string }>(
        'SELECT name,checksum FROM exitbond_migrations ORDER BY name',
      )
    ).rows;
    const recorded = new Map(rows.map((row) => [row.name, row.checksum]));
    if (rows.length !== manifests.length || recorded.size !== rows.length)
      throw Error('EXACT_SCHEMA_HISTORY_REQUIRED');
    for (const manifest of manifests) {
      const expected = createHash('sha256')
        .update(await readFile(manifest.file))
        .digest('hex');
      if (recorded.get(manifest.name) !== expected) throw Error('MISSING_OR_DRIFTED_SCHEMA');
    }
  } catch {
    throw Error(
      'NOTIFICATION_RUNTIME_SCHEMA_UNAVAILABLE: exact reviewed000-038 history, packaged SQL and dedicated database login required; no migration or runtime switch is automatic',
    );
  }
}
