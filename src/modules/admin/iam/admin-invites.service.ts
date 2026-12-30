import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import type { Knex } from 'knex';
import { AuditService } from '../../audit/audit.service';
import { adminInviteEmail } from '../../email/admin-emails';
import { EmailService } from '../../email/email.service';
import { KnexService } from '../../knex/knex.service';
import type { AdminAuth } from '../auth/admin-auth.config';
import {
  ADMIN_AUTH,
  ADMIN_ROLE,
  adminDashboardUrl,
} from '../auth/admin-auth.constants';
import {
  type AdminAccess,
  canManageGrant,
  loadRoleGrant,
  type RoleGrant,
} from './admin-access';
import type { InviteAdminDto } from './dto/invite.dto';

export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const UNIQUE_VIOLATION = '23505';

export interface InviteView {
  id: string;
  email: string;
  name: string;
  roleId: string;
  roleName: string;
  invitedBy: string | null;
  expiresAt: string;
  expired: boolean;
  createdAt: string;
}

/** After sending: whether the email went out, and the link when it didn't (share it yourself). */
export type SentInvite = InviteView & {
  emailSent: boolean;
  link: string | null;
};

type Row = {
  id: string;
  email: string;
  name: string;
  role_id: string;
  role_name: string;
  invited_by_name: string | null;
  expires_at: Date;
  created_at: Date;
};

const toView = (row: Row): InviteView => ({
  id: row.id,
  email: row.email,
  name: row.name,
  roleId: row.role_id,
  roleName: row.role_name,
  invitedBy: row.invited_by_name,
  expiresAt: row.expires_at.toISOString(),
  expired: row.expires_at.getTime() <= Date.now(),
  createdAt: row.created_at.toISOString(),
});

export const hashInviteToken = (token: string) =>
  createHash('sha256').update(token).digest('hex');

/**
 * Admin onboarding by email: an admin with `iam` write invites someone with a
 * role; the link lets them set a password once (7 days). Only the token's
 * hash is stored.
 */
@Injectable()
export class AdminInvitesService {
  private readonly logger = new Logger(AdminInvitesService.name);

  constructor(
    private readonly db: KnexService,
    private readonly email: EmailService,
    private readonly audit: AuditService,
    @Inject(ADMIN_AUTH) private readonly auth: AdminAuth,
  ) {}

  private query(knex: Knex | Knex.Transaction) {
    return knex('admin_invite as i')
      .join('admin_role as r', 'r.id', 'i.role_id')
      .leftJoin('admin_user as u', 'u.id', 'i.invited_by')
      .whereNull('i.accepted_at')
      .whereNull('i.revoked_at')
      .select<
        Row[]
      >('i.id', 'i.email', 'i.name', 'i.role_id', 'r.name as role_name', 'u.name as invited_by_name', 'i.expires_at', 'i.created_at');
  }

  /** Open invites (expired ones too, so they can be resent), newest first. */
  async list(): Promise<InviteView[]> {
    const rows = await this.query(this.db.knex).orderBy('i.created_at', 'desc');
    return rows.map(toView);
  }

  async create(
    actor: { id: string; name: string },
    access: AdminAccess,
    { email, name, roleId }: InviteAdminDto,
  ): Promise<SentInvite> {
    const grant = await loadRoleGrant(this.db.knex, roleId);
    if (!grant) throw new BadRequestException('Unknown role');
    this.assertCanGrant(access, grant);
    const existing = await this.db
      .knex('admin_user')
      .whereRaw('lower(email) = ?', [email])
      .first<{ id: string } | undefined>('id');
    if (existing) {
      throw new ConflictException('An admin with this email already exists');
    }

    const token = randomBytes(32).toString('base64url');
    let id: string;
    try {
      [{ id }] = await this.db
        .knex('admin_invite')
        .insert({
          email,
          name,
          role_id: roleId,
          token_hash: hashInviteToken(token),
          invited_by: actor.id,
          expires_at: new Date(Date.now() + INVITE_TTL_MS),
        })
        .returning<{ id: string }[]>('id');
    } catch (error) {
      if ((error as { code?: string }).code === UNIQUE_VIOLATION) {
        throw new ConflictException(
          'This email already has an open invite. Resend it instead.',
        );
      }
      throw error;
    }
    return this.deliver(id, token, actor.name);
  }

  /** A new link (the old one stops working) and 7 more days. */
  async resend(
    actor: { id: string; name: string },
    access: AdminAccess,
    id: string,
  ): Promise<SentInvite> {
    // The new link may come back to the caller (when it isn't emailed)
    await this.assertCanManageInvite(access, id);
    const token = randomBytes(32).toString('base64url');
    const updated = await this.db
      .knex('admin_invite')
      .where({ id })
      .whereNull('accepted_at')
      .whereNull('revoked_at')
      .update({
        token_hash: hashInviteToken(token),
        expires_at: new Date(Date.now() + INVITE_TTL_MS),
      });
    if (updated === 0) throw new NotFoundException('Invite not found');
    return this.deliver(id, token, actor.name);
  }

  async revoke(access: AdminAccess, id: string): Promise<{ id: string }> {
    await this.assertCanManageInvite(access, id);
    const updated = await this.db
      .knex('admin_invite')
      .where({ id })
      .whereNull('accepted_at')
      .whereNull('revoked_at')
      .update({ revoked_at: this.db.knex.fn.now() });
    if (updated === 0) throw new NotFoundException('Invite not found');
    return { id };
  }

  /** What the accept page shows before the invitee picks a password. */
  async preview(token: string) {
    const row = await this.openByToken(this.db.knex, token);
    return { email: row.email, name: row.name, roleName: row.role_name };
  }

  /**
   * Creates the account with the invite's email, name and role. The invite is
   * claimed first (row lock), so the same link can't create two accounts.
   */
  async accept(
    token: string,
    password: string,
    request: { ipAddress: string | null; userAgent: string | null },
  ): Promise<{ email: string }> {
    const invite = await this.db.knex.transaction(async (trx) => {
      const row = await this.openByToken(trx, token, true);
      await trx('admin_invite')
        .where({ id: row.id })
        .update({ accepted_at: trx.fn.now() });
      return row;
    });

    const existing = await this.db
      .knex('admin_user')
      .whereRaw('lower(email) = ?', [invite.email.toLowerCase()])
      .first<{ id: string } | undefined>('id');
    if (existing) {
      // It can never succeed: close it so it doesn't block a new invite
      await this.db
        .knex('admin_invite')
        .where({ id: invite.id })
        .update({ accepted_at: null, revoked_at: this.db.knex.fn.now() });
      throw new ConflictException(
        'An admin with this email already exists. Sign in instead.',
      );
    }

    let userId: string;
    try {
      // Server-side call (no headers): bypasses disableSignUp, like admin:create
      const { user } = await this.auth.api.createUser({
        body: {
          email: invite.email,
          password,
          name: invite.name,
          role: ADMIN_ROLE,
        },
      });
      userId = user.id;
    } catch (error) {
      // Give the link back so it can be used again (e.g. after a retry)
      await this.db
        .knex('admin_invite')
        .where({ id: invite.id })
        .update({ accepted_at: null });
      throw error;
    }
    await this.db
      .knex('admin_user')
      .where({ id: userId })
      // They proved they read this inbox
      .update({ role_id: invite.role_id, email_verified: true });

    this.audit.log({
      action: 'CREATE',
      entityType: 'admin_user',
      entityId: userId,
      source: 'ADMIN',
      adminUserId: userId,
      actorEmail: invite.email,
      succeeded: true,
      snapshot: { event: 'invite_accepted', invite_id: invite.id },
      ...request,
    });
    this.logger.log(`Invite for ${invite.email} accepted`);
    return { email: invite.email };
  }

  /**
   * Inviting is held to the same rule as giving a role (canManageGrant): only a
   * Super Admin can invite a Super Admin, anyone else only to a role that
   * grants no more than their own.
   */
  private assertCanGrant(access: AdminAccess, grant: RoleGrant) {
    if (!canManageGrant(access, grant)) {
      throw new ForbiddenException(
        grant.isSuperAdmin
          ? 'Only a Super Admin can invite a Super Admin'
          : "You can't invite someone to a role with permissions you don't have",
      );
    }
  }

  private async assertCanManageInvite(access: AdminAccess, id: string) {
    if (access.isSuperAdmin) return;
    const invite = await this.db
      .knex('admin_invite')
      .where({ id })
      .first<{ role_id: string } | undefined>('role_id');
    if (!invite) throw new NotFoundException('Invite not found');
    const grant = await loadRoleGrant(this.db.knex, invite.role_id);
    if (grant) this.assertCanGrant(access, grant);
  }

  private async openByToken(
    knex: Knex | Knex.Transaction,
    token: string,
    lock = false,
  ) {
    const query = knex('admin_invite as i')
      .join('admin_role as r', 'r.id', 'i.role_id')
      .where('i.token_hash', hashInviteToken(token))
      .whereNull('i.accepted_at')
      .whereNull('i.revoked_at');
    if (lock) void query.forUpdate('i');
    const row = await query.first<
      | {
          id: string;
          email: string;
          name: string;
          role_id: string;
          role_name: string;
          expires_at: Date;
        }
      | undefined
    >(
      'i.id',
      'i.email',
      'i.name',
      'i.role_id',
      'r.name as role_name',
      'i.expires_at',
    );
    if (!row) {
      throw new NotFoundException(
        'This invite link is not valid. It may have been used, revoked or replaced by a newer one.',
      );
    }
    if (row.expires_at.getTime() <= Date.now()) {
      throw new GoneException(
        'This invite has expired. Ask an admin to send a new one.',
      );
    }
    return row;
  }

  private async deliver(
    id: string,
    token: string,
    invitedBy: string,
  ): Promise<SentInvite> {
    const row = await this.query(this.db.knex).where('i.id', id).first();
    if (!row) throw new NotFoundException('Invite not found');
    const view = toView(row);
    const link = adminDashboardUrl(
      `/accept-invite?token=${encodeURIComponent(token)}`,
    );
    if (!link) throw new Error('ADMIN_APP_URL is not set: no invite link');

    let emailSent = false;
    try {
      emailSent = await this.email.send({
        ...adminInviteEmail({
          to: row.email,
          name: row.name,
          roleName: row.role_name,
          invitedBy,
          url: link,
          expiresAt: row.expires_at,
        }),
        idempotencyKey: `admin-invite/${hashInviteToken(token)}`,
      });
    } catch (error) {
      this.logger.error(
        `Invite email to ${row.email} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    // Not emailed: the admin gets the link to pass on themselves
    return { ...view, emailSent, link: emailSent ? null : link };
  }
}
