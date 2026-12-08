import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Knex } from 'knex';
import { KnexService } from '../../knex/knex.service';
import type { AdminAuth } from '../auth/admin-auth.config';
import { ADMIN_AUTH, ADMIN_ROLE } from '../auth/admin-auth.constants';
import {
  type AdminAccess,
  canManageGrant,
  loadRoleGrant,
} from './admin-access';
import type { CreateAdminDto } from './dto/create-admin.dto';
import { SUPER_ADMIN_ROLE_ID } from './iam.constants';

export interface AdminUserView {
  id: string;
  name: string;
  email: string;
  active: boolean;
  roleId: string | null;
  roleName: string | null;
  lastActiveAt: string | null;
  createdAt: string;
}

type Row = {
  id: string;
  name: string;
  email: string;
  banned: boolean | null;
  role_id: string | null;
  role_name: string | null;
  last_active_at: Date | null;
  created_at: Date;
};

const toView = (row: Row): AdminUserView => ({
  id: row.id,
  name: row.name,
  email: row.email,
  active: !row.banned,
  roleId: row.role_id,
  roleName: row.role_name,
  lastActiveAt: row.last_active_at?.toISOString() ?? null,
  createdAt: row.created_at.toISOString(),
});

const DEACTIVATED_REASON = 'Deactivated by an admin';

@Injectable()
export class AdminUsersService {
  constructor(
    private readonly db: KnexService,
    @Inject(ADMIN_AUTH) private readonly auth: AdminAuth,
  ) {}

  private query(knex: Knex | Knex.Transaction) {
    return knex('admin_user as u')
      .leftJoin('admin_role as r', 'r.id', 'u.role_id')
      .where('u.role', ADMIN_ROLE)
      .select<
        Row[]
      >('u.id', 'u.name', 'u.email', 'u.banned', 'u.role_id', 'r.name as role_name', 'u.created_at', knex.raw('(SELECT max(s.updated_at) FROM admin_session s WHERE s.user_id = u.id) AS last_active_at'));
  }

  /** Every dashboard admin, oldest first (a short list: no paging). */
  async list(): Promise<AdminUserView[]> {
    const rows = await this.query(this.db.knex).orderBy([
      { column: 'u.created_at', order: 'asc' },
      { column: 'u.id', order: 'asc' },
    ]);
    return rows.map(toView);
  }

  async get(id: string): Promise<AdminUserView> {
    const row = await this.query(this.db.knex).where('u.id', id).first();
    if (!row) throw new NotFoundException('Admin not found');
    return toView(row);
  }

  async create(
    actor: AdminAccess,
    { email, name, password, roleId }: CreateAdminDto,
  ) {
    await this.assertCanAssign(this.db.knex, actor, roleId);
    const existing = await this.db
      .knex('admin_user')
      .whereRaw('lower(email) = ?', [email])
      .first<{ id: string } | undefined>('id');
    if (existing) {
      throw new ConflictException('An admin with this email already exists');
    }
    // Server-side call (no headers): bypasses disableSignUp, like admin:create.
    // The caller is already checked by AdminSessionGuard (iam write).
    const { user } = await this.auth.api.createUser({
      body: { email, password, name, role: ADMIN_ROLE },
    });
    await this.db
      .knex('admin_user')
      .where({ id: user.id })
      .update({ role_id: roleId });
    return this.get(user.id);
  }

  async setRole(
    actorId: string,
    actor: AdminAccess,
    id: string,
    roleId: string | null,
  ) {
    this.notSelf(actorId, id, 'change your own role');
    await this.db.knex.transaction(async (trx) => {
      if (roleId) await this.assertCanAssign(trx, actor, roleId);
      const target = await this.lockTarget(trx, id);
      await this.assertCanManage(trx, actor, target);
      if (
        target.role_id === SUPER_ADMIN_ROLE_ID &&
        roleId !== SUPER_ADMIN_ROLE_ID
      ) {
        await this.keepOneSuperAdmin(trx, id);
      }
      await trx('admin_user')
        .where({ id })
        .update({ role_id: roleId, updated_at: trx.fn.now() });
    });
    return this.get(id);
  }

  /** Deactivating bans the account and signs it out everywhere. */
  async setActive(
    actorId: string,
    actor: AdminAccess,
    id: string,
    active: boolean,
  ) {
    this.notSelf(
      actorId,
      id,
      active ? 'reactivate yourself' : 'deactivate yourself',
    );
    await this.db.knex.transaction(async (trx) => {
      const target = await this.lockTarget(trx, id);
      await this.assertCanManage(trx, actor, target);
      if (!active && target.role_id === SUPER_ADMIN_ROLE_ID) {
        await this.keepOneSuperAdmin(trx, id);
      }
      await trx('admin_user')
        .where({ id })
        .update({
          banned: !active,
          ban_reason: active ? null : DEACTIVATED_REASON,
          ban_expires: null,
          updated_at: trx.fn.now(),
        });
      if (!active) await trx('admin_session').where({ user_id: id }).delete();
    });
    return this.get(id);
  }

  private notSelf(actorId: string, id: string, what: string) {
    if (actorId === id) throw new ForbiddenException(`You can't ${what}`);
  }

  /**
   * Only a Super Admin can give the Super Admin role; anyone else only roles
   * that grant no more than their own (see canManageGrant).
   */
  private async assertCanAssign(
    knex: Knex | Knex.Transaction,
    actor: AdminAccess,
    roleId: string,
  ) {
    const grant = await loadRoleGrant(knex, roleId);
    if (!grant) throw new BadRequestException('Unknown role');
    if (!canManageGrant(actor, grant)) {
      throw new ForbiddenException(
        grant.isSuperAdmin
          ? 'Only a Super Admin can give the Super Admin role'
          : "You can't give a role with permissions you don't have",
      );
    }
  }

  /**
   * Changing or deactivating an admin is held to the same rule as assigning
   * their role: a non-Super-Admin can't act on a Super Admin, or on an admin
   * whose role grants more than their own.
   */
  private async assertCanManage(
    trx: Knex.Transaction,
    actor: AdminAccess,
    target: { role_id: string | null },
  ) {
    if (actor.isSuperAdmin || !target.role_id) return;
    const grant = await loadRoleGrant(trx, target.role_id);
    if (grant && !canManageGrant(actor, grant)) {
      throw new ForbiddenException(
        grant.isSuperAdmin
          ? 'Only a Super Admin can change a Super Admin'
          : "You can't change an admin whose role has permissions you don't have",
      );
    }
  }

  private async lockTarget(trx: Knex.Transaction, id: string) {
    const target = await trx('admin_user')
      .where({ id, role: ADMIN_ROLE })
      .forUpdate()
      .first<
        { id: string; role_id: string | null } | undefined
      >('id', 'role_id');
    if (!target) throw new NotFoundException('Admin not found');
    return target;
  }

  /**
   * Refuses to leave no active Super Admin: nobody could manage admins or roles
   * any more. Only a Super Admin can act on one, and never on themselves, so
   * this is what stops two Super Admins demoting each other at the same time:
   * it locks the Super Admin rows so both changes can't pass the check.
   */
  private async keepOneSuperAdmin(trx: Knex.Transaction, leavingId: string) {
    const others = await trx('admin_user')
      .where({ role: ADMIN_ROLE, role_id: SUPER_ADMIN_ROLE_ID })
      .whereNot({ id: leavingId })
      .whereRaw('coalesce(banned, false) = false')
      .forUpdate()
      .select<{ id: string }[]>('id');
    if (others.length === 0) {
      throw new ConflictException(
        'This is the last active Super Admin. Make someone else Super Admin first.',
      );
    }
  }
}
