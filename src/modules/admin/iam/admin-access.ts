import type { Knex } from 'knex';
import {
  ADMIN_FEATURES,
  type AdminFeature,
  type PermissionLevel,
  type PermissionMap,
  SUPER_ADMIN_ROLE_ID,
} from './iam.constants';

/** What a signed-in admin may do: their role and its permissions. */
export interface AdminAccess {
  roleId: string | null;
  roleName: string | null;
  isSuperAdmin: boolean;
  /** Every feature, false where the role has no grant */
  permissions: PermissionMap;
}

export const emptyPermissionMap = (): PermissionMap =>
  Object.fromEntries(
    ADMIN_FEATURES.map((f) => [f, { read: false, write: false }]),
  ) as PermissionMap;

export const fullPermissionMap = (): PermissionMap =>
  Object.fromEntries(
    ADMIN_FEATURES.map((f) => [f, { read: true, write: true }]),
  ) as PermissionMap;

/** Rows of admin_role_permission -> a map over every known feature. */
export function toPermissionMap(
  rows: { feature: string; can_read: boolean; can_write: boolean }[],
): PermissionMap {
  const map = emptyPermissionMap();
  for (const row of rows) {
    if (!(ADMIN_FEATURES as readonly string[]).includes(row.feature)) continue;
    const write = row.can_write;
    map[row.feature as AdminFeature] = { read: row.can_read || write, write };
  }
  return map;
}

export function hasPermission(
  access: Pick<AdminAccess, 'isSuperAdmin' | 'permissions'>,
  feature: AdminFeature,
  level: PermissionLevel,
): boolean {
  if (access.isSuperAdmin) return true;
  return access.permissions[feature][level];
}

/** Loads an admin's role and permissions (two small queries). */
export async function loadAdminAccess(
  knex: Knex,
  adminUserId: string,
): Promise<AdminAccess> {
  const role = await knex('admin_user as u')
    .join('admin_role as r', 'r.id', 'u.role_id')
    .where('u.id', adminUserId)
    .first<{ id: string; name: string } | undefined>('r.id', 'r.name');
  if (!role) {
    return {
      roleId: null,
      roleName: null,
      isSuperAdmin: false,
      permissions: emptyPermissionMap(),
    };
  }
  if (role.id === SUPER_ADMIN_ROLE_ID) {
    return {
      roleId: role.id,
      roleName: role.name,
      isSuperAdmin: true,
      permissions: fullPermissionMap(),
    };
  }
  const rows = await knex('admin_role_permission')
    .where({ role_id: role.id })
    .select<
      { feature: string; can_read: boolean; can_write: boolean }[]
    >('feature', 'can_read', 'can_write');
  return {
    roleId: role.id,
    roleName: role.name,
    isSuperAdmin: false,
    permissions: toPermissionMap(rows),
  };
}

/** What a role grants: Super Admin, or its per-feature permissions. */
export type RoleGrant = Pick<AdminAccess, 'isSuperAdmin' | 'permissions'>;

/** Loads what a role grants, or null when it doesn't exist. */
export async function loadRoleGrant(
  knex: Knex,
  roleId: string,
): Promise<RoleGrant | null> {
  if (roleId === SUPER_ADMIN_ROLE_ID) {
    return { isSuperAdmin: true, permissions: fullPermissionMap() };
  }
  const role = await knex('admin_role')
    .where({ id: roleId })
    .first<{ id: string } | undefined>('id');
  if (!role) return null;
  const rows = await knex('admin_role_permission')
    .where({ role_id: roleId })
    .select<
      { feature: string; can_read: boolean; can_write: boolean }[]
    >('feature', 'can_read', 'can_write');
  return { isSuperAdmin: false, permissions: toPermissionMap(rows) };
}

/**
 * Whether `actor` may hand out (or take away) what `grant` gives. A Super
 * Admin may do anything. Anyone else may never touch the Super Admin role, and
 * only grants that are no more than their own, feature by feature, so `iam`
 * write can't be used to climb above the role that has it.
 */
export function canManageGrant(actor: RoleGrant, grant: RoleGrant): boolean {
  if (actor.isSuperAdmin) return true;
  if (grant.isSuperAdmin) return false;
  return ADMIN_FEATURES.every(
    (f) =>
      (!grant.permissions[f].read || actor.permissions[f].read) &&
      (!grant.permissions[f].write || actor.permissions[f].write),
  );
}
