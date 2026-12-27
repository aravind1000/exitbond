export const roles = [
  'vendor_owner',
  'vendor_admin',
  'vendor_operator',
  'customer_owner',
  'customer_member',
  'reviewer',
  'migration_provider',
  'platform_support',
  'platform_security',
] as const;
export type Role = (typeof roles)[number];
export type Permission =
  | 'organization:manage'
  | 'integration:manage'
  | 'agreement:draft'
  | 'agreement:accept'
  | 'recovery:request'
  | 'agreement:read'
  | 'key:manage'
  | 'audit:read';
const permissions: Record<Role, readonly Permission[]> = {
  vendor_owner: [
    'organization:manage',
    'integration:manage',
    'agreement:draft',
    'agreement:accept',
    'recovery:request',
    'agreement:read',
    'key:manage',
    'audit:read',
  ],
  vendor_admin: [
    'organization:manage',
    'integration:manage',
    'agreement:draft',
    'recovery:request',
    'agreement:read',
    'key:manage',
    'audit:read',
  ],
  vendor_operator: ['recovery:request', 'agreement:read'],
  customer_owner: [
    'organization:manage',
    'integration:manage',
    'agreement:accept',
    'recovery:request',
    'agreement:read',
    'key:manage',
    'audit:read',
  ],
  customer_member: ['agreement:read'],
  reviewer: [],
  migration_provider: [],
  platform_support: [],
  platform_security: [],
};
export function permits(role: string, permission: Permission): boolean {
  return roles.includes(role as Role) && permissions[role as Role].includes(permission);
}
export function validOrganizationRole(kind: string, role: string): boolean {
  return kind === 'VENDOR' ? role.startsWith('vendor_') : kind === 'CUSTOMER' && role.startsWith('customer_');
}
