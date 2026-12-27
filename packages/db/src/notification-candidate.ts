import { createHash } from 'node:crypto';
import type { Pool } from 'pg';

// Inactive candidate only. Deliberately not added to the canonical 035/036 startup path.
// Observed candidate03 catalog, reviewed with adverse native evidence. This is not
// a release approval, and the database/role checks below reject canonical profiles.
const reviewedDigest = '6a64403cef70ca16ca069c04fb02c6f0cba031810e3a79d76044c89dd328ccb5';
const tables = [
  'notification_identity_issuers',
  'notification_email_assertions',
  'recovery_notice_events',
  'recovery_notice_deliveries',
  'recovery_notice_attempts',
  'user_notifications',
];
const functions = [
  'record_notification_email_assertion',
  'notification_owner',
  'notification_event_owner',
  'notification_email_verified',
  'audit_notification_issuer',
  'guard_notification_attempt',
  'capture_recovery_notice',
  'materialize_recovery_notices',
  'schedule_recovery_notice_reminders',
  'claim_recovery_notice',
  'begin_recovery_notice_send',
  'finish_recovery_notice',
];
export async function notificationCandidateDigest(pool: Pool): Promise<string> {
  const catalog = {
    functions: (
      await pool.query(
        "SELECT p.proname,pg_get_functiondef(p.oid) AS definition,pg_get_userbyid(p.proowner) AS owner,p.proacl::text AS grants FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='eb' AND p.proname=ANY($1::text[]) ORDER BY p.proname",
        [functions],
      )
    ).rows,
    tables: (
      await pool.query(
        "SELECT c.relname,pg_get_userbyid(c.relowner) AS owner,c.relacl::text AS grants,c.relrowsecurity,c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=ANY($1::text[]) ORDER BY c.relname",
        [tables],
      )
    ).rows,
    columns: (
      await pool.query(
        "SELECT c.relname,a.attname,format_type(a.atttypid,a.atttypmod) AS type,a.attnotnull,pg_get_expr(d.adbin,d.adrelid) AS default_value FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum WHERE n.nspname='public' AND c.relname=ANY($1::text[]) AND a.attnum>0 AND NOT a.attisdropped ORDER BY c.relname,a.attnum",
        [tables],
      )
    ).rows,
    constraints: (
      await pool.query(
        "SELECT c.relname,k.conname,pg_get_constraintdef(k.oid) AS definition FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=ANY($1::text[]) ORDER BY c.relname,k.conname",
        [tables],
      )
    ).rows,
    policies: (
      await pool.query(
        "SELECT tablename,policyname,permissive,roles,cmd,qual,with_check FROM pg_policies WHERE schemaname='public' AND tablename=ANY($1::text[]) ORDER BY tablename,policyname",
        [tables],
      )
    ).rows,
    triggers: (
      await pool.query(
        "SELECT c.relname,t.tgname,t.tgenabled,pg_get_triggerdef(t.oid) AS definition FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND NOT t.tgisinternal AND (c.relname=ANY($1::text[]) OR t.tgname IN('recovery_notice_capture','drill_notice_capture')) ORDER BY c.relname,t.tgname",
        [tables],
      )
    ).rows,
  };
  return createHash('sha256').update(JSON.stringify(catalog)).digest('hex');
}
export async function assertNotificationCandidate(pool: Pool): Promise<void> {
  const context = (
    await pool.query<{
      database: string;
      port: number;
      role: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
    }>(
      'SELECT current_database() AS database,inet_server_port() AS port,current_user AS role,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user',
    )
  ).rows[0];
  if (
    !context ||
    !/^exitbond_notifications037_20260923_\d{2}$/.test(context.database) ||
    context.port !== 55444 ||
    !['exitbond_app', 'exitbond_worker'].includes(context.role) ||
    context.rolsuper ||
    context.rolbypassrls
  )
    throw Error('EXPLICIT_ISOLATED_NOTIFICATION_CANDIDATE_REQUIRED');
  if ((await notificationCandidateDigest(pool)) !== reviewedDigest)
    throw Error('NOTIFICATION_CANDIDATE_SCHEMA_MISSING_OR_DRIFTED');
}
