import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Pool } from 'pg';

const manifests = [
  {
    name: '202609230037_notifications',
    file: new URL('../candidates/037_notifications/migration.sql', import.meta.url),
  },
  {
    name: '202609280038_ses_feedback',
    file: new URL('../candidates/038_ses_feedback/migration.sql', import.meta.url),
  },
] as const;
/** No application or migration side effects. Requires future reviewed canonical history.
 * Current035/036 and retained schema-only037 candidates deliberately fail this guard.
 * Build packaging must preserve these exact SQL manifests; absence is explicit failure.
 */
export async function assertSesFeedbackSchema(
  pool: Pool,
  role: 'exitbond_app' | 'exitbond_worker',
): Promise<void> {
  try {
    const roles = await pool.query<{
      rolname: string;
      login: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
    }>('SELECT rolname,session_user AS login,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user');
    const identity = roles.rows[0];
    if (
      !identity ||
      identity.rolname !== role ||
      identity.login !== role ||
      identity.rolsuper ||
      identity.rolbypassrls
    )
      throw Error('INVALID_DATABASE_ROLE');
    const history = await pool.query<{ name: string; checksum: string }>(
      'SELECT name,checksum FROM exitbond_migrations WHERE name=ANY($1::text[])',
      [manifests.map((item) => item.name)],
    );
    for (const manifest of manifests) {
      const bytes = await readFile(manifest.file),
        expected = createHash('sha256').update(bytes).digest('hex');
      if (history.rows.find((item) => item.name === manifest.name)?.checksum !== expected)
        throw Error('MISSING_OR_DRIFTED_SES_SCHEMA');
    }
  } catch {
    throw Error(
      'SES_FEEDBACK_SCHEMA_UNAVAILABLE: reviewed canonical037/038 migration history, exact packaged SQL and dedicated role are required; no migration or runtime switch is automatic',
    );
  }
}
