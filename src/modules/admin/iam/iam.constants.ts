/**
 * Admin RBAC vocabulary. A role grants read and/or write per feature; write
 * implies read. Reads are GET/HEAD, everything else is a write (see
 * AdminSessionGuard). The admin dashboard keeps a copy of ADMIN_FEATURES.
 */
export const ADMIN_FEATURES = [
  'dashboard',
  'member',
  'transaction',
  'bank_review',
  'settlement_review',
  'log',
  'iam',
  'mcp',
] as const;

export type AdminFeature = (typeof ADMIN_FEATURES)[number];

export type PermissionLevel = 'read' | 'write';

export interface FeaturePermission {
  read: boolean;
  write: boolean;
}

export type PermissionMap = Record<AdminFeature, FeaturePermission>;

/** Labels for the role editor; `writeLabel` null means the feature has no writes. */
export const FEATURE_CATALOGUE: Record<
  AdminFeature,
  { label: string; description: string; writeLabel: string | null }
> = {
  dashboard: {
    label: 'Dashboard',
    description: 'Collected amounts, members and bitcoin totals',
    writeLabel: null,
  },
  member: {
    label: 'Members',
    description: 'Telegram members, KYC and what they have bought',
    writeLabel: null,
  },
  transaction: {
    label: 'Transactions',
    description: 'PayHere payments (plan charges and one-time buys) and sales',
    writeLabel: null,
  },
  bank_review: {
    label: 'Bank reviews',
    description: 'Bank accounts members add for selling bitcoin',
    writeLabel: 'Approve and reject accounts',
  },
  settlement_review: {
    label: 'Settlement reviews',
    description: 'Stopped, held and refunded payments that need a person',
    writeLabel: 'Retry, release holds, mark refunded, cancel plans',
  },
  log: {
    label: 'Audit log',
    description: 'Who did what in the dashboard and through MCP',
    writeLabel: null,
  },
  iam: {
    label: 'Admins and roles',
    description: 'Admin accounts, roles and their permissions',
    writeLabel: 'Add admins, change roles, deactivate',
  },
  mcp: {
    label: 'Claude (MCP)',
    description: 'Connect Claude to read the database as this admin',
    writeLabel: null,
  },
};

/** Fixed ids of the system roles seeded by the RBAC migration. */
export const SYSTEM_ROLE_IDS = {
  superAdmin: '00000000-0000-4000-8000-000000000001',
  admin: '00000000-0000-4000-8000-000000000002',
  support: '00000000-0000-4000-8000-000000000003',
  bankReviewer: '00000000-0000-4000-8000-000000000004',
} as const;

/** Super Admin can do everything, is never checked per feature and can't be edited. */
export const SUPER_ADMIN_ROLE_ID = SYSTEM_ROLE_IDS.superAdmin;
