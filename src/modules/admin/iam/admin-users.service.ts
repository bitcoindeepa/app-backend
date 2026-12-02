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

  async create({ email, name, password, roleId }: CreateAdminDto) {
    await this.assertRoleExists(roleId);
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

  async setRole(actorId: string, id: string, roleId: string | null) {
    this.notSelf(actorId, id, 'change your own role');
    if (roleId) await this.assertRoleExists(roleId);
    await this.db.knex.transaction(async (trx) => {
      const target = await this.lockTarget(trx, id);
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
  async setActive(actorId: string, id: string, active: boolean) {
    this.notSelf(
      actorId,
      id,
      active ? 'reactivate yourself' : 'deactivate yourself',
    );
    await this.db.knex.transaction(async (trx) => {
      const target = await this.lockTarget(trx, id);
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

  private async assertRoleExists(roleId: string) {
    const role = await this.db
      .knex('admin_role')
      .where({ id: roleId })
      .first<{ id: string } | undefined>('id');
    if (!role) throw new BadRequestException('Unknown role');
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
   * any more. Locks the Super Admin rows so two concurrent changes can't both
   * pass this check.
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
