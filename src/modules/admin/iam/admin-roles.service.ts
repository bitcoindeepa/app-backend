import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Knex } from 'knex';
import { KnexService } from '../../knex/knex.service';
import {
  type AdminAccess,
  canManageGrant,
  fullPermissionMap,
  loadRoleGrant,
  toPermissionMap,
} from './admin-access';
import type { PermissionsInput } from './dto/iam.dto';
import {
  ADMIN_FEATURES,
  type AdminFeature,
  type PermissionMap,
  SUPER_ADMIN_ROLE_ID,
} from './iam.constants';

export interface RoleView {
  id: string;
  name: string;
  description: string;
  isSystem: boolean;
  isSuperAdmin: boolean;
  permissions: PermissionMap;
  adminCount: number;
  createdAt: string;
}

type RoleRow = {
  id: string;
  name: string;
  description: string;
  is_system: boolean;
  created_at: Date;
  admin_count: string | number;
};

const UNIQUE_VIOLATION = '23505';

/** Validates { feature: { read, write } } and returns the rows to store (write implies read). */
export function parsePermissions(input: PermissionsInput) {
  const rows: {
    feature: AdminFeature;
    can_read: boolean;
    can_write: boolean;
  }[] = [];
  for (const [feature, value] of Object.entries(input)) {
    if (!(ADMIN_FEATURES as readonly string[]).includes(feature)) {
      throw new BadRequestException(`Unknown feature: ${feature}`);
    }
    const { read = false, write = false } = value ?? {};
    if (typeof read !== 'boolean' || typeof write !== 'boolean') {
      throw new BadRequestException(
        `${feature}: read and write must be booleans`,
      );
    }
    if (read || write) {
      rows.push({
        feature: feature as AdminFeature,
        can_read: true,
        can_write: write,
      });
    }
  }
  return rows;
}

@Injectable()
export class AdminRolesService {
  constructor(private readonly db: KnexService) {}

  async list(): Promise<RoleView[]> {
    const knex = this.db.knex;
    const roles = await knex('admin_role as r')
      .select<RoleRow[]>(
        'r.id',
        'r.name',
        'r.description',
        'r.is_system',
        'r.created_at',
        knex.raw(
          "(SELECT count(*) FROM admin_user u WHERE u.role_id = r.id AND u.role = 'admin') AS admin_count",
        ),
      )
      // System roles first (Super Admin on top), then custom ones by name
      .orderByRaw('r.is_system DESC, r.id = ? DESC, lower(r.name)', [
        SUPER_ADMIN_ROLE_ID,
      ]);
    const grants = await knex('admin_role_permission').select<
      {
        role_id: string;
        feature: string;
        can_read: boolean;
        can_write: boolean;
      }[]
    >('role_id', 'feature', 'can_read', 'can_write');
    return roles.map((role) => this.toView(role, grants));
  }

  async get(id: string): Promise<RoleView> {
    const role = (await this.list()).find((r) => r.id === id);
    if (!role) throw new NotFoundException('Role not found');
    return role;
  }

  async create(
    actor: AdminAccess,
    input: {
      name: string;
      description?: string;
      permissions: PermissionsInput;
    },
  ): Promise<RoleView> {
    const rows = parsePermissions(input.permissions);
    this.assertCanGrant(actor, rows);
    const id = await this.db.knex.transaction(async (trx) => {
      const [created] = await this.uniqueName(() =>
        trx('admin_role')
          .insert({
            name: input.name,
            description: input.description ?? '',
            is_system: false,
          })
          .returning<{ id: string }[]>('id'),
      );
      await this.replaceGrants(trx, created.id, rows);
      return created.id;
    });
    return this.get(id);
  }

  async update(
    actor: AdminAccess,
    id: string,
    input: {
      name?: string;
      description?: string;
      permissions?: PermissionsInput;
    },
  ): Promise<RoleView> {
    const role = await this.find(id);
    if (role.id === SUPER_ADMIN_ROLE_ID) {
      throw new ForbiddenException("Super Admin can't be changed");
    }
    if (
      role.is_system &&
      input.name !== undefined &&
      input.name.toLowerCase() !== role.name.toLowerCase()
    ) {
      throw new ForbiddenException("System roles can't be renamed");
    }
    await this.assertCanEdit(actor, id);
    const rows = input.permissions ? parsePermissions(input.permissions) : null;
    if (rows) this.assertCanGrant(actor, rows);
    await this.db.knex.transaction(async (trx) => {
      const changes: Record<string, unknown> = {};
      if (input.name !== undefined) changes.name = input.name;
      if (input.description !== undefined)
        changes.description = input.description;
      if (Object.keys(changes).length > 0) {
        await this.uniqueName(() =>
          trx('admin_role')
            .where({ id })
            .update({ ...changes, updated_at: trx.fn.now() }),
        );
      }
      if (rows) await this.replaceGrants(trx, id, rows);
    });
    return this.get(id);
  }

  async remove(actor: AdminAccess, id: string): Promise<{ id: string }> {
    const role = await this.find(id);
    if (role.is_system) {
      throw new ForbiddenException("System roles can't be deleted");
    }
    await this.assertCanEdit(actor, id);
    const inUse = await this.db
      .knex('admin_user')
      .where({ role_id: id })
      .first<{ id: string } | undefined>('id');
    if (inUse) {
      throw new ConflictException(
        'Admins still have this role. Give them another role first.',
      );
    }
    const invited = await this.db
      .knex('admin_invite')
      .where({ role_id: id })
      .whereNull('accepted_at')
      .whereNull('revoked_at')
      .first<{ id: string } | undefined>('id');
    if (invited) {
      throw new ConflictException(
        'Open invites give this role. Revoke them first.',
      );
    }
    await this.db.knex('admin_role').where({ id }).delete();
    return { id };
  }

  /**
   * A non-Super-Admin can't edit their own role (they would set their own
   * permissions) or a role that grants more than theirs.
   */
  private async assertCanEdit(actor: AdminAccess, id: string) {
    if (actor.isSuperAdmin) return;
    if (actor.roleId === id) {
      throw new ForbiddenException("You can't change your own role");
    }
    const grant = await loadRoleGrant(this.db.knex, id);
    if (grant && !canManageGrant(actor, grant)) {
      throw new ForbiddenException(
        "You can't change a role with permissions you don't have",
      );
    }
  }

  /** Only grants that are no more than the actor's own (see canManageGrant). */
  private assertCanGrant(
    actor: AdminAccess,
    rows: ReturnType<typeof parsePermissions>,
  ) {
    const grant = { isSuperAdmin: false, permissions: toPermissionMap(rows) };
    if (!canManageGrant(actor, grant)) {
      throw new ForbiddenException(
        "You can't grant permissions you don't have",
      );
    }
  }

  private async find(id: string) {
    const role = await this.db
      .knex('admin_role')
      .where({ id })
      .first<
        { id: string; name: string; is_system: boolean } | undefined
      >('id', 'name', 'is_system');
    if (!role) throw new NotFoundException('Role not found');
    return role;
  }

  private async replaceGrants(
    trx: Knex.Transaction,
    roleId: string,
    rows: ReturnType<typeof parsePermissions>,
  ) {
    await trx('admin_role_permission').where({ role_id: roleId }).delete();
    if (rows.length > 0) {
      await trx('admin_role_permission').insert(
        rows.map((row) => ({ ...row, role_id: roleId })),
      );
    }
  }

  private async uniqueName<T>(query: () => Promise<T>): Promise<T> {
    try {
      return await query();
    } catch (error) {
      if ((error as { code?: string }).code === UNIQUE_VIOLATION) {
        throw new ConflictException('A role with this name already exists');
      }
      throw error;
    }
  }

  private toView(
    role: RoleRow,
    grants: {
      role_id: string;
      feature: string;
      can_read: boolean;
      can_write: boolean;
    }[],
  ): RoleView {
    const isSuperAdmin = role.id === SUPER_ADMIN_ROLE_ID;
    return {
      id: role.id,
      name: role.name,
      description: role.description,
      isSystem: role.is_system,
      isSuperAdmin,
      permissions: isSuperAdmin
        ? fullPermissionMap()
        : toPermissionMap(grants.filter((g) => g.role_id === role.id)),
      adminCount: Number(role.admin_count),
      createdAt: role.created_at.toISOString(),
    };
  }
}
