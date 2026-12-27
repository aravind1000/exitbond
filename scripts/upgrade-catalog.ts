import { createHash } from 'node:crypto';
import type pg from 'pg';
import { canonicalJson } from '../packages/domain/src/recovery.ts';

export async function roles(db: pg.Client) {
  return {
    settings: (
      await db.query(
        "SELECT rolname,rolsuper,rolinherit,rolcreaterole,rolcreatedb,rolcanlogin,rolreplication,rolbypassrls,rolconfig FROM pg_roles WHERE rolname LIKE 'exitbond_%' ORDER BY rolname",
      )
    ).rows,
    memberships: (
      await db.query(
        'SELECT p.rolname AS parent,u.rolname AS member,m.admin_option,m.inherit_option,m.set_option FROM pg_auth_members m JOIN pg_roles p ON p.oid=m.roleid JOIN pg_roles u ON u.oid=m.member ORDER BY p.rolname,u.rolname',
      )
    ).rows,
  };
}
// Role names, not cluster-specific OIDs; ACL ordering uses those same names.
const acl = (value: string, defaults: string) =>
  `(SELECT jsonb_agg(jsonb_build_object('grantor',pg_get_userbyid(x.grantor),'grantee',CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END,'privilege',x.privilege_type,'grantable',x.is_grantable) ORDER BY pg_get_userbyid(x.grantor),CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END,x.privilege_type,x.is_grantable) FROM aclexplode(coalesce(${value},${defaults})) x)`;
export async function schema(db: pg.Client) {
  const queries = {
    functions: `SELECT n.nspname,p.proname,pg_get_function_identity_arguments(p.oid) AS arguments,pg_get_functiondef(p.oid) AS definition,pg_get_userbyid(p.proowner) AS owner,${acl('p.proacl', "acldefault('f',p.proowner)")} AS acl,p.prosecdef,p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN('public','eb') ORDER BY n.nspname,p.proname,arguments`,
    tables: `SELECT n.nspname,c.relname,c.relkind,pg_get_userbyid(c.relowner) AS owner,${acl('c.relacl', "acldefault(CASE WHEN c.relkind='S' THEN 'S'::\"char\" ELSE 'r'::\"char\" END,c.relowner)")} AS acl,c.relrowsecurity,c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN('public','eb') ORDER BY n.nspname,c.relname`,
    columns: `SELECT n.nspname,c.relname,a.attname,format_type(a.atttypid,a.atttypmod) AS type,a.attnotnull,a.attidentity,a.attgenerated,pg_get_expr(d.adbin,d.adrelid) AS default_value,${acl('a.attacl', 'NULL::aclitem[]')} AS acl FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum WHERE n.nspname IN('public','eb') AND a.attnum>0 AND NOT a.attisdropped ORDER BY n.nspname,c.relname,a.attnum`,
    namespaces: `SELECT nspname,pg_get_userbyid(nspowner) AS owner,${acl('nspacl', "acldefault('n',nspowner)")} AS acl FROM pg_namespace WHERE nspname IN('public','eb') ORDER BY nspname`,
    policies:
      "SELECT schemaname,tablename,policyname,permissive,roles,cmd,qual,with_check FROM pg_policies WHERE schemaname IN('public','eb') ORDER BY schemaname,tablename,policyname",
    extensions:
      'SELECT e.extname,e.extversion,n.nspname,pg_get_userbyid(e.extowner) AS owner FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace ORDER BY e.extname',
    constraints:
      "SELECT n.nspname,c.relname,k.conname,pg_get_constraintdef(k.oid) AS definition FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN('public','eb') ORDER BY n.nspname,c.relname,k.conname",
  };
  const result: Record<string, unknown> = {};
  for (const [key, query] of Object.entries(queries)) result[key] = (await db.query(query)).rows;
  return result;
}
export const digest = (value: unknown) =>
  createHash('sha256')
    .update(
      Buffer.isBuffer(value) || typeof value === 'string'
        ? value
        : canonicalJson(JSON.parse(JSON.stringify(value))),
    )
    .digest('hex');
